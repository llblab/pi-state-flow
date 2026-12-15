import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RECOVERY_ENTRY_TYPE } from "../lib/session.ts";
import stateFlowExtension from "../index.ts";
import type { StateFlowTelegramLoader } from "../lib/telegram.ts";
import { loadStateFlowConfig } from "../lib/config.ts";
import { isExactGitRoot } from "../lib/placement.ts";
import { resolveCheckpoint } from "./temporal-fixture.ts";
import type { ModelState, StateScope } from "../lib/state.ts";
import type { StateFlowMode } from "../lib/snapshot.ts";
import { resolveSessionAddress } from "../lib/durable.ts";
import "./git-environment.ts";

export type Handler = (...args: any[]) => any;

// Test fixtures must not outlive the process: runaway mkdtemp dirs exhaust the
// default /tmp inode table and later runs fail with ENOSPC.
const fixtureRoots: string[] = [];
process.once("exit", () => {
	for (const root of fixtureRoots) {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup; exiting must not fail on a stale fixture.
		}
	}
});
function trackFixtureRoot(root: string): string {
	fixtureRoots.push(root);
	return root;
}

export interface HarnessOptions {
	agentDir?: string;
	/** SDK default-mode override for new sessions; "configured" follows repository config.json. Defaults to off. */
	mode?: StateFlowMode | "configured";
	cwd?: string;
	repositoryRoot?: string;
	useConfiguredDirectory?: boolean;
	initializeRepository?: boolean;
	sessionId?: string;
	sessionFile?: string;
	persistRecoveryReceipts?: boolean;
	sessionTimestamp?: string;
	contextTokens?: number | null;
	telegram?: { load?: StateFlowTelegramLoader };
}

export function harness(options: HarnessOptions = {}) {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, any>();
	const entries: any[] = [];
	const sentMessages: Array<{ message: unknown; options: unknown }> = [];
	const compactRequests: any[] = [];
	const tools = new Map<string, any>();
	const skillCommands: any[] = [];
	let activeTools = ["read", "bash"];
	const pi = {
		registerTool(definition: any) {
			tools.set(definition.name, definition);
			if (!activeTools.includes(definition.name)) activeTools.push(definition.name);
		},
		registerCommand(name: string, definition: any) { commands.set(name, definition); },
		on(name: string, handler: Handler) { handlers.set(name, (event, eventContext = ctx) => handler(event, eventContext)); },
		appendEntry(customType: string, data: unknown) {
			const entry = { type: "custom", customType, data };
			entries.push(entry);
			if (customType === RECOVERY_ENTRY_TYPE && options.persistRecoveryReceipts) appendFileSync(sessionFile!, `${JSON.stringify(entry)}\n`);
		},
		sendMessage(message: unknown, options: unknown) { sentMessages.push({ message, options }); },
		getActiveTools() { return [...activeTools]; },
		setActiveTools(names: string[]) { activeTools = [...names]; },
		getCommands() { return [...skillCommands]; },
	};
	const notifications: string[] = [];
	const statuses: Array<string | undefined> = [];
	function branchEntry(index: number): any {
		const entry = ctx.sessionManager.getBranch()[index];
		return entry === undefined ? undefined : { ...entry, id: String(index), parentId: index === 0 ? null : String(index - 1) };
	}
	const ctx = {
		cwd: options.cwd ?? "/tmp",
		isProjectTrusted: () => false,
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: options.contextTokens === undefined ? 24_000 : options.contextTokens, contextWindow: 1_000_000, percent: 2.4 }),
		compact: (request: unknown) => { compactRequests.push(request); },
		ui: {
			theme: { fg: (color: string, text: string) => `<${color}>${text}</${color}>` },
			setStatus(_key: string, value: string | undefined) { statuses.push(value); },
			notify(message: string) { notifications.push(message); },
		},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => [...entries],
			buildContextEntries: () => entries.map((_entry, index) => branchEntry(index)),
			getLeafEntry: (): any => branchEntry(ctx.sessionManager.getBranch().length - 1),
			getEntry: (id: string): any => branchEntry(Number(id)),
			getSessionId: () => options.sessionId ?? "harness-session",
			getSessionFile: () => sessionFile,
			getHeader: () => options.sessionTimestamp === undefined ? null : {
				type: "session", version: 3, id: options.sessionId ?? "harness-session", timestamp: options.sessionTimestamp, cwd: options.cwd ?? "/tmp",
			},
		},
	};
	const fixtureRoot = options.repositoryRoot ?? trackFixtureRoot(mkdtempSync(join(tmpdir(), "state-flow-harness-")));
	const sessionFile = options.sessionFile ?? (options.persistRecoveryReceipts ? join(fixtureRoot, "native", `${ctx.sessionManager.getSessionId()}.jsonl`) : undefined);
	if (options.persistRecoveryReceipts) {
		mkdirSync(dirname(sessionFile!), { recursive: true });
		writeFileSync(sessionFile!, "", { flag: "a" });
	}
	const agentDir = options.agentDir ?? join(fixtureRoot, "agent");
	const repositoryRoot = options.useConfiguredDirectory ? loadStateFlowConfig(agentDir).directory : fixtureRoot;
	if (options.initializeRepository !== false) {
		// An enclosing repository (e.g. TMPDIR nested in the project checkout) must
		// never stand in for the fixture root: only exact-root metadata is reused.
		if (!isExactGitRoot(repositoryRoot)) {
			execFileSync("git", ["-C", repositoryRoot, "init", "-b", "main"], { stdio: "ignore" });
			execFileSync("git", ["-C", repositoryRoot, "config", "user.name", "State Flow Tests"]);
			execFileSync("git", ["-C", repositoryRoot, "config", "user.email", "state-flow@example.invalid"]);
			execFileSync("git", ["-C", repositoryRoot, "commit", "--allow-empty", "-m", "fixture"]);
		}
		const remotes = execFileSync("git", ["-C", repositoryRoot, "remote"], { encoding: "utf8" }).trim();
		if (remotes.length === 0) {
			const remote = trackFixtureRoot(mkdtempSync(join(tmpdir(), "state-flow-harness-remote-")));
			execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
			execFileSync("git", ["-C", repositoryRoot, "remote", "add", "origin", remote]);
			execFileSync("git", ["-C", repositoryRoot, "push", "-u", "origin", "main"], { stdio: "ignore" });
		}
	}
	let accessor: { read(offset?: number, scope?: StateScope): ModelState };
	stateFlowExtension(pi as any, { agentDir, repositoryRoot: options.useConfiguredDirectory ? undefined : repositoryRoot, ...(options.mode === "configured" ? {} : { mode: options.mode ?? "off" }), onRuntime: (value) => { accessor = value; }, ...(options.telegram === undefined ? {} : { telegram: options.telegram }) });
	function beforeAgentStart(prompt: string) {
		const systemPromptOptions = { sections: {} as Record<string, string> };
		const handlerResult = handlers.get("before_agent_start")!({ type: "before_agent_start", prompt, systemPrompt: "base", systemPromptOptions }, ctx);
		// Expose prompt inspection separately from the actual extension result.
		return { handlerResult, systemPromptOptions, systemPrompt: handlerResult?.systemPrompt ?? ["base", ...Object.values(systemPromptOptions.sections)].join("\n\n") };
	}
	async function inferenceContext(messages: any[] = [], controller = new AbortController()) {
		return await handlers.get("context")!({ messages }, { ...ctx, signal: controller.signal, abort: () => controller.abort() });
	}
	return {
		handlers,
		commands,
		tools,
		entries,
		sentMessages,
		compactRequests,
		notifications,
		statuses,
		ctx,
		beforeAgentStart,
		inferenceContext,
		async beginRun(prompt: string) {
			const protocol = beforeAgentStart(prompt);
			await inferenceContext();
			return protocol;
		},
		repositoryRoot,
		agentDir,
		resolveSnapshot: (data: unknown = entries.at(-1)?.data) => resolveCheckpoint(data, ctx.cwd, ctx.sessionManager.getSessionId(), repositoryRoot,
			resolveSessionAddress(sessionFile, ctx.sessionManager.getSessionId(), options.sessionTimestamp).key),
		readState: (offset?: number, scope?: StateScope) => accessor.read(offset, scope),
		registerSkill(path: string, scope: "user" | "project" | "temporary" = "project") {
			const previous = skillCommands.findIndex((command) => command.sourceInfo.path === path);
			if (previous >= 0) skillCommands.splice(previous, 1);
			skillCommands.push({ name: `skill:${skillCommands.length}`, source: "skill", sourceInfo: { path, source: "test", scope, origin: "top-level" } });
		},
		get registeredTools() { return tools.size; },
		get activeTools() { return [...activeTools]; },
	};
}

export function user(text: string, timestamp: number) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp };
}

export function toolAssistant(id: string, name = "read", args: unknown = { path: "README.md" }) {
	return {
		role: "assistant",
		stopReason: "toolUse",
		content: [{ type: "toolCall", id, name, arguments: args }],
		timestamp: Date.now(),
	};
}

export async function start(h: ReturnType<typeof harness>, prompt = "Inspect README") {
	await h.commands.get("state")!.handler("flow", h.ctx);
	return h.beginRun(prompt);
}

export async function commitScopedTerminal(
	h: ReturnType<typeof harness>,
	transitions: Array<{ scope: "session" | "cwd" | "global"; patch: unknown }>,
	prose = "Done",
) {
	if (transitions.length > 0) {
		const input = Object.fromEntries(transitions.map(({ scope, patch }) => [scope, patch]));
		await h.tools.get("state_flow_patch")!.execute("terminal", input, undefined, undefined, h.ctx);
	}
	const message = {
		role: "assistant" as const,
		stopReason: "stop",
		content: [{ type: "text", text: prose }],
	};
	const result = h.handlers.get("message_end")!({ message }, h.ctx) ?? { message };
	await h.handlers.get("turn_end")!({ message: result.message }, h.ctx);
	return result;
}

export async function commitTerminal(
	h: ReturnType<typeof harness>,
	strategy: unknown,
	tactics: unknown,
	prose = "Done",
	artifacts: unknown = {},
) {
	const transitions: Array<{ scope: "session" | "cwd" | "global"; patch: any }> = [];
	if (typeof artifacts === "object" && artifacts !== null && Object.keys(artifacts).length > 0) {
		transitions.push({ scope: "cwd", patch: { artifacts } });
	}
	const sessionPatch = {
		...(typeof strategy === "object" && strategy !== null && Object.keys(strategy).length > 0 ? { strategy } : {}),
		...(typeof tactics === "object" && tactics !== null && Object.keys(tactics).length > 0 ? { tactics } : {}),
	};
	if (Object.keys(sessionPatch).length > 0) transitions.push({ scope: "session", patch: sessionPatch });
	return await commitScopedTerminal(h, transitions, prose);
}

