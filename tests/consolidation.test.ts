import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "../lib/json.ts";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryConsolidation, parseConsolidationCommand, parseConsolidationInput } from "../lib/consolidation.ts";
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
