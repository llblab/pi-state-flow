// Domain: repository placement discovery (standalone vs integrated), declarative sync whitelist matching, and secret/path safety.
// Excludes: semantic state, canonical storage transactions, Git mutation, and Pi lifecycle wiring.
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getDurableRepositoryRoot } from "./durable.ts";

const GIT_PROBE_TIMEOUT_MS = 10_000;
const MAX_SECRET_SCAN_BYTES = 2 * 1024 * 1024;
const PROBE_ROOT_NAME = "__state_flow_unlisted_probe__";
const PROBE_NESTED_NAME = "__state_flow_unlisted_dir__/__state_flow_unlisted_probe__";

const AMBIENT_GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

export const INTEGRATED_CONFIG_FILE = "state-flow.json";
export const STANDALONE_CONFIG_FILE = "config.json";

export type StateFlowPlacementMode = "standalone" | "integrated";

export interface StateFlowPlacement {
	readonly mode: StateFlowPlacementMode;
	readonly agentDir: string;
	readonly storeRoot: string;
	readonly gitRoot: string | undefined;
	/** Always `<storeRoot>/config.json` (agent memory configuration). */
	readonly configPath: string;
	/** Present only when Integrated Mode is active (`<agentDir>/state-flow.json`). */
	readonly integratedConfigPath?: string;
	readonly ambiguous: boolean;
	readonly diagnostics: readonly string[];
}

export interface SyncWhitelistConfig {
	readonly include: readonly string[];
	readonly exclude: readonly string[];
}

export interface SyncWhitelist extends SyncWhitelistConfig {
	/** True when the repo-relative POSIX path is explicitly included and neither excluded nor hard-blocked. */
	isAllowed(relativePath: string): boolean;
	/** True when the repo-relative POSIX path is blocked by user exclude rules or built-in safety/secret/runtime guards. */
	isForbidden(relativePath: string): boolean;
	/** True when traversal may descend into the repo-relative POSIX directory to find allowed files. */
	canDescend(relativeDir: string): boolean;
}

export interface SecretFinding {
	readonly rule: string;
}

export interface GitRootProbe {
	readonly isRoot: boolean;
	readonly error?: string;
}

/** Remove ambient Git repository overrides so probing and sync cannot be hijacked into another repo. */
export function sanitizedGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of AMBIENT_GIT_ENV_KEYS) delete env[key];
	env.GIT_TERMINAL_PROMPT = "0";
	if (overrides) Object.assign(env, overrides);
	return env;
}

function hasRegularDirectoryChain(path: string): boolean {
	const parent = dirname(path);
	if (parent !== path && !hasRegularDirectoryChain(parent)) return false;
	const stat = lstatSync(path, { throwIfNoEntry: false });
	return stat === undefined || (stat.isDirectory() && !stat.isSymbolicLink());
}

/**
 * Verify that `directory` is the exact root of a Git repository (including linked Git worktrees),
 * rejecting symlinked `.git` metadata and arbitrary ancestor Git repositories.
 */
export function inspectExactGitRoot(directory: string): GitRootProbe {
	const expected = resolve(directory);
	const dirStat = lstatSync(expected, { throwIfNoEntry: false });
	if (!dirStat) return { isRoot: false };
	if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !hasRegularDirectoryChain(expected)) {
		return { isRoot: false, error: `State Flow Git root is not a regular directory: ${expected}` };
	}
	const gitEntry = lstatSync(join(expected, ".git"), { throwIfNoEntry: false });
	if (!gitEntry) return { isRoot: false };
	if (gitEntry.isSymbolicLink()) {
		return { isRoot: false, error: `State Flow Git metadata must not be a symlink: ${expected}` };
	}
	if (!gitEntry.isDirectory() && !gitEntry.isFile()) {
		return { isRoot: false, error: `State Flow Git metadata has unsupported file type: ${expected}` };
	}
	const result = spawnSync("git", ["-C", expected, "rev-parse", "--is-inside-work-tree", "--show-toplevel"], {
		encoding: "utf8",
		timeout: GIT_PROBE_TIMEOUT_MS,
		env: sanitizedGitEnv(),
	});
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { isRoot: false };
		return { isRoot: false, error: `Git root verification failed for ${expected}: ${result.error.message}` };
	}
	if (result.status !== 0) {
		return { isRoot: false, error: `Invalid Git repository metadata at ${expected}` };
	}
	const lines = (result.stdout ?? "").trim().split(/\r?\n/);
	if (lines.length < 2 || lines[0]?.trim() !== "true") {
		return { isRoot: false, error: `Git repository at ${expected} has no usable work tree` };
	}
	const actual = resolve(lines[1]!.trim());
	if (actual !== expected) return { isRoot: false };
	return { isRoot: true };
}

export function isExactGitRoot(directory: string): boolean {
	return inspectExactGitRoot(directory).isRoot;
}

/**
 * Automatically discover Standalone vs Integrated placement from filesystem layout and Git root verification.
 * Standalone Mode always takes priority when signs of both modes coexist, surfacing an explicit ambiguity diagnostic
 * instead of merging repositories or mutating files.
 */
export function discoverStateFlowPlacement(
	agentDir = getAgentDir(),
	explicitRepositoryRoot?: string,
): StateFlowPlacement {
	const resolvedAgentDir = resolve(agentDir);
	const defaultStoreRoot = getDurableRepositoryRoot(resolvedAgentDir);
	const storeRoot = explicitRepositoryRoot !== undefined ? resolve(explicitRepositoryRoot) : defaultStoreRoot;
	const storeConfigPath = join(storeRoot, STANDALONE_CONFIG_FILE);
	const integratedConfigPath = join(resolvedAgentDir, INTEGRATED_CONFIG_FILE);

	// Explicit custom store override outside the default agent store always runs in Standalone Mode.
	if (explicitRepositoryRoot !== undefined && storeRoot !== defaultStoreRoot) {
		const storeGit = inspectExactGitRoot(storeRoot);
		const diagnostics = storeGit.error ? [storeGit.error] : [];
		return Object.freeze({
			mode: "standalone" as const,
			agentDir: resolvedAgentDir,
			storeRoot,
			gitRoot: storeGit.isRoot ? storeRoot : undefined,
			configPath: storeConfigPath,
			ambiguous: false,
			diagnostics: Object.freeze(diagnostics),
		});
	}

	const storeGit = inspectExactGitRoot(storeRoot);
	const agentGit = inspectExactGitRoot(resolvedAgentDir);
	const hasIntegratedConfig = lstatSync(integratedConfigPath, { throwIfNoEntry: false }) !== undefined;

	if (!hasIntegratedConfig) {
		const diagnostics = storeGit.error ? [storeGit.error] : [];
		return Object.freeze({
			mode: "standalone" as const,
			agentDir: resolvedAgentDir,
			storeRoot,
			gitRoot: storeGit.isRoot ? storeRoot : undefined,
			configPath: storeConfigPath,
			ambiguous: false,
			diagnostics: Object.freeze(diagnostics),
		});
	}

	if (storeGit.isRoot) {
		const diagnostics = [
			`Ambiguous State Flow placement: found nested Git repository at ${storeRoot} alongside ${integratedConfigPath}. Keeping Standalone Mode for compatibility; move or remove ${join(storeRoot, ".git")} after migrating to activate Integrated Mode.`,
		];
		if (storeGit.error) diagnostics.push(storeGit.error);
		if (agentGit.error) diagnostics.push(agentGit.error);
		return Object.freeze({
			mode: "standalone" as const,
			agentDir: resolvedAgentDir,
			storeRoot,
			gitRoot: storeRoot,
			configPath: storeConfigPath,
			ambiguous: true,
			diagnostics: Object.freeze(diagnostics),
		});
	}

	if (!agentGit.isRoot) {
		const detail = agentGit.error ?? `${resolvedAgentDir} is not a Git repository root`;
		return Object.freeze({
			mode: "standalone" as const,
			agentDir: resolvedAgentDir,
			storeRoot,
			gitRoot: undefined,
			configPath: storeConfigPath,
			ambiguous: false,
			diagnostics: Object.freeze([
				`Integrated Mode config found at ${integratedConfigPath}, but ${detail}. Automatic Git initialization and ancestor repositories are disallowed; Integrated sync stays inactive.`,
			]),
		});
	}

	return Object.freeze({
		mode: "integrated" as const,
		agentDir: resolvedAgentDir,
		storeRoot,
		gitRoot: resolvedAgentDir,
		configPath: storeConfigPath,
		integratedConfigPath,
		ambiguous: false,
		diagnostics: Object.freeze([]),
	});
}

// --- Declarative Whitelist & Glob Matching ---

interface CompiledPattern {
	readonly raw: string;
	readonly segments: readonly string[];
	readonly regexes: readonly (RegExp | null)[];
	readonly dirOnly: boolean;
	readonly hasGlob: boolean;
}

const GLOB_META = /[*?[\]]/;

function normalizeRelativePath(value: string): string | undefined {
	if (typeof value !== "string" || value.length === 0 || value.includes("\0") || value.includes("\\")) return undefined;
	if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:/.test(value)) return undefined;
	const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
	if (trimmed.length === 0) return undefined;
	const segments = trimmed.split("/");
	if (segments.some(segment => segment === "" || segment === "." || segment === "..")) return undefined;
	return segments.join("/");
}

function compileSegmentRegex(segment: string): RegExp {
	let source = "^";
	for (let index = 0; index < segment.length; index++) {
		const ch = segment[index]!;
		if (ch === "*") {
			while (segment[index + 1] === "*") index++;
			source += "[^/]*";
		} else if (ch === "?") {
			source += "[^/]";
		} else if (ch === "[") {
			const end = segment.indexOf("]", index + 1);
			if (end === -1) {
				source += "\\[";
			} else {
				let content = segment.slice(index + 1, end);
				if (content.startsWith("!") || content.startsWith("^")) content = `^${content.slice(1)}`;
				content = content.replace(/\\/g, "\\\\");
				source += `[${content}]`;
				index = end;
			}
		} else {
			source += ch.replace(/[.+^${}()|\\]/g, "\\$&");
		}
	}
	source += "$";
	return new RegExp(source);
}

function compilePattern(raw: string, kind: "include" | "exclude", configPath: string): CompiledPattern {
	if (typeof raw !== "string" || raw.trim() !== raw || raw.length === 0) {
		throw new Error(`Invalid State Flow ${kind} pattern in ${configPath}: patterns must be non-empty trimmed strings`);
	}
	const dirOnly = raw.endsWith("/");
	const normalized = normalizeRelativePath(raw);
	if (!normalized) {
		throw new Error(`Invalid State Flow ${kind} pattern ${JSON.stringify(raw)} in ${configPath}: must be a normalized relative POSIX path without traversal`);
	}
	const segments = normalized.split("/");
	if (kind === "include" && segments.some(segment => segment === ".git")) {
		throw new Error(`Invalid State Flow include pattern ${JSON.stringify(raw)} in ${configPath}: .git metadata cannot be included`);
	}
	const hasGlob = GLOB_META.test(normalized);
	const regexes = segments.map(segment => segment === "**" ? null : compileSegmentRegex(segment));
	const compiled: CompiledPattern = { raw, segments, regexes, dirOnly, hasGlob };
	if (kind === "include" && (matchesPattern(compiled, PROBE_ROOT_NAME) || matchesPattern(compiled, PROBE_NESTED_NAME))) {
		throw new Error(`Invalid State Flow include pattern ${JSON.stringify(raw)} in ${configPath}: implicit whole-directory inclusion is forbidden`);
	}
	return compiled;
}

function matchSegments(pattern: CompiledPattern, pathSegments: readonly string[], pi = 0, si = 0): boolean {
	if (pi === pattern.segments.length) return si === pathSegments.length;
	const seg = pattern.segments[pi]!;
	if (seg === "**") {
		for (let next = si; next <= pathSegments.length; next++) {
			if (matchSegments(pattern, pathSegments, pi + 1, next)) return true;
		}
		return false;
	}
	if (si >= pathSegments.length) return false;
	if (!pattern.regexes[pi]!.test(pathSegments[si]!)) return false;
	return matchSegments(pattern, pathSegments, pi + 1, si + 1);
}

function matchesPattern(pattern: CompiledPattern, normalizedPath: string): boolean {
	const pathSegments = normalizedPath.split("/");
	if (!pattern.hasGlob) {
		if (pattern.dirOnly) {
			return pathSegments.length > pattern.segments.length
				&& pattern.segments.every((segment, index) => pathSegments[index] === segment);
		}
		if (pathSegments.length === pattern.segments.length) {
			return pattern.segments.every((segment, index) => pathSegments[index] === segment);
		}
		return pathSegments.length > pattern.segments.length
			&& pattern.segments.every((segment, index) => pathSegments[index] === segment);
	}
	if (pattern.dirOnly) {
		// Directory glob like "skills/*/" matches any file inside matching directory.
		for (let prefixLen = 1; prefixLen < pathSegments.length; prefixLen++) {
			if (matchSegments(pattern, pathSegments.slice(0, prefixLen))) return true;
		}
		return false;
	}
	return matchSegments(pattern, pathSegments);
}

/** True when at least one descendant path beneath `dirSegments` could match `pattern`. */
function canMatchUnderDir(pattern: CompiledPattern, dirSegments: readonly string[]): boolean {
	if (dirSegments.length === 0) return true;
	if (!pattern.hasGlob) {
		const minLen = Math.min(pattern.segments.length, dirSegments.length);
		for (let i = 0; i < minLen; i++) {
			if (pattern.segments[i] !== dirSegments[i]) return false;
		}
		return true;
	}
	// Check if dirSegments matches a prefix of pattern (accounting for "**").
	const canPrefix = (pi: number, di: number): boolean => {
		if (di === dirSegments.length) return true;
		if (pi === pattern.segments.length) return pattern.dirOnly;
		if (pattern.segments[pi] === "**") {
			for (let next = di; next <= dirSegments.length; next++) {
				if (canPrefix(pi + 1, next)) return true;
			}
			return false;
		}
		if (!pattern.regexes[pi]!.test(dirSegments[di]!)) return false;
		return canPrefix(pi + 1, di + 1);
	};
	return canPrefix(0, 0);
}

/**
 * Curated explicit default whitelist for Integrated Mode (Pi + PiKit portable environment).
 * Never uses catch-all patterns; excludes credentials, sessions, installed packages, and runtime drafts.
 */
export const DEFAULT_INTEGRATED_INCLUDE: readonly string[] = Object.freeze([
	"state-flow.json",
	"state-flow/",
	"settings.json",
	"keybindings.json",
	"models.json",
	"mcp.json",
	"telegram.json",
	"AGENTS.md",
	"skills/",
	"prompts/",
	"themes/",
	"recipes/",
]);

export const DEFAULT_INTEGRATED_EXCLUDE: readonly string[] = Object.freeze([
	"recipes/drafts/**",
]);

/** Built-in exclusions that always protect secrets, Git internals, State Flow locks/backups/logs, and heavy runtime caches. */
export const BUILTIN_FORBIDDEN_PATTERNS: readonly string[] = Object.freeze([
	".git",
	".git/**",
	"**/.git",
	"**/.git/**",
	"**/.state-flow-publication.lock",
	"state-flow-quarantine/**",
	"state-flow-migration-backups/**",
	"tmp/pi-state-flow/**",
	"**/auth.json",
	"**/mcp-auth.json",
	"**/credentials.json",
	"**/secrets.json",
	"**/.env",
	"**/.env.*",
	"**/*.pem",
	"**/*.key",
	"**/*.p12",
	"**/*.pfx",
	"**/id_rsa",
	"**/id_ed25519",
	"**/id_ecdsa",
	"**/.npmrc",
	"**/.netrc",
	"**/.pypirc",
	"**/node_modules/**",
	"**/.cache/**",
	"**/*.log",
]);

const BUILTIN_FORBIDDEN_COMPILED = BUILTIN_FORBIDDEN_PATTERNS.map(pattern => compilePattern(pattern, "exclude", "<builtin>"));

export function validateSyncWhitelist(
	include: unknown,
	exclude: unknown,
	configPath: string,
	options: { allowDefaultInclude?: boolean } = {},
): SyncWhitelistConfig {
	const includeList = include === undefined && options.allowDefaultInclude ? DEFAULT_INTEGRATED_INCLUDE : include;
	if (!Array.isArray(includeList) || includeList.length === 0) {
		throw new Error(`State Flow integrated configuration requires a non-empty include array: ${configPath}`);
	}
	for (const entry of includeList) compilePattern(entry as string, "include", configPath);
	const excludeList = exclude === undefined
		? (include === undefined && options.allowDefaultInclude ? DEFAULT_INTEGRATED_EXCLUDE : [])
		: exclude;
	if (!Array.isArray(excludeList)) {
		throw new Error(`State Flow exclude must be an array of patterns: ${configPath}`);
	}
	for (const entry of excludeList) compilePattern(entry as string, "exclude", configPath);
	return Object.freeze({
		include: Object.freeze([...(includeList as string[])]),
		exclude: Object.freeze([...(excludeList as string[])]),
	});
}

export function createSyncWhitelist(include: readonly string[], exclude: readonly string[] = []): SyncWhitelist {
	const validated = validateSyncWhitelist(include, exclude, "<sync-whitelist>");
	const compiledInclude = validated.include.map(pattern => compilePattern(pattern, "include", "<sync-whitelist>"));
	const compiledExclude = validated.exclude.map(pattern => compilePattern(pattern, "exclude", "<sync-whitelist>"));

	const isForbidden = (relativePath: string): boolean => {
		const normalized = normalizeRelativePath(relativePath);
		if (!normalized) return true;
		if (BUILTIN_FORBIDDEN_COMPILED.some(pattern => matchesPattern(pattern, normalized))) return true;
		return compiledExclude.some(pattern => matchesPattern(pattern, normalized));
	};

	const isAllowed = (relativePath: string): boolean => {
		const normalized = normalizeRelativePath(relativePath);
		if (!normalized) return false;
		if (isForbidden(normalized)) return false;
		return compiledInclude.some(pattern => matchesPattern(pattern, normalized));
	};

	const canDescend = (relativeDir: string): boolean => {
		if (relativeDir === "") return true;
		const normalized = normalizeRelativePath(relativeDir);
		if (!normalized) return false;
		const probeChild = `${normalized}/__child__`;
		const probeNested = `${normalized}/__sub__/__child__`;
		const fullyExcluded = (pattern: CompiledPattern) =>
			matchesPattern(pattern, probeChild) && matchesPattern(pattern, probeNested);
		if (BUILTIN_FORBIDDEN_COMPILED.some(fullyExcluded) || compiledExclude.some(fullyExcluded)) {
			return false;
		}
		const dirSegments = normalized.split("/");
		return compiledInclude.some(pattern => canMatchUnderDir(pattern, dirSegments));
	};

	return Object.freeze({
		include: validated.include,
		exclude: validated.exclude,
		isAllowed,
		isForbidden,
		canDescend,
	});
}

// --- Secret Content Detection & Diagnostic Redaction ---

const SECRET_CONTENT_RULES: readonly { readonly name: string; readonly pattern: RegExp }[] = [
	{ name: "private-key", pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
	{ name: "anthropic-api-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
	{ name: "openai-api-key", pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}\b/ },
	{ name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
	{ name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
	{ name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
	{ name: "slack-token", pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
	{ name: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{20,}\b/ },
	{ name: "telegram-bot-token", pattern: /\b\d{7,12}:AA[A-Za-z0-9_-]{30,}\b/ },
	{ name: "url-credentials", pattern: /\b(?:https?|ssh|ftp):\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/i },
];

/**
 * Scan candidate file bytes for high-confidence plaintext secrets.
 * Returns only the rule label, never the secret value or surrounding lines.
 */
export function detectSecretContent(bytes: Uint8Array): SecretFinding | undefined {
	if (bytes.byteLength === 0 || bytes.byteLength > MAX_SECRET_SCAN_BYTES) return undefined;
	// Skip binary payloads containing NUL bytes.
	const limit = Math.min(bytes.byteLength, 8192);
	for (let i = 0; i < limit; i++) {
		if (bytes[i] === 0) return undefined;
	}
	const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
	for (const rule of SECRET_CONTENT_RULES) {
		if (rule.pattern.test(text)) return { rule: rule.name };
	}
	return undefined;
}

/** Redact credentials and known token formats from diagnostic strings before logging or display. */
export function redactSecrets(value: string): string {
	return value
		.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
		.replace(/([?&](?:access_token|auth|password|token)=)[^&\s]+/gi, "$1***")
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***")
		.replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, "sk-***")
		.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "gh***")
		.replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA***")
		.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "AIza***")
		.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "xox***")
		.replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, "npm_***")
		.replace(/\b\d{7,12}:AA[A-Za-z0-9_-]{20,}\b/g, "<telegram-token>***");
}

/** Verify that `candidate` stays strictly within `root` without escaping via `..` or absolute paths. */
export function isPathWithinRoot(root: string, candidate: string): boolean {
	const resolvedRoot = resolve(root);
	const resolvedCandidate = resolve(candidate);
	if (resolvedCandidate === resolvedRoot) return false;
	const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
	return resolvedCandidate.startsWith(prefix);
}
