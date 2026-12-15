import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import * as observationFixture from "./observation-fixture.ts";
import { retainedMemoryScopes } from "../lib/memory.ts";
import { emptySnapshot, modeName } from "../lib/snapshot.ts";
import { assertScopeRevisionVector, compactStatus, contextStatus, deriveMemoryAvailability, detailedStatus, scopeFootprint, STATUS_KEY, type ContextStatusDiagnostics, type StatusDiagnostics } from "../lib/status.ts";
import { readPresentation } from "./presentation-fixture.ts";
import { emptyState } from "../lib/state.ts";
import { harness, start } from "./harness.ts";
import { nativePolicyMarker } from "./temporal-fixture.ts";

const snapshot = {
	config: { mode: "active" as const },
	meta: { step: 7 },
};
const sessionState = { ...emptyState(), response: "Done" };

function diagnostics(overrides: Partial<StatusDiagnostics> = {}): StatusDiagnostics {
	return {
		repositoryRoot: "/tmp/knowledge",
		cwdScopeKey: "--tmp-project--hash",
		sessionScopeKey: "session-hash",
		scopeStates: {
			global: { ...emptyState(), strategy: { shared: true } },
			cwd: { ...emptyState(), tactics: { project: true } },
			session: sessionState,
		},
		recent: [],
		historyLimit: 7,
		temporal: { head: { id: "origin", position: 7, parent: null }, historyDepth: 0, tailCounts: { global: 1, cwd: 2, session: 0 }, revisions: { global: 15, cwd: 8, session: 31 } },
		staleArtifacts: [],
		...overrides,
	};
}

test("availability never equates excluded, deliberately unacquired, absent, unresolved and accepted", () => {
	const passive = { ...snapshot, config: { mode: "passive" as const } };
	const proof = { present: ["global"] as const, absentShared: ["cwd"] as const, privateDisposition: "unacquired" as const };
	assert.deepEqual(deriveMemoryAvailability(passive, ["global", "cwd", "session"], proof), {
		owners: { global: "available", cwd: "absent", session: "unacquired" }, effective: "available", inferenceBlocked: false,
	});
	assert.equal(deriveMemoryAvailability(passive, ["global", "session"], { ...proof, privateDisposition: "deferred" }).effective, "unavailable");
	assert.equal(deriveMemoryAvailability(passive, ["global", "cwd"], proof).owners.session, "excluded");
	assert.equal(deriveMemoryAvailability(passive, ["cwd"], proof).effective, "absent");
	assert.equal(deriveMemoryAvailability(passive, ["global", "cwd", "session"], { present: ["global"], absentShared: ["cwd"] }).effective, "unavailable");
	for (const fact of ["attempted", "incomplete", "reset"] as const) {
		const availability = deriveMemoryAvailability(snapshot, ["session"], { recovery: [{ id: "incident", scopes: ["session"], fact }] });
		assert.equal(availability.owners.session, fact === "reset" ? "reset, not accepted" : "unavailable");
		assert.equal(availability.effective, "unavailable");
		const text = detailedStatus(snapshot, diagnostics({ availability, selection: ["session"] }));
		const { metadata, body } = readPresentation(text);
		assert.equal(metadata.availability.effective, "unavailable");
		assert.equal(metadata.revisions, undefined, "even supplied cached state cannot fabricate an Effective view");
		assert.equal(body, undefined);
	}
});

test("uses one stable status ownership key", () => {
	assert.equal(STATUS_KEY, "state");
});

test("context status renders exact serialized model payloads with UTF-8 byte counts and no invented body", () => {
	const available = { owners: { global: "available", cwd: "excluded", session: "excluded" } as const, effective: "available" as const, inferenceBlocked: false };
	const payload = JSON.stringify({ state: { tactics: { note: "Привет 🧭λ" } }, lazy_navigation: { available: false, path: "effective.lazy" } });
	const input: ContextStatusDiagnostics = { selectedScopes: ["global"], availability: available, context: { kind: "current accepted-view projection", payload } };
	const before = structuredClone(input);
	const output = contextStatus(snapshot, input);
	const parsed = readPresentation(output);
	assert.equal(parsed.metadata.mode, "flow");
	assert.deepEqual(parsed.metadata.selected_scopes, ["global"]);
	assert.equal(parsed.metadata.context, "current accepted-view projection");
	assert.equal(parsed.metadata.note, "projected model memory only; not exact provider input or transcript");
	assert.equal(parsed.metadata.bytes, Buffer.byteLength(payload, "utf8"));
	assert.ok(parsed.metadata.bytes > payload.length, "bytes count UTF-8, not UTF-16 units");
	assert.deepEqual(parsed.metadata.availability, { effective: "available" });
	assert.equal(parsed.body!.slice(1), payload);
	assert.deepEqual(input, before, "context status is observational");

	const handoffPayload = JSON.stringify({ state: { tactics: { frozen: "🧭" } }, continuation: "State Flow semantics are disabled" });
	const handoff = readPresentation(contextStatus({ ...snapshot, config: { mode: "passive" } }, {
		selectedScopes: ["cwd"], availability: { ...available, owners: { global: "excluded", cwd: "available", session: "excluded" } },
		context: { kind: "frozen handoff", payload: handoffPayload },
	}));
	assert.equal(handoff.metadata.mode, "memory");
	assert.equal(handoff.metadata.context, "frozen handoff");
	assert.deepEqual(handoff.metadata.selected_scopes, ["cwd"]);
	assert.equal(handoff.metadata.bytes, Buffer.byteLength(handoffPayload, "utf8"));
	assert.equal(handoff.body!.slice(1), handoffPayload);

	const unavailable = contextStatus({ ...snapshot, meta: { step: 0, validation: { attempt: 0, error: "Expired history", instruction: "Recover" } } }, {
		selectedScopes: ["session"],
		availability: { owners: { global: "excluded", cwd: "excluded", session: "unavailable" }, effective: "unavailable", inferenceBlocked: true },
		materializationError: "Expired history\n\nSecond paragraph",
		publicationError: "Writes paused\nRetry",
		context: { kind: "unavailable" },
	});
	const none = readPresentation(unavailable);
	assert.equal(none.body, undefined);
	assert.equal(none.metadata.context, "unavailable");
	assert.equal(none.metadata.bytes, undefined);
	assert.deepEqual(none.metadata.availability, { effective: "unavailable", owners: { global: "excluded", cwd: "excluded", session: "unavailable" } });
	assert.equal(none.metadata.materialization_error, "Expired history Second paragraph");
	assert.equal(none.metadata.publication_error, "Writes paused Retry");
	assert.equal(none.metadata.inference_blocked, true);
	assert.match(none.metadata.inference_notice, /Flow.*\/state flow/);
	assert.doesNotMatch(unavailable, /^---$/m);

	const dim = (color: "dim" | "text", text: string) => `<${color}>${text}</${color}>`;
	const colored = contextStatus(snapshot, input, dim);
	assert.equal(colored.replace(/<\/?(?:dim|text)>/g, ""), output);
	assert.ok(colored.startsWith("<dim>---\n"));
	assert.ok(colored.includes(`<text>${payload}`));

	let reads = 0;
	assert.throws(() => contextStatus(snapshot, { selectedScopes: ["global", "global"], get context() { reads++; return { kind: "unavailable" }; } } as any), /scopes must/);
	assert.equal(reads, 0, "selection validation rejects before reading the projection");
	assert.throws(() => contextStatus(snapshot, { selectedScopes: ["global"], context: { kind: "current accepted-view projection", payload: 7 as any } }), /serialized model memory JSON/);
	assert.throws(() => contextStatus(snapshot, { selectedScopes: ["global"], context: { kind: "foreign" as any, payload: "{}" } }), /context status projection/);
});

test("renders every mode with the same styling and shows scope initials only when enabled", () => {
	const colorize = (color: "accent" | "dim", text: string) => `<${color}>${text}</${color}>`;
	const selection = ["session", "cwd", "global"] as const;
	assert.equal(compactStatus(snapshot, selection, colorize), "<accent>state</accent> <dim>flow gcs</dim>");
	const passive = { ...snapshot, config: { mode: "passive" as const } };
	assert.equal(compactStatus(passive, selection, colorize), "<accent>state</accent> <dim>memory gcs</dim>");
	assert.equal(compactStatus({ ...snapshot, config: { mode: "off" as const } }, selection, colorize), "<accent>state</accent> <dim>off</dim>");
});

test("failed Active is visibly blocked while inactive policies never claim an inference fence", () => {
	const failed = { ...snapshot, meta: { step: 0, validation: { attempt: 0, error: "Expired history", instruction: "Recover" } } };
	const selection = ["session", "cwd"] as const;
	for (const mode of ["active", "passive", "off"] as const) {
		const selected = { ...failed, config: { mode } };
		assert.equal(compactStatus(selected, selection, (_color, text) => text), mode === "off" ? "state off" : `state ${mode === "active" ? "flow (blocked)" : modeName(mode)} cs`);
		const output = detailedStatus(selected, diagnostics({ temporal: undefined, durableStateError: "Expired history" }));
		const { metadata } = readPresentation(output);
		assert.equal(Boolean(metadata.inference_blocked), mode === "active");
		assert.equal(metadata.mode, modeName(mode));
		const summary = readPresentation(detailedStatus(selected, diagnostics({ temporal: undefined, durableStateError: "Expired history" }), undefined, "summary"));
		assert.equal(summary.body, undefined);
		assert.equal(summary.metadata.materialization_error, "Expired history");
		assert.equal(Boolean(summary.metadata.inference_blocked), mode === "active");
		if (mode === "active") assert.match(summary.metadata.inference_notice, /Flow.*\/state flow/);
	}
});

test("a passive patch keeps the compact mode stable and exposes revisions only in detailed status", async () => {
	const h = harness({ mode: "passive" });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await h.tools.get("state_flow_patch")!.execute("passive", { global: { tactics: { passiveCounter: true } } }, undefined, undefined, h.ctx);
	assert.equal(h.resolveSnapshot().config.mode, "passive");
	assert.equal(h.resolveSnapshot().meta.step, 1);
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>memory gcs</dim>");
	await h.commands.get("state-status").handler("", h.ctx);
	assert.deepEqual(readPresentation(h.notifications.at(-1)!).metadata.revisions, { global: 1, cwd: 0, session: 0 });
});

test("compact status keeps effective JSON and actionable issues, with expanded diagnostics only on request", async () => {
	const h = harness({ mode: "active", initializeRepository: false });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await h.tools.get("state_flow_patch")!.execute("status", { cwd: { lazy: { details: "same body" } } }, undefined, undefined, h.ctx);
	const command = h.commands.get("state-status")!;
	assert.deepEqual(command.getArgumentCompletions("f"), [{ value: "full", label: "full" }]);
	await assert.rejects(command.handler("unexpected", h.ctx), /Usage/);
	await command.handler("", h.ctx);
	const normal = h.notifications.at(-1)!;
	await command.handler("full", h.ctx);
	const full = readPresentation(h.notifications.at(-1)!);
	const { metadata, body } = readPresentation(normal);
	assert.equal(body, full.body);
	assert.match(body!, /same body/);
	assert.ok(normal.split("\n---\n")[0]!.split("\n").length <= 6);
	assert.deepEqual(Object.keys(metadata), ["mode", "new_session_mode", "selected_scopes", "availability", "revisions"]);
	assert.deepEqual(metadata.revisions, full.metadata.revisions);
	assert.ok(full.metadata.footprint.cwd.plane_bytes.lazy);
	assert.ok(full.metadata.history);
	const mixed = diagnostics({
		availability: { owners: { global: "available", cwd: "absent", session: "unacquired" }, effective: "available", inferenceBlocked: false },
		placement: { mode: "integrated", gitRepository: "/private/path", configPath: "/private/config" },
		publicationError: "Writes paused", staleArtifacts: [{ scope: "cwd", path: "/private/asset", reason: "source-changed" }],
	});
	const summary = detailedStatus(snapshot, mixed, undefined, "summary");
	const info = readPresentation(summary).metadata;
	assert.equal(info.publication_error, "Writes paused");
	assert.equal(info.availability.owners.session, "unacquired");
	assert.equal(info.stale_artifacts, 1);
	assert.deepEqual(info.placement, { mode: "integrated" });
	assert.doesNotMatch(summary, /\/private\//);
});

test("distinguishes branch diagnostics and renders only effective memory as JSON", () => {
	const output = detailedStatus(snapshot, diagnostics());
	assert.match(output, /^---\nmode: flow\n/);
	const { metadata, body: json } = readPresentation(output);
	assert.ok(json);
	assert.equal(metadata.repository, "/tmp/knowledge");
	assert.deepEqual(metadata.scope_keys, { cwd: "--tmp-project--hash", session: "session-hash" });
	assert.deepEqual(metadata.runtime, { step: 7 });
	assert.deepEqual(metadata.revisions, { global: 15, cwd: 8, session: 31 });
	assert.deepEqual(metadata.history, { max_depth: 7, retained_depth: 0, tails: { global: 1, cwd: 2, session: 0 } });
	assert.equal(metadata.artifacts, undefined);
	const memory = JSON.parse(json);
	assert.equal(json.split(",\n\n  \"").length, Object.keys(memory).length, "one blank line between every top-level plane");
	assert.deepEqual(memory, {
		artifacts: {},
		strategy: { shared: true },
		tactics: { project: true },
		intents: {},
		response: "Done",
		lazy: {},
	});
	assert.equal(Object.hasOwn(memory, "global"), false);
	assert.equal(Object.hasOwn(memory, "cwd"), false);
	assert.equal(Object.hasOwn(memory, "session"), false);
});

test("one blank line separates status frontmatter from JSON and nested planes keep their layout", () => {
	const output = detailedStatus(snapshot, diagnostics({ effectiveState: {
		intents: { task: { first: 1, second: 2 } },
		tactics: { items: [{ a: 1, b: 2 }] },
	} }));
	assert.match(output, /\n---\n\n\{\n/);
	const json = readPresentation(output).body!.slice(1);
	assert.equal(json, '{\n  "intents": {\n    "task": {\n      "first": 1,\n      "second": 2\n    }\n  },\n\n  "tactics": {\n    "items": [\n      {\n        "a": 1,\n        "b": 2\n      }\n    ]\n  }\n}');
	assert.deepEqual(JSON.parse(json), { intents: { task: { first: 1, second: 2 } }, tactics: { items: [{ a: 1, b: 2 }] } });
});

test("the TUI status notification keeps a muted header and primary, unclipped literal JSON", () => {
	const fg = { text: "#edf1f8", dim: "#778aa0", muted: "#778aa0", thinkingXhigh: "#778aa0" } as ConstructorParameters<typeof Theme>[0];
	const bg = { selectedBg: "#14243c" } as ConstructorParameters<typeof Theme>[1];
	const theme = new Theme(fg, bg, "truecolor", { dim: ["dim"] });
	const lazy = { long: "🧭λ".repeat(16_384), tail: "\n---\nnext: fake\nfull lazy tail" };
	const input = diagnostics({ scopeStates: { global: {}, cwd: { lazy }, session: {} }, selection: ["global", "cwd", "session"] });
	const plain = detailedStatus(snapshot, input);
	const colored = detailedStatus(snapshot, input, (token, text) => theme.fg(token, text));
	assert.equal(stripTerminalSequences(colored), plain);
	assert.ok(colored.startsWith(`${theme.getFgAnsi("dim")}---\n`));
	assert.ok(colored.includes(`\n\n${theme.getFgAnsi("text")}{\n`));
	assert.deepEqual(JSON.parse(readPresentation(plain).body!), { lazy });
	// Pi's info notifications wrap the provided text in its dim token and use a native Text layout.
	const rendered = new Text(theme.fg("dim", colored), 1, 0);
	for (const width of [32, 72, 120]) {
		const lines = rendered.render(width);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		assert.ok(lines.some(line => line.includes(theme.getFgAnsi("text"))));
		assert.ok(lines.map(stripTerminalSequences).join("").includes("full lazy tail"));
	}
});

test("omits ownership boilerplate without interpreting promotion-shaped user data", () => {
	const output = detailedStatus(snapshot, diagnostics({
		scopeStates: {
			global: { ...emptyState(), tactics: { memory_promotions: { ordinaryUserData: true } } },
			cwd: emptyState(),
			session: sessionState,
		},
	}));
	assert.match(output, /"ordinaryUserData": true/);
	assert.doesNotMatch(output, /Memory: owner|Memory-bearing scopes:|Promotion status|Memory promotions/);
});

test("reports inspectable stale reasons", () => {
	const output = detailedStatus(snapshot, diagnostics({
		staleArtifacts: [
			{ scope: "global", path: "/knowledge/new.md", reason: "new" },
			{ scope: "global", path: "/knowledge/gone.md", reason: "source-removed" },
		],
	}));
	assert.deepEqual(readPresentation(output).metadata.artifact_invalidations, [
		{ scope: "global", path: "/knowledge/new.md", reason: "new" },
		{ scope: "global", path: "/knowledge/gone.md", reason: "source-removed" },
	]);
});

test("a mode-change write fence is not reported as unavailable accepted memory", () => {
	const output = detailedStatus({ ...snapshot, config: { mode: "passive" as const } }, diagnostics({ publicationError: "Writer advanced\nRetry Start" }));
	const { metadata, body } = readPresentation(output);
	assert.equal(metadata.publication_error, "Writer advanced Retry Start");
	assert.equal(metadata.availability.effective, "available");
	assert.equal(JSON.parse(body!).response, "Done");
});

test("unavailable-state status keeps its error reason on one line", () => {
	const output = detailedStatus(snapshot, diagnostics({ temporal: undefined, durableStateError: "First cause\n\nSecond paragraph" }));
	assert.equal(readPresentation(output).metadata.materialization_error, "First cause Second paragraph");
	assert.doesNotMatch(output, /First cause\n\nSecond paragraph/);
});

test("status preserves the reason and target of long-path availability and publication failures", () => {
	const path = `/store/${"long directory/".repeat(40)}meta.json`;
	const error = `State Flow provenance file: ${JSON.stringify(path)} contains invalid JSON`;
	for (const unavailable of [false, true]) {
		const output = detailedStatus(snapshot, diagnostics(unavailable
			? { temporal: undefined, durableStateError: error }
			: { publicationError: error }));
		const line = readPresentation(output).metadata[unavailable ? "materialization_error" : "publication_error"];
		assert.match(line, /meta\.json/);
		assert.match(line, /contains invalid JSON$/);
		assert.ok(line.length <= 260);
	}
});

test("unavailable temporal state is not represented as empty materialization or zero history", async () => {
	const h = harness();
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	const before = execFileSync("git", ["-C", h.repositoryRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
	await h.commands.get("state-status").handler("", h.ctx);
	const output = h.notifications.at(-1)!;
	const { metadata, body } = readPresentation(output);
	assert.equal(metadata.materialization_error, undefined, "Off not inspected is not a failure");
	assert.equal(metadata.history, undefined);
	assert.equal(metadata.availability.effective, "not inspected");
	assert.equal(metadata.revisions, undefined);
	assert.equal(metadata.artifacts, undefined);
	assert.equal(body, undefined);
	assert.doesNotMatch(output, /^---$/m, "metadata-only status has no frontmatter delimiter");
	assert.equal(execFileSync("git", ["-C", h.repositoryRoot, "rev-parse", "HEAD"], { encoding: "utf8" }), before);
	assert.deepEqual(h.entries.map(({ data }) => data), [nativePolicyMarker("harness-session", "off")]);
});

test("confirmed absence has no failure diagnostic and no invented Effective payload", () => {
	const available = deriveMemoryAvailability({ ...snapshot, config: { mode: "passive" } }, ["cwd"], { absentShared: ["cwd"] });
	const { metadata, body } = readPresentation(detailedStatus({ ...snapshot, config: { mode: "passive" } }, diagnostics({ selection: ["cwd"], temporal: undefined, availability: available })));
	assert.deepEqual(metadata.availability, { effective: "absent", owners: { global: "excluded", cwd: "absent", session: "excluded" } });
	assert.equal(metadata.materialization_error ?? metadata.revisions ?? body, undefined);
});

test("status keeps live shared tails and full hot history after old-step tree navigation", async () => {
	const h = harness();
	await start(h);
	let oldEntries: any[] = [];
	for (let n = 1; n <= 8; n++) {
		await h.tools.get("state_flow_patch").execute("global", { global: { tactics: { n } } }, undefined, undefined, h.ctx);
		if (n === 1) oldEntries = structuredClone(h.entries);
	}
	await h.commands.get("state-status").handler("full", h.ctx);
	const owned = readPresentation(h.notifications.at(-1)!).metadata;
	assert.equal(owned.history.retained_depth, 7);
	assert.equal(owned.history.max_depth, 7);
	assert.deepEqual(owned.revisions, { global: 8, cwd: 0, session: 0 });
	const next = harness({ cwd: h.ctx.cwd, repositoryRoot: h.repositoryRoot, sessionId: "new-origin", mode: "active" });
	await next.handlers.get("session_start")!({ reason: "new" }, next.ctx);
	await next.commands.get("state-status").handler("full", next.ctx);
	const newOrigin = readPresentation(next.notifications.at(-1)!).metadata;
	assert.equal(newOrigin.history.retained_depth, 0);
	assert.equal(newOrigin.history.max_depth, 7);
	assert.deepEqual(newOrigin.revisions, owned.revisions);
	const files = execFileSync("git", ["-C", h.repositoryRoot, "ls-files"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
	const bytes = files.map((file) => readFileSync(join(h.repositoryRoot, file)));
	h.ctx.sessionManager.getBranch = () => oldEntries;
	await h.handlers.get("session_tree")!({}, h.ctx);
	await h.commands.get("state-status").handler("full", h.ctx);
	assert.match(h.notifications.at(-1)!, /"n": 8/);
	assert.deepEqual(readPresentation(h.notifications.at(-1)!).metadata.history, owned.history, "an old Pi step does not discard retained history");
	for (const [index, file] of files.entries()) assert.deepEqual(readFileSync(join(h.repositoryRoot, file)), bytes[index]);
});

test("the status command neither discovers unregistered files nor reads source bodies", async () => {
	const h = harness();
	const path = join(h.repositoryRoot, "operator-note.md");
	writeFileSync(path, "SECRET SOURCE BODY\n");
	await start(h);
	await h.commands.get("state-status")!.handler("", h.ctx);
	const output = h.notifications.at(-1)!;
	assert.equal(readPresentation(output).metadata.artifacts, undefined);
	assert.doesNotMatch(output, new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.doesNotMatch(output, /SECRET SOURCE BODY/);
});

test("detailed status reports per-scope plane sizes and intent-owned working/lazy shares without model-facing state", () => {
	const output = detailedStatus(snapshot, diagnostics({
		scopeStates: {
			global: { ...emptyState(), strategy: { shared: true } },
			cwd: { ...emptyState(),
				intents: { task: { owns: [{ $ref: "cwd.tactics.draft.part" }, { $ref: "cwd.lazy.plan" }, { $ref: "session.tactics.free" }], uses: "$cwd.tactics.free" } },
				tactics: { draft: { part: 1 }, free: "é" }, lazy: { plan: [1], other: 2 } },
			session: { ...emptyState(), tactics: { free: true }, response: "Done" },
		},
	}));
	const { metadata, body } = readPresentation(output);
	assert.equal('{"draft":{"part":1},"free":"é"}'.length, 31, "sizes count UTF-8 bytes, not UTF-16 units");
	const cwdState = '{"task":{"owns":[{"$ref":"cwd.tactics.draft.part"},{"$ref":"cwd.lazy.plan"},{"$ref":"session.tactics.free"}],"uses":"$cwd.tactics.free"}}';
	assert.deepEqual(metadata.footprint, {
		global: { plane_bytes: { strategy: 15 } },
		cwd: { plane_bytes: { intents: cwdState.length, tactics: 32, lazy: 22 }, intent_owned: { tactics: { owned: 1, total: 2 }, lazy: { owned: 1, total: 2 } } },
		session: { plane_bytes: { tactics: 13, response: 6 }, intent_owned: { tactics: { owned: 0, total: 1 } } },
	});
	assert.deepEqual(JSON.parse(body!).lazy, { plan: [1], other: 2 });
	assert.equal(readPresentation(detailedStatus(snapshot, diagnostics({ temporal: undefined, durableStateError: "unavailable" }))).metadata.footprint, undefined);
	const empty = { ...emptyState() };
	assert.equal(readPresentation(detailedStatus(snapshot, diagnostics({ scopeStates: { global: empty, cwd: empty, session: empty } }))).metadata.footprint, undefined);
});

{
	const { scopes, selections, forbidden, diagnostics, memoryJson, withoutFileIO, fixture } = observationFixture;

	test("selected status renders exact sparse owners/revisions across all subsets and modes, with no fabricated defaults", () => {
		for (const selection of selections) for (const mode of ["active", "passive", "off"] as const) {
			const input = diagnostics(selection), before = structuredClone(input);
			const output = withoutFileIO(() => detailedStatus(emptySnapshot(mode), input));
			const { metadata } = readPresentation(output);
			assert.deepEqual(metadata.selected_scopes, selection);
			assert.deepEqual(metadata.revisions, Object.fromEntries(selection.map(scope => [scope, 4])));
			assert.deepEqual(memoryJson(output), { strategy: Object.fromEntries(selection.map(scope => [scope, true])) });
			assert.doesNotMatch(output, /undefined|artifacts|"intents"|"response"|"lazy"/);
			for (const excluded of scopes.filter(scope => !selection.includes(scope))) {
				assert.equal(Object.hasOwn(retainedMemoryScopes(input.scopeStates, selection), excluded), false);
				assert.doesNotMatch(output, new RegExp(`^- ${excluded}:`, "m"));
				if (excluded === "cwd") assert.doesNotMatch(output, /cwd-key/);
				if (excluded === "session") assert.doesNotMatch(output, /session-key/);
			}
			assert.deepEqual(input, before);
			assert.deepEqual(retainedMemoryScopes(input.scopeStates, selection), Object.fromEntries(selection.map(scope => [scope, true])));
			const empty = diagnostics(selection, Object.fromEntries(selection.map(scope => [scope, {}])));
			assert.deepEqual(memoryJson(detailedStatus(emptySnapshot(mode), empty)), {});
			assert.deepEqual(retainedMemoryScopes(empty.scopeStates, selection), Object.fromEntries(selection.map(scope => [scope, false])));
		}
	});

	test("selected status ignores stale full-owner effective overrides and disabled key/notice payload getters", () => {
		for (const selection of selections) {
			const input = diagnostics(selection);
			Object.defineProperty(input, "effectiveState", { get: forbidden });
			if (!selection.includes("cwd")) Object.defineProperty(input, "cwdScopeKey", { get: forbidden });
			if (!selection.includes("session")) Object.defineProperty(input, "sessionScopeKey", { get: forbidden });
			const selected = selection[0];
			input.scopeStates[selected]!.artifacts = { "/selected-source": { description: "Registered only; no body read" } };
			input.staleArtifacts = scopes.map(scope => selection.includes(scope)
				? { scope, path: `/source-${scope}`, reason: "new" }
				: { scope, get path(): never { return forbidden(); }, get reason(): never { return forbidden(); } });
			const output = withoutFileIO(() => detailedStatus(emptySnapshot("active"), input));
			const { metadata } = readPresentation(output);
			assert.deepEqual(Object.keys(metadata.artifacts), selection);
			assert.deepEqual(metadata.artifact_invalidations, selection.map(scope => ({ scope, path: `/source-${scope}`, reason: "new" })));
		}
	});

	test("selected diagnostics refuse missing/extra owners and invalid numbers before any excluded payload is observed", () => {
		const states = { cwd: {}, get global(): never { return forbidden(); } };
		for (const invoke of [() => scopeFootprint(states, ["cwd"]), () => retainedMemoryScopes(states, ["cwd"]),
			() => detailedStatus(emptySnapshot("active"), diagnostics(["cwd"], states))]) assert.throws(invoke, /values must match their owners exactly/);
		assert.throws(() => retainedMemoryScopes({ cwd: {} } as any), /values must match/);
		assert.throws(() => scopeFootprint({ cwd: {} }), /values must match/);
		assert.throws(() => detailedStatus(emptySnapshot("active"), { ...diagnostics(["cwd"]), selection: undefined }), /values must match/);
		assert.throws(() => retainedMemoryScopes({ cwd: { strategy: null } } as any, ["cwd"]), /Invalid selected/);
		for (const invalid of [{}, { cwd: undefined }, { cwd: -1 }, { cwd: 1.5 }, { cwd: Infinity }, { cwd: NaN }, { cwd: Number.MAX_SAFE_INTEGER + 1 },
			{ cwd: 4, get global(): never { return forbidden(); } }]) {
			assert.throws(() => assertScopeRevisionVector(invalid as any, ["cwd"]), /Invalid State Flow selected revision vector/);
			const input = diagnostics(["cwd"]); input.temporal!.tailCounts = invalid as any;
			assert.throws(() => detailedStatus(emptySnapshot("active"), input), /Invalid State Flow selected tail counts/);
		}
		for (const invalid of [null, [], ["cwd", "cwd"], "cwd"]) assert.throws(() => detailedStatus(emptySnapshot("active"), { ...diagnostics(["global", "cwd", "session"]), selection: invalid as any }), /scopes must be/);
		assert.doesNotThrow(() => assertScopeRevisionVector({ cwd: 0 }, ["cwd"]));
		assert.doesNotThrow(() => assertScopeRevisionVector({ global: 7, session: 4 }, ["session", "global"]));
	});

	test("unavailable diagnostics do not observe any semantic/vector/notice body or invent zero history", () => {
		const input = diagnostics(["global"]);
		Object.defineProperties(input, {
			scopeStates: { get: forbidden }, effectiveState: { get: forbidden }, staleArtifacts: { get: forbidden }, recent: { get: forbidden },
			cwdScopeKey: { get: forbidden }, sessionScopeKey: { get: forbidden },
		});
		input.temporal = { get head(): never { return forbidden(); }, get tailCounts(): never { return forbidden(); }, get revisions(): never { return forbidden(); }, get historyDepth(): never { return forbidden(); } };
		input.durableStateError = "Current memory unavailable\nCause retained";
		input.publicationError = "Write fence\nRemains";
		const output = withoutFileIO(() => detailedStatus(emptySnapshot("active"), input));
		const { metadata, body } = readPresentation(output);
		assert.equal(metadata.materialization_error, "Current memory unavailable Cause retained");
		assert.equal(metadata.publication_error, "Write fence Remains");
		assert.equal(metadata.history.availability, "unavailable");
		assert.equal(metadata.history.retained_depth, undefined);
		assert.equal(metadata.availability.effective, "unavailable");
		assert.equal(metadata.revisions ?? metadata.footprint ?? metadata.artifacts ?? body, undefined);
	});

	test("compact status needs only mode and selected scopes, never owner materializations", () => {
		const unreadable = new Proxy(["session"] as const, { get: forbidden, ownKeys: forbidden });
		withoutFileIO(() => {
			assert.equal(compactStatus({ config: { mode: "off" }, get meta(): never { return forbidden(); } }, unreadable, (_color, text) => text), "state off");
			for (const [selection, initials] of [
				[["global"], "g"], [["cwd"], "c"], [["session"], "s"],
				[["cwd", "global"], "gc"], [["session", "global"], "gs"], [["session", "cwd"], "cs"],
				[["session", "cwd", "global"], "gcs"],
			] as const) {
				assert.equal(compactStatus(emptySnapshot("off"), selection, (_color, text) => text), "state off");
				for (const mode of ["active", "passive"] as const) {
					assert.equal(compactStatus(emptySnapshot(mode), selection, (_color, text) => text), `state ${modeName(mode)} ${initials}`);
				}
			}
		});
	});

	test("footprints count only selected present planes and same-owner intent targets, preserving shared response compatibility data", () => {
		const states = { cwd: { strategy: { chosen: true }, intents: { task: { $ref: "cwd.lazy.plan" }, foreign: { $ref: "session.lazy.foreign" } },
			tactics: { free: "é" }, lazy: { plan: [1], free: 2 }, response: "retained old shared value" } };
		const output = detailedStatus(emptySnapshot("active"), diagnostics(["cwd"], states));
		const { footprint } = readPresentation(output).metadata;
		assert.deepEqual(footprint.cwd.intent_owned, { tactics: { owned: 0, total: 1 }, lazy: { owned: 1, total: 2 } });
		assert.equal(footprint.cwd.plane_bytes.tactics, 13);
		assert.equal(memoryJson(output).response, "retained old shared value", "observation does not delete/relocate old shared response data or imply new shared authorship");
		assert.deepEqual(retainedMemoryScopes({ cwd: { intents: { only: true }, artifacts: {} } }, ["cwd"]), { cwd: false }, "existing strategy/tactics memory-bearing meaning is unchanged");
	});

	test("diagnostic history uses actual selected lineage, not the number of visible selected recent patches", async t => {
		const f = await fixture(t, ["global", "session"]);
		await f.patch({ global: { strategy: { onlyExcludedLater: true } } });
		await f.runtime.withSelectedCurrentTransaction(["session"], (_snapshot, publish) => publish(), () => {});
		assert.deepEqual(f.runtime.recent(), []);
		const output = withoutFileIO(() => detailedStatus(f.snapshot(), f.observe()));
		const { metadata } = readPresentation(output);
		assert.deepEqual(metadata.revisions, { session: 0 });
		assert.equal(metadata.history.retained_depth, 1);
		assert.deepEqual(memoryJson(output), {});
		assert.equal(metadata.placement, undefined, "clean Standalone status omits integrated placement metadata");
		assert.equal(metadata.placement_diagnostics, undefined);
	});

	test("detailed status reports integrated placement and ambiguity diagnostics without leaking into clean standalone views", () => {
		const integrated = detailedStatus(emptySnapshot("passive"), {
			...diagnostics(["global"], { global: { strategy: { env: true } } }),
			placement: { mode: "integrated", gitRepository: "/env/pi-agent", configPath: "/env/pi-agent/state-flow.json" },
		});
		const parsed = readPresentation(integrated).metadata;
		assert.deepEqual(parsed.placement, {
			mode: "integrated",
			git_repository: "/env/pi-agent",
			config: "/env/pi-agent/state-flow.json",
		});
		assert.equal(parsed.placement_diagnostics, undefined);

		const ambiguous = detailedStatus(emptySnapshot("passive"), {
			...diagnostics(["global"], { global: { strategy: { env: true } } }),
			placementDiagnostics: ["Ambiguous State Flow placement: found nested Git repository"],
		});
		const parsedAmbiguous = readPresentation(ambiguous).metadata;
		assert.equal(parsedAmbiguous.placement, undefined);
		assert.deepEqual(parsedAmbiguous.placement_diagnostics, ["Ambiguous State Flow placement: found nested Git repository"]);
	});
}
