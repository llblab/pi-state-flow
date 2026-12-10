export declare const INTEGRATED_CONFIG_FILE = "state-flow.json";
export declare const STANDALONE_CONFIG_FILE = "config.json";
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
export declare function sanitizedGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
/**
 * Verify that `directory` is the exact root of a Git repository (including linked Git worktrees),
 * rejecting symlinked `.git` metadata and arbitrary ancestor Git repositories.
 */
export declare function inspectExactGitRoot(directory: string): GitRootProbe;
export declare function isExactGitRoot(directory: string): boolean;
/**
 * Automatically discover Standalone vs Integrated placement from filesystem layout and Git root verification.
 * Standalone Mode always takes priority when signs of both modes coexist, surfacing an explicit ambiguity diagnostic
 * instead of merging repositories or mutating files.
 */
export declare function discoverStateFlowPlacement(agentDir?: string, explicitRepositoryRoot?: string): StateFlowPlacement;
/**
 * Curated explicit default whitelist for Integrated Mode (Pi + PiKit portable environment).
 * Never uses catch-all patterns; excludes credentials, sessions, installed packages, and runtime drafts.
 */
export declare const DEFAULT_INTEGRATED_INCLUDE: readonly string[];
export declare const DEFAULT_INTEGRATED_EXCLUDE: readonly string[];
/** Built-in exclusions that always protect secrets, Git internals, State Flow locks/backups/logs, and heavy runtime caches. */
export declare const BUILTIN_FORBIDDEN_PATTERNS: readonly string[];
export declare function validateSyncWhitelist(include: unknown, exclude: unknown, configPath: string, options?: {
    allowDefaultInclude?: boolean;
}): SyncWhitelistConfig;
export declare function createSyncWhitelist(include: readonly string[], exclude?: readonly string[]): SyncWhitelist;
/**
 * Scan candidate file bytes for high-confidence plaintext secrets.
 * Returns only the rule label, never the secret value or surrounding lines.
 */
export declare function detectSecretContent(bytes: Uint8Array): SecretFinding | undefined;
/** Redact credentials and known token formats from diagnostic strings before logging or display. */
export declare function redactSecrets(value: string): string;
/** Verify that `candidate` stays strictly within `root` without escaping via `..` or absolute paths. */
export declare function isPathWithinRoot(root: string, candidate: string): boolean;
