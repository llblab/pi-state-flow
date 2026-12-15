import assert from "node:assert/strict";
import { readPresentation } from "./presentation-fixture.ts";

function richMetadata(message: unknown) {
	assert.ok(message && typeof message === "object" && "blocks" in message && Array.isArray(message.blocks));
	const header = message.blocks[0];
	assert.ok(header.type === "pre" && typeof header.text === "string");
	return readPresentation(header.text.startsWith("---\n") ? `${header.text}\n{}` : header.text).metadata;
}
import test, { type TestContext } from "node:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withStorageTransaction } from "../lib/storage.ts";
import { TemporalRuntime } from "../lib/runtime.ts";
import { emptySnapshot, modeName } from "../lib/snapshot.ts";
import { nativePolicyMarker, assertNativeModeOnlyChange, assertTreePolicyCheckpoint } from "./temporal-fixture.ts";
import { captureScopeSelection, DEFAULT_SCOPE_SELECTION, type ScopeSelection } from "../lib/selection.ts";
import { commitSelectedTransition, stageSelectedScopePatches } from "../lib/transition.ts";
import {
	buildStateFlowSectionView,
	createStateFlowTelegramAdapter,
	formatStateFlowSectionLabel,
	renderStateFlowRichState,
	stateFlowTelegramSectionSpecifiers,
	type StateFlowTelegramCallbackContext,
	type StateFlowTelegramModules,
	type StateFlowTelegramPort,
	type StateFlowTelegramSectionContext,
	type StateFlowTelegramSnapshot,
	type StateFlowTelegramView,
} from "../lib/telegram.ts";
import { captureTemporalFileBases, sessionRuntimePaths, temporalScopePaths } from "../lib/durable.ts";
import { emptyState } from "../lib/state.ts";
import { harness, user } from "./harness.ts";
import { writeGlobalState } from "./storage-fixture.ts";

function snapshot(overrides: Partial<StateFlowTelegramSnapshot> = {}): StateFlowTelegramSnapshot {
	return { mode: "off", step: 0, revisions: { global: 0, cwd: 0, session: 0 }, bootstrap: false, startPending: false, ...overrides };
}

function fakePort(initial: StateFlowTelegramSnapshot, options: { canStartNow?: boolean; startResult?: { ok: boolean; message: string } } = {}) {
	let current = initial;
	const calls: string[] = [];
	const port: StateFlowTelegramPort = {
		snapshot: () => current,
		state: () => ({ artifacts: {}, strategy: {}, tactics: {}, intents: {}, response: "" }),
		revisions: () => current.revisions!,
		canStartNow: () => options.canStartNow ?? true,
		select: (mode) => {
			calls.push(mode);
			const result = mode === "active" && options.startResult ? options.startResult : { ok: true, message: `State Flow ${mode}` };
			if (result.ok) current = { ...current, mode, startPending: false };
			return result;
		},
		deferStart: () => {
			calls.push("deferStart");
			current = { ...current, startPending: true };
		},
		cancelStart: () => {
			calls.push("cancelStart");
			current = { ...current, startPending: false };
		},
	};
	return { port, calls, read: () => current };
}

function fakeModules(failingSections = false) {
	type FakeSection = Parameters<NonNullable<StateFlowTelegramModules["sections"]>["registerTelegramSection"]>[0];
	const sections: FakeSection[] = [];
	const disposed: string[] = [];
	let sectionAttempts = 0;
	const modules: StateFlowTelegramModules = {
		sections: {
			registerTelegramSection(section) {
				sectionAttempts += 1;
				if (failingSections && sectionAttempts === 1) throw new Error("registry unavailable");
				sections.push(section);
				return () => disposed.push(`section:${section.id}`);
			},
		},
	};
	return { modules, sections, disposed };
}

function sectionContext(action: string, payload = "") {
	const edits: StateFlowTelegramView[] = [];
	const notices: Array<string | undefined> = [];
	const richMessages: unknown[] = [];
	const context = {
		action,
		payload,
		callbackData: (name: string, payload?: string) => `section:0:${name}${payload ? `:${payload}` : ""}`,
		edit: async (view: StateFlowTelegramView) => {
			edits.push(view);
		},
		openRich: async (message: unknown) => {
			richMessages.push(message);
		},
		answerCallback: async (text?: string) => {
			notices.push(text);
		},
	} as StateFlowTelegramCallbackContext;
	return { context, edits, notices, richMessages };
}

const telegramScopeChoices = Array.from({ length: 7 }, (_, mask) => captureScopeSelection(DEFAULT_SCOPE_SELECTION.filter((_, bit) => (mask + 1) & (1 << bit))));

test("Telegram inspection buttons and help follow all seven wanted selections in every mode", () => {
	for (const scopes of telegramScopeChoices) for (const mode of ["off", "passive", "active"] as const) {
		const supplied = [...scopes].reverse(), before = [...supplied];
		const view = buildStateFlowSectionView(snapshot({ mode, scopes: supplied as unknown as ScopeSelection }), (action, payload) => `${action}:${payload ?? ""}`);
		const rows = view.replyMarkup!.inline_keyboard;
		const expected = [...scopes, ...(scopes.length > 1 ? ["effective"] : [])];
		assert.deepEqual(rows[0].map(button => button.callback_data), ["noop:state", "off:", "memory:", "flow:"], "the mode row starts with its heading cell");
		assert.equal(rows[0][0].text, "STATE:");
		assert.deepEqual(rows.slice(1, -1).flat().map(button => button.callback_data), expected.map(scope => `inspect:${scope}`));
		assert.ok(rows.slice(1, -1).every(row => row.length > 0 && row.length <= 2));
		assert.equal(rows.at(-1)![0].callback_data, "help:");
		assert.equal(view.text.split("\n").length, 1, "selected scopes are only shown on their buttons");
		assert.doesNotMatch(view.text, /①|②|availability|shared across|Chat history/);
		const help = buildStateFlowSectionView(snapshot({ mode, scopes }), (action) => action, "help");
		assert.match(help.text, /^[^\n]+\n\n\S/);
		assert.match(view.text, /^<b>🌀 State:<\/b> <code>[a-z]+<\/code>$/);
		for (const owner of DEFAULT_SCOPE_SELECTION) assert.equal(help.text.includes(`<code>${owner}</code>:`), scopes.includes(owner));
		assert.equal(help.text.includes("<code>effective</code>:"), scopes.length > 1);
		assert.deepEqual(supplied, before);
	}
});

test("an inert row heading answers without changing the menu, memory or settings", async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "configured", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	const before = structuredClone(h.entries);
	const control = sectionContext("noop", "state");
	assert.equal(await sections[0]!.handleCallback!(control.context), "handled");
	assert.deepEqual(control.notices, [undefined], "the callback is answered silently");
	assert.equal(control.edits.length, 0, "a heading never re-renders or changes the menu");
	assert.deepEqual(h.entries, before);
	assert.equal(existsSync(join(h.repositoryRoot, "config.json")), false);
	assert.equal(h.activeTools.includes("state_flow_patch"), false);
});

test("help lists modes and scopes in the pi-telegram shape, then quotes its guidance", () => {
	const page = (overrides: Partial<StateFlowTelegramSnapshot>) => buildStateFlowSectionView(snapshot({ mode: "passive", defaultMode: "passive", canSelectScopes: true, ...overrides }), a => a, "help");
	const lines = (overrides: Partial<StateFlowTelegramSnapshot> = {}) => page(overrides).text.split("\n");
	const text = lines();
	assert.equal(text[0], "<b>🌀 Help</b>", "the title names only its own page, never a mode reading");
	assert.equal(text[1], "", "the heading keeps one blank line before the body");
	assert.equal(text.filter(line => line === "").length, 3, "one heading rule plus two group breaks");
	assert.equal(text.slice(1).some(line => /^<b>/.test(line)), false, "no section headings interrupt the lists");
	assert.equal(page({}).replyMarkup, undefined, "navigation is the transport's standard Back row");
	for (const view of ["main", "help"] as const) assert.doesNotMatch(buildStateFlowSectionView(snapshot({ mode: "passive", defaultMode: "passive" }), a => a, view).text, /·/, `${view} menu avoids the middle dot`);
	const entries = text.filter(line => line.startsWith("<code>-</code>"));
	const values = entries.map(line => line.slice("<code>-</code> <code>".length).split("</code>")[0]);
	assert.deepEqual(values, ["off", "memory", "flow", "global", "cwd", "session", "effective"], "lowercase monospace values in mode then scope order");
	for (const line of entries) assert.match(line, /^<code>-<\/code> <code>[a-z]+<\/code>: [a-z][^.]*\.$/);
	assert.equal(values.indexOf("effective"), values.indexOf("session") + 1, "Effective follows the scopes it merges");
	assert.match(text.join("\n"), /\n<blockquote>[\s\S]*✓[\s\S]*<\/blockquote>$/, "the guidance is one quote after the lists, not list entries");
	// Conditional guidance drops lines without adding or dropping blocks.
	const fixed = lines({ canSelectScopes: false, scopes: ["global"] });
	assert.equal(fixed.some(line => line.includes("✓")), false, "mixing is explained only where ✓/○ toggles exist");
	assert.equal(fixed.some(line => line.startsWith("<code>-</code> <code>effective")), false);
	assert.match(fixed.join("\n"), /\n<blockquote>[\s\S]*<\/blockquote>$/, "a host without scope toggles keeps the quote");
	assert.equal(lines({ defaultMode: undefined }).some(line => /<code>default<\/code>/.test(line)), false);
});

test("compact menu suppresses healthy diagnostics and keeps recovery warnings", () => {
	const healthy = { owners: { global: "available", cwd: "available", session: "available" }, effective: "available", inferenceBlocked: false } as const;
	const view = buildStateFlowSectionView(snapshot({ mode: "passive", defaultMode: "passive", canSelectScopes: true, availability: healthy }), a => a);
	assert.equal(view.text, "<b>🌀 State:</b> <code>memory</code>", "no scope line repeats the buttons");
	assert.equal(view.replyMarkup!.inline_keyboard[0][0].text, "STATE:");
	assert.equal(view.replyMarkup!.inline_keyboard[0][2].text, "🟡 Memory");
	assert.deepEqual(view.replyMarkup!.inline_keyboard[1]!.map(button => button.text), ["DEFAULT:", "⚫️ Off", "🟡 Memory", "⚫️ Flow"], "the default row mirrors the mode row");
	const problem = buildStateFlowSectionView(snapshot({ mode: "passive", availability: { ...healthy, effective: "unavailable", owners: { ...healthy.owners, cwd: "reset, not accepted" } } }), a => a);
	assert.match(problem.text, /CWD: reset, not accepted/);
	assert.doesNotMatch(problem.text, /Global: available/);
});

test("Telegram legacy snapshots default to all owners but malformed explicit scope choices never widen", () => {
	const cb = (action: string, payload?: string) => `${action}:${payload ?? ""}`;
	assert.deepEqual(buildStateFlowSectionView(snapshot(), cb), buildStateFlowSectionView(snapshot({ scopes: DEFAULT_SCOPE_SELECTION }), cb));
	for (const value of [null, [], ["global", "global"], ["foreign"], new Array(1), Object.setPrototypeOf(new Array(1), { 0: "cwd" })]) {
		let callbacks = 0;
		assert.throws(() => buildStateFlowSectionView(snapshot({ scopes: value as ScopeSelection }), () => { callbacks++; return "invalid"; }), /nonempty unique array/);
		assert.equal(callbacks, 0, "invalid choices must not create widened callback controls");
	}
});

test("stale excluded-owner and singleton Effective callbacks never reach legacy or asynchronous readers", async () => {
	for (const scopes of telegramScopeChoices) for (const asynchronous of [false, true]) {
		for (const target of [...DEFAULT_SCOPE_SELECTION, "effective"] as const) {
			if (target === "effective" ? scopes.length > 1 : scopes.includes(target)) continue;
			const { modules, sections } = fakeModules(), { port } = fakePort(snapshot({ scopes }));
			let reads = 0;
			port.state = () => { reads++; throw new Error("excluded reader"); };
			const adapter = createStateFlowTelegramAdapter({ load: async () => modules, port: asynchronous
				? { ...port, inspect: async () => { reads++; throw new Error("excluded inspector"); } } : port });
			await adapter.ensure();
			const action = sectionContext("inspect", target);
			assert.equal(await sections[0].handleCallback!(action.context), "handled");
			assert.equal(reads, 0);
			assert.equal(action.richMessages.length, 0);
			assert.match(action.notices[0]!, target === "effective" ? /at least two participating/ : /excluded from this menu/);
			assert.deepEqual(action.edits[0].replyMarkup, buildStateFlowSectionView(snapshot({ scopes }), action.context.callbackData).replyMarkup);
			adapter.dispose();
		}
	}
});

test("scope changes during acknowledgement or asynchronous inspection withdraw the obsolete view", async () => {
	for (const phase of ["acknowledgement", "inspection"] as const) {
		const { modules, sections } = fakeModules(), { port } = fakePort(snapshot());
		let scopes: ScopeSelection = ["global", "cwd"], reads = 0;
		const action = sectionContext("inspect", "effective");
		action.context.answerCallback = async notice => { action.notices.push(notice); if (phase === "acknowledgement") scopes = ["global"]; };
		const adapter = createStateFlowTelegramAdapter({ load: async () => modules, port: {
			...port, snapshot: () => snapshot({ scopes }), inspect: async () => {
				reads++; scopes = ["global"];
				return { state: { tactics: { obsolete: true } }, revisions: { global: 1, cwd: 2 } };
			},
		} });
		await adapter.ensure(); await sections[0].handleCallback!(action.context);
		assert.equal(reads, phase === "acknowledgement" ? 0 : 1);
		assert.deepEqual(action.notices, ["Reading State Flow memory"]);
		assert.equal(action.richMessages.length, 0);
		assert.match(action.edits[0].text, /inspection selection changed/);
		assert.deepEqual(action.edits[0].replyMarkup!.inline_keyboard.slice(1, -1).flat().map(button => button.callback_data), ["section:0:inspect:global"]);
		adapter.dispose();
	}
});

test("legacy Effective revision display includes only participating owners without reading excluded getters", async () => {
	const { modules, sections } = fakeModules(), { port } = fakePort(snapshot({ scopes: ["global", "cwd"] }));
	let excludedReads = 0;
	port.revisions = () => ({ global: 1, cwd: 2, get session(): number { excludedReads++; throw new Error("excluded revision"); } });
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure(); const action = sectionContext("inspect", "effective");
	await sections[0].handleCallback!(action.context);
	assert.equal(excludedReads, 0);
	assert.deepEqual(richMetadata(action.richMessages[0]!).revisions, { global: 1, cwd: 2 });
	adapter.dispose();
});

test("Telegram Help separates stored, Effective and Projected memory with precise composition wording", () => {
	for (const mode of ["off", "passive", "active"] as const) {
		const view = buildStateFlowSectionView({ mode, step: 0, bootstrap: false, startPending: false }, (a, p) => `${a}:${p ?? ""}`);
		for (const scopes of telegramScopeChoices) {
			const help = buildStateFlowSectionView(snapshot({ mode, scopes }), a => a, "help");
			assert.match(help.text, /Stored: one scope's own memory, read by its own button, lazy bodies included\./);
			assert.match(help.text, /Projected: memory prepared for the model; lazy keys without bodies, Memory omits the response, Flow may include it, Off nothing\./);
			assert.equal(help.text.includes("Effective: selected scopes composed in order."), scopes.length > 1, "Effective is explained only where it is offered");
			assert.match(help.text, scopes.length > 1
				? /<code>effective<\/code>: those scopes together, including lazy bodies\./
				: new RegExp(`<code>${scopes[0]}<\\/code>: this scope's own stored memory`));
			assert.doesNotMatch(help.text, /this is what reaches the agent|never a copy of one owner|what the agent receives/, "composed operator state is not automatic projection");
		}
		assert.doesNotMatch(view.text, /the agent can use it when memory is enabled and available/);
		assert.doesNotMatch(view.text, /global<\/code> → /);
		assert.equal(view.replyMarkup!.inline_keyboard[0]!.length, 4, "heading cell plus three modes"); assert.equal(view.replyMarkup!.inline_keyboard.flat().length, 9, "legacy port includes Help but no scope-selection chooser");
	}
});

test("Telegram section discovery covers the package and compiled sibling layouts", () => {
	const compiledUrl = new URL("../dist/lib/telegram.js", import.meta.url).href;
	assert.deepEqual(stateFlowTelegramSectionSpecifiers(compiledUrl), [
		"@llblab/pi-telegram/sections",
		new URL("../../pi-telegram/dist/api/sections.js", import.meta.url).href,
	]);
});

for (const recovery of ["active", "passive", "off"] as const) test(`failed Active stays visible and ${recovery} recovers through the runtime Telegram port`, async () => {
	const modules = fakeModules();
	const h = harness({ initializeRepository: false, telegram: { load: async () => modules.modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await h.commands.get("state").handler("flow", h.ctx);
	await h.tools.get("state_flow_patch")!.execute("seed", { session: { tactics: { private: 9 } } }, undefined, undefined, h.ctx);
	const files = () => captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const runtimePath = sessionRuntimePaths(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot).runtime;
	const original = readFileSync(runtimePath);
	// Foreign-owner evidence is unhealable: it stays blocked rather than being reset.
	const foreign = JSON.parse(original.toString());
	writeFileSync(runtimePath, JSON.stringify({ ...foreign, identity: { ...foreign.identity, cwd: "/foreign/owner" } }));
	let before = files();
	await h.handlers.get("session_tree")!({}, h.ctx);
	const section = modules.sections[0];
	assert.equal(section.getLabel!(), "🌀 State: flow (blocked) gcs");
	const view = await section.render(sectionContext("refresh").context);
	assert.match(view.text, /Inference blocked:/);
	assert.equal(view.replyMarkup!.inline_keyboard[0][3].text, "🟢 Flow");
	assert.deepEqual(files(), before);
	const blocked = new AbortController();
	await h.inferenceContext([], blocked);
	assert.equal(blocked.signal.aborted, true);
	writeFileSync(runtimePath, original);
	before = files();
	await section.handleCallback!(sectionContext(recovery).context);
	assert.equal(section.getLabel!(), `🌀 State: ${modeName(recovery)}${recovery === "off" ? "" : " gcs"}`);
	const permitted = new AbortController();
	await h.inferenceContext([], permitted);
	assert.equal(permitted.signal.aborted, false);
	if (recovery === "off") assert.deepEqual(files(), before, "Off releases inference only, not historical write authority");
	else assert.equal(h.readState(0, "session").tactics.private, 9, "Active and Passive accept current memory without claiming expired history");
});

test("main-menu section label uses the lowercase mode regardless of revisions or pending work", () => {
	for (const mode of ["off", "passive", "active"] as const) {
		for (const revisions of [undefined, { global: 15, cwd: 8, session: 31 }]) {
			assert.equal(formatStateFlowSectionLabel(snapshot({ mode, revisions, step: 7, bootstrap: true, startPending: true })), `🌀 State: ${modeName(mode)}${mode === "off" ? "" : " gcs"}`);
		}
	}
});

test("Rich inspection uses AX metadata for exact owner revisions and keeps the selected JSON blocks", () => {
	const state = { artifacts: {}, strategy: { evidence: true }, tactics: {}, intents: {}, response: "PRIVATE" };
	const revisions = { global: 15, cwd: 8, session: 31 };
	for (const scope of ["global", "cwd", "session", "effective"] as const) {
		const rich = renderStateFlowRichState(scope, revisions, state);
		const header = rich.blocks[0];
		assert.ok(header.type === "pre" && header.language === "yaml" && typeof header.text === "string");
		assert.deepEqual(readPresentation(`${header.text}\n{}`).metadata, {
			scope, availability: "available", revisions: scope === "effective" ? revisions : { [scope]: revisions[scope] },
		});
		assert.equal(JSON.stringify(rich).includes("PRIVATE"), scope === "effective" || scope === "session");
	}
	const empty = renderStateFlowRichState("cwd", revisions, {});
	assert.deepEqual(empty.blocks, [{ type: "pre", language: "yaml", text: "scope: cwd\navailability: available\nrevisions:\n  cwd: 8" }]);
});

test("section view uses capitalized radio modes with one semantic selected marker and direct scope actions", () => {
	const callbackData = (action: string, payload?: string) => `cb:${action}${payload ? `:${payload}` : ""}`;
	for (const mode of ["off", "passive", "active"] as const) {
		const view = buildStateFlowSectionView(snapshot({ mode, revisions: { global: 15, cwd: 8, session: 31 } }), callbackData);
		assert.equal(view.root, true, "the live menu is a section root, so it keeps the main-menu row");
		assert.ok(view.text.includes(`<code>${modeName(mode)}</code>`));
		assert.doesNotMatch(view.text, /Scopes: |Default: /, "no text repeats what the buttons show");
		assert.doesNotMatch(view.text, /② New sessions|Passive|Active/);
		assert.deepEqual(view.replyMarkup?.inline_keyboard, [[
			{ text: "STATE:", callback_data: "cb:noop:state" },
			{ text: `${mode === "off" ? "🟣" : "⚫️"} Off`, callback_data: "cb:off" },
			{ text: `${mode === "passive" ? "🟡" : "⚫️"} Memory`, callback_data: "cb:memory" },
			{ text: `${mode === "active" ? "🟢" : "⚫️"} Flow`, callback_data: "cb:flow" },
		], [
			{ text: "🌐 Global", callback_data: "cb:inspect:global" },
			{ text: "📂 CWD", callback_data: "cb:inspect:cwd" },
		], [
			{ text: "💬 Session", callback_data: "cb:inspect:session" },
			{ text: "🧬 Effective", callback_data: "cb:inspect:effective" },
		], [{ text: "ℹ️ Help", callback_data: "cb:help" }]]);
		const pending = buildStateFlowSectionView(snapshot({ mode, startPending: true }), callbackData);
		assert.deepEqual(pending.replyMarkup, view.replyMarkup);
		assert.match(pending.text, /Flow starts after the current run/);
	}
});

test("new-session settings, current modes and scope toggles are independent native actions", async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "configured", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	const section = sections[0]!;
	const click = async (action: string, payload = "") => {
		const control = sectionContext(action, payload);
		await section.handleCallback!(control.context);
		return control;
	};
	const before = structuredClone(h.entries);
	const help = await click("help");
	assert.match(help.edits[0].text, /saved memory and the conversation both reach the agent/);
	assert.notEqual(help.edits[0].root, true, "subpages keep the section root as their Back target");
	assert.equal(help.edits[0].replyMarkup, undefined, "the transport supplies the standard Back row");
	const menu = await click("open");
	const defaultRow = menu.edits[0].replyMarkup!.inline_keyboard[1]!;
	assert.deepEqual(defaultRow.map(button => button.text), ["DEFAULT:", "🟣 Off", "⚫️ Memory", "⚫️ Flow"], "the default row mirrors the mode row cell for cell");
	assert.equal(defaultRow[0]!.callback_data, "section:0:noop:default", "the heading cell does nothing");
	assert.deepEqual(defaultRow.slice(1).map(button => button.callback_data), ["section:0:default:off", "section:0:default:memory", "section:0:default:flow"]);
	assert.equal(menu.edits[0].replyMarkup!.inline_keyboard[0].length, 4, "the root keeps the transport's Main menu row");
	assert.deepEqual((await click("back")).edits[0], menu.edits[0], "keyboards sent before 4.0.3 still return home");
	// 4.0.2 keyboards still ask for the retired default submenu; the answer is local guidance.
	const retired = await click("defaults");
	assert.match(retired.notices[0]!, /Default/);
	assert.deepEqual(retired.edits[0], menu.edits[0]);
	assert.deepEqual(h.entries, before);
	assert.equal(h.activeTools.includes("state_flow_patch"), false);
	const path = join(h.repositoryRoot, "config.json");
	// Every default cell sets that value directly, so both rows stay a matrix.
	const pickDefault = async (mode: string, expected: string) => {
		const picked = await click("default", mode);
		assert.deepEqual(picked.notices, [expected]);
		return picked.edits[0].replyMarkup!.inline_keyboard[1]!;
	};
	assert.deepEqual((await pickDefault("memory", "New sessions: Memory")).map(button => button.text), ["DEFAULT:", "⚫️ Off", "🟡 Memory", "⚫️ Flow"]);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { mode: "memory" });
	assert.deepEqual((await pickDefault("flow", "New sessions: Flow")).map(button => button.text), ["DEFAULT:", "⚫️ Off", "⚫️ Memory", "🟢 Flow"]);
	assert.deepEqual((await pickDefault("off", "New sessions: Off")).map(button => button.text), ["DEFAULT:", "🟣 Off", "⚫️ Memory", "⚫️ Flow"]);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { mode: "off" }, "a direct pick writes the same value");
	const rows = menu.edits[0].replyMarkup!.inline_keyboard;
	assert.equal(rows[2]![2]!.callback_data, "section:0:scope:off-111-session");
	assert.equal(rows[2]!.length, 3);
	await click("scope", "off-111-session");
	assert.match((await click("scope", "off-111-global")).notices[0]!, /changed/);
	await click("scope", "off-110-global");
	assert.match((await click("scope", "off-010-cwd")).notices[0]!, /at least one/);
	assert.equal(existsSync(join(h.repositoryRoot, "checkpoint.json")), false);
	h.ctx.isIdle = () => false;
	const busy = await click("scope", "off-010-session");
	assert.match(busy.edits[0].text, /Wait for the current turn/);
	h.ctx.isIdle = () => true;
	const memory = await click("memory", "session");
	assert.equal(memory.edits[0].replyMarkup!.inline_keyboard[2][1].text, "✓ CWD");
	assert.equal(h.resolveSnapshot().config.mode, "passive");
	assert.equal(section.getLabel!(), "🌀 State: memory c");
	await click("flow");
	assert.equal(section.getLabel!(), "🌀 State: flow c");
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>flow c</dim>");
	assert.equal(h.resolveSnapshot().config.mode, "active");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { mode: "off" }, "session modes never touch the new-session default");
});

test("direct scope actions open one native Rich state tree and legacy Show state refreshes the flat menu", async () => {
	const state = { artifacts: { "/a": { description: "A" } }, strategy: { rule: true }, tactics: {}, intents: { current: "Validate release" }, response: "Done", lazy: { memory: ["retained"] } };
	const { modules, sections } = fakeModules();
	const { port } = fakePort(snapshot({ mode: "active" }));
	port.state = (scope) => ({ ...state, tactics: { scope } });
	port.revisions = () => ({ global: 15, cwd: 8, session: 31 });
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure();
	const chooser = sectionContext("show-state");
	assert.equal(await sections[0].handleCallback!(chooser.context), "handled");
	const rendered = await sections[0].render(chooser.context);
	assert.deepEqual(chooser.edits[0], rendered, "old keyboards no longer open a nested chooser");
	assert.deepEqual(rendered.replyMarkup?.inline_keyboard.slice(1, -1).map((row) => row.map((button) => button.callback_data)), [
		["section:0:inspect:global", "section:0:inspect:cwd"],
		["section:0:inspect:session", "section:0:inspect:effective"],
	]);
	const inspect = sectionContext("inspect", "effective");
	assert.equal(await sections[0].handleCallback!(inspect.context), "handled");
	assert.deepEqual(inspect.richMessages, [renderStateFlowRichState("effective", { global: 15, cwd: 8, session: 31 }, { ...state, tactics: { scope: "effective" } })]);
	assert.deepEqual(inspect.richMessages[0]?.blocks.map((block) => block.type), ["pre", "details", "details", "details", "details", "details", "details"]);
	assert.deepEqual(inspect.richMessages[0]?.blocks.slice(1).map((block) => "summary" in block ? block.summary : undefined), [
		{ type: "code", text: "intents" },
		{ type: "code", text: "strategy" },
		{ type: "code", text: "tactics" },
		{ type: "code", text: "artifacts" },
		{ type: "code", text: "response" },
		{ type: "code", text: "lazy" },
	]);
	assert.deepEqual(inspect.richMessages[0]?.blocks[1], {
		type: "details",
		summary: { type: "code", text: "intents" },
		blocks: [{ type: "pre", language: "json", text: '{\n  "current": "Validate release"\n}' }],
	});
	assert.deepEqual(inspect.richMessages[0]?.blocks[6], {
		type: "details",
		summary: { type: "code", text: "lazy" },
		blocks: [{ type: "pre", language: "json", text: '{\n  "memory": [\n    "retained"\n  ]\n}' }],
	});
	assert.equal(inspect.edits.length, 0);
	const back = sectionContext("back");
	assert.equal(await sections[0].handleCallback!(back.context), "handled");
	assert.match(back.edits[0].text, /^<b>🌀 State:/);
});

test("asynchronous inspection presents the captured revision with its data and revokes obsolete receipts", async () => {
	for (const outcome of ["accept", "revoked", "reject"] as const) {
		const { modules, sections } = fakeModules();
		const { port } = fakePort(snapshot({ mode: "active", revisions: { global: 99, cwd: 99, session: 99 } }));
		const controller = new AbortController();
		const state = { ...emptyState(), tactics: { observed: "coherent" } };
		const revisions = { global: 1, cwd: 2, session: 3 };
		const inspector = sectionContext("inspect", "effective");
		const adapter = createStateFlowTelegramAdapter({
			load: async () => modules,
			port: { ...port, inspect: async () => {
				assert.deepEqual(inspector.notices, ["Reading State Flow memory"], "acknowledge before storage can wait beyond callback lifetime");
				if (outcome === "reject") throw new Error("Inspection failed at <private&path>");
				if (outcome === "revoked") queueMicrotask(() => controller.abort(new Error("Inspection selection changed")));
				return { state, revisions, signal: controller.signal };
			} },
		});
		await adapter.ensure();
		await sections[0].handleCallback!(inspector.context);
		assert.deepEqual(inspector.notices, ["Reading State Flow memory"], "never answer an expired callback a second time");
		if (outcome === "accept") {
			assert.deepEqual(inspector.richMessages, [renderStateFlowRichState("effective", revisions, state)]);
			assert.equal(inspector.edits.length, 0);
		} else {
			assert.equal(inspector.richMessages.length, 0);
			assert.equal(inspector.edits.length, 1);
			assert.match(inspector.edits[0]!.text, outcome === "revoked" ? /Inspection selection changed/ : /Inspection failed at &lt;private&amp;path&gt;/);
			assert.match(inspector.edits[0]!.text, /\n\nInspection/);
		}
	}
});

for (const action of ["active", "passive", "off"] as const) test(`awaited ${action} controls acknowledge early, escape failures and discard obsolete views`, async () => {
	for (const outcome of ["accept", "reject", "revoked", "navigation", "dispose"] as const) {
		const { modules, sections } = fakeModules();
		const { port } = fakePort(snapshot({ mode: action === "active" ? "off" : "active" }));
		const receipt = new AbortController();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const control = sectionContext(action);
		const acknowledgement = `Switching to ${{ active: "Flow", passive: "Memory", off: "Off" }[action]}`;
		const adapter = createStateFlowTelegramAdapter({
			load: async () => modules,
			port: { ...port, inspect: () => ({ state: emptyState(), revisions: port.revisions!() }), select: async (mode) => {
				assert.equal(mode, action);
				assert.deepEqual(control.notices, [acknowledgement]);
				const result = port.select(mode);
				await gate;
				if (outcome === "reject") throw new Error("Control failed at <private&path>");
				if (outcome === "revoked") queueMicrotask(() => receipt.abort());
				return { ...result, signal: receipt.signal };
			} },
		});
		await adapter.ensure();
		const pending = sections[0].handleCallback!(control.context);
		await delay(10);
		assert.deepEqual(control.notices, [acknowledgement]);
		assert.equal(control.edits.length, 0);
		if (outcome === "navigation") await sections[0].handleCallback!(sectionContext("show-state").context);
		if (outcome === "dispose") adapter.dispose();
		release();
		await pending;
		assert.deepEqual(control.notices, [acknowledgement], "never answer an expired callback again");
		assert.equal(control.edits.length, outcome === "accept" || outcome === "reject" ? 1 : 0);
		if (outcome === "accept") assert.equal(control.edits[0]!.replyMarkup?.inline_keyboard[0].filter(({ text }) => /^[🟣🟡🟢]/u.test(text)).length, 1);
		if (outcome === "reject") assert.match(control.edits[0]!.text, /\n\nControl failed at &lt;private&amp;path&gt;$/);
		adapter.dispose();
	}
});

async function holdInspectionStorage(t: TestContext, root: string) {
	let enter!: () => void;
	let release!: () => void;
	const entered = new Promise<void>((resolve) => { enter = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const holder = withStorageTransaction(root, async () => { enter(); await gate; });
	t.after(async () => { release(); await holder; });
	await entered;
	return async () => { release(); await holder; };
}

async function restoredOffTelegramHarness(t: TestContext, busy: boolean, fenced = false) {
	const modules = fakeModules();
	const h = harness({ initializeRepository: false, mode: "active", telegram: { load: async () => modules.modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await delay(0);
	await h.tools.get("state_flow_patch")!.execute("seed", { session: { tactics: { retained: "PRIVATE" } } }, undefined, undefined, h.ctx);
	if (fenced) {
		const publication = t.mock.method(TemporalRuntime.prototype, "persistSelectedPassive", async () => { throw new Error("Controlled mode-persistence failure"); });
		await h.commands.get("state")!.handler("memory", h.ctx);
		publication.mock.restore();
	}
	await h.commands.get("state")!.handler("off", h.ctx);
	const operation = new AbortController();
	h.ctx.isIdle = () => !busy;
	Object.defineProperty(h.ctx, "signal", { get: () => busy ? operation.signal : undefined });
	if (busy) {
		h.beforeAgentStart("Continue the native run");
		const message = user("Continue the native run", Date.now());
		h.entries.push({ type: "message", message });
		await h.handlers.get("message_end")!({ message }, h.ctx);
	}
	t.after(async () => { await h.handlers.get("session_shutdown")!({ reason: "quit" }, h.ctx); });
	assert.equal(modules.sections[0]!.getLabel!(), "🌀 State: off");
	return { h, section: modules.sections[0]! };
}

for (const busy of [false, true]) for (const fenced of [false, true]) test(`restored-memory Passive refreshes its first Telegram click (busy=${busy}, fenced=${fenced})`, async (t) => {
	const { h, section } = await restoredOffTelegramHarness(t, busy, fenced);
	for (const press of [1, 2]) {
		const control = sectionContext("passive");
		assert.equal(await section.handleCallback!(control.context), "handled");
		assert.equal(section.getLabel!(), "🌀 State: memory gcs");
		assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>memory gcs</dim>");
		assert.equal(control.edits.length, 1, `click ${press} must update the accepted mode without a repeat`);
		assert.equal(control.edits[0]!.replyMarkup!.inline_keyboard[0][2].text, "🟡 Memory");
		assert.deepEqual(control.notices, ["Switching to Memory"]);
		assert.equal(h.readState(0, "session").tactics.retained, "PRIVATE");
	}
});

for (const superseding of ["off", "active", "tree", "off-passive", "shutdown"] as const) test(`accepted Passive Telegram receipt is revoked by ${superseding} during acknowledgement`, async (t) => {
	const { h, section } = await restoredOffTelegramHarness(t, true);
	const control = sectionContext("passive");
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	t.after(release);
	control.context.answerCallback = async (notice) => { control.notices.push(notice); await gate; };
	const selecting = section.handleCallback!(control.context);
	await delay(0);
	// Join the same in-flight acceptance (or its already-accepted no-op) without a second Telegram interaction.
	await h.commands.get("state")!.handler("memory", h.ctx);
	await delay(0);
	assert.equal(section.getLabel!(), "🌀 State: memory gcs");
	assert.deepEqual(control.edits, []);
	if (superseding === "tree") await h.handlers.get("session_tree")!({}, h.ctx);
	else if (superseding === "shutdown") await h.handlers.get("session_shutdown")!({ reason: "quit" }, h.ctx);
	else {
		await h.commands.get("state")!.handler(superseding === "active" ? "flow" : "off", h.ctx);
		if (superseding === "off-passive") await h.commands.get("state")!.handler("memory", h.ctx);
	}
	release();
	assert.equal(await selecting, "handled");
	assert.deepEqual(control.edits, [], "an old accepted receipt cannot overwrite a newer selection, even the same mode");
});

for (const superseded of [false, true]) test(`pre-runtime Telegram Passive reports only its current successful selection (superseded=${superseded})`, async (t) => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "off", telegram: { load: async () => modules } });
	writeGlobalState({ ...emptyState(), tactics: { retained: "SHARED" } }, h.repositoryRoot);
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	const files = () => captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const before = files();
	const release = await holdInspectionStorage(t, h.repositoryRoot);
	const passive = sectionContext("passive");
	let ended = false;
	const selecting = Promise.resolve(sections[0]!.handleCallback!(passive.context)).then(() => { ended = true; });
	await delay(40);
	assert.equal(ended, false);
	assert.deepEqual(passive.notices, ["Switching to Memory"]);
	assert.equal(h.activeTools.includes("state_flow_patch"), true);
	assert.deepEqual(h.entries.at(-1)!.data, nativePolicyMarker("harness-session", "off"), "pending observation does not claim accepted Passive persistence");
	assert.deepEqual(files(), before);
	if (superseded) await h.commands.get("state")!.handler("off", h.ctx);
	const entries = structuredClone(h.entries);
	await release();
	await selecting;
	assert.equal(h.activeTools.includes("state_flow_patch"), !superseded);
	assert.deepEqual(files(), before, "selecting Passive must not initialize semantic storage");
	if (superseded) assert.deepEqual(h.entries, entries, "withdrawn shared observation cannot append a marker");
	else {
		assert.deepEqual(h.entries.slice(0, -1), entries);
		assert.deepEqual(h.entries.at(-1)!.data, nativePolicyMarker("harness-session", "passive"));
	}
	if (superseded) {
		assert.deepEqual(passive.edits, [], "a withdrawn operation must not present success or overwrite the new menu");
		assert.equal(h.handlers.get("context")!({ messages: [] }, h.ctx), undefined);
	} else {
		assert.equal(h.readState(0, "global").tactics.retained, "SHARED");
		assert.equal(passive.edits.length, 1);
		assert.equal(passive.edits[0]!.replyMarkup?.inline_keyboard[0][2].text, "🟡 Memory");
		assert.doesNotMatch(passive.edits[0]!.text, /\n\nState Flow passive$/);
		assert.doesNotMatch(passive.edits[0]!.text, /superseded|failed/);
	}
});

for (const active of [false, true]) test(`Telegram inspection awaits a current cohort without publication or private leakage (active=${active})`, async (t) => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: active ? "active" : "off", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	if (active) await h.tools.get("state_flow_patch")!.execute("private", { session: { tactics: { private: "LOCAL" } } }, undefined, undefined, h.ctx);
	await new TemporalRuntime(h.ctx.cwd, "peer", h.repositoryRoot).withSelectedFirstPatchTransaction(DEFAULT_SCOPE_SELECTION, emptySnapshot("active"), (tx) => {
		const stage = stageSelectedScopePatches(tx, {
			global: { tactics: { global: "LATEST-G" } }, cwd: { tactics: { cwd: "LATEST-C" } }, session: { tactics: { private: "FOREIGN-PRIVATE" } },
		}, [], tx.causalBasis);
		commitSelectedTransition(tx.snapshot, tx, stage, (accepted, next) => tx.publish(next, accepted), tx.causalBasis);
	}, () => {}, undefined, true);
	const before = captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const entries = structuredClone(h.entries);
	const release = await holdInspectionStorage(t, h.repositoryRoot);
	const inspect = sectionContext("inspect", "effective");
	let ended = false;
	const pending = Promise.resolve(sections[0].handleCallback!(inspect.context)).then(() => { ended = true; });
	await delay(40);
	assert.equal(ended, false);
	assert.deepEqual(inspect.notices, ["Reading State Flow memory"]);
	assert.equal(inspect.richMessages.length, 0);
	assert.deepEqual(h.entries, entries);
	await release();
	await pending;
	if (active) {
		assert.equal(inspect.edits.length, 0);
		assert.equal(inspect.richMessages.length, 1);
		const rendered = JSON.stringify(inspect.richMessages);
		for (const value of ["LATEST-G", "LATEST-C", "LOCAL"]) assert.ok(rendered.includes(value), value);
		assert.deepEqual(richMetadata(inspect.richMessages[0]!).revisions, { global: 1, cwd: 1, session: 1 });
		assert.equal(rendered.includes("FOREIGN-PRIVATE"), false);
	} else {
		assert.equal(inspect.richMessages.length, 0, "shared data cannot prove an unacquired private layer is empty");
		assert.match(inspect.edits[0]!.text, /Selected State Flow current session authority is unavailable/);
	}
	assert.deepEqual(captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot), before);
	assert.deepEqual(h.entries, entries);
});

for (const boundary of ["stop", "off", "session_tree", "session_shutdown"] as const) test(`Telegram inspection withdraws at ${boundary} without presenting a stale owner`, { timeout: 5_000 }, async (t) => {
	let selection: Promise<unknown> | undefined;
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "active", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	const before = captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const release = await holdInspectionStorage(t, h.repositoryRoot);
	const inspect = sectionContext("inspect", "effective");
	let ended = false;
	const pending = Promise.resolve(sections[0].handleCallback!(inspect.context)).then(() => { ended = true; });
	await delay(40);
	assert.equal(ended, false);
	if (boundary === "stop") {
		const cancellation = new AbortController();
		const stopping = h.commands.get("state")!.handler("memory", { ...h.ctx, signal: cancellation.signal });
		cancellation.abort();
		await stopping;
	}
	else if (boundary === "off") await h.commands.get("state")!.handler("off", h.ctx);
	else {
		if (boundary === "session_tree") h.ctx.sessionManager.getBranch = () => [];
		selection = Promise.resolve(h.handlers.get(boundary)!({}, h.ctx));
	}
	const entries = structuredClone(h.entries);
	await Promise.race([pending, delay(1_000).then(() => assert.fail("obsolete inspection did not withdraw"))]);
	assert.equal(readFileSync(join(h.repositoryRoot, ".state-flow-publication.lock"), "utf8"), `${process.pid}\n`);
	assert.equal(inspect.richMessages.length, 0);
	if (boundary === "session_shutdown") assert.equal(inspect.edits.length, 0, "a disposed section cannot edit the old menu");
	else assert.match(inspect.edits[0]!.text, /inspection was cancelled; select the scope again/);
	assert.deepEqual(inspect.notices, ["Reading State Flow memory"]);
	await release();
	await selection;
	const after = captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	if (boundary === "session_tree") assertNativeModeOnlyChange(after, before, sessionRuntimePaths(h.ctx.cwd, "harness-session", h.repositoryRoot).config, "passive");
	else assert.deepEqual(after, before);
	if (boundary === "session_tree") assertTreePolicyCheckpoint(h.entries, entries);
	else assert.deepEqual(h.entries, entries);
	if (boundary === "stop") {
		await assert.rejects(h.tools.get("state_flow_patch")!.execute("fenced", { session: { tactics: { unsafe: true } } }, undefined, undefined, h.ctx), /Memory writes paused after mode change/);
	}
});

test("Telegram Off remains responsive without acquiring publication and repeated callbacks are native-inert", { timeout: 5_000 }, async (t) => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "active", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	const before = captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const release = await holdInspectionStorage(t, h.repositoryRoot);
	const publication = t.mock.method(TemporalRuntime.prototype, "persistSelectedPassive");
	const first = sectionContext("off");
	const stopping = sections[0].handleCallback!(first.context);
	await delay(40);
	assert.deepEqual(first.notices, ["Switching to Off"]);
	assert.equal(first.edits.length, 1);
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>off</dim>");
	assert.equal(sections[0].getLabel!(), "🌀 State: off");
	assert.deepEqual(captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot), before);
	const repeated = sectionContext("off");
	const repeat = sections[0].handleCallback!(repeated.context);
	await delay(10);
	await release();
	await Promise.all([stopping, repeat]);
	assert.equal(publication.mock.calls.length, 0);
	assert.equal(first.edits.length, 1, "the first native choice was already accepted before the repeat");
	assert.deepEqual(repeated.notices, ["Switching to Off"]);
	assert.match(repeated.edits[0]!.text, /<code>off<\/code>/);
	assert.doesNotMatch(repeated.edits[0]!.text, /\n\nState Flow off$/);
	assert.notEqual(h.resolveSnapshot().config.mode, "active");
});

for (const next of ["passive", "active", "expired"] as const) test(`Off inspection reads current private bytes without acquiring policy; later selection uses current memory (next=${next})`, async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "active", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	await h.tools.get("state_flow_patch")!.execute("initial", { global: { tactics: { global: "GLOBAL" } }, cwd: { tactics: { cwd: "CWD" } }, session: { tactics: { private: "SELECTED-OLD" } } }, undefined, undefined, h.ctx);
	const peer = new TemporalRuntime(h.ctx.cwd, "harness-session", h.repositoryRoot);
	await peer.withSelectedCurrentTransaction(DEFAULT_SCOPE_SELECTION, (current, publish) => { publish(current); }, () => {});
	await h.commands.get("state")!.handler("off", h.ctx);
	const advances = next === "expired" ? 9 : 1;
	for (let index = 1; index <= advances; index++) await peer.withSelectedPatchTransaction((tx) => {
		const stage = stageSelectedScopePatches(tx, { session: { tactics: { private: `CURRENT-${index}` } } }, [], tx.causalBasis);
		commitSelectedTransition(tx.snapshot, tx, stage, (accepted, snapshot) => tx.publish(snapshot, accepted), tx.causalBasis);
	}, () => {});
	const entries = structuredClone(h.entries), files = captureTemporalFileBases(h.ctx.cwd, "harness-session", h.repositoryRoot);
	for (const scope of ["global", "cwd", "session", "effective"]) {
		const inspect = sectionContext("inspect", scope);
		await sections[0].handleCallback!(inspect.context);
		assert.equal(inspect.richMessages.length, 1, scope);
		const rendered = JSON.stringify(inspect.richMessages);
		assert.ok(rendered.includes(scope === "global" ? "GLOBAL" : scope === "cwd" ? "CWD" : `CURRENT-${advances}`));
		assert.equal(rendered.includes("SELECTED-OLD"), false);
		if (scope === "effective") assert.deepEqual(richMetadata(inspect.richMessages[0]!).revisions, { global: 1, cwd: 1, session: advances + 1 });
		assert.throws(() => h.readState(), /temporal runtime is unavailable/, "operator reads cannot install the model cache");
	}
	assert.equal(h.activeTools.includes("state_flow_read"), false);
	assert.equal(h.handlers.get("context")!({ messages: [] }, h.ctx), undefined);
	assert.deepEqual(h.entries, entries);
	assert.deepEqual(captureTemporalFileBases(h.ctx.cwd, "harness-session", h.repositoryRoot), files);
	await h.commands.get("state")!.handler(next === "active" ? "flow" : "memory", h.ctx);
	// Memory is always the current JSON state, whatever Pi step recorded the mode.
	assert.equal(h.readState(0, "session").tactics.private, next === "expired" ? "CURRENT-9" : "CURRENT-1");
});

for (const fault of ["missing", "malformed", "pending-fork"] as const) test(`Off private/Effective inspection rejects unproven current memory (fault=${fault})`, async () => {
	const { modules, sections } = fakeModules();
	const source = harness({ initializeRepository: false, mode: "active" });
	await source.handlers.get("session_start")!({ reason: "new" }, source.ctx);
	await source.tools.get("state_flow_patch")!.execute("parent", { global: { tactics: { shared: "SHARED" } }, session: { tactics: { private: "FOREIGN-PRIVATE" } } }, undefined, undefined, source.ctx);
	const id = fault === "malformed" ? "harness-session" : "unacquired-child";
	const h = harness({ initializeRepository: false, cwd: source.ctx.cwd, repositoryRoot: source.repositoryRoot, sessionId: id, telegram: { load: async () => modules } });
	if (fault === "malformed") writeFileSync(sessionRuntimePaths(h.ctx.cwd, id, h.repositoryRoot).runtime, "malformed runtime");
	if (fault === "pending-fork") h.entries.push({ type: "custom", customType: "state-flow-passive-stop", data: { ...nativePolicyMarker(id, "off"), at: Date.now(), memoryDeferred: true, forkPending: true } });
	await h.handlers.get("session_start")!({ reason: "resume" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	const files = captureTemporalFileBases(h.ctx.cwd, id, h.repositoryRoot), entries = structuredClone(h.entries);
	for (const scope of ["session", "effective"]) {
		const inspect = sectionContext("inspect", scope);
		await sections[0].handleCallback!(inspect.context);
		assert.equal(inspect.richMessages.length, 0);
		assert.equal(inspect.edits.length, 1);
		assert.doesNotMatch(JSON.stringify(inspect.edits), /FOREIGN-PRIVATE/);
	}
	const shared = sectionContext("inspect", "global");
	await sections[0].handleCallback!(shared.context);
	assert.match(JSON.stringify(shared.richMessages), /SHARED/);
	assert.throws(() => h.readState(), /temporal runtime is unavailable/);
	assert.deepEqual(h.entries, entries);
	assert.deepEqual(captureTemporalFileBases(h.ctx.cwd, id, h.repositoryRoot), files);
});

test("Telegram can inspect independently proved private memory under an Active fence without showing partial Effective", async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "active", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await h.tools.get("state_flow_patch")!.execute("private", { session: { tactics: { proof: "LEGITIMATE-PRIVATE" } } }, undefined, undefined, h.ctx);
	const { cwd, sessionManager } = h.ctx, id = sessionManager.getSessionId();
	const shared = temporalScopePaths(cwd, id, "global", h.repositoryRoot);
	writeFileSync(shared.meta, JSON.stringify({ ...JSON.parse(readFileSync(shared.meta, "utf8")), version: 99 }));
	const before = captureTemporalFileBases(cwd, id, h.repositoryRoot);
	await h.handlers.get("session_tree")!({}, h.ctx);
	await new Promise(resolve => setImmediate(resolve));
	const effective = sectionContext("inspect", "effective");
	await sections[0].handleCallback!(effective.context);
	assert.equal(effective.richMessages.length, 0);
	assert.match(effective.edits[0]!.text, /Effective memory unavailable/);
	assert.match(effective.edits[0]!.text, /Inference blocked/);
	const privateOwner = sectionContext("inspect", "session");
	await sections[0].handleCallback!(privateOwner.context);
	assert.match(JSON.stringify(privateOwner.richMessages), /LEGITIMATE-PRIVATE/);
	assert.throws(() => h.readState(0, "session"), /unavailable/);
	assert.match(h.statuses.at(-1) ?? "", /flow \(blocked\)/);
	assert.deepEqual(captureTemporalFileBases(cwd, id, h.repositoryRoot), before);
});

test("Telegram Passive Effective rechecks that Session is still deliberately unacquired", async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "passive", telegram: { load: async () => modules } });
	writeGlobalState({ strategy: { proof: "SHARED-ONLY" } }, h.repositoryRoot);
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise(resolve => setImmediate(resolve));
	const shown = sectionContext("inspect", "effective");
	await sections[0].handleCallback!(shown.context);
	assert.match(JSON.stringify(shown.richMessages), /SHARED-ONLY/);
	const { cwd, sessionManager } = h.ctx, id = sessionManager.getSessionId();
	const peer = new TemporalRuntime(cwd, id, h.repositoryRoot);
	await peer.withSelectedFirstPatchTransaction(["global", "cwd", "session"], emptySnapshot("passive"), tx => tx.publish(tx.snapshot), () => {}, undefined, true);
	const privatePaths = temporalScopePaths(cwd, id, "session", h.repositoryRoot);
	writeFileSync(privatePaths.checkpoint, "{malformed now-required private proof");
	const before = captureTemporalFileBases(cwd, id, h.repositoryRoot);
	const refused = sectionContext("inspect", "effective");
	await sections[0].handleCallback!(refused.context);
	assert.equal(refused.richMessages.length, 0);
	assert.match(refused.edits[0]!.text, /requires current acquired or deferred Session proof/);
	assert.deepEqual(captureTemporalFileBases(cwd, id, h.repositoryRoot), before);
});

test("Telegram distinguishes proven absence from malformed memory without inventing a Rich state", async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, telegram: { load: async () => modules } });
	rmSync(h.repositoryRoot, { recursive: true });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	const missing = sectionContext("inspect", "global");
	await sections[0].handleCallback!(missing.context);
	assert.equal(existsSync(h.repositoryRoot), false);
	assert.equal(missing.richMessages.length, 0);
	assert.match(missing.edits[0]!.text, /global memory is absent/);
	writeGlobalState(emptyState(), h.repositoryRoot);
	writeFileSync(join(h.repositoryRoot, "patches.jsonl"), "invalid\n");
	const before = captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const malformed = sectionContext("inspect", "global");
	await sections[0].handleCallback!(malformed.context);
	assert.equal(malformed.richMessages.length, 0);
	assert.match(malformed.edits[0]!.text, /invalid|Invalid/);
	assert.deepEqual(captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot), before);
	assert.deepEqual(h.entries.map(({ data }) => data), [nativePolicyMarker("harness-session", "off")]);
});

test("Telegram can load shared state for inspection when passive model tools are disabled", async () => {
	type RegisteredSection = Parameters<NonNullable<StateFlowTelegramModules["sections"]>["registerTelegramSection"]>[0];
	const sections: RegisteredSection[] = [];
	const h = harness({
		mode: "off",
		telegram: { load: async () => ({ sections: { registerTelegramSection(section) { sections.push(section); return () => {}; } } }) },
	});
	writeGlobalState({ ...emptyState(), tactics: { transportObservation: "available" } }, h.repositoryRoot);
	const before = captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	const inspect = sectionContext("inspect", "global");
	assert.equal(await sections[0].handleCallback!(inspect.context), "handled");
	assert.equal(inspect.notices[0], "Reading State Flow memory");
	assert.match(JSON.stringify(inspect.richMessages), /transportObservation/);
	assert.match(JSON.stringify(inspect.richMessages), /available/);
	assert.deepEqual(captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot), before);
});

test("Telegram Passive reports local success after CAS failure and inspects current memory without clearing its fence", async () => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, mode: "active", telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	await h.tools.get("state_flow_patch")!.execute("remember", {
		global: { tactics: { storedGlobal: true } }, cwd: { tactics: { storedCwd: true } }, session: { tactics: { storedSession: true } },
	}, undefined, undefined, h.ctx);
	const peer = harness({ initializeRepository: false, repositoryRoot: h.repositoryRoot });
	peer.entries.push(...structuredClone(h.entries));
	await peer.handlers.get("session_start")!({ reason: "resume" }, peer.ctx);
	await peer.tools.get("state_flow_patch")!.execute("peer", { session: { tactics: { other: true } } }, undefined, undefined, peer.ctx);
	const files = () => captureTemporalFileBases(h.ctx.cwd, h.ctx.sessionManager.getSessionId(), h.repositoryRoot);
	const before = files();
	const stop = sectionContext("passive");
	assert.equal(await sections[0].handleCallback!(stop.context), "handled");
	assert.deepEqual(stop.notices, ["Switching to Memory"]);
	assert.match(stop.edits[0]!.text, /memory mode; memory writes paused/);
	assert.match(h.statuses.at(-1)!, /memory/);
	for (const scope of ["global", "cwd", "session", "effective"]) {
		const inspect = sectionContext("inspect", scope);
		assert.equal(await sections[0].handleCallback!(inspect.context), "handled");
		assert.equal(inspect.notices[0], "Reading State Flow memory");
		assert.match(JSON.stringify(inspect.richMessages), /stored/);
		if (scope === "session" || scope === "effective") assert.match(JSON.stringify(inspect.richMessages), /other/, "operator reads current peer-accepted memory, not a stale cache fallback");
	}
	assert.deepEqual(files(), before);
});

test("Rich state inspection omits absent fields and empty responses instead of inventing placeholders", () => {
	const revisions = { global: 0, cwd: 0, session: 0 };
	for (const state of [{}, { response: "" }]) {
		assert.equal(renderStateFlowRichState("session", revisions, state).blocks.length, 1);
	}
	const visible = renderStateFlowRichState("effective", revisions, { tactics: { present: true }, response: "" });
	assert.equal(visible.blocks.length, 2);
	assert.match(JSON.stringify(visible), /present/);
	assert.doesNotMatch(JSON.stringify(visible), /response|artifacts|lazy/);
});

test("Rich state inspection keeps complete literal JSON when it fits the message", () => {
	const revisions = { global: 1, cwd: 2, session: 3 };
	for (const value of [{ note: 'Newline:\nQuote: " and backslash: \\ 🌀', detail: "long ".repeat(2_000) }, '"'.repeat(900), "🌀".repeat(8_000)]) {
		const state = { lazy: value };
		const before = structuredClone(state);
		const message = renderStateFlowRichState("effective", revisions, state);
		const field = message.blocks[1]!;
		assert.equal(field.type, "details");
		if (field.type !== "details") assert.fail("Expected details");
		assert.deepEqual(field.blocks, [{ type: "pre", language: "json", text: JSON.stringify(value, null, 2) }]);
		assert.deepEqual(state, before);
	}
});

test("Oversized Rich state preserves complete JSON lines and reports the first omitted line", () => {
	for (const char of ['"', "\\", "\n", "🌀"]) {
		const strategy = { note: char.repeat(1_500) };
		const lazy = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`key${index}`, char.repeat(40)]));
		const message = renderStateFlowRichState("effective", { global: 12, cwd: 7, session: 9 }, {
			strategy, tactics: { first: true, huge: char.repeat(40_000) }, response: char.repeat(40_000), lazy,
		});
		assert.ok(JSON.stringify(message).length <= 32_768, JSON.stringify(char));
		const [strategyField, tacticsField, responseField, lazyField] = message.blocks.slice(1);
		for (const field of [strategyField, tacticsField, responseField, lazyField]) assert.equal(field?.type, "details");
		if (strategyField?.type !== "details" || tacticsField?.type !== "details" || responseField?.type !== "details" || lazyField?.type !== "details") assert.fail("Expected state fields");
		assert.deepEqual(strategyField.blocks, [{ type: "pre", language: "json", text: JSON.stringify(strategy, null, 2) }]);
		assert.deepEqual(tacticsField.blocks, [
			{ type: "pre", language: "json", text: '{\n  "first": true,' },
			{ type: "pre", text: "Truncated preview — omitted from line 3." },
		]);
		assert.deepEqual(responseField.blocks, [{ type: "pre", text: "Truncated preview — omitted from line 1." }]);
		const [preview, notice] = lazyField.blocks;
		if (preview?.type !== "pre" || typeof preview.text !== "string") assert.fail("Expected literal JSON preview");
		const shown = preview.text.split("\n");
		const full = JSON.stringify(lazy, null, 2).split("\n");
		assert.ok(shown.length > 2 && shown.length < full.length);
		assert.deepEqual(shown, full.slice(0, shown.length));
		assert.deepEqual(notice, { type: "pre", text: `Truncated preview — omitted from line ${shown.length + 1}.` });
	}
});

test("adapter registers the section once and disposes idempotently", async () => {
	const { modules, sections, disposed } = fakeModules();
	const { port } = fakePort(snapshot({ mode: "active", revisions: { global: 2, cwd: 3, session: 4 } }));
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	assert.equal(await adapter.ensure(), true);
	assert.equal(sections.length, 1);
	assert.equal(sections[0].id, "@llblab/pi-state-flow");
	assert.equal(await adapter.ensure(), true);
	assert.equal(sections.length, 1);
	adapter.dispose();
	assert.deepEqual(disposed, ["section:@llblab/pi-state-flow"]);
	assert.equal(await adapter.ensure(), true);
	assert.equal(sections.length, 2);
});

test("adapter fails open without a transport and retries a not-ready registry", async () => {
	const { modules, sections } = fakeModules(true);
	const { port } = fakePort(snapshot());
	let available = false;
	const adapter = createStateFlowTelegramAdapter({
		port,
		load: async () => {
			if (!available) throw new Error("pi-telegram is absent");
			return modules;
		},
	});
	assert.equal(await adapter.ensure(), false);
	assert.equal(sections.length, 0);
	available = true;
	assert.equal(await adapter.ensure(), false);
	assert.equal(sections.length, 0);
	assert.equal(await adapter.ensure(), true);
	assert.equal(sections.length, 1);
});

test("start applies immediately when idle and edits the refreshed view", async () => {
	const { modules, sections } = fakeModules();
	const { port, calls } = fakePort(snapshot());
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure();
	const { context, edits, notices } = sectionContext("active");
	assert.equal(await sections[0].handleCallback!(context), "handled");
	assert.deepEqual(calls, ["active"]);
	assert.deepEqual(notices, [undefined]);
	assert.equal(edits.length, 1);
	assert.match(edits[0].text, /^<b>🌀 State:<\/b>/);
	assert.equal(edits[0].replyMarkup?.inline_keyboard[0][3].text, "🟢 Flow");
});

test("callback diagnostics retain long-path causes within Telegram's 200-character limit", async () => {
	const path = `/store/${"long directory/".repeat(40)}.state-flow-publication.lock`;
	for (const action of ["active", "off", "inspect"]) {
		const { modules, sections } = fakeModules();
		const { port } = fakePort(snapshot());
		const cause = new Error(`EEXIST: file already exists, open '${path}'`);
		const failure = new Error(`State Flow publication lock is unavailable at ${JSON.stringify(path)}`, { cause });
		if (action === "inspect") port.state = () => { throw failure; };
		else if (action === "off") port.select = () => { throw failure; };
		else port.select = () => ({ ok: false, message: `State Flow activation failed: ${failure.message}: ${cause.message}` });
		const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
		await adapter.ensure();
		const { context, notices, edits } = sectionContext(action, "session");
		assert.equal(await sections[0].handleCallback!(context), "handled");
		assert.equal(notices.length, 1);
		const text = notices[0]!;
		assert.ok(text.length <= 200 && !text.includes("\n"));
		assert.match(text, /publication lock is unavailable/);
		assert.match(text, /EEXIST: file already exists/);
		assert.match(text, /\.state-flow-publication\.lock/);
		assert.equal(edits.length, 1);
		adapter.dispose();
	}
});

test("start defers while a run is active and reports a pending intent", async () => {
	const { modules, sections } = fakeModules();
	const { port, calls } = fakePort(snapshot(), { canStartNow: false });
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure();
	const { context, edits, notices } = sectionContext("active");
	assert.equal(await sections[0].handleCallback!(context), "handled");
	assert.deepEqual(calls, ["deferStart"]);
	assert.deepEqual(notices, ["Flow starts after the current run"]);
	assert.match(edits[0].text, /^<b>🌀 State:<\/b>/);
	assert.deepEqual(edits[0].replyMarkup?.inline_keyboard[0], [
		{ text: "STATE:", callback_data: "section:0:noop:state" },
		{ text: "🟣 Off", callback_data: "section:0:off" }, { text: "⚫️ Memory", callback_data: "section:0:memory" }, { text: "⚫️ Flow", callback_data: "section:0:flow" },
	]);
});

test("off routes while legacy start/stop/cancel/refresh actions stay harmless", async () => {
	const { modules, sections } = fakeModules();
	const { port, calls, read } = fakePort(snapshot({ mode: "active", revisions: { global: 5, cwd: 4, session: 3 } }));
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure();

	const stop = sectionContext("off");
	assert.equal(await sections[0].handleCallback!(stop.context), "handled");
	assert.deepEqual(calls, ["off"]);
	assert.deepEqual(stop.notices, [undefined]);
	assert.equal(read().mode, "off");
	for (const action of ["start", "stop"]) {
		assert.equal(await sections[0].handleCallback!(sectionContext(action).context), "handled");
		assert.deepEqual(calls, ["off"], "obsolete callbacks must not silently select another mode");
	}

	const cancel = sectionContext("cancel");
	assert.equal(await sections[0].handleCallback!(cancel.context), "handled");
	assert.deepEqual(calls, ["off", "cancelStart"]);
	assert.equal(cancel.notices[0], "Pending start cancelled");

	const refresh = sectionContext("refresh");
	assert.equal(await sections[0].handleCallback!(refresh.context), "handled");
	assert.deepEqual(calls, ["off", "cancelStart"]);
	assert.deepEqual(refresh.notices, [undefined]);
	assert.equal(refresh.edits.length, 1);

	const unknown = sectionContext("explode");
	assert.equal(await sections[0].handleCallback!(unknown.context), "pass");
	assert.equal(unknown.edits.length, 0);
});

test("start failure surfaces the control message without corrupting the menu", async () => {
	const { modules, sections } = fakeModules();
	const { port } = fakePort(snapshot(), { startResult: { ok: false, message: "Selected branch revision is unavailable\n\nRetry after recovery" } });
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure();
	const { context, edits, notices } = sectionContext("active");
	assert.equal(await sections[0].handleCallback!(context), "handled");
	assert.deepEqual(notices, ["Selected branch revision is unavailable Retry after recovery"]);
	assert.match(edits[0].text, /^<b>🌀 State:<\/b>/);
	assert.equal(edits[0].replyMarkup?.inline_keyboard[0][1].text, "🟣 Off");
});

test("render and dynamic label always read the live snapshot", async () => {
	const { modules, sections } = fakeModules();
	const { port } = fakePort(snapshot());
	const adapter = createStateFlowTelegramAdapter({ port, load: async () => modules });
	await adapter.ensure();
	const section = sections[0];
	const renderContext = { callbackData: (action: string) => `cb:${action}` } as StateFlowTelegramSectionContext;
	assert.equal(section.getLabel!(), "🌀 State: off");
	assert.equal((await section.render(renderContext)).replyMarkup?.inline_keyboard[0][1].text, "🟣 Off");
	await port.deferStart();
	assert.equal(section.getLabel!(), "🌀 State: off");
});

test("Start presentation revokes a completed failure when selection changes during callback acknowledgement", async (t) => {
	const { modules, sections } = fakeModules();
	const h = harness({ initializeRepository: false, telegram: { load: async () => modules } });
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	await delay(0);
	t.mock.method(TemporalRuntime.prototype, "withSelectedFirstPatchTransaction", async () => { throw new Error("old Start failure"); });
	const control = sectionContext("active");
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	t.after(release);
	control.context.answerCallback = async (notice) => { control.notices.push(notice); await gate; };
	const pending = sections[0]!.handleCallback!(control.context);
	await delay(0);
	assert.match(h.notifications.at(-1)!, /activation failed: old Start failure/);
	await h.handlers.get("session_tree")!({}, h.ctx);
	release();
	assert.equal(await pending, "handled");
	assert.deepEqual(control.notices, ["Switching to Flow"]);
	assert.deepEqual(control.edits, [], "a completed failure belongs to its original selection, not the later menu");
});

test("section controls drive the same branch lifecycle as the commands", async () => {
	type RegisteredSection = Parameters<NonNullable<StateFlowTelegramModules["sections"]>["registerTelegramSection"]>[0];
	const sections: RegisteredSection[] = [];
	const disposed: string[] = [];
	const h = harness({
		mode: "passive",
		telegram: {
			load: async () => ({
				sections: {
					registerTelegramSection(section) {
						sections.push(section);
						return () => disposed.push(section.id);
					},
				},
			}),
		},
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(sections.length, 1);
	await h.handlers.get("session_start")!({ reason: "new" }, h.ctx);
	const rich: unknown[] = [];
	const control = (action: string, payload = ""): StateFlowTelegramCallbackContext => ({
		action,
		payload,
		callbackData: (name: string) => `section:0:${name}`,
		edit: async () => {},
		openRich: async (message) => { rich.push(message); },
		answerCallback: async () => {},
	});
	assert.equal(await sections[0].handleCallback!(control("active")), "handled");
	assert.equal(h.resolveSnapshot().config.mode, "active");
	assert.equal(sections[0].getLabel!(), "🌀 State: flow gcs");
	assert.equal(await sections[0].handleCallback!(control("passive")), "handled");
	assert.notEqual(h.resolveSnapshot().config.mode, "active");
	await h.tools.get("state_flow_patch")!.execute("passive-telegram", { global: { tactics: { visibleWhilePassive: true } } }, undefined, undefined, h.ctx);
	assert.notEqual(h.resolveSnapshot().config.mode, "active");
	assert.equal(h.resolveSnapshot().meta.step, 1);
	assert.equal(sections[0].getLabel!(), "🌀 State: memory gcs");
	assert.equal(h.statuses.at(-1), "<accent>state</accent> <dim>memory gcs</dim>");
	assert.equal(await sections[0].handleCallback!(control("inspect", "global")), "handled");
	assert.equal(await sections[0].handleCallback!(control("inspect", "effective")), "handled");
	assert.equal(rich.length, 2);
	assert.match(JSON.stringify(rich), /visibleWhilePassive/);
	assert.deepEqual(richMetadata(rich[0]!).revisions, { global: 1 });
	assert.deepEqual(richMetadata(rich[1]!).revisions, { global: 1, cwd: 0, session: 0 });
	await h.handlers.get("session_shutdown")!({ reason: "quit" }, h.ctx);
	assert.deepEqual(disposed, ["@llblab/pi-state-flow"]);
});
