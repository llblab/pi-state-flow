import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "../lib/json.ts";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ConsolidationAdmission, MemoryConsolidation, parseConsolidationCommand, parseConsolidationInput } from "../lib/consolidation.ts";
import { captureTemporalFileBases, cwdScopePaths, resolveSessionAddress, sessionRuntimePaths, temporalScopePaths } from "../lib/durable.ts";
import { withStorageTransaction } from "../lib/storage.ts";
import { realPiFixture, nativeSessionKey } from "./pi-harness.ts";
import { writeCwdState } from "./storage-fixture.ts";

const check = () => {};
const signal = new AbortController().signal;

type CatalogPage = {
	sources: Array<{ source: string; scope: "cwd" | "session"; cwd: string; session?: string }>;
	skipped: Array<{ availability: "unverifiable"; cwd?: string }>;
	excluded?: { currentSession: number };
	truncated: boolean;
	partial: boolean;
	nextCursor?: string;
};

function catalogFixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "state-flow-consolidation-catalog-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const sessionDir = join(root, "sessions");
	const storeRoot = join(root, "store");
	const storeDir = cwdScopePaths(cwd, storeRoot).directory;
	for (const path of [cwd, sessionDir, storeDir]) mkdirSync(path, { recursive: true });
	const timestampFor = (index: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 1000).toISOString();
	const addSession = (id: string, index = 0) => {
		const timestamp = timestampFor(index);
		const key = resolveSessionAddress(undefined, id, timestamp).key;
		mkdirSync(join(storeDir, key));
		writeFileSync(join(sessionDir, `${key}.jsonl`), `${JSON.stringify({ type: "session", id, cwd, timestamp })}\n`);
		return { id, key };
	};
	const addSkipped = (count: number) => {
		for (let i = 0; i < count; i++) mkdirSync(join(storeDir, `skipped-${String(i).padStart(4, "0")}`));
	};
	return {
		root, cwd, sessionDir, storeRoot, storeDir, addSession, addSkipped,
		operation: (currentSession = "current-session") => new MemoryConsolidation({ destination: "cwd" }, cwd, sessionDir, currentSession, storeRoot),
	};
}

async function collectCatalog(operation: MemoryConsolidation, pageLimit = 32): Promise<CatalogPage[]> {
	const pages: CatalogPage[] = [];
	let cursor: string | undefined;
	for (let i = 0; i < pageLimit; i++) {
		const page = await operation.read({ action: "sources", ...(cursor === undefined ? {} : { cursor }) }, check, signal) as CatalogPage;
		pages.push(page);
		cursor = page.nextCursor;
		if (cursor === undefined) return pages;
	}
	throw new Error("Consolidation catalog did not terminate within the expected page bound");
}

test("consolidation names explicit exact destinations; quotes, traversal and duplicate projects grant nothing", () => {
	assert.deepEqual(parseConsolidationCommand(""), { destination: "cwd" });
	assert.deepEqual(parseConsolidationInput("/skill:state-flow Consolidate the memory of this project."), { destination: "cwd" });
	assert.equal(parseConsolidationInput('Explain "Consolidate the memory of this project."'), undefined);
	assert.equal(parseConsolidationInput("Suggest consolidating this project"), undefined);
	assert.deepEqual(parseConsolidationInput('Consolidate the knowledge accumulated across these projects into Global: ["/p/a", "/p/b"]'), { destination: "global", projects: ["/p/a", "/p/b"] });
	for (const args of ['session', 'global', 'global ["relative"]', 'global ["/a/../b"]', 'global ["/a", "/a"]']) assert.throws(() => parseConsolidationCommand(args));
	assert.throws(() => parseConsolidationCommand("global"), /Use \/state-consolidate cwd or \/state-consolidate global/);
});

test("bounded consolidation materializes exact inactive Session tails, excludes foreign or unproved sources, and preserves bytes", async t => {
	const f = await realPiFixture(t, { initializeRepository: false });
	const patch = async (session: Awaited<ReturnType<typeof f.createSession>>, params: JsonObject) => {
		f.faux.setResponses([fauxAssistantMessage(fauxToolCall("state_flow_patch", params), { stopReason: "toolUse" }), fauxAssistantMessage("seeded")]);
		await session.prompt("seed independent memory");
	};
	const sources = [await f.createSession("new"), await f.createSession("new")];
	for (const [i, source] of sources.entries()) {
		await source.prompt("/state memory session");
		await patch(source, { strategy: { evidence: `old${i}` }, lazy: { private: "details" } });
		await patch(source, { strategy: { evidence: `current${i}` } });
		await source.prompt("/state off");
	}
	const fake = temporalScopePaths(f.cwd, "foreign", "session", f.repositoryRoot, "orphan");
	mkdirSync(fake.directory, { recursive: true });
	writeFileSync(join(f.sessionDir, "orphan.jsonl"), JSON.stringify({ type: "session", id: "foreign", cwd: `${f.cwd}-foreign`, timestamp: new Date().toISOString() }));
	symlinkSync(sources[0]!.sessionManager.getSessionFile()!, join(f.sessionDir, "symlink.jsonl"));
	mkdirSync(temporalScopePaths(f.cwd, "symlink", "session", f.repositoryRoot).directory);
	const files = sources.flatMap(source => captureTemporalFileBases(f.cwd, source.sessionId, f.repositoryRoot, nativeSessionKey(source)).filter(f => f.path.includes(nativeSessionKey(source))));
	const operation = new MemoryConsolidation({ destination: "cwd" }, f.cwd, f.sessionDir, "unrelated", f.repositoryRoot);
	const catalog = await operation.read({ action: "sources" }, check, signal) as { sources: { source: string; session: string }[]; skipped: unknown[] };
	assert.equal(catalog.sources.length, 2);
	assert.equal(catalog.skipped.length, 2);
	for (const entry of catalog.sources) {
		const i = sources.findIndex(s => s.sessionId === entry.session);
		const receipt = await operation.read({ action: "source", source: entry.source, path: "strategy.evidence", projection: "value" }, check, signal);
		assert.match(JSON.stringify(receipt), new RegExp(`current${i}`));
		assert.doesNotMatch(JSON.stringify(receipt), /old|details|seeded/);
		await assert.rejects(operation.read({ action: "source", source: entry.source, path: "response", projection: "value" }, check, signal), /current and relative/);
	}
	const [entry] = catalog.sources;
	await assert.rejects(operation.read({ action: "source", source: "../../alien", path: "strategy" }, check, signal), /not in/);
	const handle = entry!.source;
	const index = Math.floor(handle.length / 2);
	const tampered = `${handle.slice(0, index)}${handle[index] === "A" ? "B" : "A"}${handle.slice(index + 1)}`;
	await assert.rejects(operation.read({ action: "source", source: tampered, path: "strategy" }, check, signal), /not in/);
	const foreign = new MemoryConsolidation({ destination: "cwd" }, f.cwd, f.sessionDir, "unrelated", f.repositoryRoot);
	await assert.rejects(foreign.read({ action: "source", source: handle, path: "strategy" }, check, signal), /not in/);
	const controller = new AbortController();
	let entered!: () => void, release!: () => void;
	const ready = new Promise<void>(resolve => { entered = resolve; });
	const hold = new Promise<void>(resolve => { release = resolve; });
	const lock = withStorageTransaction(f.repositoryRoot, async () => { entered(); await hold; });
	await ready;
	try {
		const blocked = operation.read({ action: "source", source: entry!.source, path: "strategy" }, check, controller.signal);
		controller.abort();
		await assert.rejects(blocked, /abort/i);
	} finally { release(); await lock; }
	for (const file of files) assert.deepEqual(readFileSync(file.path), Buffer.from(file.bytes!));
	const changing = sources.find(source => source.sessionId === entry!.session)!;
	const before = await operation.read({ action: "source", source: entry!.source, path: "strategy.evidence", projection: "value" }, check, signal);
	await changing.prompt("/state memory session");
	await patch(changing, { strategy: { evidence: "new peer evidence" } });
	const after = await operation.read({ action: "source", source: entry!.source, path: "strategy.evidence", projection: "value" }, check, signal);
	assert.notDeepEqual(before, after);
	assert.match(JSON.stringify(after), /new peer evidence/);
	const broken = sources[0]!;
	const runtime = sessionRuntimePaths(f.cwd, broken.sessionId, f.repositoryRoot, nativeSessionKey(broken)).runtime;
	const unsupported = '{"version":9001}\n';
	writeFileSync(runtime, unsupported);
	const brokenRef = catalog.sources.find(source => source.session === broken.sessionId)!.source;
	assert.deepEqual(await operation.read({ action: "source", source: brokenRef, path: "strategy" }, check, signal), { source: brokenRef, availability: "unsupported" });
	assert.equal(readFileSync(runtime, "utf8"), unsupported);
	const other = sources[1]!;
	const checkpoint = temporalScopePaths(f.cwd, other.sessionId, "session", f.repositoryRoot, nativeSessionKey(other)).checkpoint;
	const malformed = '{"invalid":';
	writeFileSync(checkpoint, malformed);
	const otherRef = catalog.sources.find(source => source.session === other.sessionId)!.source;
	assert.deepEqual(await operation.read({ action: "source", source: otherRef, path: "strategy" }, check, signal), { source: otherRef, availability: "malformed" });
	assert.equal(readFileSync(checkpoint, "utf8"), malformed);
});

test("ConsolidationAdmission enforces one-use arm -> preflight -> deliver -> end lifecycle and declaration deduplication", () => {
	const admission = new ConsolidationAdmission();
	const op1 = new MemoryConsolidation({ destination: "cwd" }, "/p", "/s", "s1", "/r");
	const op2 = new MemoryConsolidation({ destination: "cwd" }, "/p", "/s", "s1", "/r");
	let valid = true, same = true;
	const receipt = { revalidate() { if (!valid) throw new Error("stale policy"); } };
	const declared: boolean[] = [];
	const sync = (next: boolean) => admission.syncDeclaration(next, v => declared.push(v));

	const input = admission.arm({ request: { destination: "cwd" }, hasSkill: true, receipt, current: () => same, operation: op1 });
	assert.ok(input.startsWith("/skill:state-flow "));
	assert.equal(admission.isMarked(input), true);
	assert.equal(admission.deliver("plain message", signal), "none");
	// Delivery without prior preflight is rejected even for the exact armed input.
	assert.equal(admission.deliver(input, signal), "rejected");
	const expanded = `<skill name="state-flow" location="/x/SKILL.md">\nBody\n</skill>\n\n${input.slice("/skill:state-flow ".length)}`;
	assert.deepEqual(admission.preflight(expanded), { admitted: true, marked: true, declare: true });
	sync(true);
	sync(true);
	assert.deepEqual(declared, [true]);

	const run1 = new AbortController();
	const run2 = new AbortController();
	assert.equal(admission.deliver(expanded, run1.signal), "admitted");
	assert.equal(admission.hasActive, true);
	assert.equal(admission.isActiveFor(run1.signal), true);
	assert.equal(admission.isActiveFor(run2.signal), false);
	assert.equal(admission.current(run1.signal), op1);
	assert.equal(admission.current(run2.signal), undefined);
	// Pending was consumed; re-delivery or overlapping armed request rejects while active remains intact.
	assert.equal(admission.deliver(expanded, run2.signal), "rejected");
	const second = admission.arm({ request: { destination: "cwd" }, hasSkill: false, receipt, current: () => same, operation: op2 });
	assert.deepEqual(admission.preflight(second), { admitted: true, marked: true, declare: true });
	assert.equal(admission.deliver(second, run2.signal), "rejected");
	assert.equal(admission.current(run1.signal), op1);

	// Stale policy or aborted signal revokes current operation.
	valid = false;
	assert.throws(() => admission.current(run1.signal), /stale policy/);
	valid = true;
	same = false;
	assert.throws(() => admission.current(run1.signal), /no longer current/);
	same = true;
	run1.abort();
	assert.throws(() => admission.current(run1.signal), /no longer current/);

	// Ending only clears matching active signal.
	assert.equal(admission.end(run2.signal), false);
	assert.equal(admission.hasActive, true);
	assert.equal(admission.end(run1.signal), true);
	assert.equal(admission.hasActive, false);
	sync(false);
	sync(false);
	assert.deepEqual(declared, [true, false]);
});

test("ConsolidationAdmission disposes operation streams on cancellation, supersession and shutdown", async t => {
	const f = catalogFixture(t);
	f.addSkipped(520);
	const admission = new ConsolidationAdmission();
	let valid = true, same = true;
	const receipt = { revalidate() { if (!valid) throw new Error("stale policy"); } };
	const arm = (operation: MemoryConsolidation) => admission.arm({ request: { destination: "cwd" }, hasSkill: false, receipt, current: () => same, operation });
	const open = async (operation: MemoryConsolidation) => {
		const page = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
		assert.equal(typeof page.nextCursor, "string");
		return page.nextCursor!;
	};
	const stale = (operation: MemoryConsolidation, cursor: string) =>
		assert.rejects(operation.read({ action: "sources", cursor }, check, signal), /stale or foreign/);

	const cancelled = f.operation();
	arm(cancelled);
	const cancelledCursor = await open(cancelled);
	admission.clearPending();
	await stale(cancelled, cancelledCursor);
	admission.clearPending();

	const replaced = f.operation();
	arm(replaced);
	const replacedCursor = await open(replaced);
	const replacement = f.operation();
	arm(replacement);
	await stale(replaced, replacedCursor);
	admission.clearPending();

	const stalePending = f.operation();
	const staleInput = arm(stalePending);
	const staleCursor = await open(stalePending);
	valid = false;
	assert.deepEqual(admission.preflight(staleInput), { admitted: false, marked: true, declare: false });
	valid = true;
	await stale(stalePending, staleCursor);

	const active = f.operation();
	const activeInput = arm(active);
	assert.equal(admission.preflight(activeInput).admitted, true);
	const run1 = new AbortController(), run2 = new AbortController();
	assert.equal(admission.deliver(activeInput, run1.signal), "admitted");
	const rejected = f.operation();
	const rejectedInput = arm(rejected);
	assert.equal(admission.preflight(rejectedInput).admitted, true);
	const rejectedCursor = await open(rejected);
	assert.equal(admission.deliver(rejectedInput, run2.signal), "rejected");
	await stale(rejected, rejectedCursor);
	assert.equal(admission.current(run1.signal), active);
	const activeCursor = await open(active);
	valid = false;
	assert.throws(() => admission.current(run1.signal), /stale policy/);
	await stale(active, activeCursor);
	valid = true;
	assert.equal(admission.end(run1.signal), true);

	const shutdown = new ConsolidationAdmission();
	const activeShutdown = f.operation();
	const shutdownInput = shutdown.arm({ request: { destination: "cwd" }, hasSkill: false, receipt, current: () => same, operation: activeShutdown });
	assert.equal(shutdown.preflight(shutdownInput).admitted, true);
	const run3 = new AbortController();
	assert.equal(shutdown.deliver(shutdownInput, run3.signal), "admitted");
	const shutdownActiveCursor = await open(activeShutdown);
	const pendingShutdown = f.operation();
	shutdown.arm({ request: { destination: "cwd" }, hasSkill: false, receipt, current: () => same, operation: pendingShutdown });
	const shutdownPendingCursor = await open(pendingShutdown);
	shutdown.dispose();
	await stale(activeShutdown, shutdownActiveCursor);
	await stale(pendingShutdown, shutdownPendingCursor);
	assert.equal(shutdown.hasActive, false);
	assert.equal(shutdown.end(run3.signal), false);
});

test("consolidation string value pages reconstruct exact escaping text within bound and reject invalid offsets", async t => {
	const f = catalogFixture(t);
	const small = "small";
	const large = `${"a\"\\\n\t\u0001🧭λ😀".repeat(2000)}`;
	writeCwdState(f.cwd, { strategy: { large, small, list: [1, 2], nested: { text: large } } }, f.storeRoot);
	const operation = new MemoryConsolidation({ destination: "global", projects: [f.cwd] }, f.cwd, f.sessionDir, "current-session", f.storeRoot);
	const catalog = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(catalog.sources.length, 1);
	const source = catalog.sources[0]!.source;
	const read = (args: Record<string, unknown>) => operation.read({ action: "source", source, ...args }, check, signal) as Promise<{ availability: string; boundary: string; revision: number; result: any }>;
	assert.deepEqual(await read({ path: "strategy.small", projection: "value" }), { source, availability: "available", boundary: "fixture-cwd", revision: 0, result: { value: small } });
	assert.deepEqual((await read({ path: "strategy.large", projection: "keys" })).result, { type: "string", length: large.length });
	const objectKeys = await read({ path: "strategy", projection: "keys" });
	assert.deepEqual(objectKeys.result.keys.find((entry: { key: string }) => entry.key === "large"), { key: "large", type: "string", length: large.length });
	assert.deepEqual((await read({ path: "strategy.list", projection: "keys" })).result, { type: "array", length: 2 });
	let offset = 0, reconstructed = "", pages = 0;
	for (;;) {
		const page = await read({ path: "strategy.large", projection: "value", ...(offset === 0 ? {} : { offset }) });
		assert.equal(page.availability, "available");
		const chunk: string = page.result.value;
		assert.ok(chunk.length > 0);
		assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 16_384, "page serialized value exceeds bound");
		const end = offset + chunk.length;
		if (end < large.length) {
			const before = large.charCodeAt(end - 1), after = large.charCodeAt(end);
			assert.equal(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff, false, "page splits a surrogate pair");
			assert.equal(page.result.nextOffset, end);
		} else assert.equal(Object.hasOwn(page.result, "nextOffset"), false);
		reconstructed += chunk;
		pages++;
		if (page.result.nextOffset === undefined) break;
		assert.ok(page.result.nextOffset > offset);
		offset = page.result.nextOffset;
	}
	assert.ok(pages > 1);
	assert.equal(reconstructed, large);
	const emojiIndex = large.indexOf("😀");
	assert.ok(emojiIndex >= 0);
	await assert.rejects(read({ path: "strategy.large", projection: "value", offset: -1 }), /Invalid consolidation offset/);
	await assert.rejects(read({ path: "strategy.large", projection: "value", offset: 1.5 }), /Invalid consolidation offset/);
	await assert.rejects(read({ path: "strategy.large", projection: "value", offset: large.length + 1 }), /Invalid consolidation string offset/);
	await assert.rejects(read({ path: "strategy.large", projection: "value", offset: emojiIndex + 1 }), /Invalid consolidation string offset/);
	await assert.rejects(read({ path: "strategy", projection: "value", offset: 1 }), /Consolidation offsets are only for structure pages and string value pages/);
	await assert.rejects(read({ path: "strategy", projection: "value" }), /Consolidation value is too large to return; use keys and read a smaller branch/);
	await assert.rejects(read({ path: "strategy.nested", projection: "value" }), /Consolidation value is too large to return; use keys and read a smaller branch/);
	operation.dispose();
});

test("consolidation string pages distinguish concurrent source revisions between offsets", async t => {
	const f = await realPiFixture(t, { initializeRepository: false });
	const source = await f.createSession("new");
	const patch = async (text: string) => {
		f.faux.setResponses([fauxAssistantMessage(fauxToolCall("state_flow_patch", { strategy: { huge: text } }), { stopReason: "toolUse" }), fauxAssistantMessage("seeded")]);
		await source.prompt("Seed oversized evidence");
	};
	await source.prompt("/state memory session");
	const firstText = "x".repeat(40_000);
	await patch(firstText);
	await source.prompt("/state off");
	const operation = new MemoryConsolidation({ destination: "cwd" }, f.cwd, f.sessionDir, "unrelated", f.repositoryRoot);
	const catalog = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	const handle = catalog.sources.find(entry => entry.session === source.sessionId)!.source;
	const read = (offset = 0) => operation.read({ action: "source", source: handle, path: "strategy.huge", projection: "value", ...(offset === 0 ? {} : { offset }) }, check, signal) as Promise<{ availability: string; boundary: string; revision: number; result: any }>;
	const first = await read();
	assert.equal(first.availability, "available");
	assert.ok(first.result.nextOffset > 0);
	await source.prompt("/state memory session");
	const updatedText = `${"x".repeat(32_768)}${"y".repeat(7_232)}`;
	await patch(updatedText);
	const after = await read(first.result.nextOffset);
	assert.equal(after.availability, "available");
	assert.notEqual(after.revision, first.revision, "source revision must distinguish concurrent change");
	assert.notEqual(after.boundary, first.boundary, "source boundary must distinguish concurrent change");
	assert.deepEqual((await operation.read({ action: "source", source: handle, path: "strategy.huge", projection: "keys" }, check, signal) as { result: unknown }).result, { type: "string", length: updatedText.length });
	operation.dispose();
});

test("consolidation source catalog streams past both bounded caps without dropping or duplicating stable entries", async t => {
	const f = catalogFixture(t);
	f.addSession("current-session", 0);
	for (let i = 0; i < 150; i++) f.addSession(`source-${String(i).padStart(3, "0")}`, i + 1);
	f.addSkipped(520);
	const operation = f.operation();
	const pages = await collectCatalog(operation);
	const sources = pages.flatMap(page => page.sources);
	const skipped = pages.flatMap(page => page.skipped);
	const expectedSessions = Array.from({ length: 150 }, (_, i) => `source-${String(i).padStart(3, "0")}`).sort();
	assert.ok(pages.length >= 2);
	assert.ok(pages.slice(0, -1).every(page => page.truncated && typeof page.nextCursor === "string"));
	assert.equal(pages.at(-1)!.truncated, false);
	assert.equal(pages.at(-1)!.nextCursor, undefined);
	assert.ok(pages.every(page => page.partial === false));
	assert.deepEqual(sources.map(entry => entry.session).sort(), expectedSessions);
	assert.equal(new Set(sources.map(entry => entry.source)).size, 150);
	assert.equal(skipped.length, 520);
	assert.ok(skipped.every(entry => entry.availability === "unverifiable"));
	assert.equal(pages.reduce((total, page) => total + (page.excluded?.currentSession ?? 0), 0), 1);
	assert.equal(sources.some(entry => entry.session === "current-session"), false);
	operation.dispose();
});

test("consolidation source catalog excludes the current session, caps admitted sources, and keeps early handles usable after EOF", async t => {
	const f = catalogFixture(t);
	f.addSession("current-session", 0);
	for (let i = 0; i < 130; i++) f.addSession(`source-${String(i).padStart(3, "0")}`, i + 1);
	const operation = f.operation();
	const first = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(first.sources.length, 128);
	assert.equal(first.truncated, true);
	assert.equal(first.partial, false);
	assert.equal(typeof first.nextCursor, "string");
	const early = first.sources[0]!;
	const second = await operation.read({ action: "sources", cursor: first.nextCursor }, check, signal) as CatalogPage;
	assert.equal(second.sources.length, 2);
	assert.equal(second.truncated, false);
	assert.equal(second.partial, false);
	assert.equal(second.nextCursor, undefined);
	const admitted = [...first.sources, ...second.sources];
	const expectedSessions = Array.from({ length: 130 }, (_, i) => `source-${String(i).padStart(3, "0")}`).sort();
	assert.deepEqual(admitted.map(entry => entry.session).sort(), expectedSessions);
	assert.equal(new Set(admitted.map(entry => entry.source)).size, 130);
	assert.equal(admitted.some(entry => entry.session === "current-session"), false);
	assert.equal([first, second].reduce((total, page) => total + (page.excluded?.currentSession ?? 0), 0), 1);
	const afterEof = await operation.read({ action: "source", source: early.source, path: "strategy", projection: "keys" }, check, signal);
	assert.deepEqual(afterEof, { source: early.source, availability: "absent" });
	operation.dispose();
});

test("consolidation source catalog continues skipped-only pages beyond the entry cap", async t => {
	const f = catalogFixture(t);
	f.addSkipped(520);
	const operation = f.operation();
	const first = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.deepEqual(first.sources, []);
	assert.equal(first.skipped.length, 512);
	assert.ok(first.skipped.every(entry => entry.availability === "unverifiable"));
	assert.equal(first.truncated, true);
	assert.equal(first.partial, false);
	assert.equal(first.excluded, undefined);
	assert.equal(typeof first.nextCursor, "string");
	const second = await operation.read({ action: "sources", cursor: first.nextCursor }, check, signal) as CatalogPage;
	assert.deepEqual(second.sources, []);
	assert.equal(second.skipped.length, 8);
	assert.ok(second.skipped.every(entry => entry.availability === "unverifiable"));
	assert.equal(second.truncated, false);
	assert.equal(second.partial, false);
	assert.equal(second.nextCursor, undefined);
	assert.equal(second.excluded, undefined);
	operation.dispose();
});

test("consolidation source catalog rejects foreign, stale and invalid cursors; retry is terminal-only", async t => {
	const f = catalogFixture(t);
	f.addSkipped(1030);
	const operation = f.operation();
	const first = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(first.skipped.length, 512);
	const firstCursor = first.nextCursor!;
	const foreign = f.operation();
	const foreignFirst = await foreign.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.notEqual(foreignFirst.nextCursor, firstCursor);
	await assert.rejects(foreign.read({ action: "sources", cursor: firstCursor }, check, signal), /stale or foreign/);
	await assert.rejects(operation.read({ action: "sources", cursor: "unknown-cursor" }, check, signal), /stale or foreign/);
	const second = await operation.read({ action: "sources", cursor: firstCursor }, check, signal) as CatalogPage;
	assert.equal(second.skipped.length, 512);
	assert.equal(typeof second.nextCursor, "string");
	assert.notEqual(second.nextCursor, firstCursor);
	// Intermediate pages have no replayable cursor; only a terminal page currently retries once.
	await assert.rejects(operation.read({ action: "sources", cursor: firstCursor }, check, signal), /stale or foreign/);
	const third = await operation.read({ action: "sources", cursor: second.nextCursor }, check, signal) as CatalogPage;
	assert.equal(third.skipped.length, 6);
	assert.equal(third.truncated, false);
	assert.equal(third.nextCursor, undefined);
	const terminalRetry = await operation.read({ action: "sources", cursor: second.nextCursor }, check, signal) as CatalogPage;
	assert.deepEqual(terminalRetry, third);
	await assert.rejects(operation.read({ action: "sources", cursor: second.nextCursor }, check, signal), /stale or foreign/);
	const restarted = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(restarted.skipped.length, 512);
	assert.equal(typeof restarted.nextCursor, "string");
	await assert.rejects(operation.read({ action: "sources", cursor: second.nextCursor }, check, signal), /stale or foreign/);
	const global = new MemoryConsolidation({ destination: "global", projects: [f.cwd] }, f.cwd, f.sessionDir, "current-session", f.storeRoot);
	await assert.rejects(global.read({ action: "sources", cursor: firstCursor }, check, signal), /stale or foreign/);
	await assert.rejects(operation.read({ action: "sources", cursor: "" }, check, signal), /Invalid consolidation source cursor/);
	await assert.rejects(operation.read({ action: "sources", cursor: 42 }, check, signal), /Invalid consolidation source cursor/);
	foreign.dispose();
	global.dispose();
	operation.dispose();
});

test("consolidation source catalog stops with partial evidence when the store directory is replaced", async t => {
	const f = catalogFixture(t);
	f.addSkipped(520);
	const operation = f.operation();
	const first = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(first.truncated, true);
	const cursor = first.nextCursor!;
	renameSync(f.storeDir, `${f.storeDir}-moved`);
	mkdirSync(f.storeDir);
	const replaced = await operation.read({ action: "sources", cursor }, check, signal) as CatalogPage;
	assert.deepEqual(replaced, { sources: [], skipped: [], truncated: false, partial: true });
	assert.equal("nextCursor" in replaced, false);
	const fresh = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.deepEqual(fresh, { sources: [], skipped: [], truncated: false, partial: false });
	operation.dispose();
});

test("consolidation source catalog marks same-directory mutation as partial without stopping continuation", async t => {
	const f = catalogFixture(t);
	f.addSkipped(520);
	const operation = f.operation();
	const first = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(first.truncated, true);
	const cursor = first.nextCursor!;
	writeFileSync(join(f.storeDir, "late-entry"), "x");
	const second = await operation.read({ action: "sources", cursor }, check, signal) as CatalogPage;
	assert.deepEqual(second.sources, []);
	assert.equal(second.skipped.length, 8);
	assert.equal(second.truncated, false);
	assert.equal(second.partial, true);
	assert.equal(second.nextCursor, undefined);
	assert.equal("nextCursor" in second, false);
	operation.dispose();
});

test("consolidation source catalog abort and dispose release streams idempotently", async t => {
	const f = catalogFixture(t);
	f.addSkipped(520);
	const operation = f.operation();
	const preAborted = new AbortController();
	preAborted.abort();
	await assert.rejects(operation.read({ action: "sources" }, check, preAborted.signal), /abort/i);
	const first = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(first.skipped.length, 512);
	const midAborted = new AbortController();
	midAborted.abort();
	await assert.rejects(operation.read({ action: "sources", cursor: first.nextCursor }, check, midAborted.signal), /abort/i);
	await assert.rejects(operation.read({ action: "sources", cursor: first.nextCursor }, check, signal), /stale or foreign/);
	const secondStream = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(secondStream.skipped.length, 512);
	assert.equal(typeof secondStream.nextCursor, "string");
	operation.dispose();
	operation.dispose();
	await assert.rejects(operation.read({ action: "sources", cursor: secondStream.nextCursor }, check, signal), /stale or foreign/);
	const restarted = await operation.read({ action: "sources" }, check, signal) as CatalogPage;
	assert.equal(restarted.skipped.length, 512);
	assert.equal(typeof restarted.nextCursor, "string");
	operation.dispose();
});
