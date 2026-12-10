// Domain: optional settled-turn Git synchronization for Standalone canonical stores and Integrated agent environments.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { captureOwnedFileBases, isStateFlowOwnedPath } from "./durable.js";
import { detectSecretContent, isPathWithinRoot, redactSecrets, sanitizedGitEnv, } from "./placement.js";
import { withFilePublicationLock, withStorageTransaction } from "./storage.js";
const GIT_TIMEOUT_MS = 15_000;
const MAX_OUTGOING_BLOB_SCAN_BYTES = 2 * 1024 * 1024;
const STATE_FLOW_COMMIT_TRAILER = "State-Flow-Durable: v1";
const activePushes = new Map();
const IN_PROGRESS_GIT_MARKERS = [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
];
function git(repositoryRoot, args, options = {}) {
    const result = spawnSync("git", ["-C", repositoryRoot, ...args], {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        input: options.input,
        env: sanitizedGitEnv(options.env),
    });
    const status = result.status ?? 1;
    const stdout = result.stdout ?? "";
    const stderr = result.error?.message ?? result.stderr ?? "";
    if (result.error || (status !== 0 && !options.allowFailure)) {
        const detail = redactSecrets(stderr.trim() || stdout.trim() || `exit status ${status}`);
        throw new Error(`Git command failed (${args.join(" ")}): ${detail}`);
    }
    return { status, stdout, stderr };
}
function gitBytes(repositoryRoot, args) {
    const result = spawnSync("git", ["-C", repositoryRoot, ...args], {
        timeout: GIT_TIMEOUT_MS,
        env: sanitizedGitEnv(),
        maxBuffer: MAX_OUTGOING_BLOB_SCAN_BYTES + 1024,
    });
    const status = result.status ?? 1;
    if (result.error || status !== 0) {
        const stderr = result.stderr ? result.stderr.toString("utf8").trim() : "";
        const detail = redactSecrets(result.error?.message ?? (stderr || `exit status ${status}`));
        throw new Error(`Git command failed (${args.join(" ")}): ${detail}`);
    }
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
}
function assertDirectoryPath(path) {
    const parent = dirname(path);
    if (parent !== path)
        assertDirectoryPath(parent);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw new Error(`State Flow repository path is not a regular directory: ${path}`);
    }
}
function assertRepositoryRoot(repositoryRoot) {
    const expected = resolve(repositoryRoot);
    assertDirectoryPath(expected);
    if (lstatSync(resolve(expected, ".git"), { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`State Flow Git metadata must not be a symlink: ${expected}`);
    }
    const actual = resolve(git(expected, ["rev-parse", "--show-toplevel"]).stdout.trim());
    if (actual !== expected)
        throw new Error(`State Flow backup repository root mismatch: expected ${expected}, found ${actual}`);
    return expected;
}
function assertNoGitOperationInProgress(repositoryRoot) {
    const gitDir = resolve(repositoryRoot, git(repositoryRoot, ["rev-parse", "--git-dir"]).stdout.trim());
    for (const marker of IN_PROGRESS_GIT_MARKERS) {
        if (lstatSync(join(gitDir, marker), { throwIfNoEntry: false }) !== undefined) {
            throw new Error(`State Flow Git sync paused: Git operation in progress (${marker}); finish or abort it first`);
        }
    }
    const unmerged = git(repositoryRoot, ["ls-files", "--unmerged", "-z"]).stdout;
    if (unmerged.length > 0) {
        throw new Error("State Flow Git sync paused: unresolved merge conflicts in Git index; resolve them first");
    }
}
function listStagedPaths(repositoryRoot, expectedHead) {
    const raw = expectedHead === undefined
        ? git(repositoryRoot, ["ls-files", "--cached", "-z"]).stdout
        : git(repositoryRoot, ["diff", "--cached", "--name-only", "-z"]).stdout;
    return raw.split("\0").filter(Boolean);
}
/**
 * Preserve unrelated user-staged files (outside the whitelist), while refusing when a forbidden/sensitive file
 * or an allowed sync candidate has conflicting staged changes in the user's index.
 */
function assertIntegratedIndexSafe(repositoryRoot, expectedHead, whitelist) {
    for (const path of listStagedPaths(repositoryRoot, expectedHead)) {
        if (whitelist.isForbidden(path)) {
            throw new Error(`State Flow integrated sync refused: forbidden or sensitive file is staged in Git index: ${JSON.stringify(path)}; unstage it before syncing`);
        }
        if (whitelist.isAllowed(path)) {
            throw new Error(`State Flow integrated sync refused: allowed file ${JSON.stringify(path)} has staged changes in Git index; commit or unstage it before automatic sync`);
        }
    }
}
function listHeadTreeEntries(repositoryRoot, commit) {
    if (commit === undefined)
        return [];
    const raw = git(repositoryRoot, ["ls-tree", "-r", "-z", commit]).stdout;
    if (!raw)
        return [];
    const entries = [];
    for (const record of raw.split("\0")) {
        if (!record)
            continue;
        const tab = record.indexOf("\t");
        if (tab === -1)
            continue;
        const [mode, type, oid] = record.slice(0, tab).split(" ");
        const path = record.slice(tab + 1);
        if (mode && type && oid && path)
            entries.push({ mode, type, oid, path });
    }
    return entries;
}
function assertHeadSafeForIntegrated(repositoryRoot, commit, whitelist) {
    const entries = listHeadTreeEntries(repositoryRoot, commit);
    for (const entry of entries) {
        if (whitelist.isForbidden(entry.path)) {
            throw new Error(`State Flow integrated sync refused: forbidden or sensitive file is already tracked in HEAD: ${JSON.stringify(entry.path)}; untrack it before syncing`);
        }
        if (entry.mode === "160000") {
            throw new Error(`State Flow integrated sync refused: nested Git repository (gitlink) is tracked in HEAD: ${JSON.stringify(entry.path)}`);
        }
        if (entry.mode === "120000" && whitelist.isAllowed(entry.path)) {
            throw new Error(`State Flow integrated sync refused: symlink is tracked inside allowed path in HEAD: ${JSON.stringify(entry.path)}`);
        }
    }
    return entries;
}
function resolveUpstreamCommit(repositoryRoot, branchRef) {
    const branch = branchRef.startsWith("refs/heads/") ? branchRef.slice("refs/heads/".length) : branchRef;
    const result = git(repositoryRoot, ["rev-parse", "--verify", "--quiet", `${branch}@{upstream}`], { allowFailure: true });
    return result.status === 0 && result.stdout.trim().length > 0 ? result.stdout.trim() : undefined;
}
function assertNotDivergedFromUpstream(repositoryRoot, branchRef, commit) {
    const upstream = resolveUpstreamCommit(repositoryRoot, branchRef);
    if (upstream === undefined || commit === undefined)
        return upstream;
    const ancestor = git(repositoryRoot, ["merge-base", "--is-ancestor", upstream, commit], { allowFailure: true });
    if (ancestor.status !== 0) {
        throw new Error("State Flow integrated sync refused: local branch has diverged from or is behind upstream; reconcile with git pull or rebase manually");
    }
    return upstream;
}
function assertOutgoingCommitsSafe(repositoryRoot, branchRef, commit, whitelist) {
    assertNoGitOperationInProgress(repositoryRoot);
    assertHeadSafeForIntegrated(repositoryRoot, commit, whitelist);
    const upstream = assertNotDivergedFromUpstream(repositoryRoot, branchRef, commit);
    const range = upstream ? `${upstream}..${commit}` : commit;
    const revisions = git(repositoryRoot, ["rev-list", range]).stdout.trim().split(/\r?\n/).filter(Boolean);
    for (const rev of revisions) {
        const raw = git(repositoryRoot, ["diff-tree", "--root", "--no-commit-id", "-r", "-m", "--raw", "--no-abbrev", "--no-renames", "-z", rev]).stdout;
        if (!raw)
            continue;
        const tokens = raw.split("\0");
        for (let i = 0; i + 1 < tokens.length; i += 2) {
            const header = tokens[i];
            const path = tokens[i + 1];
            if (!header.startsWith(":") || !path)
                continue;
            const parts = header.slice(1).split(" ");
            const newMode = parts[1] ?? "";
            const newOid = parts[3] ?? "";
            const status = parts[4] ?? "";
            const shortRev = rev.slice(0, 12);
            if (whitelist.isForbidden(path)) {
                throw new Error(`State Flow integrated push refused: outgoing commit ${shortRev} touches forbidden or sensitive path ${JSON.stringify(path)}`);
            }
            if (newMode === "160000") {
                throw new Error(`State Flow integrated push refused: outgoing commit ${shortRev} contains nested Git repository ${JSON.stringify(path)}`);
            }
            if (newMode === "120000") {
                throw new Error(`State Flow integrated push refused: outgoing commit ${shortRev} contains symlink ${JSON.stringify(path)}`);
            }
            if (status !== "D" && newOid && !/^0+$/.test(newOid)) {
                const size = Number(git(repositoryRoot, ["cat-file", "-s", newOid]).stdout.trim());
                if (Number.isFinite(size) && size > 0 && size <= MAX_OUTGOING_BLOB_SCAN_BYTES) {
                    const bytes = gitBytes(repositoryRoot, ["cat-file", "blob", newOid]);
                    const finding = detectSecretContent(bytes);
                    if (finding) {
                        throw new Error(`State Flow integrated push refused: potential secret (${finding.rule}) detected in outgoing commit ${shortRev} at ${JSON.stringify(path)}`);
                    }
                }
            }
        }
    }
}
async function withBackupLock(repositoryRoot, action, signal, waitForLock = true) {
    signal?.throwIfAborted();
    const root = assertRepositoryRoot(repositoryRoot);
    const common = resolve(root, git(root, ["rev-parse", "--git-common-dir"]).stdout.trim());
    const path = resolve(common, "state-flow-backup.lock");
    return withFilePublicationLock(path, () => action(root), signal, (cause) => new Error(`State Flow backup lock is unavailable at ${JSON.stringify(path)}; retry on a later settled turn`, { cause }), waitForLock);
}
/** Inventory only the bounded canonical namespace, never artifact sources or unrelated directory trees. */
function captureBackupFiles(root, tracked) {
    const paths = new Set([...tracked].map((path) => resolve(root, path)));
    const visit = (directory, depth) => {
        assertDirectoryPath(directory);
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (isStateFlowOwnedPath(path, root)) {
                if (!entry.isFile())
                    throw new Error(`State Flow backup source is not a regular file: ${path}`);
                paths.add(path);
            }
            else if (depth < 2 && isStateFlowOwnedPath(join(path, "checkpoint.json"), root)) {
                if (entry.isSymbolicLink())
                    throw new Error(`State Flow backup namespace is not a regular directory: ${path}`);
                if (entry.isDirectory())
                    visit(path, depth + 1);
            }
        }
    };
    visit(root, 0);
    return captureOwnedFileBases([...paths].sort(), root).map((file) => ({
        path: relative(root, file.path).split(sep).join("/"),
        bytes: file.bytes,
        mode: file.bytes === undefined ? 0o600 : lstatSync(file.path).mode,
    }));
}
function readRegularFileNoFollow(fullPath) {
    let descriptor;
    try {
        descriptor = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(descriptor);
        if (!stat.isFile()) {
            throw new Error(`State Flow sync source is not a regular file: ${fullPath}`);
        }
        return { bytes: readFileSync(descriptor), mode: stat.mode };
    }
    catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ELOOP") {
            throw new Error(`State Flow sync source must not be a symlink: ${fullPath}`);
        }
        throw error;
    }
    finally {
        if (descriptor !== undefined)
            closeSync(descriptor);
    }
}
/**
 * Capture integrated environment files in two phases:
 * 1. Canonical State Flow files under a short `withStorageTransaction(storeRoot)` lock (released before other I/O/Git).
 * 2. Allowed environment files in `gitRoot`, guided by the whitelist, skipping nested Git repos, rejecting symlinks and secrets.
 */
async function captureIntegratedFiles(gitRoot, headPaths, integrated, signal, waitForLock = true) {
    const { whitelist } = integrated;
    const storeRoot = resolve(integrated.storeRoot);
    if (storeRoot !== gitRoot && !isPathWithinRoot(gitRoot, storeRoot)) {
        throw new Error(`State Flow store ${storeRoot} is outside integrated Git root ${gitRoot}`);
    }
    const storePrefix = storeRoot === gitRoot ? "" : relative(gitRoot, storeRoot).split(sep).join("/");
    const captured = new Map();
    // Phase 1: capture canonical State Flow files atomically under the store lock.
    const storeTracked = new Set();
    for (const path of headPaths) {
        if (!whitelist.isAllowed(path))
            continue;
        if (storePrefix && path.startsWith(`${storePrefix}/`)) {
            const relToStore = path.slice(storePrefix.length + 1);
            if (isStateFlowOwnedPath(resolve(storeRoot, relToStore), storeRoot)) {
                storeTracked.add(relToStore);
            }
        }
    }
    const storeStat = lstatSync(storeRoot, { throwIfNoEntry: false });
    if (storeStat) {
        if (!storeStat.isDirectory() || storeStat.isSymbolicLink()) {
            throw new Error(`State Flow store path is not a regular directory: ${storeRoot}`);
        }
        if (storePrefix === "" || whitelist.canDescend(storePrefix) || storeTracked.size > 0) {
            const storeSnapshot = await withStorageTransaction(storeRoot, () => captureBackupFiles(storeRoot, storeTracked), signal, waitForLock);
            signal?.throwIfAborted();
            for (const file of storeSnapshot) {
                const relToGit = storePrefix ? `${storePrefix}/${file.path}` : file.path;
                if (!whitelist.isAllowed(relToGit))
                    continue;
                captured.set(relToGit, { path: relToGit, bytes: file.bytes, mode: file.mode });
            }
        }
    }
    else {
        for (const relToStore of storeTracked) {
            const relToGit = `${storePrefix}/${relToStore}`;
            captured.set(relToGit, { path: relToGit, bytes: undefined, mode: 0o600 });
        }
    }
    // Phase 1b: capture root state-flow/config.json outside the canonical semantic lock when included.
    if (storePrefix) {
        const storeConfigRel = `${storePrefix}/config.json`;
        if (whitelist.isAllowed(storeConfigRel)) {
            const storeConfigFull = join(storeRoot, "config.json");
            const cfgStat = lstatSync(storeConfigFull, { throwIfNoEntry: false });
            if (cfgStat) {
                if (cfgStat.isSymbolicLink()) {
                    throw new Error(`State Flow integrated sync refused: symlink at ${JSON.stringify(storeConfigRel)} is not allowed inside included paths; exclude it or replace with a regular file`);
                }
                if (!cfgStat.isFile()) {
                    throw new Error(`State Flow sync source is not a regular file: ${storeConfigRel}`);
                }
                const { bytes, mode } = readRegularFileNoFollow(storeConfigFull);
                captured.set(storeConfigRel, { path: storeConfigRel, bytes, mode });
            }
        }
    }
    // Phase 2: whitelist-guided traversal of allowed non-store files in gitRoot.
    const visit = (directory, relDir) => {
        signal?.throwIfAborted();
        assertDirectoryPath(directory);
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.name === ".git")
                continue;
            const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
            if (relPath === storePrefix)
                continue;
            const fullPath = join(directory, entry.name);
            if (!isPathWithinRoot(gitRoot, fullPath)) {
                throw new Error(`State Flow sync path escapes repository root: ${relPath}`);
            }
            if (entry.isSymbolicLink()) {
                if (whitelist.isForbidden(relPath))
                    continue;
                if (whitelist.isAllowed(relPath) || whitelist.canDescend(relPath)) {
                    throw new Error(`State Flow integrated sync refused: symlink at ${JSON.stringify(relPath)} is not allowed inside included paths; exclude it or replace with a regular file`);
                }
                continue;
            }
            if (entry.isDirectory()) {
                if (!whitelist.canDescend(relPath))
                    continue;
                // Never descend into nested Git repositories (regular .git dir, worktree .git file, or symlink).
                if (lstatSync(join(fullPath, ".git"), { throwIfNoEntry: false }) !== undefined)
                    continue;
                visit(fullPath, relPath);
                continue;
            }
            if (entry.isFile()) {
                if (!whitelist.isAllowed(relPath))
                    continue;
                const { bytes, mode } = readRegularFileNoFollow(fullPath);
                captured.set(relPath, { path: relPath, bytes, mode });
                continue;
            }
            if (whitelist.isAllowed(relPath)) {
                throw new Error(`State Flow sync source is not a regular file: ${relPath}`);
            }
        }
    };
    visit(gitRoot, "");
    // Capture deletions of allowed tracked files that disappeared from disk.
    for (const path of headPaths) {
        if (captured.has(path) || !whitelist.isAllowed(path))
            continue;
        const fullPath = resolve(gitRoot, path);
        if (!isPathWithinRoot(gitRoot, fullPath))
            continue;
        const stat = lstatSync(fullPath, { throwIfNoEntry: false });
        if (stat === undefined) {
            captured.set(path, { path, bytes: undefined, mode: 0o600 });
        }
        else {
            throw new Error(`State Flow integrated sync refused: tracked allowed path ${JSON.stringify(path)} is inside a nested Git repository or non-regular path`);
        }
    }
    // Phase 3: scan every captured file for plaintext secrets before staging.
    const files = [...captured.values()].sort((a, b) => a.path.localeCompare(b.path));
    for (const file of files) {
        if (file.bytes === undefined)
            continue;
        const finding = detectSecretContent(file.bytes);
        if (finding) {
            throw new Error(`State Flow integrated sync refused: potential secret (${finding.rule}) detected in ${JSON.stringify(file.path)}; remove the secret or exclude the file`);
        }
    }
    return files;
}
/** Stage captured bytes through native Git filters without rereading live canonical files. */
function prepareBackupWorktree(root, worktree, files) {
    mkdirSync(worktree);
    const directories = new Set();
    for (const file of files) {
        if (file.bytes === undefined)
            continue;
        const target = join(worktree, file.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.bytes, { mode: file.mode & 0o777 });
        let directory = dirname(file.path);
        while (true) {
            directories.add(directory);
            if (directory === ".")
                break;
            directory = dirname(directory);
        }
    }
    // Git policy is not semantic input and is read outside the canonical lock.
    for (const directory of directories) {
        const source = join(root, directory, ".gitattributes");
        assertDirectoryPath(dirname(source));
        const stat = lstatSync(source, { throwIfNoEntry: false });
        if (!stat)
            continue;
        if (!stat.isFile() || stat.isSymbolicLink())
            throw new Error(`State Flow backup attributes are not a regular file: ${source}`);
        writeFileSync(join(worktree, directory, ".gitattributes"), readFileSync(source, { flag: constants.O_RDONLY | constants.O_NOFOLLOW }), { mode: 0o600 });
    }
}
function currentHead(repositoryRoot) {
    const result = git(repositoryRoot, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
    return result.status === 0 ? result.stdout.trim() : undefined;
}
function currentBranchRef(repositoryRoot) {
    const result = git(repositoryRoot, ["symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
    if (result.status !== 0 || result.stdout.trim().length === 0)
        throw new Error("State Flow backup requires an attached Git branch");
    return result.stdout.trim();
}
function configuredPushDestination(repositoryRoot) {
    const branchRef = currentBranchRef(repositoryRoot);
    const branch = branchRef.slice("refs/heads/".length);
    const configuredRemote = git(repositoryRoot, ["config", "--get", `branch.${branch}.remote`], { allowFailure: true });
    if (configuredRemote.status > 1)
        throw new Error(redactSecrets(configuredRemote.stderr) || "Cannot inspect State Flow backup remote configuration");
    if (configuredRemote.status !== 0 || configuredRemote.stdout.trim().length === 0)
        return undefined;
    const remote = configuredRemote.stdout.trim();
    if (remote === ".")
        throw new Error("State Flow backup replication requires a non-local Git remote");
    const configuredMerge = git(repositoryRoot, ["config", "--get", `branch.${branch}.merge`], { allowFailure: true });
    if (configuredMerge.status > 1)
        throw new Error(redactSecrets(configuredMerge.stderr) || "Cannot inspect State Flow backup branch configuration");
    const ref = configuredMerge.status === 0 && configuredMerge.stdout.trim().length > 0
        ? configuredMerge.stdout.trim()
        : branchRef;
    return { remote, ref };
}
async function commitCurrentOwnedFiles(repositoryRoot, expectedHead, signal, waitForLock = true, integrated) {
    assertNoGitOperationInProgress(repositoryRoot);
    const branchRef = currentBranchRef(repositoryRoot);
    if (currentHead(repositoryRoot) !== expectedHead)
        throw new Error("State Flow backup Git base changed concurrently");
    if (integrated) {
        assertIntegratedIndexSafe(repositoryRoot, expectedHead, integrated.whitelist);
        assertNotDivergedFromUpstream(repositoryRoot, branchRef, expectedHead);
    }
    const temporary = mkdtempSync(`${tmpdir()}${sep}state-flow-backup-index-`);
    const env = { GIT_INDEX_FILE: `${temporary}${sep}index` };
    try {
        if (expectedHead === undefined)
            git(repositoryRoot, ["read-tree", "--empty"], { env });
        else
            git(repositoryRoot, ["read-tree", expectedHead], { env });
        let headPaths;
        let tracked;
        let snapshot;
        if (integrated) {
            const headEntries = assertHeadSafeForIntegrated(repositoryRoot, expectedHead, integrated.whitelist);
            headPaths = new Set(headEntries.map(entry => entry.path));
            tracked = new Set(headPaths);
            snapshot = await captureIntegratedFiles(repositoryRoot, headPaths, integrated, signal, waitForLock);
        }
        else {
            const owned = (paths) => paths.split("\0").filter((path) => path.length > 0 && isStateFlowOwnedPath(resolve(repositoryRoot, path), repositoryRoot));
            headPaths = new Set(expectedHead === undefined ? [] : owned(git(repositoryRoot, ["ls-tree", "-r", "--name-only", "-z", expectedHead]).stdout));
            tracked = new Set([...headPaths, ...owned(git(repositoryRoot, ["ls-files", "--cached", "-z"]).stdout)]);
            // No Git command, filter, staging write, or ref update runs inside this short capture lock.
            snapshot = await withStorageTransaction(repositoryRoot, () => captureBackupFiles(repositoryRoot, tracked), signal, waitForLock);
        }
        signal?.throwIfAborted();
        if (currentBranchRef(repositoryRoot) !== branchRef || currentHead(repositoryRoot) !== expectedHead) {
            throw new Error("State Flow backup Git base changed concurrently");
        }
        if (integrated) {
            assertNoGitOperationInProgress(repositoryRoot);
            assertIntegratedIndexSafe(repositoryRoot, expectedHead, integrated.whitelist);
        }
        const present = snapshot.filter((file) => file.bytes !== undefined).map((file) => file.path);
        const ignore = present.length === 0 ? { status: 1, stdout: "", stderr: "" }
            : git(repositoryRoot, ["check-ignore", "--no-index", "--stdin", "-z"], { input: `${present.join("\0")}\0`, allowFailure: true });
        if (ignore.status !== 0 && (ignore.status !== 1 || ignore.stderr.trim()))
            throw new Error(`Git ignore selection failed: ${redactSecrets(ignore.stderr) || ignore.status}`);
        const ignored = new Set(ignore.stdout.split("\0"));
        const candidates = snapshot.filter((file) => file.bytes === undefined
            ? headPaths.has(file.path) : tracked.has(file.path) || !ignored.has(file.path));
        if (candidates.length === 0)
            return undefined;
        const pathspec = `${candidates.map((file) => file.path).join("\0")}\0`;
        const worktree = join(temporary, "worktree");
        prepareBackupWorktree(repositoryRoot, worktree, candidates);
        git(repositoryRoot, ["--literal-pathspecs", `--work-tree=${worktree}`, "add", "-A", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: pathspec });
        const tree = git(repositoryRoot, ["write-tree"], { env }).stdout.trim();
        if (expectedHead !== undefined && tree === git(repositoryRoot, ["rev-parse", `${expectedHead}^{tree}`]).stdout.trim())
            return undefined;
        const args = ["commit-tree", tree];
        if (expectedHead !== undefined)
            args.push("-p", expectedHead);
        const subject = integrated ? "state-flow: settled environment sync" : "state-flow: settled canonical backup";
        const commit = git(repositoryRoot, args, { input: `${subject}\n\n${STATE_FLOW_COMMIT_TRAILER}\n` }).stdout.trim();
        const previous = expectedHead ?? "0".repeat(commit.length);
        git(repositoryRoot, ["update-ref", branchRef, commit, previous]);
        try {
            // Align only synchronized entries; unrelated stages and index-only data remain intact.
            git(repositoryRoot, ["--literal-pathspecs", "reset", "--quiet", "--no-refresh", commit, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: pathspec });
        }
        catch (error) {
            git(repositoryRoot, ["update-ref", branchRef, previous, commit]);
            throw error;
        }
        return commit;
    }
    finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}
/** Await a coherent capture; hosts without cancellation may refuse contention instead of hanging Abort. */
export function backupCurrentStateFlowFiles(repositoryRoot, signal, waitForLock = true, integrated) {
    return withBackupLock(repositoryRoot, (root) => commitCurrentOwnedFiles(root, currentHead(root), signal, waitForLock, integrated), signal, waitForLock);
}
/** Skip overlapping pushes; the next accepted turn can push the latest HEAD. */
export function startStateFlowBackupPush(repositoryRoot, onFailure, onSuccess, signal, integrated) {
    const root = resolve(repositoryRoot);
    if (signal?.aborted || activePushes.has(root))
        return false;
    const push = pushCurrentStateFlowBackup(root, signal, integrated).then((result) => {
        if (result && !signal?.aborted) {
            try {
                onSuccess?.();
            }
            catch { /* Reporting cannot change push acceptance. */ }
        }
    }, (error) => {
        if (signal?.aborted)
            return;
        try {
            onFailure(error);
        }
        catch { /* Reporting cannot revive a failed push. */ }
    }).finally(() => { activePushes.delete(root); });
    activePushes.set(root, push);
    return true;
}
/** Resolve only after the push process has closed (including timeout termination). */
export async function awaitInFlightBackupPushes(repositoryRoot) {
    const push = activePushes.get(resolve(repositoryRoot));
    if (push)
        await push;
}
/** Push the current backup commit to its explicitly configured branch remote without blocking settlement. */
export function pushCurrentStateFlowBackup(repositoryRoot, signal, integrated) {
    return new Promise((resolvePush, rejectPush) => {
        let root;
        let commit;
        let destination;
        try {
            signal?.throwIfAborted();
            root = assertRepositoryRoot(repositoryRoot);
            assertNoGitOperationInProgress(root);
            const branchRef = currentBranchRef(root);
            commit = currentHead(root);
            destination = configuredPushDestination(root);
            if (integrated && commit !== undefined && destination !== undefined) {
                assertOutgoingCommitsSafe(root, branchRef, commit, integrated.whitelist);
            }
            signal?.throwIfAborted();
        }
        catch (error) {
            rejectPush(new Error(redactSecrets(error instanceof Error ? error.message : String(error))));
            return;
        }
        if (commit === undefined || destination === undefined) {
            resolvePush(undefined);
            return;
        }
        const child = spawn("git", ["-C", root, "push", "--porcelain", "--", destination.remote, `${commit}:${destination.ref}`], {
            detached: process.platform !== "win32",
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
            env: sanitizedGitEnv({ GCM_INTERACTIVE: "never" }),
        });
        let stderr = "";
        let failure;
        let settled = false;
        function terminate(error) {
            failure ??= error;
            if (child.exitCode !== null || child.signalCode !== null) {
                child.stderr?.destroy();
                return;
            }
            if (!child.pid)
                return;
            try {
                if (process.platform === "win32")
                    child.kill("SIGKILL");
                else
                    process.kill(-child.pid, "SIGKILL");
            }
            catch {
                // Keep waiting for close: signalling failure is not proof that the process ended.
            }
        }
        const timeout = setTimeout(() => terminate(new Error(`Git backup push timed out after ${GIT_TIMEOUT_MS}ms`)), GIT_TIMEOUT_MS);
        function finish(error) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timeout);
            signal?.removeEventListener("abort", cancelled);
            if (error)
                rejectPush(error);
            else
                resolvePush({ commit: commit, ...destination });
        }
        child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-1000); });
        child.on("error", (error) => {
            failure ??= error;
            if (!child.pid)
                finish(error);
        });
        child.once("exit", () => { if (failure)
            child.stderr?.destroy(); });
        child.once("close", (code, endedBy) => finish(failure ?? (code === 0 ? undefined
            : new Error(`Git backup push failed (${endedBy ?? code}): ${redactSecrets(stderr.trim()) || "no diagnostic output"}`))));
        function cancelled() {
            terminate(signal?.reason instanceof Error ? signal.reason : new Error("Git backup push cancelled"));
        }
        signal?.addEventListener("abort", cancelled, { once: true });
        if (signal?.aborted)
            cancelled();
    });
}
/**
 * Settled-turn backup obligation owned by one extension instance: an accepted
 * publication makes a backup due, an accepted turn permits it at settlement,
 * and one lifetime cancels owned captures/pushes without touching accepted state.
 */
export class SettledTurnBackup {
    #turnAccepted = false;
    #pending = false;
    #lifetime = new AbortController();
    #pushFailureNotified = false;
    #operations = new Set();
    /** An accepted canonical publication makes the next settled-turn backup due. */
    markPublished() { this.#pending = true; }
    /** An accepted turn permits the due backup at its settlement. */
    markTurnAccepted() { this.#turnAccepted = true; }
    /** Forget the current turn's permission without dropping a due backup. */
    clearTurn() { this.#turnAccepted = false; }
    /** Consume the accepted-turn permission; true only when a backup is also due. */
    takeSettledTurn() {
        if (!this.#turnAccepted)
            return false;
        this.#turnAccepted = false;
        if (!this.#pending)
            return false;
        this.#pending = false;
        return true;
    }
    /** Lifetime signal for owned captures and pushes. */
    get lifetime() { return this.#lifetime.signal; }
    /** Cancel owned work and the due backup, then open a fresh lifetime. */
    cancel() {
        this.#lifetime.abort();
        this.#lifetime = new AbortController();
        this.#pending = false;
    }
    /** Cancel owned work for shutdown without opening a new lifetime. */
    abort() { this.#lifetime.abort(); }
    /** Track one owned capture until it settles. */
    async track(operation) {
        this.#operations.add(operation);
        try {
            return await operation;
        }
        finally {
            this.#operations.delete(operation);
        }
    }
    /** Owned captures still in flight. */
    get operations() { return [...this.#operations]; }
    /** True once per failure streak; a successful push resets it. */
    claimPushFailureNotice() {
        if (this.#pushFailureNotified)
            return false;
        this.#pushFailureNotified = true;
        return true;
    }
    resetPushFailureNotice() { this.#pushFailureNotified = false; }
}
