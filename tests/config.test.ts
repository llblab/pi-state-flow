import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { modeName } from "../lib/snapshot.ts";
import { loadStateFlowConfig } from "../lib/config.ts";
import { captureTemporalFileBases } from "../lib/durable.ts";
import stateFlowExtension from "../lib/extension.ts";
import { DEFAULT_SCOPE_SELECTION } from "../lib/selection.ts";
import { commitTerminal, harness } from "./harness.ts";
import { nativePolicyMarker } from "./temporal-fixture.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "state-flow-config-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const repositoryRoot = join(agentDir, "state-flow");
	mkdirSync(repositoryRoot, { recursive: true });
	const path = join(repositoryRoot, "config.json");
	return { root, agentDir, repositoryRoot, path, write: (value: unknown) => writeFileSync(path, JSON.stringify(value)) };
}

test("configuration is optional, read-only, and lives at the global repository root", (t) => {
	const f = fixture(t);
	assert.deepEqual(loadStateFlowConfig(f.agentDir), {
		directory: f.repositoryRoot, mode: "off", scopes: DEFAULT_SCOPE_SELECTION, inactiveMode: "off", logging: false, showSuccessfulPatches: true, historyLimit: 7,
	});
	assert.equal(existsSync(f.path), false);
	for (const [value, mode, inactiveMode] of [
		[{ mode: "flow" }, "active", "passive"], [{ mode: "turn" }, "active", "passive"], [{ mode: "memory" }, "passive", "passive"],
		[{ mode: "active" }, "active", "passive"], [{ mode: "passive" }, "passive", "passive"], [{ mode: "off" }, "off", "off"],
		[{ logging: true, showSuccessfulPatches: false }, "off", "off"], [{ historyLimit: 0 }, "off", "off"], [{ historyLimit: 12 }, "off", "off"],
	] as const) {
		f.write(value);
		const bytes = readFileSync(f.path);
		assert.deepEqual(loadStateFlowConfig(f.agentDir), {
			directory: f.repositoryRoot,
			mode,
			scopes: DEFAULT_SCOPE_SELECTION,
			inactiveMode,
			logging: "logging" in value,
			showSuccessfulPatches: !("showSuccessfulPatches" in value),
			historyLimit: "historyLimit" in value ? value.historyLimit : 7,
		});
		assert.deepEqual(readFileSync(f.path), bytes);
	}
});

test("configured scopes admit every nonempty set and permutation as immutable canonical data without rewriting bytes", (t) => {
	const f = fixture(t);
	const order = ["global", "cwd", "session"] as const;
	function permutations(values: readonly string[]): string[][] {
		return values.length === 0 ? [[]] : values.flatMap((scope, index) =>
			permutations(values.filter((_, position) => position !== index)).map((rest) => [scope, ...rest]));
	}
	for (let mask = 1; mask < 8; mask++) {
		const expected = order.filter((_, index) => mask & (1 << index));
		for (const input of permutations(expected)) {
			const bytes = ` { "scopes": ${JSON.stringify(input)}, "mode": "off", "logging": true, "showSuccessfulPatches": false, "historyLimit": 0 }\n`;
			writeFileSync(f.path, bytes);
			const config = loadStateFlowConfig(f.agentDir);
			assert.deepEqual(config, {
				directory: f.repositoryRoot, mode: "off", scopes: expected, inactiveMode: "off",
				logging: true, showSuccessfulPatches: false, historyLimit: 0,
			});
			assert.equal(Object.isFrozen(config.scopes), true);
			assert.throws(() => (config.scopes as string[]).push("global"), TypeError);
			assert.equal(readFileSync(f.path, "utf8"), bytes);
		}
	}
});

test("missing scopes use the frozen default and later read-time edits cannot mutate previously loaded values", (t) => {
	const f = fixture(t);
	for (const value of [undefined, {}, { mode: "off", logging: true }]) {
		if (value !== undefined) f.write(value);
		const config = loadStateFlowConfig(f.agentDir);
		assert.deepEqual(config.scopes, ["global", "cwd", "session"]);
		assert.equal(Object.isFrozen(config.scopes), true);
	}
	f.write({ scopes: ["session", "global"] });
	const first = loadStateFlowConfig(f.agentDir);
	const again = loadStateFlowConfig(f.agentDir);
	assert.notEqual(first.scopes, again.scopes, "each explicit value is separately captured");
	f.write({ scopes: ["cwd"] });
	const changedBytes = readFileSync(f.path);
	assert.deepEqual(loadStateFlowConfig(f.agentDir).scopes, ["cwd"]);
	assert.deepEqual(readFileSync(f.path), changedBytes);
	assert.deepEqual(first.scopes, ["global", "session"]);
	assert.deepEqual(again.scopes, first.scopes);
	f.write({});
	const missingBytes = readFileSync(f.path);
	assert.deepEqual(loadStateFlowConfig(f.agentDir).scopes, DEFAULT_SCOPE_SELECTION);
	assert.deepEqual(first.scopes, ["global", "session"]);
	assert.deepEqual(readFileSync(f.path), missingBytes);
	assert.deepEqual(DEFAULT_SCOPE_SELECTION, ["global", "cwd", "session"]);
});

test("malformed present scopes fail with fixed path diagnostics and leave exact config bytes unchanged", (t) => {
	const f = fixture(t);
	for (const scopes of [null, [], ["cwd", "cwd"], "cwd", {}, true, 1, ["CWD"], ["unknown-private-value"], [null], ["global", "session", "cwd", "cwd"]]) {
		f.write({ scopes, mode: "passive", autoStart: true, passiveTools: false, logging: true, historyLimit: 12 });
		const bytes = readFileSync(f.path);
		assert.throws(() => loadStateFlowConfig(f.agentDir), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error.message, `Invalid State Flow scopes configuration: ${f.path}`);
			assert.equal(error.cause, undefined);
			return true;
		});
		assert.deepEqual(readFileSync(f.path), bytes);
	}
	for (const invalid of [{ scopes: ["cwd"], unexpected: true }, { scopes: ["session"], logging: null }, { scopes: ["global"], mode: "Active" }, { scopes: ["cwd"], historyLimit: -1 }]) {
		f.write(invalid);
		const bytes = readFileSync(f.path);
		assert.throws(() => loadStateFlowConfig(f.agentDir), /State Flow/);
		assert.deepEqual(readFileSync(f.path), bytes);
	}
});

test("legacy autoStart/passive flags map read-only to the default mode; explicit mode is authoritative", (t) => {
	const f = fixture(t);
	for (const [value, mode, inactiveMode] of [
		[{}, "off", "off"],
		[{ autoStart: false }, "passive", "passive"],
		[{ autoStart: true }, "active", "passive"],
		[{ autoStart: true, passiveBootstrap: false, passiveTools: false }, "active", "off"],
		[{ passiveBootstrap: false, passiveTools: false }, "off", "off"],
		[{ passiveBootstrap: true, passiveTools: false }, "passive", "passive"],
		[{ passiveBootstrap: false, passiveTools: true }, "passive", "passive"],
		[{ passiveTools: false }, "passive", "passive"],
		[{ mode: "passive", autoStart: true }, "passive", "passive"],
		[{ mode: "active", passiveBootstrap: false, passiveTools: false }, "active", "passive"],
		[{ mode: "off", autoStart: true, passiveTools: true }, "off", "off"],
	] as const) {
		f.write({ ...value, scopes: ["session", "global"] });
		const bytes = readFileSync(f.path);
		const config = loadStateFlowConfig(f.agentDir);
		assert.deepEqual(config.scopes, ["global", "session"]);
		assert.deepEqual([config.mode, config.inactiveMode], [mode, inactiveMode], JSON.stringify(value));
		assert.deepEqual(readFileSync(f.path), bytes, "compatibility mapping never rewrites operator configuration");
	}
});

test("invalid configuration fails before extension registration or state writes, including broken links", (t) => {
	const f = fixture(t);
	const untouched = new Proxy({}, { get() { assert.fail("invalid configuration must fail before registration"); } });
	for (const value of [null, [], true, { directory: "../elsewhere" }, { autoStart: "true" }, { autoStart: null }, { passiveBootstrap: "true" }, { passiveTools: null }, { enabled: true },
		{ mode: "on" }, { mode: "Active" }, { mode: null }, { mode: true }, { passive: true },
		{ memoryOwner: "none" }, { memoryOwner: true }, { globalMemory: "false" }, { globalMemory: null },
		{ scopes: null }, { scopes: [] }, { scopes: ["cwd", "cwd"] }, { scopes: "cwd" },
		{ scopes: ["CWD"] }, { scopes: ["unknown"] }, { scopes: [1] },
		{ mode: "active", scopes: ["session", null], logging: true, historyLimit: 3 },
		{ remotePublication: "off" }, { remotePublication: "turn-end" }, { remotePublication: "async" }, { remotePublication: "transition" }, { remotePublication: true },
		{ logging: "true" }, { logging: 1 }, { logging: null },
		{ showSuccessfulPatches: "true" }, { showSuccessfulPatches: 1 }, { showSuccessfulPatches: null },
		{ historyLimit: -1 }, { historyLimit: 101 }, { historyLimit: 1.5 }, { historyLimit: "7" }]) {
		f.write(value);
		assert.throws(() => stateFlowExtension(untouched as any, { agentDir: f.agentDir }), /State Flow/);
		assert.equal(existsSync(join(f.repositoryRoot, "checkpoint.json")), false);
	}
	writeFileSync(f.path, "{broken");
	assert.throws(() => loadStateFlowConfig(f.agentDir), /Cannot read State Flow configuration/);
	rmSync(f.path);
	symlinkSync(join(f.root, "missing.json"), f.path);
	assert.throws(() => loadStateFlowConfig(f.agentDir), /Cannot read State Flow configuration/);
});

test("load-time default mode controls new sessions, not resumed branch mode", async (t) => {
	const f = fixture(t);
	f.write({ mode: "active" });
	const path = process.env.PATH;
	process.env.PATH = f.root;
	t.after(() => { process.env.PATH = path; });
	const options = { agentDir: f.agentDir, repositoryRoot: f.repositoryRoot, useConfiguredDirectory: true, mode: "configured" as const,
		initializeRepository: false, cwd: join(f.root, "project"), sessionId: "first" };
	const h = harness(options);
	await h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	assert.equal(h.repositoryRoot, f.repositoryRoot);
	assert.equal(h.activeTools.includes("state_flow_patch"), true);
	assert.equal(existsSync(join(h.repositoryRoot, "checkpoint.json")), true);
	await h.beginRun("Automatic");
	await commitTerminal(h, {}, { retained: true });
	await h.commands.get("state").handler("off", h.ctx);
	const stopped = structuredClone(h.entries);
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { mode: "active" });
	const resumed = harness(options);
	resumed.entries.push(...stopped);
	await resumed.handlers.get("session_start")!({ reason: "resume" }, resumed.ctx);
	assert.equal(resumed.activeTools.includes("state_flow_patch"), false);
	assert.throws(() => resumed.readState(), /temporal runtime is unavailable/);
	f.write({ mode: "off" });
	// An existing registration retains its settings until reload, even for another new session.
	h.entries.splice(0);
	h.ctx.sessionManager.getSessionId = () => "before-reload";
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	assert.equal(h.activeTools.includes("state_flow_patch"), true);
	const reloaded = harness({ ...options, sessionId: "after-reload" });
	await reloaded.handlers.get("session_start")!({ reason: "new" }, reloaded.ctx);
	assert.equal(reloaded.activeTools.includes("state_flow_patch"), false);
	assert.deepEqual(reloaded.entries.map(({ data }) => data), [nativePolicyMarker("after-reload", "off")]);
});

test("default selection changes only future sessions and preserves unrelated config and native policy", async t => {
	const f = fixture(t);
	const settings = { scopes: ["cwd"], logging: true, historyLimit: 3 };
	f.write(settings);
	const h = harness({ agentDir: f.agentDir, mode: "configured", useConfiguredDirectory: true, initializeRepository: false });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	const before = structuredClone(h.entries);
	const command = h.commands.get("state-default")!;
	await command.handler("", h.ctx);
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), settings);
	await assert.rejects(command.handler("flow cwd", h.ctx), /Usage/);
	await command.handler("memory", h.ctx);
	assert.deepEqual(h.entries, before);
	await h.commands.get("state-status")!.handler("", h.ctx);
	assert.match(h.notifications.at(-1)!, /mode: "off"\nnew_session_mode: memory/);
	assert.equal(h.resolveSnapshot().config.mode, "off");
	assert.equal(existsSync(join(f.repositoryRoot, "checkpoint.json")), false);
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { ...settings, mode: "memory" });
	h.entries.splice(0);
	h.ctx.sessionManager.getSessionId = () => "next-session";
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	assert.equal(h.resolveSnapshot().config.mode, "passive");
	await command.handler("off", h.ctx);
	assert.equal(h.resolveSnapshot().config.mode, "passive");
	await h.commands.get("state")!.handler("flow", h.ctx);
	assert.equal(h.resolveSnapshot().config.mode, "active");
	await h.commands.get("state")!.handler("memory", h.ctx);
	assert.equal(h.resolveSnapshot().config.mode, "passive");
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { ...settings, mode: "off" });
	f.write({ mode: "flow" });
	await assert.rejects(command.handler("memory", h.ctx), /changed elsewhere/);
	assert.equal(loadStateFlowConfig(f.agentDir).mode, "active");
	const other = join(f.root, "external.json");
	writeFileSync(other, "{}");
	rmSync(f.path);
	symlinkSync(other, f.path);
	await assert.rejects(command.handler("memory", h.ctx), /Cannot read/);
	assert.equal(readFileSync(other, "utf8"), "{}");
});

test("default edits refuse malformed settings and busy storage without overwriting operator bytes", async t => {
	const f = fixture(t);
	const h = harness({ agentDir: f.agentDir, mode: "configured", useConfiguredDirectory: true, initializeRepository: false });
	const change = () => h.commands.get("state-default")!.handler("flow", h.ctx);
	writeFileSync(f.path, "{broken");
	await assert.rejects(change(), /Cannot read/);
	assert.equal(readFileSync(f.path, "utf8"), "{broken");
	f.write({ mode: "off", logging: true });
	const lock = join(f.repositoryRoot, ".state-flow-publication.lock");
	writeFileSync(lock, `${process.pid}\n`);
	await assert.rejects(change(), /busy/);
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { mode: "off", logging: true });
	rmSync(lock);
	await change();
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { mode: "flow", logging: true });
});

test("a 3.x turn default loads as flow without rewriting settings or changing session wire mode", async t => {
	const f = fixture(t);
	f.write({ mode: "turn", scopes: ["cwd"] });
	const previous = readFileSync(f.path);
	const h = harness({ agentDir: f.agentDir, mode: "configured", useConfiguredDirectory: true, initializeRepository: false });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	assert.equal(h.resolveSnapshot().config.mode, "active");
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>flow c</dim>");
	await h.commands.get("state-default")!.handler("", h.ctx);
	assert.equal(h.notifications.at(-1), "New sessions: flow. This session: flow.");
	assert.deepEqual(readFileSync(f.path), previous);
});

test("without configuration a new session defaults to Off without manufacturing storage", async (t) => {
	const f = fixture(t);
	const h = harness({ agentDir: f.agentDir, repositoryRoot: f.repositoryRoot, useConfiguredDirectory: true, mode: "configured",
		initializeRepository: false, cwd: join(f.root, "project"), sessionId: "default-off" });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	assert.deepEqual(["state_flow_read", "state_flow_patch"].map((name) => h.activeTools.includes(name)), [false, false]);
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>off</dim>");
	assert.deepEqual(h.entries.map(({ data }) => data), [nativePolicyMarker("default-off", "off")], "the inherited default becomes session-owned without semantic storage");
	assert.equal(existsSync(join(f.repositoryRoot, "checkpoint.json")), false);
	assert.equal(existsSync(f.path), false);
	await h.commands.get("state")!.handler("memory", h.ctx);
	assert.deepEqual(["state_flow_read", "state_flow_patch"].map((name) => h.activeTools.includes(name)), [true, true]);
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>memory gcs</dim>");
	assert.equal(existsSync(join(f.repositoryRoot, "checkpoint.json")), false);
});

for (const reason of ["new", "resume"] as const) for (const mode of ["off", "passive"] as const) test(`pre-runtime ${mode} is retained independently of later defaults (${reason})`, async (t) => {
	const f = fixture(t);
	f.write({ mode });
	const options = { agentDir: f.agentDir, repositoryRoot: f.repositoryRoot, useConfiguredDirectory: true, mode: "configured" as const,
		initializeRepository: false, cwd: join(f.root, "project"), sessionId: "pre-runtime" };
	const h = harness(options);
	const files = () => captureTemporalFileBases(options.cwd, options.sessionId, f.repositoryRoot);
	const before = files();
	await h.handlers.get("session_start")!({ reason }, h.ctx);
	const inherited = h.entries.length;
	await h.commands.get("state")!.handler(modeName(mode), h.ctx);
	assert.equal(h.entries.length, inherited, "session admission already retained the selected native policy");
	assert.deepEqual(h.entries.at(-1)!.data, nativePolicyMarker("pre-runtime", mode));
	const selected = structuredClone(h.entries);
	await h.commands.get("state")!.handler(modeName(mode), h.ctx);
	assert.deepEqual(h.entries, selected, "repeated selection is inert");
	assert.deepEqual(files(), before, "mode selection must not initialize semantic storage");
	assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { mode }, "session commands never edit the default");
	f.write({ mode: "active" });
	const reloaded = harness(options);
	reloaded.entries.push(...selected);
	await reloaded.handlers.get("session_start")!({ reason: "reload" }, reloaded.ctx);
	assert.equal(reloaded.activeTools.includes("state_flow_patch"), mode === "passive");
	assert.deepEqual(reloaded.entries, selected);
	assert.deepEqual(files(), before);
	const next = harness({ ...options, sessionId: "next-session" });
	await next.handlers.get("session_start")!({ reason: "new" }, next.ctx);
	assert.equal(next.resolveSnapshot().config.mode, "active", "the changed default applies to a new session only");
});

test("configured historyLimit controls runtime folding and historical reads", async (t) => {
	const f = fixture(t);
	f.write({ mode: "active", historyLimit: 3 });
	const path = process.env.PATH;
	process.env.PATH = f.root;
	t.after(() => { process.env.PATH = path; });
	const h = harness({ agentDir: f.agentDir, repositoryRoot: f.repositoryRoot, useConfiguredDirectory: true, mode: "configured",
		initializeRepository: false, cwd: join(f.root, "project"), sessionId: "limited" });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	for (let index = 1; index <= 5; index++) {
		await h.beginRun(`Iteration ${index}`);
		await commitTerminal(h, {}, { index }, `Answer ${index}`);
	}
	assert.equal(h.readState(3).tactics.index, 4);
	assert.throws(() => h.readState(4), /integer from 0 to 3/);
});

for (const historyLimit of [0, 1, 7, 12]) test(`scope patch-history reads honor configured historyLimit ${historyLimit}`, async (t) => {
	const f = fixture(t);
	f.write({ autoStart: true, historyLimit });
	const h = harness({ agentDir: f.agentDir, repositoryRoot: f.repositoryRoot, useConfiguredDirectory: true, mode: "configured",
		initializeRepository: false, cwd: join(f.root, "project"), sessionId: "patch-history" });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await h.beginRun("Build retained history");
	for (let index = 1; index <= historyLimit + 1; index++) {
		await h.tools.get("state_flow_patch")!.execute(`patch-${index}`, {
			global: { tactics: { index } }, cwd: { tactics: { index } }, session: { tactics: { index } },
		}, undefined, undefined, h.ctx);
	}
	const entries = h.entries.length;
	const read = async (params: { path: string } | { paths: string[] }) => {
		const result = await h.tools.get("state_flow_read")!.execute("read", params, undefined, undefined, h.ctx);
		return JSON.parse(result.content[0].text);
	};
	for (const scope of ["global", "cwd", "session"]) {
		assert.equal((await read({ path: `${scope}[${historyLimit}].tactics.index` })).value, 1);
		for (const offset of new Set([0, 7, 8, historyLimit - 1].filter((index) => index >= 0 && index < historyLimit))) {
			const path = `${scope}.patches[${offset}]`;
			const expected = { patch: { tactics: { index: historyLimit + 1 - offset } } };
			assert.deepEqual(await read({ path }), expected);
			assert.deepEqual(await read({ paths: [path] }), expected);
		}
		if (historyLimit > 0) assert.equal((await read({ path: `${scope}.patches` })).patch.tactics.index, historyLimit + 1);
		await assert.rejects(read({ path: `${scope}.patches[${historyLimit}]` }), /predates retained hot history/);
		await assert.rejects(read({ path: `${scope}.patches[${historyLimit + 1}]` }), new RegExp(`integer from 0 to ${historyLimit}`));
	}
	assert.equal(h.entries.length, entries, "historical observation must not publish another checkpoint");
});

test("historyLimit zero retains only current state through runtime publication", async (t) => {
	const f = fixture(t);
	f.write({ autoStart: true, historyLimit: 0 });
	const path = process.env.PATH;
	process.env.PATH = f.root;
	t.after(() => { process.env.PATH = path; });
	const h = harness({ agentDir: f.agentDir, repositoryRoot: f.repositoryRoot, useConfiguredDirectory: true, mode: "configured",
		initializeRepository: false, cwd: join(f.root, "project"), sessionId: "current-only" });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	for (let index = 1; index <= 2; index++) {
		await h.beginRun(`Iteration ${index}`);
		await commitTerminal(h, {}, { index }, `Answer ${index}`);
	}
	assert.equal(h.readState(0).tactics.index, 2);
	assert.equal(h.readState(0).response, "Answer 2");
	assert.throws(() => h.readState(1), /integer from 0 to 0/);
});

test("SDK storage override selects its own repository-global configuration without scanning adjacent sources", async (t) => {
	const f = fixture(t);
	const override = join(f.root, "override");
	mkdirSync(override);
	writeFileSync(join(override, "config.json"), JSON.stringify({ mode: "active" }));
	const path = process.env.PATH;
	process.env.PATH = f.root;
	t.after(() => { process.env.PATH = path; });
	const adjacentSource = join(f.agentDir, "unregistered-source.md");
	writeFileSync(adjacentSource, "source bytes");
	const h = harness({ agentDir: f.agentDir, repositoryRoot: override, initializeRepository: false, mode: "configured" });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	assert.equal(h.activeTools.includes("state_flow_patch"), true);
	assert.equal(existsSync(join(h.repositoryRoot, "checkpoint.json")), true);
	h.beforeAgentStart("Sources");
	const projected = h.handlers.get("context")!({ messages: [] }, h.ctx);
	assert.equal(JSON.stringify(projected).includes(adjacentSource), false);
	assert.deepEqual(JSON.parse(readFileSync(join(override, "config.json"), "utf8")), { mode: "active" });
	assert.equal(existsSync(f.path), false);
});

test("Integrated Mode keeps memory settings in state-flow/config.json and sync scope only in state-flow.json", (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-integrated-cfg-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "custom-pi-home");
	const storeRoot = join(agentDir, "state-flow");
	mkdirSync(storeRoot, { recursive: true });
	execFileSync("git", ["-C", agentDir, "init", "-b", "env-main"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	writeFileSync(join(storeRoot, "config.json"), JSON.stringify({
		mode: "passive",
		scopes: ["session", "cwd"],
		historyLimit: 5,
	}));
	const integratedPath = join(agentDir, "state-flow.json");
	writeFileSync(integratedPath, JSON.stringify({
		include: ["state-flow.json", "state-flow/", "settings.json", "skills/"],
		exclude: ["skills/draft/**"],
	}));

	// Explicit custom agentDir works without assuming ~/.pi/agent/
	const loaded = loadStateFlowConfig(agentDir);
	assert.equal(loaded.directory, storeRoot);
	assert.equal(loaded.mode, "passive");
	assert.deepEqual(loaded.scopes, ["cwd", "session"]);
	assert.equal(loaded.historyLimit, 5);
	assert.equal(loaded.placementDiagnostics, undefined);
	assert.deepEqual(loaded.integrated, {
		gitRoot: agentDir,
		configPath: integratedPath,
		include: ["state-flow.json", "state-flow/", "settings.json", "skills/"],
		exclude: ["skills/draft/**"],
	});

	// Empty state-flow.json {} activates the curated Pi + PiKit default whitelist (telegram.json, models.json, recipes/ excluding recipes/drafts/**)
	writeFileSync(integratedPath, "{}\n");
	const defaulted = loadStateFlowConfig(agentDir);
	assert.ok(defaulted.integrated?.include.includes("telegram.json"));
	assert.ok(defaulted.integrated?.include.includes("models.json"));
	assert.ok(defaulted.integrated?.include.includes("mcp.json"));
	assert.ok(defaulted.integrated?.include.includes("recipes/"));
	assert.deepEqual(defaulted.integrated?.exclude, ["recipes/drafts/**"]);

	// Minimal state-flow.json with explicit include only (no exclude) works cleanly
	writeFileSync(integratedPath, JSON.stringify({ include: ["state-flow.json", "state-flow/", "settings.json"] }));
	const minimal = loadStateFlowConfig(agentDir);
	assert.deepEqual(minimal.integrated?.exclude, []);

	// PI_CODING_AGENT_DIR standard Pi env resolution also discovers Integrated Mode
	const prevEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const fromEnv = loadStateFlowConfig();
		assert.equal(fromEnv.integrated?.gitRoot, agentDir);
		assert.equal(fromEnv.directory, storeRoot);
		assert.equal(fromEnv.mode, "passive");
	} finally {
		if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevEnv;
	}

	// Invalid integrated manifests fail closed (including explicit empty include and duplicated memory settings)
	for (const bad of [
		{ include: [] },
		{ include: ["**"] },
		{ include: ["settings.json"], mode: "active" },
		{ include: ["settings.json"], scopes: ["cwd"] },
		{ include: ["settings.json"], unknownKey: true },
		{ include: ["settings.json"], autoStart: true },
		{ include: ["../escape.json"] },
	]) {
		writeFileSync(integratedPath, JSON.stringify(bad));
		assert.throws(() => loadStateFlowConfig(agentDir), /State Flow/);
	}

	// Symlinked state-flow.json is rejected
	const target = join(root, "external.json");
	writeFileSync(target, JSON.stringify({ include: ["settings.json"] }));
	rmSync(integratedPath);
	symlinkSync(target, integratedPath);
	assert.throws(() => loadStateFlowConfig(agentDir), /Cannot read State Flow configuration/);
});

test("ambiguous and unbacked state-flow.json layouts keep Standalone priority without auto-initializing Git", (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-ambiguous-cfg-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	// 1. Ambiguous: nested state-flow/.git alongside agentDir/.git + state-flow.json
	const bothAgent = join(root, "both");
	mkdirSync(join(bothAgent, "state-flow"), { recursive: true });
	execFileSync("git", ["-C", bothAgent, "init", "-b", "main"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	execFileSync("git", ["-C", join(bothAgent, "state-flow"), "init", "-b", "main"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	writeFileSync(join(bothAgent, "state-flow", "config.json"), JSON.stringify({ mode: "active" }));
	writeFileSync(join(bothAgent, "state-flow.json"), JSON.stringify({ include: ["settings.json"] }));
	const bothCfg = loadStateFlowConfig(bothAgent);
	assert.equal(bothCfg.mode, "active", "Standalone config stays authoritative");
	assert.equal(bothCfg.integrated, undefined);
	assert.ok(bothCfg.placementDiagnostics?.some(line => /Ambiguous State Flow placement/.test(line)));
	assert.equal(existsSync(join(bothAgent, "state-flow", ".git")), true, "nested .git is never removed automatically");

	// 2. Unbacked state-flow.json without Git repo at agentDir: validates manifest, does not init Git, does not activate integrated sync
	const noGitAgent = join(root, "no-git");
	mkdirSync(noGitAgent, { recursive: true });
	writeFileSync(join(noGitAgent, "state-flow.json"), JSON.stringify({ include: ["settings.json"] }));
	const noGitCfg = loadStateFlowConfig(noGitAgent);
	assert.equal(noGitCfg.integrated, undefined);
	assert.equal(noGitCfg.mode, "off");
	assert.equal(existsSync(join(noGitAgent, ".git")), false, "never auto-initializes Git");
	assert.ok(noGitCfg.placementDiagnostics?.some(line => /not a Git repository root/.test(line)));

	// Malformed unbacked state-flow.json still fails closed
	writeFileSync(join(noGitAgent, "state-flow.json"), "{broken");
	assert.throws(() => loadStateFlowConfig(noGitAgent), /Cannot read State Flow configuration/);
});
