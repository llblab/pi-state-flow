import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "../lib/json.ts";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ConsolidationAdmission, MemoryConsolidation, parseConsolidationCommand, parseConsolidationInput } from "../lib/consolidation.ts";
import { captureTemporalFileBases, sessionRuntimePaths, temporalScopePaths } from "../lib/durable.ts";
import { withStorageTransaction } from "../lib/storage.ts";
import { realPiFixture, nativeSessionKey } from "./pi-harness.ts";

const check = () => {};
const signal = new AbortController().signal;

test("consolidation names explicit exact destinations; quotes, traversal and duplicate projects grant nothing", () => {
	assert.deepEqual(parseConsolidationCommand(""), { destination: "cwd" });
	assert.deepEqual(parseConsolidationInput("/skill:state-flow Consolidate the memory of this project."), { destination: "cwd" });
	assert.equal(parseConsolidationInput('Explain "Consolidate the memory of this project."'), undefined);
	assert.equal(parseConsolidationInput("Suggest consolidating this project"), undefined);
	assert.deepEqual(parseConsolidationInput('Consolidate the knowledge accumulated across these projects into Global: ["/p/a", "/p/b"]'), { destination: "global", projects: ["/p/a", "/p/b"] });
	for (const args of ['session', 'global', 'global ["relative"]', 'global ["/a/../b"]', 'global ["/a", "/a"]']) assert.throws(() => parseConsolidationCommand(args));
});

test("bounded consolidation materializes exact inactive Session tails, excludes foreign or unproved sources, and preserves bytes", async t => {
	const f = await realPiFixture(t, { initializeRepository: false });
	const patch = async (session: Awaited<ReturnType<typeof f.createSession>>, params: JsonObject) => {
		f.faux.setResponses([fauxAssistantMessage(fauxToolCall("state_flow_patch", params), { stopReason: "toolUse" }), fauxAssistantMessage("seeded")]);
		await session.prompt("seed independent memory");
	};
	const sources = [await f.createSession("new"), await f.createSession("new")];
	for (const [i, source] of sources.entries()) {
		await source.prompt("/state-flow-passive session");
		await patch(source, { strategy: { evidence: `old${i}` }, lazy: { private: "details" } });
		await patch(source, { strategy: { evidence: `current${i}` } });
		await source.prompt("/state-flow-off");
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
	await changing.prompt("/state-flow-passive session");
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
