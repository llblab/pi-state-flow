import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { awaitInFlightBackupPushes, backupCurrentStateFlowFiles, pushCurrentStateFlowBackup, SettledTurnBackup, startStateFlowBackupPush, type IntegratedGitSyncOptions } from "../lib/git.ts";
import { createSyncWhitelist } from "../lib/placement.ts";
import { captureTemporalFileBases, isStateFlowOwnedPath, temporalScopePaths } from "../lib/durable.ts";
import { withStorageTransaction } from "../lib/storage.ts";
import { DEFAULT_SCOPE_SELECTION } from "../lib/selection.ts";
import { commitSelectedTransition, stageSelectedScopePatches } from "../lib/transition.ts";
import { TemporalRuntime } from "../lib/runtime.ts";
import "./git-environment.ts";
import { emptySnapshot } from "../lib/snapshot.ts";
import { withoutStoreIO } from "./store-io-spy.ts";

function git(root: string, ...args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

test("pre-aborted push ownership admits no repository probes or callbacks", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-push-aborted-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const controller = new AbortController();
	controller.abort();
	const calls: unknown[] = [];
	await withoutStoreIO(t, root, async () => {
		assert.equal(startStateFlowBackupPush(root, (error) => calls.push(error), () => calls.push("success"), controller.signal), false);
		await assert.rejects(pushCurrentStateFlowBackup(root, controller.signal), /aborted/);
		await awaitInFlightBackupPushes(root);
	});
	assert.deepEqual(calls, []);
});

test("backup requires the exact State Flow root to be a Git repository", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-no-git-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	await assert.rejects(backupCurrentStateFlowFiles(root), /Git command failed|repository/);
});

test("settled backup commits only State Flow-owned current files", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "unrelated.txt"), "baseline\n");
	git(root, "add", "unrelated.txt");
	git(root, "commit", "-m", "baseline");
	const before = git(root, "rev-parse", "HEAD");
	writeFileSync(join(root, "checkpoint.json"), "{\"accepted\":true}\n");
	writeFileSync(join(root, "unrelated.txt"), "caller edit\n");
	const commit = await backupCurrentStateFlowFiles(root);
	assert.match(commit ?? "", /^[0-9a-f]{40,64}$/);
	assert.notEqual(commit, before);
	assert.equal(git(root, "show", "HEAD:checkpoint.json"), '{"accepted":true}');
	assert.equal(git(root, "show", "HEAD:unrelated.txt"), "baseline");
	assert.equal(readFileSync(join(root, "unrelated.txt"), "utf8"), "caller edit\n");
	assert.equal(await backupCurrentStateFlowFiles(root), undefined);
});

test("backup replication pushes the exact current commit only to the configured branch remote", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-push-"));
	const remote = mkdtempSync(join(tmpdir(), "state-flow-backup-remote-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(remote, { recursive: true, force: true });
	});
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "checkpoint.json"), "{\"accepted\":true}\n");
	const commit = (await backupCurrentStateFlowFiles(root))!;
	git(remote, "init", "--bare", "-b", "main");
	git(root, "remote", "add", "origin", remote);
	git(root, "config", "branch.main.remote", "origin");
	git(root, "config", "branch.main.merge", "refs/heads/main");
	assert.deepEqual(await pushCurrentStateFlowBackup(root), { commit, remote: "origin", ref: "refs/heads/main" });
	assert.equal(git(remote, "rev-parse", "refs/heads/main"), commit);
});

for (const cancelled of [false, true]) test(`backup push ownership prevents overlap and drains close (cancelled=${cancelled})`, { timeout: 30_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-push-lifecycle-"));
	const remote = join(root, "remote.git");
	const repository = join(root, "store");
	const bin = join(root, "bin");
	mkdirSync(bin);
	git(root, "init", "--bare", "-b", "main", remote);
	git(root, "init", "-b", "main", repository);
	git(repository, "config", "user.name", "State Flow Test");
	git(repository, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(repository, "checkpoint.json"), "{}\n");
	const first = (await backupCurrentStateFlowFiles(repository))!;
	git(repository, "remote", "add", "origin", remote);
	git(repository, "config", "branch.main.remote", "origin");
	git(repository, "config", "branch.main.merge", "refs/heads/main");
	const actualGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}\n');
	const script = join(bin, "git");
	const entered = join(root, "entered");
	const release = join(root, "release");
	writeFileSync(script, `#!${process.execPath}\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (args.includes('--porcelain') && args.includes('push')) {\n  fs.appendFileSync(${JSON.stringify(entered)}, 'push\\n');\n  while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);\n}\nconst result = spawnSync(${JSON.stringify(actualGit)}, args, { stdio: 'inherit', env: process.env });\nprocess.exit(result.status ?? 1);\n`);
	chmodSync(script, 0o755);
	const originalPath = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${originalPath}`;
	t.after(async () => {
		writeFileSync(release, "go");
		await awaitInFlightBackupPushes(repository);
		process.env.PATH = originalPath;
		rmSync(root, { recursive: true, force: true });
	});
	const failures: unknown[] = [];
	const controller = new AbortController();
	let successes = 0;
	assert.equal(startStateFlowBackupPush(repository, (error) => failures.push(error), () => { successes++; }, controller.signal), true);
	const deadline = Date.now() + 5_000;
	while (!existsSync(entered)) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for the slow push");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	writeFileSync(join(repository, "checkpoint.json"), "{\"next\":true}\n");
	const second = (await backupCurrentStateFlowFiles(repository))!;
	assert.notEqual(second, first);
	const nonOwner = new AbortController();
	assert.equal(startStateFlowBackupPush(repository, (error) => failures.push(error), undefined, nonOwner.signal), false);
	nonOwner.abort();
	assert.equal(readFileSync(entered, "utf8"), "push\n");
	let settled = false;
	const shutdown = awaitInFlightBackupPushes(repository).then(() => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(settled, false, "shutdown must wait for the active push process");
	const ending = Date.now();
	if (cancelled) controller.abort();
	else writeFileSync(release, "go");
	await shutdown;
	assert.ok(Date.now() - ending < 5_000, "cancellation must close the child, not wait for its 15-second timeout");
	assert.equal(failures.length, 0);
	assert.equal(successes, cancelled ? 0 : 1);
	const remoteRef = join(remote, "refs", "heads", "main");
	if (cancelled) assert.equal(existsSync(remoteRef), false, "the aborted transport never reaches the local remote");
	else assert.equal(git(remote, "rev-parse", "refs/heads/main"), first);
	const remoteBefore = existsSync(remoteRef) ? readFileSync(remoteRef) : undefined;
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(existsSync(remoteRef) ? readFileSync(remoteRef) : undefined, remoteBefore, "no remote writes after shutdown resolves");
	assert.equal(readFileSync(entered, "utf8"), "push\n");
	writeFileSync(release, "go");
	assert.equal(startStateFlowBackupPush(repository, (error) => failures.push(error)), true);
	await awaitInFlightBackupPushes(repository);
	assert.equal(git(remote, "rev-parse", "refs/heads/main"), second, "a later turn retries the latest HEAD");
});

test("backup replication skips repositories without an explicitly configured branch remote", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-local-"));
	const remote = mkdtempSync(join(tmpdir(), "state-flow-backup-unused-remote-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(remote, { recursive: true, force: true });
	});
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "checkpoint.json"), "{}\n");
	await backupCurrentStateFlowFiles(root);
	git(remote, "init", "--bare", "-b", "main");
	git(root, "remote", "add", "origin", remote);
	assert.equal(await pushCurrentStateFlowBackup(root), undefined);
	assert.throws(() => git(remote, "rev-parse", "refs/heads/main"));
});

test("failed backup replication remains retryable on the next attempt", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-push-retry-"));
	const remoteParent = mkdtempSync(join(tmpdir(), "state-flow-backup-push-retry-remote-"));
	const remote = join(remoteParent, "remote.git");
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(remoteParent, { recursive: true, force: true });
	});
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "checkpoint.json"), "{}\n");
	const commit = (await backupCurrentStateFlowFiles(root))!;
	git(root, "remote", "add", "origin", remote);
	git(root, "config", "branch.main.remote", "origin");
	git(root, "config", "branch.main.merge", "refs/heads/main");
	await assert.rejects(pushCurrentStateFlowBackup(root), /Git backup push failed/);
	mkdirSync(remote);
	git(remote, "init", "--bare", "-b", "main");
	assert.deepEqual(await pushCurrentStateFlowBackup(root), { commit, remote: "origin", ref: "refs/heads/main" });
	assert.equal(git(remote, "rev-parse", "refs/heads/main"), commit);
});

test("backup replication does not force a divergent configured remote", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-no-force-"));
	const remote = mkdtempSync(join(tmpdir(), "state-flow-backup-no-force-remote-"));
	const writer = mkdtempSync(join(tmpdir(), "state-flow-backup-no-force-writer-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(remote, { recursive: true, force: true });
		rmSync(writer, { recursive: true, force: true });
	});
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "checkpoint.json"), "{\"generation\":1}\n");
	const baseline = (await backupCurrentStateFlowFiles(root))!;
	git(remote, "init", "--bare", "-b", "main");
	git(root, "remote", "add", "origin", remote);
	git(root, "config", "branch.main.remote", "origin");
	git(root, "config", "branch.main.merge", "refs/heads/main");
	await pushCurrentStateFlowBackup(root);
	git(writer, "clone", remote, ".");
	git(writer, "config", "user.name", "Remote Writer");
	git(writer, "config", "user.email", "remote@example.invalid");
	writeFileSync(join(writer, "remote.txt"), "divergent remote commit\n");
	git(writer, "add", "remote.txt");
	git(writer, "commit", "-m", "remote advance");
	git(writer, "push", "origin", "main");
	const remoteHead = git(remote, "rev-parse", "refs/heads/main");
	assert.notEqual(remoteHead, baseline);
	writeFileSync(join(root, "checkpoint.json"), "{\"generation\":2}\n");
	const localHead = (await backupCurrentStateFlowFiles(root))!;
	await assert.rejects(pushCurrentStateFlowBackup(root), /Git backup push failed/);
	assert.equal(git(root, "rev-parse", "HEAD"), localHead);
	assert.equal(git(remote, "rev-parse", "refs/heads/main"), remoteHead);
});

for (const outcome of ["success", "unchanged", "index-lock"] as const) test(`backup preserves unrelated staged data on ${outcome}`, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-index-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	for (const path of ["notes.txt", "deleted.txt", "checkpoint.json", "patches.jsonl"]) writeFileSync(join(root, path), "baseline\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "baseline");
	const head = git(root, "rev-parse", "HEAD");
	writeFileSync(join(root, "notes.txt"), "staged version\n");
	writeFileSync(join(root, "new.txt"), "index-only addition\n");
	git(root, "add", "notes.txt", "new.txt");
	writeFileSync(join(root, "notes.txt"), "unstaged version\n");
	rmSync(join(root, "new.txt"));
	git(root, "rm", "deleted.txt");
	const unrelated = ["notes.txt", "deleted.txt", "new.txt"];
	const stages = () => git(root, "ls-files", "--stage", "-z", "--", ...unrelated);
	const changes = () => git(root, "diff", "--cached", "--name-status", "--", ...unrelated);
	const beforeStages = stages();
	const beforeChanges = changes();
	if (outcome !== "unchanged") {
		writeFileSync(join(root, "checkpoint.json"), "accepted canonical bytes\n");
		git(root, "rm", "patches.jsonl");
	}
	const beforeIndex = readFileSync(join(root, ".git", "index"));
	if (outcome === "index-lock") {
		const lock = join(root, ".git", "index.lock");
		writeFileSync(lock, "caller-owned lock\n");
		await assert.rejects(backupCurrentStateFlowFiles(root), /index\.lock/);
		assert.equal(readFileSync(lock, "utf8"), "caller-owned lock\n");
		assert.equal(git(root, "rev-parse", "HEAD"), head);
		assert.deepEqual(readFileSync(join(root, ".git", "index")), beforeIndex);
	} else {
		const commit = await backupCurrentStateFlowFiles(root);
		if (outcome === "unchanged") {
			assert.equal(commit, undefined);
			assert.equal(git(root, "rev-parse", "HEAD"), head);
			assert.deepEqual(readFileSync(join(root, ".git", "index")), beforeIndex);
		} else {
			assert.notEqual(commit, undefined);
			assert.equal(git(root, "show", "HEAD:checkpoint.json"), "accepted canonical bytes");
			assert.equal(git(root, "ls-tree", "--name-only", "HEAD", "--", "patches.jsonl"), "");
			assert.equal(git(root, "diff", "--cached", "--", "checkpoint.json", "patches.jsonl"), "");
			assert.equal(await backupCurrentStateFlowFiles(root), undefined);
		}
	}
	assert.equal(stages(), beforeStages);
	assert.equal(changes(), beforeChanges);
	assert.equal(git(root, "show", ":notes.txt"), "staged version");
	assert.equal(git(root, "show", ":new.txt"), "index-only addition");
	assert.equal(readFileSync(join(root, "notes.txt"), "utf8"), "unstaged version\n");
	assert.equal(existsSync(join(root, "new.txt")), false);
	assert.equal(existsSync(join(root, "deleted.txt")), false);
	if (outcome !== "unchanged") assert.equal(readFileSync(join(root, "checkpoint.json"), "utf8"), "accepted canonical bytes\n");
});

for (const [phase, fail] of [["read-tree", false], ["add", false], ["add", true]] as const) test(`backup releases canonical writers during ${phase} (failure=${fail}) and commits one captured cohort`, { timeout: 30_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-concurrency-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "notes.txt"), "baseline\n");
	git(root, "add", "notes.txt");
	git(root, "commit", "-m", "baseline");
	const cwd = join(root, "project");
	const a = new TemporalRuntime(cwd, "writer-a", root);
	await a.withSelectedFirstPatchTransaction(DEFAULT_SCOPE_SELECTION, emptySnapshot("active"), tx => tx.publish(tx.snapshot), () => {}, undefined, true);
	const baseline = (await backupCurrentStateFlowFiles(root))!;
	const publish = (generation: number) => a.withSelectedPatchTransaction(tx => {
		const patch = { tactics: { generation } };
		const stage = stageSelectedScopePatches(tx, { global: patch, cwd: patch, session: patch }, [], tx.causalBasis);
		commitSelectedTransition(tx.snapshot, tx, stage, (accepted, next) => tx.publish(next, accepted), tx.causalBasis);
	}, () => {});
	await publish(1);
	const capturedBefore = captureTemporalFileBases(cwd, a.sessionId, root);
	writeFileSync(join(root, "notes.txt"), "staged caller version\n");
	git(root, "add", "notes.txt");
	writeFileSync(join(root, "notes.txt"), "unstaged caller version\n");
	const callerIndex = git(root, "ls-files", "--stage", "-z", "--", "notes.txt");
	const indexBefore = readFileSync(join(root, ".git", "index"));
	const release = join(root, "release-backup-test");
	const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import childProcess from "node:child_process";
		import { existsSync, readFileSync } from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { join } from "node:path";
		import { backupCurrentStateFlowFiles } from ${JSON.stringify(new URL("../lib/git.ts", import.meta.url).href)};
		const { root, release, phase, fail } = JSON.parse(process.argv[1]);
		const original = childProcess.spawnSync;
		const lockedCommands = [];
		let paused = false;
		childProcess.spawnSync = (command, args, options) => {
			const lock = join(root, ".state-flow-publication.lock");
			if (command === "git" && existsSync(lock) && readFileSync(lock, "utf8").trim() === String(process.pid)) lockedCommands.push(args);
			if (command === "git" && args.includes(phase) && !paused) {
				paused = true;
				process.send({ phase: "paused" });
				const until = Date.now() + 15000;
				while (!existsSync(release) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
				if (!existsSync(release)) throw new Error("Backup test was not released");
				if (fail) return { status: 1, stdout: "", stderr: "controlled backup failure" };
			}
			return original(command, args, options);
		};
		syncBuiltinESMExports();
		let result;
		try { result = { commit: await backupCurrentStateFlowFiles(root) }; }
		catch (error) { result = { error: error.message }; }
		process.send({ phase: "complete", ...result, lockedCommands }, () => process.disconnect());
	`, JSON.stringify({ root, release, phase, fail })], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
	const messages: any[] = [];
	child.on("message", (message) => messages.push(message));
	let stderr = "";
	child.stderr!.on("data", (data) => { stderr += data; });
	const completed = once(child, "close");
	t.after(() => { if (child.exitCode === null) child.kill(); });
	let capturedAfter: ReturnType<typeof captureTemporalFileBases> = [];
	try {
		const [ready] = await once(child, "message", { signal: AbortSignal.timeout(15_000) });
		assert.equal((ready as any).phase, "paused", JSON.stringify(ready));
		await publish(2);
		const later = new TemporalRuntime(join(root, "later-project"), "later-session", root);
		await later.withSelectedFirstPatchTransaction(DEFAULT_SCOPE_SELECTION, emptySnapshot("active"), tx => tx.publish(tx.snapshot), () => {}, undefined, true);
		capturedAfter = [...captureTemporalFileBases(cwd, a.sessionId, root), ...captureTemporalFileBases(later.cwd, later.sessionId, root)];
	} finally {
		writeFileSync(release, "resume\n");
		const [code] = await completed;
		assert.equal(code, 0, stderr);
	}
	const result = messages.at(-1);
	assert.equal(result.phase, "complete");
	assert.deepEqual(result.lockedCommands, [], "no Git command may execute under the backup's canonical lock");
	assert.equal(a.read().tactics.generation, 2);
	for (const file of capturedAfter) if (file.bytes) assert.deepEqual(readFileSync(file.path), file.bytes);
	assert.equal(git(root, "ls-files", "--stage", "-z", "--", "notes.txt"), callerIndex);
	assert.equal(readFileSync(join(root, "notes.txt"), "utf8"), "unstaged caller version\n");
	const verify = (commit: string, files: ReturnType<typeof captureTemporalFileBases>) => {
		const expected = new Map(files.filter((file) => file.bytes !== undefined).map((file) => [relative(root, file.path).split(sep).join("/"), file.bytes]));
		const owned = git(root, "ls-tree", "-r", "--name-only", "-z", commit).split("\0").filter((path) => path && isStateFlowOwnedPath(join(root, path), root));
		assert.deepEqual(owned.sort(), [...expected.keys()].sort());
		for (const [path, bytes] of expected) assert.deepEqual(execFileSync("git", ["-C", root, "show", `${commit}:${path}`]), bytes, path);
	};
	if (fail) {
		assert.match(result.error, /controlled backup failure/);
		assert.equal(git(root, "rev-parse", "HEAD"), baseline);
		assert.deepEqual(readFileSync(join(root, ".git", "index")), indexBefore);
	} else {
		assert.equal(result.error, undefined);
		verify(result.commit, phase === "add" ? capturedBefore : capturedAfter);
	}
	assert.equal(existsSync(join(root, ".state-flow-publication.lock")), false);
	assert.equal(existsSync(join(root, ".git", "state-flow-backup.lock")), false);
	const next = await backupCurrentStateFlowFiles(root);
	assert.equal(next === undefined, !fail && phase === "read-tree");
	verify(next ?? result.commit, capturedAfter);
});

for (const outcome of ["accept", "cancel"] as const) test(`backup awaits a partial foreign cohort and ${outcome === "accept" ? "captures its complete inventory behind the backup mutex" : "cancels without changing files or Git"}`, { timeout: 25_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-awaited-"));
	const release = join(root, "writer-release");
	const partial = join(root, "writer-partial");
	const controller = new AbortController();
	const operations: Promise<string | undefined>[] = [];
	let child: ReturnType<typeof spawn> | undefined;
	let closed: ReturnType<typeof once> | undefined;
	t.after(async () => {
		controller.abort();
		writeFileSync(release, "finish");
		if (child?.exitCode === null) child.kill("SIGKILL");
		await closed;
		await Promise.allSettled(operations);
		rmSync(root, { recursive: true, force: true });
	});
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	const local = new TemporalRuntime(join(root, "project"), "local", root);
	await local.withSelectedFirstPatchTransaction(DEFAULT_SCOPE_SELECTION, emptySnapshot("active"), tx => tx.publish(tx.snapshot), () => {}, undefined, true);
	const baseline = (await backupCurrentStateFlowFiles(root))!;
	const index = readFileSync(join(root, ".git", "index"));
	const cwd = join(root, "new-project");
	child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { TemporalRuntime } from ${JSON.stringify(new URL("../lib/runtime.ts", import.meta.url).href)};
		import { emptySnapshot } from ${JSON.stringify(new URL("../lib/snapshot.ts", import.meta.url).href)};
		import { stageSelectedScopePatches, commitSelectedTransition } from ${JSON.stringify(new URL("../lib/transition.ts", import.meta.url).href)};
		const { root, cwd, partial, release, pauseAt } = JSON.parse(process.argv[1]);
		const rename = fs.renameSync;
		let paused = false;
		fs.renameSync = (from, to) => {
			rename(from, to);
			if (paused || to !== pauseAt) return;
			paused = true;
			fs.writeFileSync(partial, "partial");
			const deadline = Date.now() + 20_000;
			while (!fs.existsSync(release)) {
				if (Date.now() > deadline) throw new Error("backup writer fixture expired");
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
			}
		};
		syncBuiltinESMExports();
		await new TemporalRuntime(cwd, "foreign", root).withSelectedFirstPatchTransaction(["global", "cwd", "session"], emptySnapshot("active"), (tx) => {
			const stage = stageSelectedScopePatches(tx, {
				global: { tactics: { cohort: "foreign" } }, cwd: { tactics: { cohort: "new-cwd" } },
				session: { tactics: { cohort: "new-session" } },
			}, [], tx.causalBasis);
			commitSelectedTransition(tx.snapshot, tx, stage, (accepted, next) => tx.publish(next, accepted), tx.causalBasis);
		}, () => {}, undefined, true);
	`, JSON.stringify({ root, cwd, partial, release, pauseAt: temporalScopePaths(cwd, "foreign", "global", root).patches })], { stdio: ["ignore", "ignore", "inherit"] });
	closed = once(child, "close");
	const deadline = Date.now() + 8_000;
	while (!existsSync(partial)) {
		if (Date.now() > deadline || child.exitCode !== null) assert.fail("writer did not pause midway through publication");
		await delay(10);
	}
	assert.equal(existsSync(temporalScopePaths(cwd, "foreign", "session", root).checkpoint), false, "the new namespace is not yet present");
	const partialFiles = captureTemporalFileBases(local.cwd, local.sessionId, root);
	const backup = backupCurrentStateFlowFiles(root, controller.signal);
	operations.push(backup);
	let settled = false;
	backup.then(() => { settled = true; }, () => { settled = true; });
	await delay(2_200);
	assert.equal(settled, false, "live ownership outlasts the old two-second timeout without blocking this timer");
	assert.equal(git(root, "rev-parse", "HEAD"), baseline);
	assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
	const mutex = join(root, ".git", "state-flow-backup.lock");
	assert.equal(readFileSync(mutex, "utf8"), `${process.pid}\n`, "backup mutex remains held across awaited capture");
	if (outcome === "cancel") {
		controller.abort();
		await assert.rejects(backup, { name: "AbortError" });
		assert.equal(existsSync(mutex), false);
		assert.deepEqual(captureTemporalFileBases(local.cwd, local.sessionId, root), partialFiles);
		assert.equal(git(root, "rev-parse", "HEAD"), baseline);
		assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
	} else {
		const waiting = new AbortController();
		const cancelled = backupCurrentStateFlowFiles(root, waiting.signal);
		operations.push(cancelled);
		await delay(40);
		waiting.abort();
		await assert.rejects(cancelled, { name: "AbortError" });
		assert.equal(readFileSync(mutex, "utf8"), `${process.pid}\n`, "canceling a backup waiter cannot release the first owner's mutex");
	}
	assert.equal(readFileSync(join(root, ".state-flow-publication.lock"), "utf8"), `${child.pid}\n`);
	const following = outcome === "accept" ? backupCurrentStateFlowFiles(root, controller.signal) : undefined;
	if (following) operations.push(following);
	writeFileSync(release, "continue");
	assert.equal((await closed)[0], 0);
	const accepted = [...captureTemporalFileBases(local.cwd, local.sessionId, root), ...captureTemporalFileBases(cwd, "foreign", root)];
	const commit = outcome === "accept" ? await backup : await backupCurrentStateFlowFiles(root);
	assert.ok(commit, "a later accepted backup remains retryable after cancellation");
	if (following) assert.equal(await following, undefined, "the next backup reads HEAD only after acquiring its mutex");
	const expected = new Map(accepted.filter((file) => file.bytes !== undefined).map((file) => [relative(root, file.path).split(sep).join("/"), file.bytes]));
	assert.deepEqual(git(root, "ls-tree", "-r", "--name-only", "-z", commit).split("\0").filter(Boolean).sort(), [...expected.keys()].sort());
	for (const [path, bytes] of expected) assert.deepEqual(execFileSync("git", ["-C", root, "show", `${commit}:${path}`]), bytes, path);
	assert.equal(existsSync(mutex), false);
	assert.equal(existsSync(join(root, ".state-flow-publication.lock")), false);
});

for (const change of ["head", "branch"] as const) test(`backup rechecks the Git ${change} after awaiting capture`, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-git-drift-"));
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "checkpoint.json"), "baseline\n");
	const before = await backupCurrentStateFlowFiles(root);
	writeFileSync(join(root, "checkpoint.json"), "accepted current bytes\n");
	const controller = new AbortController();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const owner = withStorageTransaction(root, () => gate);
	const backup = backupCurrentStateFlowFiles(root, controller.signal);
	t.after(async () => {
		controller.abort();
		release();
		await Promise.allSettled([owner, backup]);
		rmSync(root, { recursive: true, force: true });
	});
	if (change === "head") git(root, "commit", "--allow-empty", "-m", "foreign history");
	else git(root, "switch", "-c", "foreign-branch");
	const head = git(root, "rev-parse", "HEAD");
	const branch = git(root, "symbolic-ref", "HEAD");
	const index = readFileSync(join(root, ".git", "index"));
	release();
	await owner;
	await assert.rejects(backup, /Git base changed concurrently/);
	assert.equal(git(root, "rev-parse", "HEAD"), head);
	assert.equal(git(root, "symbolic-ref", "HEAD"), branch);
	assert.equal(git(root, "rev-parse", "main"), change === "head" ? head : before);
	assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
	assert.equal(readFileSync(join(root, "checkpoint.json"), "utf8"), "accepted current bytes\n");
	assert.equal(existsSync(join(root, ".git", "state-flow-backup.lock")), false);
});

test("backup cancellation preserves replacement mutex ownership and both failure causes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-replaced-"));
	git(root, "init", "-b", "main");
	const controller = new AbortController();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const owner = withStorageTransaction(root, () => gate);
	const backup = backupCurrentStateFlowFiles(root, controller.signal);
	t.after(async () => {
		controller.abort();
		release();
		await Promise.allSettled([owner, backup]);
		rmSync(root, { recursive: true, force: true });
	});
	const mutex = join(root, ".git", "state-flow-backup.lock");
	assert.equal(readFileSync(mutex, "utf8"), `${process.pid}\n`);
	fs.renameSync(mutex, join(root, ".git", "displaced-backup-lock"));
	writeFileSync(mutex, "replacement owner\n");
	controller.abort();
	await assert.rejects(backup, (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.equal(error.errors[0].name, "AbortError");
		assert.match(error.errors[1].message, /lock changed.*current owner preserved/);
		return true;
	});
	assert.equal(readFileSync(mutex, "utf8"), "replacement owner\n");
	assert.equal(readFileSync(join(root, ".state-flow-publication.lock"), "utf8"), `${process.pid}\n`);
});

test("backup preserves Git ignore/filter policy, literal paths, and opaque snapshot bytes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-policy-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "meta.json"), "tracked metadata\n");
	git(root, "add", "meta.json");
	git(root, "commit", "-m", "tracked metadata");
	writeFileSync(join(root, ".gitignore"), "meta.json\n");
	writeFileSync(join(root, ".gitattributes"), "checkpoint.json filter=backup-test\n*.jsonl -text\n");
	const filter = "process.stdout.write('filtered:' + require('node:fs').readFileSync(0, 'utf8'))";
	git(root, "config", "filter.backup-test.clean", `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e ${JSON.stringify(filter)}`);
	git(root, "config", "filter.backup-test.required", "true");
	writeFileSync(join(root, "meta.json"), "current tracked metadata\n");
	writeFileSync(join(root, "checkpoint.json"), "captured root\n");
	const cwd = join(root, "--project[1]--");
	mkdirSync(cwd);
	writeFileSync(join(cwd, ".gitattributes"), "checkpoint.json -filter\n");
	writeFileSync(join(cwd, "checkpoint.json"), "literal child\n");
	writeFileSync(join(cwd, "meta.json"), "ignored metadata\n");
	const opaque = Buffer.from([0xff, 0xfe, 0, 10]);
	writeFileSync(join(root, "patches.jsonl"), opaque);
	const commit = (await backupCurrentStateFlowFiles(root))!;
	assert.equal(git(root, "show", `${commit}:checkpoint.json`), "filtered:captured root");
	assert.equal(git(root, "show", `${commit}:--project[1]--/checkpoint.json`), "literal child");
	assert.equal(git(root, "show", `${commit}:meta.json`), "current tracked metadata");
	assert.deepEqual(execFileSync("git", ["-C", root, "show", `${commit}:patches.jsonl`]), opaque);
	assert.equal(git(root, "ls-tree", "--name-only", "-r", commit).includes("--project[1]--/meta.json"), false);
	assert.equal(git(root, "ls-tree", "--name-only", "-r", commit).includes(".gitattributes"), false);
	assert.equal(readFileSync(join(root, "checkpoint.json"), "utf8"), "captured root\n");
	assert.equal(await backupCurrentStateFlowFiles(root), undefined);
});

test("backup inventories only canonical namespace levels and records removed owned directories", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-inventory-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	const cwd = join(root, "--project--");
	const session = join(cwd, "session");
	for (const directory of [session, join(session, "unrelated"), join(cwd, ".private"), join(root, "unrelated")]) mkdirSync(directory, { recursive: true });
	for (const directory of [root, cwd, session]) writeFileSync(join(directory, "checkpoint.json"), "{}\n");
	writeFileSync(join(session, "unrelated", "source.txt"), "Not a backup source");
	const visited: string[] = [];
	const original = fs.readdirSync;
	fs.readdirSync = ((path: any, options: any) => { visited.push(String(path)); return original(path, options); }) as typeof original;
	syncBuiltinESMExports();
	try { assert.ok(await backupCurrentStateFlowFiles(root)); }
	finally { fs.readdirSync = original; syncBuiltinESMExports(); }
	assert.deepEqual(visited.sort(), [root, cwd, session].sort());
	rmSync(session, { recursive: true });
	const removed = (await backupCurrentStateFlowFiles(root))!;
	assert.ok(removed);
	assert.equal(git(root, "ls-tree", "--name-only", "-r", removed).includes("session/"), false);
	assert.equal(readFileSync(join(cwd, "checkpoint.json"), "utf8"), "{}\n");
});

for (const kind of ["symlink", "directory"] as const) test(`backup refuses an owned ${kind} without altering Git or following source bodies`, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-unsafe-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	const path = join(root, "checkpoint.json");
	writeFileSync(path, "{}\n");
	const head = (await backupCurrentStateFlowFiles(root))!;
	const index = readFileSync(join(root, ".git", "index"));
	rmSync(path);
	const outside = join(root, "unrelated-source.txt");
	writeFileSync(outside, "Caller-owned source\n");
	if (kind === "symlink") symlinkSync(outside, path, "file");
	else { mkdirSync(path); writeFileSync(join(path, "unrelated-source.txt"), "Must not stage a directory"); }
	await assert.rejects(backupCurrentStateFlowFiles(root), /not a regular file/);
	assert.equal(git(root, "rev-parse", "HEAD"), head);
	assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
	assert.equal(readFileSync(outside, "utf8"), "Caller-owned source\n");
	assert.equal(existsSync(join(root, ".state-flow-publication.lock")), false);
	assert.equal(existsSync(join(root, ".git", "state-flow-backup.lock")), false);
});

for (const owned of [false, true]) test(`unborn backup preserves caller-only index data (owned files=${owned})`, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "state-flow-backup-unborn-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, "init");
	git(root, "config", "user.name", "State Flow Test");
	git(root, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(root, "notes.txt"), "index-only content\n");
	git(root, "add", "notes.txt");
	rmSync(join(root, "notes.txt"));
	const before = git(root, "ls-files", "--stage", "-z", "--", "notes.txt");
	if (owned) writeFileSync(join(root, "checkpoint.json"), "{}\n");
	const commit = await backupCurrentStateFlowFiles(root);
	assert.equal(commit !== undefined, owned);
	assert.equal(git(root, "ls-files", "--stage", "-z", "--", "notes.txt"), before);
	assert.equal(git(root, "show", ":notes.txt"), "index-only content");
	assert.equal(existsSync(join(root, "notes.txt")), false);
	if (owned) assert.equal(git(root, "ls-tree", "--name-only", "HEAD"), "checkpoint.json");
});

test("settled-turn backup owner requires both a publication and an accepted turn and cancels owned work", async () => {
	const backup = new SettledTurnBackup();
	assert.equal(backup.takeSettledTurn(), false);
	backup.markPublished();
	assert.equal(backup.takeSettledTurn(), false, "publication alone waits for an accepted turn");
	backup.markTurnAccepted();
	assert.equal(backup.takeSettledTurn(), true);
	assert.equal(backup.takeSettledTurn(), false, "consumed once");
	backup.markTurnAccepted();
	assert.equal(backup.takeSettledTurn(), false, "an accepted turn without publication needs no backup");
	backup.markPublished();
	backup.markTurnAccepted();
	backup.clearTurn();
	assert.equal(backup.takeSettledTurn(), false, "cleared turn keeps the due backup");
	backup.markTurnAccepted();
	assert.equal(backup.takeSettledTurn(), true);
	const first = backup.lifetime;
	backup.markPublished();
	backup.cancel();
	assert.equal(first.aborted, true);
	assert.equal(backup.lifetime.aborted, false);
	backup.markTurnAccepted();
	assert.equal(backup.takeSettledTurn(), false, "cancel drops the due backup");
	let release!: () => void;
	const tracked = backup.track(new Promise<void>((resolve) => { release = resolve; }));
	assert.equal(backup.operations.length, 1);
	release();
	await tracked;
	assert.equal(backup.operations.length, 0);
	assert.equal(backup.claimPushFailureNotice(), true);
	assert.equal(backup.claimPushFailureNotice(), false);
	backup.resetPushFailureNotice();
	assert.equal(backup.claimPushFailureNotice(), true);
	backup.abort();
	assert.equal(backup.lifetime.aborted, true, "shutdown opens no new lifetime");
});

// --- Integrated Mode Git Synchronization & Safety ---

function makeIntegratedFixture(
	t: TestContext,
	include: readonly string[] = ["state-flow.json", "state-flow/**", "settings.json", "AGENTS.md", "skills/**", "prompts/**"],
	exclude: readonly string[] = ["**/node_modules/**", "**/.cache/**", "**/*.log", "skills/local-only/**"],
	branch = "workstation",
) {
	const root = mkdtempSync(join(tmpdir(), "state-flow-integrated-git-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const storeRoot = join(agentDir, "state-flow");
	const remote = join(root, "remote.git");
	mkdirSync(agentDir, { recursive: true });
	git(agentDir, "init", "-b", branch);
	git(agentDir, "config", "user.name", "State Flow Test");
	git(agentDir, "config", "user.email", "state-flow@example.invalid");
	writeFileSync(join(agentDir, "state-flow.json"), JSON.stringify({ include, exclude }, null, 2));
	const integrated: IntegratedGitSyncOptions = { storeRoot, whitelist: createSyncWhitelist(include, exclude) };
	const setupRemote = () => {
		mkdirSync(remote, { recursive: true });
		git(remote, "init", "--bare");
		git(agentDir, "remote", "add", "origin", remote);
		git(agentDir, "config", `branch.${branch}.remote`, "origin");
		git(agentDir, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
	};
	return { root, agentDir, storeRoot, remote, branch, integrated, setupRemote };
}

test("integrated sync enforces whitelist/exclude, create/modify/delete, non-default branch, and simultaneous user+agent edits", async (t) => {
	const f = makeIntegratedFixture(t);
	f.setupRemote();

	// Seed simultaneous user environment files, disallowed files, and agent state
	mkdirSync(join(f.agentDir, "skills", "helper"), { recursive: true });
	mkdirSync(join(f.agentDir, "skills", "local-only"), { recursive: true });
	mkdirSync(join(f.agentDir, "prompts"), { recursive: true });
	mkdirSync(join(f.agentDir, "sessions"), { recursive: true });
	mkdirSync(join(f.agentDir, "tmp", "pi-state-flow"), { recursive: true });
	writeFileSync(join(f.agentDir, "settings.json"), '{"theme":"dark"}\n');
	writeFileSync(join(f.agentDir, "AGENTS.md"), "# User rules\n");
	writeFileSync(join(f.agentDir, "skills", "helper", "SKILL.md"), "# Helper\n");
	writeFileSync(join(f.agentDir, "skills", "local-only", "SKILL.md"), "# Excluded\n");
	writeFileSync(join(f.agentDir, "skills", "helper", "debug.log"), "runtime log\n");
	writeFileSync(join(f.agentDir, "prompts", "review.md"), "Review prompt\n");
	writeFileSync(join(f.agentDir, "auth.json"), '{"token":"secret"}\n');
	writeFileSync(join(f.agentDir, "sessions", "s1.jsonl"), '{"type":"session"}\n');
	writeFileSync(join(f.agentDir, "tmp", "pi-state-flow", "logs.jsonl"), '{"error":"diag"}\n');
	writeFileSync(join(f.agentDir, "unlisted.txt"), "stay untouched\n");

	// Seed canonical agent state + state-flow/config.json under state-flow/
	const runtime = new TemporalRuntime(join(f.root, "project"), "s1", f.storeRoot);
	await runtime.withSelectedFirstPatchTransaction(DEFAULT_SCOPE_SELECTION, emptySnapshot("active"), tx => tx.publish(tx.snapshot), () => {}, undefined, true);
	writeFileSync(join(f.storeRoot, "config.json"), JSON.stringify({ mode: "passive" }) + "\n");

	const first = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	assert.ok(first);
	assert.equal(git(f.agentDir, "symbolic-ref", "--short", "HEAD"), f.branch, "stays on active custom branch without switching to main/master");
	const firstTree = git(f.agentDir, "ls-tree", "-r", "--name-only", first).split("\n").filter(Boolean);
	assert.ok(firstTree.includes("state-flow.json"));
	assert.ok(firstTree.includes("state-flow/config.json"), "state-flow/config.json is synced under state-flow/");
	assert.ok(firstTree.includes("settings.json"));
	assert.ok(firstTree.includes("AGENTS.md"));
	assert.ok(firstTree.includes("skills/helper/SKILL.md"));
	assert.ok(firstTree.includes("prompts/review.md"));
	assert.ok(firstTree.includes("state-flow/checkpoint.json"));
	for (const blocked of ["auth.json", "unlisted.txt", "sessions/s1.jsonl", "tmp/pi-state-flow/logs.jsonl", "skills/local-only/SKILL.md", "skills/helper/debug.log"]) {
		assert.equal(firstTree.includes(blocked), false, `must not include ${blocked}`);
	}

	// Push to remote on active branch
	const pushed = await pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated);
	assert.deepEqual(pushed, { commit: first, remote: "origin", ref: `refs/heads/${f.branch}` });
	assert.equal(git(f.remote, "rev-parse", `refs/heads/${f.branch}`), first);
	assert.equal(await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), undefined, "no-op when nothing changed");

	// Modify allowed user file, delete allowed file, and update agent state simultaneously
	writeFileSync(join(f.agentDir, "settings.json"), '{"theme":"light"}\n');
	rmSync(join(f.agentDir, "prompts", "review.md"));
	writeFileSync(join(f.agentDir, "unlisted.txt"), "modified unlisted\n");
	await runtime.withSelectedPatchTransaction((tx) => {
		const stage = stageSelectedScopePatches(tx, { global: { strategy: { env: "portable" } } }, [], tx.causalBasis);
		commitSelectedTransition(tx.snapshot, tx, stage, (accepted, next) => tx.publish(next, accepted), tx.causalBasis);
	}, () => {});

	const second = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	assert.ok(second);
	assert.equal(git(f.agentDir, "show", `${second}:settings.json`), '{"theme":"light"}');
	const secondTree = git(f.agentDir, "ls-tree", "-r", "--name-only", second).split("\n").filter(Boolean);
	assert.equal(secondTree.includes("prompts/review.md"), false, "deleted allowed file removed from tree");
	assert.equal(secondTree.includes("unlisted.txt"), false);
	assert.equal(readFileSync(join(f.agentDir, "unlisted.txt"), "utf8"), "modified unlisted\n");
	assert.equal(readFileSync(join(f.agentDir, "auth.json"), "utf8"), '{"token":"secret"}\n');
	// Push second commit before narrowing include so only the narrowing commit is outgoing next
	await pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated);
	git(f.agentDir, "fetch", "origin");

	// Removing a path from include does NOT delete it from filesystem or rewrite history
	const narrowerInclude = ["state-flow.json", "state-flow/**", "settings.json"];
	writeFileSync(join(f.agentDir, "state-flow.json"), JSON.stringify({ include: narrowerInclude }, null, 2));
	const narrower: IntegratedGitSyncOptions = { storeRoot: f.storeRoot, whitelist: createSyncWhitelist(narrowerInclude, []) };
	const third = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, narrower))!;
	assert.ok(third);
	assert.equal(existsSync(join(f.agentDir, "AGENTS.md")), true, "removed-from-include file stays on disk");
	assert.equal(git(f.agentDir, "ls-tree", "-r", "--name-only", third).split("\n").includes("AGENTS.md"), true, "not auto-deleted from Git history");
	// Pushing this commit succeeds because the outgoing commit itself only changed state-flow.json
	git(f.agentDir, "fetch", "origin");
	const pushedThird = await pushCurrentStateFlowBackup(f.agentDir, undefined, narrower);
	assert.equal(pushedThird?.commit, third);
});

test("integrated sync handles missing upstream and detached HEAD safely without switching branches", async (t) => {
	const f = makeIntegratedFixture(t, ["state-flow.json", "settings.json"], [], "custom-local");
	writeFileSync(join(f.agentDir, "settings.json"), '{"local":true}\n');
	// Missing upstream: commit succeeds locally, push stays local-only (returns undefined)
	const commit = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	assert.ok(commit);
	assert.equal(await pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), undefined);
	assert.equal(git(f.agentDir, "symbolic-ref", "--short", "HEAD"), "custom-local");

	// Detached HEAD: refuses commit and push without creating or switching branches
	git(f.agentDir, "checkout", "--detach", commit);
	writeFileSync(join(f.agentDir, "settings.json"), '{"local":false}\n');
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /attached Git branch/);
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), /attached Git branch/);
	assert.equal(git(f.agentDir, "rev-parse", "HEAD"), commit);
});

test("integrated sync preserves unrelated user-staged files while refusing conflicting allowed or forbidden staged files", async (t) => {
	const f = makeIntegratedFixture(t);
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":1}\n');
	const head = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;

	// 1. Unrelated user-staged file outside whitelist stays intact in user index and NEVER enters State Flow's commit
	writeFileSync(join(f.agentDir, "user-draft.txt"), "staged draft\n");
	git(f.agentDir, "add", "user-draft.txt");
	const stagedDraftEntry = git(f.agentDir, "ls-files", "--stage", "-z", "--", "user-draft.txt");
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":2}\n');
	const synced = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	assert.ok(synced);
	assert.equal(git(f.agentDir, "show", `${synced}:settings.json`), '{"v":2}');
	assert.equal(git(f.agentDir, "ls-tree", "-r", "--name-only", synced).split("\n").includes("user-draft.txt"), false, "unrelated staged file never leaks into backup commit");
	assert.equal(git(f.agentDir, "ls-files", "--stage", "-z", "--", "user-draft.txt"), stagedDraftEntry, "user index entry preserved untouched");
	git(f.agentDir, "reset", "--quiet", "HEAD", "--", "user-draft.txt");

	// 2. Staged allowed file refuses so user's staged changes are never clobbered
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":3}\n');
	git(f.agentDir, "add", "settings.json");
	const indexBeforeAllowed = readFileSync(join(f.agentDir, ".git", "index"));
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /allowed file "settings\.json" has staged changes/);
	assert.equal(git(f.agentDir, "rev-parse", "HEAD"), synced);
	assert.deepEqual(readFileSync(join(f.agentDir, ".git", "index")), indexBeforeAllowed);
	git(f.agentDir, "reset", "--quiet", "HEAD", "--", "settings.json");

	// 3. Staged forbidden/sensitive file refuses safely
	writeFileSync(join(f.agentDir, "auth.json"), '{"token":"secret"}\n');
	git(f.agentDir, "add", "-f", "auth.json");
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /forbidden or sensitive file is staged in Git index.*"auth\.json"/);
	assert.equal(git(f.agentDir, "rev-parse", "HEAD"), synced);
	assert.notEqual(synced, head);
});

test("integrated sync refuses already-tracked forbidden files even when listed in .gitignore", async (t) => {
	const f = makeIntegratedFixture(t);
	f.setupRemote();
	writeFileSync(join(f.agentDir, "settings.json"), '{"ok":true}\n');
	writeFileSync(join(f.agentDir, "auth.json"), '{"oauth":"live"}\n');
	writeFileSync(join(f.agentDir, ".gitignore"), "auth.json\n");
	git(f.agentDir, "add", "-f", "auth.json", "settings.json");
	git(f.agentDir, "commit", "-m", "user accidentally tracked auth.json");
	const head = git(f.agentDir, "rev-parse", "HEAD");

	writeFileSync(join(f.agentDir, "settings.json"), '{"ok":false}\n');
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /forbidden or sensitive file is already tracked in HEAD.*auth\.json/);
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), /forbidden or sensitive file is already tracked in HEAD.*auth\.json/);
	assert.equal(git(f.agentDir, "rev-parse", "HEAD"), head);
});

test("integrated push respects ordinary manual commits while blocking outgoing forbidden paths or secrets in earlier commits", async (t) => {
	const f = makeIntegratedFixture(t);
	f.setupRemote();
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":1}\n');
	const base = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	await pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated);
	git(f.agentDir, "fetch", "origin");

	// Scenario 0: User's ordinary manual commit (e.g. .gitignore) is respected (whitelist is not a Git ACL)
	writeFileSync(join(f.agentDir, ".gitignore"), "auth.json\nsessions/\n");
	git(f.agentDir, "add", ".gitignore");
	git(f.agentDir, "commit", "-m", "manual .gitignore update");
	const manualCommit = git(f.agentDir, "rev-parse", "HEAD");
	const pushedManual = await pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated);
	assert.equal(pushedManual?.commit, manualCommit);
	git(f.agentDir, "fetch", "origin");

	// Scenario 1: Outgoing commit touches a forbidden/excluded file (skills/local-only/secret.md)
	mkdirSync(join(f.agentDir, "skills", "local-only"), { recursive: true });
	writeFileSync(join(f.agentDir, "skills", "local-only", "secret.md"), "excluded local note\n");
	git(f.agentDir, "add", "skills/local-only/secret.md");
	git(f.agentDir, "commit", "-m", "committed excluded file");
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), /forbidden or sensitive file is already tracked in HEAD|touches forbidden or sensitive path/);
	assert.equal(git(f.remote, "rev-parse", `refs/heads/${f.branch}`), manualCommit, "remote must not receive forbidden commit");

	// Reset local branch back to manualCommit for Scenario 2
	git(f.agentDir, "reset", "--hard", manualCommit);
	const fakeSecret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
	writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ key: fakeSecret }));
	git(f.agentDir, "add", "settings.json");
	git(f.agentDir, "commit", "-m", "oops leaked key");
	// Even if user deletes the key in a follow-up commit, the earlier outgoing commit still contains it!
	writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ key: "" }));
	git(f.agentDir, "add", "settings.json");
	git(f.agentDir, "commit", "-m", "removed key");
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), (err: unknown) => {
		assert.ok(err instanceof Error);
		assert.match(err.message, /potential secret \(anthropic-api-key\) detected in outgoing commit/);
		assert.equal(err.message.includes(fakeSecret), false, "diagnostic must never echo the secret");
		return true;
	});
	assert.equal(git(f.remote, "rev-parse", `refs/heads/${f.branch}`), manualCommit);
	assert.notEqual(manualCommit, base);
});

test("integrated sync blocks plaintext secrets in worktree files without leaking secret values in diagnostics", async (t) => {
	const f = makeIntegratedFixture(t);
	const secretToken = "ghp_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ";
	writeFileSync(join(f.agentDir, "settings.json"), `{"githubToken":"${secretToken}"}\n`);
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), (err: unknown) => {
		assert.ok(err instanceof Error);
		assert.match(err.message, /potential secret \(github-token\) detected in "settings\.json"/);
		assert.equal(err.message.includes(secretToken), false, "diagnostic must never leak secret");
		return true;
	});
});

test("integrated sync isolates nested Git repositories, rejects included symlinks, and works inside a Git worktree", async (t) => {
	const f = makeIntegratedFixture(t, ["state-flow.json", "settings.json", "extensions/**", "skills/**"], ["skills/excluded-link"]);

	// 1. Nested Git repo inside extensions/my-ext/ must be skipped cleanly without leaking .git or its files
	const nestedExt = join(f.agentDir, "extensions", "my-ext");
	mkdirSync(nestedExt, { recursive: true });
	git(nestedExt, "init", "-b", "main");
	writeFileSync(join(nestedExt, "index.ts"), "export default () => {};\n");
	mkdirSync(join(f.agentDir, "extensions", "plain-ext"), { recursive: true });
	writeFileSync(join(f.agentDir, "extensions", "plain-ext", "index.ts"), "export const plain = true;\n");

	// Excluded symlink does not block sync; outside-whitelist symlink does not block sync
	const outside = join(f.root, "outside-secret.txt");
	writeFileSync(outside, "top secret outside agentDir\n");
	mkdirSync(join(f.agentDir, "skills"), { recursive: true });
	symlinkSync(outside, join(f.agentDir, "skills", "excluded-link"));
	symlinkSync(outside, join(f.agentDir, "outside-link"));

	const commit = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	assert.ok(commit);
	const tree = git(f.agentDir, "ls-tree", "-r", "--name-only", commit).split("\n").filter(Boolean);
	assert.ok(tree.includes("extensions/plain-ext/index.ts"));
	assert.equal(tree.some(p => p.startsWith("extensions/my-ext")), false, "nested Git repo must never be committed");
	assert.equal(tree.some(p => p.includes(".git")), false);
	assert.equal(tree.includes("skills/excluded-link"), false);
	assert.equal(tree.includes("outside-link"), false);

	// 2. Included unexcluded symlink refuses sync without reading or staging outside target
	symlinkSync(outside, join(f.agentDir, "skills", "escape.md"));
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /symlink at "skills\/escape\.md" is not allowed/);
	rmSync(join(f.agentDir, "skills", "escape.md"));

	// 3. Linked Git worktree as integrated agentDir
	const wtAgent = join(f.root, "wt-agent");
	git(f.agentDir, "worktree", "add", "-b", "wt-branch", wtAgent);
	writeFileSync(join(wtAgent, "settings.json"), '{"worktree":true}\n');
	const wtIntegrated: IntegratedGitSyncOptions = { storeRoot: join(wtAgent, "state-flow"), whitelist: f.integrated.whitelist };
	const wtCommit = (await backupCurrentStateFlowFiles(wtAgent, undefined, true, wtIntegrated))!;
	assert.ok(wtCommit);
	assert.equal(git(wtAgent, "symbolic-ref", "--short", "HEAD"), "wt-branch");
	assert.equal(git(wtAgent, "show", `${wtCommit}:settings.json`), '{"worktree":true}');
});

test("integrated sync refuses diverged history and in-progress merge conflicts without data loss", async (t) => {
	const f = makeIntegratedFixture(t);
	f.setupRemote();
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":1}\n');
	assert.ok(await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated));
	await pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated);
	git(f.agentDir, "fetch", "origin");

	// Peer pushes a conflicting commit to remote
	const peer = join(f.root, "peer");
	git(f.root, "clone", "--branch", f.branch, f.remote, peer);
	git(peer, "config", "user.name", "Peer");
	git(peer, "config", "user.email", "peer@example.invalid");
	writeFileSync(join(peer, "settings.json"), '{"v":"peer"}\n');
	git(peer, "add", "settings.json");
	git(peer, "commit", "-m", "peer change");
	git(peer, "push", "origin", f.branch);
	const remoteTip = git(f.remote, "rev-parse", `refs/heads/${f.branch}`);

	// 1. Before fetch, local creates commit, non-force push rejects safely without overwriting remote
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":"local"}\n');
	const localCommit = (await backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated))!;
	assert.ok(localCommit);
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), /Git backup push failed/);
	assert.equal(git(f.remote, "rev-parse", `refs/heads/${f.branch}`), remoteTip, "remote history never force-overwritten");

	// 2. After fetch, local knows it diverged from upstream -> commit and push both refuse safely
	git(f.agentDir, "fetch", "origin");
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":"local-2"}\n');
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /diverged from or is behind upstream/);
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), /diverged from or is behind upstream/);
	assert.equal(git(f.agentDir, "rev-parse", "HEAD"), localCommit);

	// 3. In-progress merge conflict -> refuses safely without touching index or HEAD
	writeFileSync(join(f.agentDir, "settings.json"), '{"v":"local"}\n');
	try { git(f.agentDir, "merge", `origin/${f.branch}`); } catch { /* expected conflict */ }
	await assert.rejects(backupCurrentStateFlowFiles(f.agentDir, undefined, true, f.integrated), /Git operation in progress|unresolved merge conflicts/);
	await assert.rejects(pushCurrentStateFlowBackup(f.agentDir, undefined, f.integrated), /Git operation in progress|unresolved merge conflicts/);
	git(f.agentDir, "merge", "--abort");
});
