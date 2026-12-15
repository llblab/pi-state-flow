import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	createSyncWhitelist,
	DEFAULT_INTEGRATED_EXCLUDE,
	DEFAULT_INTEGRATED_INCLUDE,
	detectSecretContent,
	discoverStateFlowPlacement,
	inspectExactGitRoot,
	isExactGitRoot,
	redactSecrets,
	validateSyncWhitelist,
} from "../lib/placement.ts";
import { harness } from "./harness.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	}).trim();
}

function initRepo(dir: string, branch = "main"): void {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-b", branch);
	git(dir, "config", "user.name", "State Flow Test");
	git(dir, "config", "user.email", "state-flow@example.invalid");
}

function makeTempRoot(t: TestContext, prefix = "state-flow-placement-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

test("mode discovery preserves Standalone Mode by default, with or without Git and config.json", (t) => {
	const root = makeTempRoot(t);
	const agentDir = join(root, "custom-pi-agent");
	const storeRoot = join(agentDir, "state-flow");
	mkdirSync(storeRoot, { recursive: true });

	// Plain directory without Git or config -> Standalone, no diagnostics.
	const plain = discoverStateFlowPlacement(agentDir);
	assert.equal(plain.mode, "standalone");
	assert.equal(plain.storeRoot, storeRoot);
	assert.equal(plain.gitRoot, undefined);
	assert.equal(plain.configPath, join(storeRoot, "config.json"));
	assert.equal(plain.ambiguous, false);
	assert.deepEqual(plain.diagnostics, []);

	// Standalone Git repo + config.json -> Standalone with storeRoot as gitRoot.
	initRepo(storeRoot);
	writeFileSync(join(storeRoot, "config.json"), JSON.stringify({ mode: "passive" }));
	const standalone = discoverStateFlowPlacement(agentDir);
	assert.equal(standalone.mode, "standalone");
	assert.equal(standalone.gitRoot, storeRoot);
	assert.equal(standalone.ambiguous, false);
	assert.deepEqual(standalone.diagnostics, []);

	// Parent agentDir being a Git repo WITHOUT state-flow.json never activates Integrated Mode.
	const otherAgent = join(root, "agent-with-git-only");
	initRepo(otherAgent);
	const noConfig = discoverStateFlowPlacement(otherAgent);
	assert.equal(noConfig.mode, "standalone");
	assert.equal(noConfig.gitRoot, undefined);
	assert.equal(noConfig.ambiguous, false);
	assert.deepEqual(noConfig.diagnostics, []);
});

test("mode discovery activates Integrated Mode when agentDir is exact Git root, state-flow.json exists, and state-flow/ is not a nested Git repo", (t) => {
	const root = makeTempRoot(t);
	const agentDir = join(root, "portable-agent-env");
	initRepo(agentDir, "workstation");
	mkdirSync(join(agentDir, "state-flow"), { recursive: true });
	writeFileSync(join(agentDir, "state-flow", "config.json"), JSON.stringify({ mode: "passive" }));
	writeFileSync(join(agentDir, "state-flow.json"), JSON.stringify({
		include: ["state-flow.json", "state-flow/", "settings.json"],
	}));

	const placement = discoverStateFlowPlacement(agentDir);
	assert.equal(placement.mode, "integrated");
	assert.equal(placement.agentDir, agentDir);
	assert.equal(placement.storeRoot, join(agentDir, "state-flow"));
	assert.equal(placement.gitRoot, agentDir);
	assert.equal(placement.configPath, join(agentDir, "state-flow", "config.json"), "state-flow/config.json stays the memory config in Integrated Mode");
	assert.equal(placement.integratedConfigPath, join(agentDir, "state-flow.json"));
	assert.equal(placement.ambiguous, false);
	assert.deepEqual(placement.diagnostics, []);
});

test("mode discovery rejects arbitrary ancestor Git repositories and supports linked Git worktrees", (t) => {
	const root = makeTempRoot(t);

	// Arbitrary ancestor Git repo above agentDir must NOT count as agentDir being a Git root.
	const parentRepo = join(root, "parent-repo");
	initRepo(parentRepo);
	const nestedAgent = join(parentRepo, "nested-agent");
	mkdirSync(nestedAgent, { recursive: true });
	writeFileSync(join(nestedAgent, "state-flow.json"), JSON.stringify({ include: ["settings.json"] }));
	assert.equal(isExactGitRoot(nestedAgent), false);
	const nestedPlacement = discoverStateFlowPlacement(nestedAgent);
	assert.equal(nestedPlacement.mode, "standalone");
	assert.equal(nestedPlacement.gitRoot, undefined);
	assert.equal(nestedPlacement.ambiguous, false);
	assert.equal(nestedPlacement.diagnostics.length, 1);
	assert.match(nestedPlacement.diagnostics[0]!, /not a Git repository root/);

	// Linked Git worktree (.git regular file) IS an exact Git root.
	const mainRepo = join(root, "main-repo");
	initRepo(mainRepo);
	writeFileSync(join(mainRepo, "seed.txt"), "seed\n");
	git(mainRepo, "add", "seed.txt");
	git(mainRepo, "commit", "-m", "seed");
	const worktreeAgent = join(root, "worktree-agent");
	git(mainRepo, "worktree", "add", "-b", "env-sync", worktreeAgent);
	writeFileSync(join(worktreeAgent, "state-flow.json"), JSON.stringify({ include: ["state-flow.json", "settings.json"] }));

	assert.equal(isExactGitRoot(worktreeAgent), true);
	const wtPlacement = discoverStateFlowPlacement(worktreeAgent);
	assert.equal(wtPlacement.mode, "integrated");
	assert.equal(wtPlacement.gitRoot, worktreeAgent);
	assert.equal(wtPlacement.ambiguous, false);

	// Ambient GIT_DIR / GIT_WORK_TREE cannot hijack exact root detection.
	const prevGitDir = process.env.GIT_DIR;
	const prevWorkTree = process.env.GIT_WORK_TREE;
	process.env.GIT_DIR = join(mainRepo, ".git");
	process.env.GIT_WORK_TREE = mainRepo;
	try {
		assert.equal(isExactGitRoot(nestedAgent), false);
		assert.equal(isExactGitRoot(worktreeAgent), true);
	} finally {
		if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
		if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = prevWorkTree;
	}
});

test("harness fixtures initialize their own repository beneath an ancestor Git repo without touching it", (t) => {
	const root = makeTempRoot(t, "state-flow-harness-nested-");
	const parentRepo = join(root, "parent-repo");
	initRepo(parentRepo);
	writeFileSync(join(parentRepo, "seed.txt"), "seed\n");
	git(parentRepo, "add", "seed.txt");
	git(parentRepo, "commit", "-m", "seed");
	const parentHead = git(parentRepo, "rev-parse", "HEAD");
	const parentIndex = readFileSync(join(parentRepo, ".git", "index"));

	// Keep Git ascent inside the fixture: it may reach the nested parent but never the project checkout.
	const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
	process.env.GIT_CEILING_DIRECTORIES = root;
	try {
		const nested = join(parentRepo, "fixture-root");
		mkdirSync(nested, { recursive: true });
		harness({ repositoryRoot: nested });

		assert.equal(existsSync(join(nested, ".git")), true, "the fixture root owns its own Git metadata");
		assert.equal(git(nested, "rev-parse", "--show-toplevel"), nested);
		assert.notEqual(git(nested, "rev-parse", "HEAD"), parentHead, "the fixture commits to its own history");
	} finally {
		if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
	}

	assert.equal(git(parentRepo, "rev-parse", "HEAD"), parentHead, "the ancestor repository keeps its HEAD");
	assert.deepEqual(readFileSync(join(parentRepo, ".git", "index")), parentIndex, "the ancestor index stays untouched");
	assert.equal(readFileSync(join(parentRepo, "seed.txt"), "utf8"), "seed\n");
});

test("mode discovery gives Standalone Mode priority and reports ambiguity when nested state-flow/.git coexists with state-flow.json", (t) => {
	const root = makeTempRoot(t);

	// Case 1: Nested state-flow/.git + state-flow/config.json alongside agentDir/.git + state-flow.json.
	const dual = join(root, "dual");
	initRepo(dual);
	const dualStore = join(dual, "state-flow");
	initRepo(dualStore);
	writeFileSync(join(dualStore, "config.json"), JSON.stringify({ mode: "passive" }));
	writeFileSync(join(dual, "state-flow.json"), JSON.stringify({ include: ["state-flow/"] }));
	const dualPlacement = discoverStateFlowPlacement(dual);
	assert.equal(dualPlacement.mode, "standalone");
	assert.equal(dualPlacement.gitRoot, dualStore);
	assert.equal(dualPlacement.configPath, join(dualStore, "config.json"));
	assert.equal(dualPlacement.ambiguous, true);
	assert.match(dualPlacement.diagnostics[0]!, /Ambiguous State Flow placement/);
	assert.match(dualPlacement.diagnostics[0]!, /nested Git repository/);

	// Case 2: Nested state-flow/.git only (no config.json) alongside agentDir/.git + state-flow.json.
	const nestedGitOnly = join(root, "nested-git-only");
	initRepo(nestedGitOnly);
	const nestedStore = join(nestedGitOnly, "state-flow");
	initRepo(nestedStore);
	writeFileSync(join(nestedGitOnly, "state-flow.json"), JSON.stringify({ include: ["state-flow/"] }));
	const nestedPlacement = discoverStateFlowPlacement(nestedGitOnly);
	assert.equal(nestedPlacement.mode, "standalone");
	assert.equal(nestedPlacement.gitRoot, nestedStore);
	assert.equal(nestedPlacement.ambiguous, true);
	assert.match(nestedPlacement.diagnostics[0]!, /nested Git repository/);

	// Case 3: state-flow/config.json WITHOUT nested state-flow/.git alongside agentDir/.git + state-flow.json is valid Integrated Mode.
	const validCoexist = join(root, "valid-coexist");
	initRepo(validCoexist);
	mkdirSync(join(validCoexist, "state-flow"), { recursive: true });
	writeFileSync(join(validCoexist, "state-flow", "config.json"), JSON.stringify({ mode: "off" }));
	writeFileSync(join(validCoexist, "state-flow.json"), JSON.stringify({ include: ["state-flow/", "settings.json"] }));
	const validPlacement = discoverStateFlowPlacement(validCoexist);
	assert.equal(validPlacement.mode, "integrated");
	assert.equal(validPlacement.gitRoot, validCoexist);
	assert.equal(validPlacement.ambiguous, false);
	assert.deepEqual(validPlacement.diagnostics, []);
});

test("symlinked .git metadata is rejected safely during root probing", (t) => {
	const root = makeTempRoot(t);
	const realRepo = join(root, "real");
	initRepo(realRepo);
	const fakeAgent = join(root, "fake-agent");
	mkdirSync(fakeAgent, { recursive: true });
	symlinkSync(join(realRepo, ".git"), join(fakeAgent, ".git"));
	const probe = inspectExactGitRoot(fakeAgent);
	assert.equal(probe.isRoot, false);
	assert.match(probe.error ?? "", /must not be a symlink/);
});

test("whitelist supports files, directories, globs, exclude precedence, directory pruning, and built-in security blocks", () => {
	const wl = createSyncWhitelist(
		[
			"state-flow.json",
			"state-flow/**",
			"settings.json",
			"AGENTS.md",
			"skills/",
			"prompts",
			"themes/*.json",
		],
		[
			"skills/private/**",
			"prompts/*.draft.md",
		],
	);

	// Allowed matches
	assert.equal(wl.isAllowed("state-flow.json"), true);
	assert.equal(wl.isAllowed("state-flow/checkpoint.json"), true);
	assert.equal(wl.isAllowed("state-flow/--proj--/session/meta.json"), true);
	assert.equal(wl.isAllowed("settings.json"), true);
	assert.equal(wl.isAllowed("AGENTS.md"), true);
	assert.equal(wl.isAllowed("skills/helper/SKILL.md"), true);
	assert.equal(wl.isAllowed("prompts/review.md"), true);
	assert.equal(wl.isAllowed("prompts/nested/plan.md"), true);
	assert.equal(wl.isAllowed("themes/dark.json"), true);

	// Outside whitelist
	assert.equal(wl.isAllowed("keybindings.json"), false);
	assert.equal(wl.isAllowed("sessions/abc.jsonl"), false);
	assert.equal(wl.isAllowed("themes/sub/dark.json"), false);
	assert.equal(wl.isAllowed("skills"), false, "dirOnly pattern 'skills/' matches files inside skills/, not a file named skills");
	assert.equal(wl.isAllowed("skills-extra/a.md"), false);

	// User exclude overrides include
	assert.equal(wl.isAllowed("skills/private/secret.md"), false);
	assert.equal(wl.isForbidden("skills/private/secret.md"), true);
	assert.equal(wl.isAllowed("prompts/wip.draft.md"), false);
	assert.equal(wl.isForbidden("prompts/wip.draft.md"), true);

	// Built-in hard exclusions override include
	for (const forbidden of [
		".git/HEAD",
		"skills/.git/config",
		"state-flow/.state-flow-publication.lock",
		"state-flow-quarantine/dump.json",
		"state-flow-migration-backups/b.json",
		"tmp/pi-state-flow/logs.jsonl",
		"auth.json",
		"mcp-auth.json",
		"skills/tool/auth.json",
		"skills/tool/.env",
		"skills/tool/.env.local",
		"skills/tool/cert.pem",
		"skills/tool/private.key",
		"skills/tool/id_ed25519",
		"skills/tool/.npmrc",
		"skills/tool/node_modules/pkg/index.js",
		"skills/tool/.cache/data.json",
		"skills/tool/debug.log",
	]) {
		assert.equal(wl.isForbidden(forbidden), true, `expected forbidden: ${forbidden}`);
		assert.equal(wl.isAllowed(forbidden), false, `expected disallowed: ${forbidden}`);
	}

	// Directory pruning
	assert.equal(wl.canDescend("skills"), true);
	assert.equal(wl.canDescend("skills/helper"), true);
	assert.equal(wl.canDescend("skills/private"), false);
	assert.equal(wl.canDescend("skills/helper/node_modules"), false);
	assert.equal(wl.canDescend("sessions"), false);
	assert.equal(wl.canDescend("extensions"), false);

	// Single-level exclude (prompts/*) must NOT prune descending into prompts/nested when prompts/** is included.
	const singleLevelExclude = createSyncWhitelist(["prompts/**"], ["prompts/*"]);
	assert.equal(singleLevelExclude.canDescend("prompts"), true);
	assert.equal(singleLevelExclude.isAllowed("prompts/root.md"), false);
	assert.equal(singleLevelExclude.isAllowed("prompts/sub/kept.md"), true);

	// Default Pi + PiKit whitelist includes telegram.json, models.json, recipes/ while excluding recipes/drafts/**
	const pikit = createSyncWhitelist(DEFAULT_INTEGRATED_INCLUDE, DEFAULT_INTEGRATED_EXCLUDE);
	for (const allowed of [
		"state-flow.json",
		"state-flow/config.json",
		"state-flow/checkpoint.json",
		"settings.json",
		"keybindings.json",
		"models.json",
		"mcp.json",
		"telegram.json",
		"AGENTS.md",
		"skills/demo/SKILL.md",
		"prompts/check.md",
		"themes/dark.json",
		"recipes/deploy.json",
	]) {
		assert.equal(pikit.isAllowed(allowed), true, `default PiKit whitelist should allow ${allowed}`);
	}
	for (const denied of [
		"recipes/drafts/run-1.json",
		"auth.json",
		"mcp-auth.json",
		"sessions/s1.jsonl",
		"tmp/pi-telegram/state.json",
		"extensions/pi-state-flow/index.ts",
	]) {
		assert.equal(pikit.isAllowed(denied), false, `default PiKit whitelist must exclude ${denied}`);
	}
	assert.equal(pikit.canDescend("recipes/drafts"), false);
});

test("whitelist validation rejects empty, traversal, absolute, backslash, .git, and whole-directory catch-all patterns", () => {
	assert.throws(() => validateSyncWhitelist([], [], "state-flow.json"), /non-empty include/);
	assert.throws(() => validateSyncWhitelist(undefined, [], "state-flow.json"), /non-empty include/);
	assert.throws(() => validateSyncWhitelist(["settings.json"], "bad", "state-flow.json"), /exclude must be an array/);

	for (const badInclude of [
		"",
		"  settings.json",
		"/etc/passwd",
		"~/settings.json",
		"C:/settings.json",
		"../outside.json",
		"skills/../../outside.json",
		"./settings.json",
		".",
		"skills\\a.md",
		"settings.json\0",
		".git",
		".git/**",
		"skills/.git/config",
		"*",
		"**",
		"**/*",
		"**/**",
	]) {
		assert.throws(() => validateSyncWhitelist([badInclude], [], "state-flow.json"), /Invalid State Flow include pattern/, `should reject ${JSON.stringify(badInclude)}`);
	}
	for (const badExclude of ["", "../x", "/abs", "a\\b", "./a"]) {
		assert.throws(() => validateSyncWhitelist(["settings.json"], [badExclude], "state-flow.json"), /Invalid State Flow exclude pattern/);
	}
});

test("secret content detector and redactor identify high-signal secrets without exposing raw tokens", () => {
	const samples: [string, string][] = [
		["-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n", "private-key"],
		['{"key": "sk-ant-api03-1234567890abcdefghijklmno"}', "anthropic-api-key"],
		['{"key": "sk-proj-1234567890abcdefghijklmnop"}', "openai-api-key"],
		["token=ghp_1234567890abcdefghijklmnop", "github-token"],
		["aws=AKIAIOSFODNN7EXAMPLE", "aws-access-key"],
		["gkey=AIzaSyA1234567890abcdefghijklmnopqrstuv", "google-api-key"],
		['{"botToken":"123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"}', "telegram-bot-token"],
		["url=https://alice:s3cr3tpass@example.invalid/repo.git", "url-credentials"],
	];
	for (const [text, expectedRule] of samples) {
		const finding = detectSecretContent(Buffer.from(text, "utf8"));
		assert.deepEqual(finding, { rule: expectedRule });
	}
	assert.equal(detectSecretContent(Buffer.from('{"botToken": "$TELEGRAM_BOT_TOKEN", "theme": "dark"}\n', "utf8")), undefined, "env-var token reference is portable and safe");
	assert.equal(detectSecretContent(Buffer.from([0, 1, 2, 3, 4])), undefined, "binary data skipped");

	const leaked = "fatal: https://user:topsecret@host/repo.git Bearer eyJhbGciOiJIUzI1NiJ9 sk-ant-1234567890abcdefghij ghp_1234567890abcdefghij 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
	const redacted = redactSecrets(leaked);
	assert.doesNotMatch(redacted, /topsecret|eyJhbGciOiJIUzI1NiJ9|1234567890abcdefghij|AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/);
	assert.match(redacted, /https:\/\/\*\*\*@host/);
	assert.match(redacted, /Bearer \*\*\*/);
	assert.match(redacted, /sk-\*\*\*/);
	assert.match(redacted, /gh\*\*\*/);
	assert.match(redacted, /<telegram-token>\*\*\*/);
});
