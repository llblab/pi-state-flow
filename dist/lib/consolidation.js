// Domain: bounded, explicitly admitted source observation and a volatile destination basis.
// Excludes: synthesis, tool dispatch, publication, lifecycle restoration and source mutation.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readNativeSessionHeader } from "./continuation.js";
import { cwdScopePaths, resolveSessionAddress, sessionScopeKey } from "./durable.js";
import { hashJson, InvalidStateFlowData, isObject, sameJson } from "./json.js";
import { RetiredSemanticFormatError } from "./migration.js";
import { flatSemanticRoot, parseValuePath } from "./query.js";
import { UnsupportedLifecycleFormatError } from "./snapshot.js";
import { assertStorageDirectory, inspectConsolidationOwner } from "./storage.js";
import { readCurrentScopeStream } from "./temporal.js";
const MAX_PROJECTS = 32;
const MAX_ENTRIES = 512;
const MAX_SOURCES = 128;
const PLANES = new Set(["intents", "strategy", "tactics", "lazy"]);
const MAX_KEYS = 64;
const MAX_VALUE_BYTES = 16_384;
const HANDLE_AAD = Buffer.from("state-flow-consolidation-source-v1");
const HANDLE_IV_BYTES = 12;
const HANDLE_TAG_BYTES = 16;
const CURSOR_BYTES = 24;
const LAST_PAGE_RETRIES = 1;
export function parseConsolidationCommand(args) {
    const text = args.trim();
    if (text === "" || text === "cwd")
        return { destination: "cwd" };
    if (!text.startsWith("global "))
        throw new Error('Use /state-consolidate cwd or /state-consolidate global ["/exact/project", "/another/project"]');
    let projects;
    try {
        projects = JSON.parse(text.slice(7));
    }
    catch {
        throw new Error("Global consolidation requires a JSON list of exact absolute project paths");
    }
    if (!Array.isArray(projects) || projects.length === 0 || projects.length > MAX_PROJECTS || projects.some(path => typeof path !== "string" || !isAbsolute(path) || path !== resolve(path) || path.includes("\0")) || new Set(projects).size !== projects.length) {
        throw new Error(`Name 1–${MAX_PROJECTS} distinct canonical absolute project paths for Global consolidation`);
    }
    return { destination: "global", projects: Object.freeze(projects) };
}
/** Admit only explicit whole user requests; prose, quotes and model claims do not grant a collection. */
export function parseConsolidationInput(input) {
    const text = input.trim().replace(/^\/skill:state-flow\s+/, "");
    if (/^(?:consolidate the memory of this project|review all state flow sessions belonging to this cwd and extract reusable knowledge|консолидируй память этого проекта)[.!]?$/iu.test(text))
        return { destination: "cwd" };
    const projects = /^(?:consolidate (?:memory|the knowledge accumulated) across these projects into global|консолидируй память этих проектов в global):\s*(\[[\s\S]*\])$/iu.exec(text)?.[1];
    return projects === undefined ? undefined : parseConsolidationCommand(`global ${projects}`);
}
export function consolidationPrompt(request) {
    return request.destination === "cwd" ? "Consolidate the memory of this project."
        : `Consolidate memory across these projects into Global: ${JSON.stringify(request.projects)}`;
}
function directory(path) {
    assertStorageDirectory(path);
    return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}
function exactProject(path) {
    if (!directory(path) || realpathSync(path) !== path)
        throw new Error("Consolidation project is not an exact canonical directory");
}
function directoryEvidence(path) {
    assertStorageDirectory(path);
    let stat;
    try {
        stat = lstatSync(path, { bigint: true });
    }
    catch {
        throw new Error("Consolidation Session store directory is unavailable");
    }
    if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Consolidation Session store path is not a regular directory");
    return { dev: stat.dev, ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size };
}
function sameDirectory(left, right) {
    return left.dev === right.dev && left.ino === right.ino;
}
function sameDirectoryEvidence(left, right) {
    return sameDirectory(left, right) && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs && left.size === right.size;
}
function newCatalogCursor() {
    return randomBytes(CURSOR_BYTES).toString("base64url");
}
function classify(error) {
    if (error instanceof RetiredSemanticFormatError || error instanceof UnsupportedLifecycleFormatError
        || error instanceof Error && /^Unsupported State Flow /.test(error.message))
        return "unsupported";
    if (error instanceof InvalidStateFlowData || error instanceof Error && /incomplete|invalid temporal/i.test(error.message))
        return "malformed";
    return "unverifiable";
}
function sourcePath(path) {
    const plane = flatSemanticRoot(path);
    if (!plane || !PLANES.has(plane))
        throw new Error("Consolidation source paths are current and relative to intents, strategy, tactics or lazy");
    const { selectors } = parseValuePath(path);
    if (!selectors.length || selectors.some(selector => selector.kind === "range"))
        throw new Error("Consolidation does not accept history or range selectors");
    return selectors;
}
function jsonCodePointBytes(codePoint) {
    if (codePoint === 0x22 || codePoint === 0x5c)
        return 2;
    if (codePoint < 0x20)
        return codePoint === 8 || codePoint === 9 || codePoint === 10 || codePoint === 12 || codePoint === 13 ? 2 : 6;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff)
        return 6;
    return codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
}
function stringPage(value, offset) {
    if (offset > value.length)
        throw new Error("Invalid consolidation string offset");
    if (offset > 0 && offset < value.length) {
        const before = value.charCodeAt(offset - 1), after = value.charCodeAt(offset);
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
            throw new Error("Invalid consolidation string offset");
    }
    let bytes = 2, end = offset;
    while (end < value.length) {
        const codePoint = value.codePointAt(end);
        const added = jsonCodePointBytes(codePoint);
        if (bytes + added > MAX_VALUE_BYTES)
            break;
        bytes += added;
        end += codePoint > 0xffff ? 2 : 1;
    }
    const nextOffset = end < value.length ? end : undefined;
    return { value: value.slice(offset, end), ...(nextOffset === undefined ? {} : { nextOffset }) };
}
function project(value, projection, offset) {
    if (projection === "value") {
        if (value === undefined) {
            if (offset !== 0)
                throw new Error("Consolidation offsets are only for structure pages and string value pages");
            return { availability: "absent" };
        }
        if (typeof value === "string")
            return stringPage(value, offset);
        if (offset !== 0)
            throw new Error("Consolidation offsets are only for structure pages and string value pages");
        if (Buffer.byteLength(JSON.stringify(value)) > MAX_VALUE_BYTES)
            throw new Error("Consolidation value is too large to return; use keys and read a smaller branch");
        return { value };
    }
    if (Array.isArray(value))
        return { type: "array", length: value.length };
    if (!isObject(value)) {
        const type = value === undefined ? "absent" : typeof value;
        return { type, ...(typeof value === "string" ? { length: value.length } : {}) };
    }
    const keys = Object.keys(value).sort();
    const selected = keys.slice(offset, offset + MAX_KEYS).map(key => {
        const entry = value[key];
        return { key, type: Array.isArray(entry) ? "array" : typeof entry, ...(typeof entry === "string" ? { length: entry.length } : {}) };
    });
    return { type: "object", keys: selected, ...(offset + selected.length < keys.length ? { nextOffset: offset + selected.length } : {}) };
}
export class MemoryConsolidation {
    #handleKey = randomBytes(32);
    #stream;
    #terminal;
    #globalCatalog;
    #destinationBasis;
    #inspected = false;
    #published = false;
    request;
    cwd;
    sessionDir;
    currentSession;
    root;
    constructor(request, cwd, sessionDir, currentSession, root) {
        this.request = request;
        this.cwd = cwd;
        this.sessionDir = sessionDir;
        this.currentSession = currentSession;
        this.root = root;
    }
    /** Idempotently release operation-local catalog handles and continuation state. */
    dispose() {
        this.#closeStream();
        this.#terminal = undefined;
    }
    encodeSource(source) {
        const iv = randomBytes(HANDLE_IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", this.#handleKey, iv);
        cipher.setAAD(HANDLE_AAD);
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(source), "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
    }
    decodeSource(handle) {
        try {
            const raw = Buffer.from(handle, "base64url");
            if (raw.length <= HANDLE_IV_BYTES + HANDLE_TAG_BYTES)
                throw new Error("short handle");
            const decipher = createDecipheriv("aes-256-gcm", this.#handleKey, raw.subarray(0, HANDLE_IV_BYTES));
            decipher.setAAD(HANDLE_AAD);
            decipher.setAuthTag(raw.subarray(HANDLE_IV_BYTES, HANDLE_IV_BYTES + HANDLE_TAG_BYTES));
            const value = JSON.parse(Buffer.concat([
                decipher.update(raw.subarray(HANDLE_IV_BYTES + HANDLE_TAG_BYTES)),
                decipher.final(),
            ]).toString("utf8"));
            if (!isObject(value) || value.scope !== "cwd" && value.scope !== "session" || typeof value.cwd !== "string")
                throw new Error("invalid handle payload");
            if (value.scope === "cwd") {
                if (value.header !== undefined)
                    throw new Error("invalid handle payload");
                return { source: handle, scope: "cwd", cwd: value.cwd };
            }
            const header = value.header;
            if (!isObject(header) || typeof header.file !== "string" || typeof header.id !== "string"
                || typeof header.cwd !== "string" || header.cwd !== value.cwd || typeof header.timestamp !== "string"
                || typeof header.lastActivity !== "string")
                throw new Error("invalid handle payload");
            return { source: handle, scope: "session", cwd: value.cwd, header: header };
        }
        catch {
            throw new Error("Consolidation source is not in this operation's catalog");
        }
    }
    #closeStream() {
        const stream = this.#stream;
        if (!stream)
            return;
        this.#stream = undefined;
        try {
            stream.dir.closeSync();
        }
        catch { /* A closed or already-unavailable Dir needs no second close. */ }
    }
    #addSource(sources, source) {
        const id = this.encodeSource(source);
        sources.push({ source: id, scope: source.scope, cwd: source.cwd, ...(source.header ? { session: source.header.id } : {}) });
    }
    #page(sources, skipped, excluded, truncated, partial, nextCursor) {
        return {
            sources,
            skipped,
            ...(excluded > 0 ? { excluded: { currentSession: excluded } } : {}),
            truncated,
            partial,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
        };
    }
    #terminalPage(cursor, page) {
        this.#terminal = { ...(cursor !== undefined ? { cursor } : {}), page, retriesLeft: LAST_PAGE_RETRIES };
        return structuredClone(page);
    }
    #catalogPage(signal, check, cursor) {
        if (signal.aborted) {
            this.dispose();
            signal.throwIfAborted();
        }
        if (this.request.destination === "global") {
            if (cursor !== undefined)
                throw new Error("Consolidation source catalog cursor is stale or foreign");
            if (this.#globalCatalog)
                return structuredClone(this.#globalCatalog);
            const skipped = [];
            const sources = [];
            try {
                for (const cwd of this.request.projects) {
                    check();
                    signal.throwIfAborted();
                    try {
                        exactProject(cwd);
                        this.#addSource(sources, { scope: "cwd", cwd });
                    }
                    catch {
                        skipped.push({ cwd, availability: "unverifiable" });
                    }
                }
            }
            catch (error) {
                this.dispose();
                throw error;
            }
            const page = this.#page(sources, skipped, 0, false, false);
            this.#globalCatalog = page;
            return structuredClone(page);
        }
        if (cursor !== undefined) {
            const stream = this.#stream;
            if (stream && stream.expected === cursor) {
                stream.expected = undefined;
                return this.#readStreamPage(stream, cursor, signal, check);
            }
        }
        const terminal = this.#terminal;
        if (terminal && terminal.cursor === cursor && terminal.retriesLeft > 0) {
            terminal.retriesLeft--;
            return structuredClone(terminal.page);
        }
        if (cursor !== undefined)
            throw new Error("Consolidation source catalog cursor is stale or foreign");
        this.#closeStream();
        this.#terminal = undefined;
        return this.#startCwdCatalog(signal, check);
    }
    #startCwdCatalog(signal, check) {
        let stream;
        try {
            check();
            signal.throwIfAborted();
            exactProject(this.cwd);
            const path = cwdScopePaths(this.cwd, this.root).directory;
            if (!directory(path))
                return this.#terminalPage(undefined, this.#page([], [], 0, false, false));
            const before = directoryEvidence(path);
            const dir = opendirSync(path);
            try {
                const after = directoryEvidence(path);
                if (!sameDirectory(before, after)) {
                    dir.closeSync();
                    return this.#terminalPage(undefined, this.#page([], [], 0, false, true));
                }
                stream = { dir, path, identity: before, partial: !sameDirectoryEvidence(before, after) };
                this.#stream = stream;
            }
            catch (error) {
                try {
                    dir.closeSync();
                }
                catch { /* Preserve the original failure. */ }
                throw error;
            }
        }
        catch (error) {
            this.dispose();
            throw error;
        }
        return this.#readStreamPage(stream, undefined, signal, check);
    }
    #readStreamPage(stream, incomingCursor, signal, check) {
        const sources = [];
        const skipped = [];
        let excluded = 0;
        try {
            check();
            signal.throwIfAborted();
            try {
                const before = directoryEvidence(stream.path);
                if (!sameDirectory(before, stream.identity)) {
                    stream.partial = true;
                    this.#closeStream();
                    return this.#terminalPage(incomingCursor, this.#page(sources, skipped, excluded, false, true));
                }
                if (!sameDirectoryEvidence(before, stream.identity))
                    stream.partial = true;
            }
            catch {
                // Missing, replaced or non-regular store evidence stops continuation with partial evidence.
                stream.partial = true;
                this.#closeStream();
                return this.#terminalPage(incomingCursor, this.#page(sources, skipped, excluded, false, true));
            }
            let visited = 0;
            let reachedEnd = false;
            let hitCap = false;
            for (;;) {
                check();
                signal.throwIfAborted();
                if (visited >= MAX_ENTRIES || sources.length >= MAX_SOURCES) {
                    hitCap = true;
                    break;
                }
                const entry = stream.dir.readSync();
                if (!entry) {
                    reachedEnd = true;
                    break;
                }
                visited++;
                if (!entry.isDirectory() && !entry.isSymbolicLink())
                    continue;
                try {
                    const key = sessionScopeKey(entry.name);
                    if (!entry.isDirectory() || !directory(join(stream.path, key)))
                        throw new Error("Unsafe Session store directory");
                    const header = readNativeSessionHeader(join(this.sessionDir, `${key}.jsonl`), { exactCwd: true });
                    if (header.cwd !== this.cwd || resolveSessionAddress(undefined, header.id, header.timestamp).key !== key)
                        throw new Error("Unverifiable native Session identity");
                    if (header.id === this.currentSession) {
                        excluded++;
                        continue;
                    }
                    this.#addSource(sources, { scope: "session", cwd: this.cwd, header });
                }
                catch {
                    skipped.push({ availability: "unverifiable" });
                }
            }
            let replaced = false;
            try {
                const after = directoryEvidence(stream.path);
                if (!sameDirectory(after, stream.identity))
                    replaced = true;
                else if (!sameDirectoryEvidence(after, stream.identity))
                    stream.partial = true;
            }
            catch {
                replaced = true;
            }
            if (replaced)
                stream.partial = true;
            if (reachedEnd || replaced) {
                this.#closeStream();
                return this.#terminalPage(incomingCursor, this.#page(sources, skipped, excluded, false, stream.partial));
            }
            const nextCursor = newCatalogCursor();
            stream.expected = nextCursor;
            return this.#page(sources, skipped, excluded, hitCap, stream.partial, nextCursor);
        }
        catch (error) {
            this.dispose();
            throw error;
        }
    }
    async read(input, check, signal) {
        try {
            check();
            signal.throwIfAborted();
        }
        catch (error) {
            this.dispose();
            throw error;
        }
        if (!isObject(input) || !Object.hasOwn(input, "action"))
            throw new Error("Invalid consolidation inspection request");
        const allowed = input.action === "sources" ? ["action", "cursor"] : ["action", "path", "projection", "offset", ...(input.action === "source" ? ["source"] : [])];
        if (Object.keys(input).some(key => !allowed.includes(key)))
            throw new Error("Invalid consolidation inspection fields");
        const args = input;
        if (args.action === "sources") {
            if (args.cursor !== undefined && (typeof args.cursor !== "string" || args.cursor.length === 0 || args.cursor.length > 256)) {
                throw new Error("Invalid consolidation source cursor");
            }
            return this.#catalogPage(signal, check, args.cursor);
        }
        if (args.action !== "source" && args.action !== "destination"
            || args.action === "source" && (typeof args.source !== "string" || typeof args.path !== "string")
            || args.path !== undefined && typeof args.path !== "string"
            || args.projection !== undefined && args.projection !== "keys" && args.projection !== "value")
            throw new Error("Invalid consolidation inspection request");
        const path = args.path ?? "", offset = args.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0)
            throw new Error("Invalid consolidation offset");
        const selectors = path === "" && args.projection !== "value" ? [] : sourcePath(path);
        const branch = (state) => {
            let value = Object.fromEntries([...PLANES].filter(plane => Object.hasOwn(state, plane)).map(plane => [plane, state[plane]]));
            for (const selector of selectors) {
                if (selector.kind === "key")
                    value = isObject(value) && Object.hasOwn(value, selector.key) ? value[selector.key] : undefined;
                else if (selector.kind === "index")
                    value = Array.isArray(value) ? value[selector.index] : undefined;
            }
            return project(value, args.projection ?? "keys", offset);
        };
        if (args.action === "destination") {
            const scope = this.request.destination;
            const stream = await inspectConsolidationOwner(this.root, this.cwd, { scope }, check, signal);
            check();
            signal.throwIfAborted();
            if (!stream) {
                this.#destinationBasis = undefined;
                return { availability: "absent", scope };
            }
            const { state, boundary, revision } = readCurrentScopeStream(stream, scope);
            const digest = hashJson(state);
            if (this.#destinationBasis && this.#destinationBasis !== digest) {
                this.#destinationBasis = undefined;
                throw new Error("Consolidation destination changed; discard stale synthesis and inspect the new destination");
            }
            const result = branch(state);
            this.#destinationBasis = digest;
            return { availability: "available", scope, boundary, revision, result };
        }
        const source = this.decodeSource(args.source);
        const header = source.header;
        const revalidate = () => {
            check();
            if (!header)
                return exactProject(source.cwd);
            const { lastActivity: _previous, ...expected } = header;
            const { lastActivity: _current, ...actual } = readNativeSessionHeader(header.file, { exactCwd: true });
            if (!sameJson(expected, actual))
                throw new Error("Native consolidation Session identity changed");
        };
        const owner = header ? { scope: "session", address: resolveSessionAddress(header.file, header.id, header.timestamp) } : { scope: "cwd" };
        let stream;
        try {
            stream = await inspectConsolidationOwner(this.root, source.cwd, owner, revalidate, signal);
        }
        catch (error) {
            check();
            signal.throwIfAborted();
            return { source: source.source, availability: classify(error) };
        }
        check();
        signal.throwIfAborted();
        if (!stream)
            return { source: source.source, availability: "absent" };
        const { state, boundary, revision } = readCurrentScopeStream(stream, owner.scope);
        const result = branch(state);
        if ("value" in result)
            this.#inspected = true;
        return { source: source.source, availability: "available", boundary, revision, result };
    }
    /** Called within ordinary publication exclusion; no separate write capability. */
    assertDestination(patches, state) {
        const scope = this.request.destination;
        const patch = patches[scope];
        if (!patch || Object.keys(patches).length !== 1)
            throw new Error(`Consolidation can only publish to ${scope}`);
        if (Object.keys(patch).some(plane => !PLANES.has(plane)))
            throw new Error("Consolidation cannot publish artifact or external-plane proposals");
        if (this.#published)
            throw new Error("Consolidation already accepted its destination patch");
        if (!this.#inspected)
            throw new Error("Inspect at least one source value before publishing a consolidation");
        if (!this.#destinationBasis || !state || hashJson(state) !== this.#destinationBasis) {
            this.#destinationBasis = undefined;
            throw new Error("Consolidation destination basis is unavailable or changed; read it again and reconcile before publishing");
        }
    }
    accepted() { this.#published = true; this.#destinationBasis = undefined; }
}
/** One-use native admission lifecycle for consolidation: arm -> preflight -> deliver -> end. */
export class ConsolidationAdmission {
    #declared = false;
    #pending;
    #active;
    get hasActive() {
        return this.#active !== undefined;
    }
    isMarked(text) {
        return /\n\nConsolidation request: [\da-f-]{36}$/u.test(text);
    }
    arm(input) {
        this.clearPending();
        const prompt = `${consolidationPrompt(input.request)}\n\nConsolidation request: ${randomUUID()}`;
        const text = input.hasSkill ? `/skill:state-flow ${prompt}` : prompt;
        this.#pending = { prompt, input: text, receipt: input.receipt, current: input.current, operation: input.operation };
        return text;
    }
    clearPending() {
        const pending = this.#pending;
        this.#pending = undefined;
        pending?.operation.dispose();
    }
    /** Cancel pending and active admission state, disposing every operation-owned stream. */
    dispose() {
        this.clearPending();
        const active = this.#active;
        this.#active = undefined;
        active?.operation.dispose();
    }
    #matchPending(text) {
        const pending = this.#pending;
        if (!pending?.current() || !(text === pending.input || text === pending.prompt
            || pending.input.startsWith("/skill:state-flow ") && text.startsWith('<skill name="state-flow" ')
                && text.endsWith(`\n</skill>\n\n${pending.prompt}`)))
            return undefined;
        try {
            pending.receipt.revalidate();
            return pending;
        }
        catch {
            return undefined;
        }
    }
    preflight(prompt) {
        const pending = this.#matchPending(prompt);
        if (pending)
            pending.preflight = true;
        else if (this.isMarked(prompt))
            this.clearPending();
        return { admitted: pending !== undefined, marked: this.isMarked(prompt), declare: Boolean(this.#active || pending) };
    }
    deliver(text, signal) {
        if (!this.isMarked(text))
            return "none";
        const pending = this.#matchPending(text);
        if (!pending) {
            this.clearPending();
            return "rejected";
        }
        if (!pending.preflight)
            return "rejected";
        if (this.#active) {
            this.clearPending();
            return "rejected";
        }
        this.#pending = undefined;
        this.#active = { receipt: pending.receipt, current: pending.current, operation: pending.operation, signal };
        return "admitted";
    }
    current(signal) {
        const active = this.#active;
        if (!active || active.signal !== signal)
            return undefined;
        try {
            active.receipt.revalidate();
            if (!active.current() || active.signal.aborted)
                throw new Error("State Flow consolidation operation is no longer current");
        }
        catch (error) {
            active.operation.dispose();
            throw error;
        }
        return active.operation;
    }
    isActiveFor(signal) {
        return this.#active !== undefined && signal !== undefined && this.#active.signal === signal;
    }
    end(signal) {
        if (!signal || this.#active?.signal !== signal)
            return false;
        const active = this.#active;
        this.#active = undefined;
        active.operation.dispose();
        return true;
    }
    syncDeclaration(enabled, apply) {
        if (this.#declared === enabled)
            return;
        this.#declared = enabled;
        apply(enabled);
    }
}
