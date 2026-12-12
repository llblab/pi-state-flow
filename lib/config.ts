// Domain: repository-global State Flow configuration, independent of session runtime and semantic state.
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from "./history.ts";
import { decodeUtf8, isObject } from "./json.ts";
import {
	discoverStateFlowPlacement,
	INTEGRATED_CONFIG_FILE,
	validateSyncWhitelist,
	type SyncWhitelistConfig,
} from "./placement.ts";
import { captureScopeSelection, DEFAULT_SCOPE_SELECTION, type ScopeSelection } from "./selection.ts";
import { initializeFileStore, withStorageTransaction } from "./storage.ts";
import { modeName, parseModeName, type InactiveMode, type StateFlowMode } from "./snapshot.ts";

export interface IntegratedSyncConfig extends SyncWhitelistConfig {
	/** Exact Git repository root (the Pi agent directory) synchronized in Integrated Mode. */
	readonly gitRoot: string;
	/** Exact path to the integrated `state-flow.json` sync-scope manifest. */
	readonly configPath: string;
}

export interface StateFlowConfig {
	/** Canonical State Flow semantic store directory (`<agentDir>/state-flow` by default). */
	directory: string;
	/** Default mode for genuinely new sessions only; each session owns its selected mode. */
	mode: StateFlowMode;
	/** Concrete default selection for genuinely new or not-yet-captured legacy sessions. */
	scopes: ScopeSelection;
	/** Non-active fallback for legacy `enabled:false` evidence and unavailable selections; never serialized. */
	inactiveMode: InactiveMode;
	/** Opt-in local capture of rejected patch attempts and unresolved terminal drafts. */
	logging: boolean;
	/** Show successful state_flow_patch arguments in the interactive tool row. */
	showSuccessfulPatches: boolean;
	historyLimit: number;
	/** Present only when Integrated Mode is cleanly discovered and validated via `<agentDir>/state-flow.json`. */
	integrated?: IntegratedSyncConfig;
	/** Present only when placement discovery detected ambiguity or unmet Integrated Mode preconditions. */
	placementDiagnostics?: readonly string[];
}

function configBytes(path: string): Buffer | undefined {
	let stat;
	try {
		stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return undefined;
		if (!stat.isFile() || stat.isSymbolicLink()) {
			throw new Error("configuration path must be a regular non-symlink file");
		}
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try { return readFileSync(fd); }
		finally { closeSync(fd); }
	} catch (error) {
		throw new Error(`Cannot read State Flow configuration: ${path}`, { cause: error });
	}
}

function readRegularConfigJson(path: string, bytes = configBytes(path)): unknown | undefined {
	if (!bytes) return undefined;
	try { return JSON.parse(decodeUtf8(bytes, path)); }
	catch (cause) { throw new Error(`Cannot read State Flow configuration: ${path}`, { cause }); }
}

function parseMemoryConfig(path: string, value = readRegularConfigJson(path)): Pick<StateFlowConfig, "mode" | "scopes" | "inactiveMode" | "logging" | "showSuccessfulPatches" | "historyLimit"> {
	const defaults = {
		mode: "off" as StateFlowMode,
		scopes: DEFAULT_SCOPE_SELECTION,
		inactiveMode: "off" as InactiveMode,
		logging: false,
		showSuccessfulPatches: true,
		historyLimit: DEFAULT_HISTORY_LIMIT,
	};
	if (value === undefined) return defaults;
	// autoStart/passiveBootstrap/passiveTools are read-only compatibility inputs; explicit mode is authoritative.
	const allowed = new Set(["scopes", "mode", "autoStart", "passiveBootstrap", "passiveTools", "logging", "showSuccessfulPatches", "historyLimit"]);
	if (!isObject(value) || Object.keys(value).some((key) => !allowed.has(key))) {
		throw new Error(`State Flow configuration contains unknown settings: ${path}`);
	}
	const explicit = parseModeName(value.mode);
	if (Object.hasOwn(value, "mode") && !explicit) throw new Error(`State Flow mode must be "flow", "memory" or "off": ${path}`);
	if (Object.hasOwn(value, "autoStart") && typeof value.autoStart !== "boolean") throw new Error(`State Flow autoStart must be a boolean: ${path}`);
	if (Object.hasOwn(value, "passiveBootstrap") && typeof value.passiveBootstrap !== "boolean") throw new Error(`State Flow passiveBootstrap must be a boolean: ${path}`);
	if (Object.hasOwn(value, "passiveTools") && typeof value.passiveTools !== "boolean") throw new Error(`State Flow passiveTools must be a boolean: ${path}`);
	if (Object.hasOwn(value, "logging") && typeof value.logging !== "boolean") throw new Error(`State Flow logging must be a boolean: ${path}`);
	if (Object.hasOwn(value, "showSuccessfulPatches") && typeof value.showSuccessfulPatches !== "boolean") throw new Error(`State Flow showSuccessfulPatches must be a boolean: ${path}`);
	if (Object.hasOwn(value, "historyLimit") && (!Number.isSafeInteger(value.historyLimit) || (value.historyLimit as number) < 0 || (value.historyLimit as number) > MAX_HISTORY_LIMIT)) throw new Error(`State Flow historyLimit must be an integer from 0 to ${MAX_HISTORY_LIMIT}: ${path}`);
	let scopes = DEFAULT_SCOPE_SELECTION;
	if (Object.hasOwn(value, "scopes")) {
		try {
			scopes = captureScopeSelection(value.scopes);
		} catch {
			throw new Error(`Invalid State Flow scopes configuration: ${path}`);
		}
	}
	const legacyInactive: InactiveMode = value.passiveBootstrap !== false || value.passiveTools !== false ? "passive" : "off";
	const hasLegacyMode = Object.hasOwn(value, "autoStart") || Object.hasOwn(value, "passiveBootstrap") || Object.hasOwn(value, "passiveTools");
	const mode = explicit ?? (value.autoStart === true ? "active" : hasLegacyMode ? legacyInactive : "off");
	return {
		mode,
		scopes,
		inactiveMode: explicit ? inactiveModeFor(explicit) : hasLegacyMode ? legacyInactive : "off",
		logging: value.logging === true,
		showSuccessfulPatches: value.showSuccessfulPatches !== false,
		historyLimit: typeof value.historyLimit === "number" ? value.historyLimit : DEFAULT_HISTORY_LIMIT,
	};
}

/**
 * Parse `<agentDir>/state-flow.json`, which defines ONLY the declarative Integrated Git backup scope.
 * Agent memory settings stay in `<storeRoot>/config.json` without duplication.
 */
function parseIntegratedSyncManifest(path: string): SyncWhitelistConfig {
	const value = readRegularConfigJson(path);
	if (value === undefined) throw new Error(`Cannot read State Flow configuration: ${path}`);
	const allowed = new Set(["include", "exclude"]);
	if (!isObject(value) || Object.keys(value).some((key) => !allowed.has(key))) {
		throw new Error(`State Flow integrated manifest contains unknown settings (memory settings belong in state-flow/config.json): ${path}`);
	}
	return validateSyncWhitelist(value.include, value.exclude, path, { allowDefaultInclude: true });
}

/** Read repository-global memory config (`state-flow/config.json`) and optional integrated sync manifest (`state-flow.json`). */
export function loadStateFlowConfig(agentDir = getAgentDir(), repositoryRoot?: string): StateFlowConfig {
	const placement = discoverStateFlowPlacement(agentDir, repositoryRoot);
	const directory = placement.storeRoot;
	const shared = parseMemoryConfig(placement.configPath);

	if (placement.mode === "integrated" && placement.integratedConfigPath) {
		const whitelist = parseIntegratedSyncManifest(placement.integratedConfigPath);
		return {
			directory,
			...shared,
			integrated: Object.freeze({
				gitRoot: placement.gitRoot!,
				configPath: placement.integratedConfigPath,
				include: whitelist.include,
				exclude: whitelist.exclude,
			}),
		};
	}

	// When an unbacked state-flow.json exists without a nested standalone Git repo, still validate it so malformed config fails closed.
	const integratedPath = join(placement.agentDir, INTEGRATED_CONFIG_FILE);
	if (!placement.ambiguous && placement.diagnostics.length > 0 && lstatSync(integratedPath, { throwIfNoEntry: false }) !== undefined) {
		parseIntegratedSyncManifest(integratedPath);
	}

	return {
		directory,
		...shared,
		...(placement.diagnostics.length > 0 ? { placementDiagnostics: placement.diagnostics } : {}),
	};
}

/** Only an explicit operator action edits the default. Never admit root config as semantic storage. */
export async function saveDefaultMode(config: StateFlowConfig, mode: StateFlowMode): Promise<void> {
	const { directory: root, mode: expected } = config;
	initializeFileStore(root);
	await withStorageTransaction(root, () => {
		const path = join(root, "config.json");
		const before = configBytes(path);
		const value = before ? readRegularConfigJson(path, before) : {};
		const current = parseMemoryConfig(path, value).mode;
		if (current !== expected) throw new Error("New-session default changed elsewhere; reload before editing");
		if (current === mode) return;
		const content = JSON.stringify({ ...(isObject(value) ? value : {}), mode: modeName(mode) }, null, 2) + "\n";
		const temporary = join(root, `.config-${randomUUID()}.tmp`);
		const fd = openSync(temporary, "wx", 0o600);
		try {
			try { writeFileSync(fd, content); }
			finally { closeSync(fd); }
			const latest = configBytes(path);
			if (before ? !latest || !before.equals(latest) : latest !== undefined) throw new Error("State Flow configuration changed during update");
			renameSync(temporary, path);
		} catch (error) {
			unlinkSync(temporary);
			throw error;
		}
	}, undefined, false);
	// The legacy inactive fallback belongs to the loaded branch policy, not this new-session choice.
	config.mode = mode;
}

/** Explicit modes never carry a separate passive policy: only Off stays off when inactive. */
export function inactiveModeFor(mode: StateFlowMode): InactiveMode {
	return mode === "off" ? "off" : "passive";
}
