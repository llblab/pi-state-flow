// Domain: bounded, explicitly admitted source observation and a volatile destination basis.
// Excludes: synthesis, tool dispatch, publication, lifecycle restoration and source mutation.
import { randomUUID } from "node:crypto";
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
export function parseConsolidationCommand(args) {
    const text = args.trim();
    if (text === "" || text === "cwd")
        return { destination: "cwd" };
    if (!text.startsWith("global "))
        throw new Error('Use /state-flow-consolidate cwd or /state-flow-consolidate global ["/exact/project", "/another/project"]');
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
function project(value, projection, offset) {
    if (projection === "value") {
        if (offset !== 0)
            throw new Error("Consolidation offsets are only for structure pages");
        if (value !== undefined && Buffer.byteLength(JSON.stringify(value)) > MAX_VALUE_BYTES)
            throw new Error("Consolidation value is too large to return; use keys and read a smaller branch");
        return value === undefined ? { availability: "absent" } : { value };
    }
    if (Array.isArray(value))
        return { type: "array", length: value.length };
    if (!isObject(value))
        return { type: value === undefined ? "absent" : typeof value };
    const keys = Object.keys(value).sort();
    const selected = keys.slice(offset, offset + MAX_KEYS).map(key => ({ key, type: Array.isArray(value[key]) ? "array" : typeof value[key] }));
    return { type: "object", keys: selected, ...(offset + selected.length < keys.length ? { nextOffset: offset + selected.length } : {}) };
}
export class MemoryConsolidation {
    #sources = new Map();
    #catalog;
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
    catalog(signal) {
        if (this.#catalog)
            return this.#catalog;
        const skipped = [];
        let truncated = false;
        const add = (source) => {
            const id = `source-${this.#sources.size + 1}`;
            this.#sources.set(id, { source: id, ...source });
        };
        if (this.request.destination === "global") {
            for (const cwd of this.request.projects) {
                signal.throwIfAborted();
                try {
                    exactProject(cwd);
                    add({ scope: "cwd", cwd });
                }
                catch {
                    skipped.push({ cwd, availability: "unverifiable" });
                }
            }
        }
        else {
            exactProject(this.cwd);
            const path = cwdScopePaths(this.cwd, this.root).directory;
            if (directory(path)) {
                const entries = opendirSync(path);
                try {
                    for (let visited = 0;; visited++) {
                        signal.throwIfAborted();
                        const entry = entries.readSync();
                        if (!entry)
                            break;
                        if (visited === MAX_ENTRIES || this.#sources.size === MAX_SOURCES) {
                            truncated = true;
                            break;
                        }
                        if (!entry.isDirectory() && !entry.isSymbolicLink())
                            continue;
                        try {
                            const key = sessionScopeKey(entry.name);
                            if (!entry.isDirectory() || !directory(join(path, key)))
                                throw new Error("Unsafe Session store directory");
                            const header = readNativeSessionHeader(join(this.sessionDir, `${key}.jsonl`), { exactCwd: true });
                            if (header.cwd !== this.cwd || resolveSessionAddress(undefined, header.id, header.timestamp).key !== key)
                                throw new Error("Unverifiable native Session identity");
                            if (header.id === this.currentSession)
                                continue;
                            add({ scope: "session", cwd: this.cwd, header });
                        }
                        catch {
                            skipped.push({ availability: "unverifiable" });
                        }
                    }
                }
                finally {
                    entries.closeSync();
                }
            }
        }
        return this.#catalog = { sources: [...this.#sources.values()].map(({ header, ...source }) => ({ ...source, ...(header ? { session: header.id } : {}) })), skipped, truncated };
    }
    async read(input, check, signal) {
        check();
        signal.throwIfAborted();
        if (!isObject(input) || !Object.hasOwn(input, "action"))
            throw new Error("Invalid consolidation inspection request");
        const allowed = input.action === "sources" ? ["action"] : ["action", "path", "projection", "offset", ...(input.action === "source" ? ["source"] : [])];
        if (Object.keys(input).some(key => !allowed.includes(key)))
            throw new Error("Invalid consolidation inspection fields");
        const args = input;
        if (args.action === "sources")
            return this.catalog(signal);
        if (args.action !== "source" && args.action !== "destination"
            || args.action === "source" && (typeof args.source !== "string" || typeof args.path !== "string")
            || args.path !== undefined && typeof args.path !== "string"
            || args.projection !== undefined && args.projection !== "keys" && args.projection !== "value")
            throw new Error("Invalid consolidation inspection request");
        const path = args.path ?? "", offset = args.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0)
            throw new Error("Invalid consolidation structure offset");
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
        const source = this.#sources.get(args.source);
        if (!source)
            throw new Error("Consolidation source is not in this operation's catalog");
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
        const prompt = `${consolidationPrompt(input.request)}\n\nConsolidation request: ${randomUUID()}`;
        const text = input.hasSkill ? `/skill:state-flow ${prompt}` : prompt;
        this.#pending = { prompt, input: text, receipt: input.receipt, current: input.current, operation: input.operation };
        return text;
    }
    clearPending() {
        this.#pending = undefined;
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
        return { admitted: pending !== undefined, marked: this.isMarked(prompt), declare: Boolean(this.#active || pending) };
    }
    deliver(text, signal) {
        if (!this.isMarked(text))
            return "none";
        const pending = this.#matchPending(text);
        if (!pending?.preflight || this.#active)
            return "rejected";
        this.#pending = undefined;
        this.#active = { receipt: pending.receipt, current: pending.current, operation: pending.operation, signal };
        return "admitted";
    }
    current(signal) {
        const active = this.#active;
        if (!active || active.signal !== signal)
            return undefined;
        active.receipt.revalidate();
        if (!active.current() || active.signal.aborted)
            throw new Error("State Flow consolidation operation is no longer current");
        return active.operation;
    }
    isActiveFor(signal) {
        return this.#active !== undefined && signal !== undefined && this.#active.signal === signal;
    }
    end(signal) {
        if (!signal || this.#active?.signal !== signal)
            return false;
        this.#active = undefined;
        return true;
    }
    syncDeclaration(enabled, apply) {
        if (this.#declared === enabled)
            return;
        this.#declared = enabled;
        apply(enabled);
    }
}
