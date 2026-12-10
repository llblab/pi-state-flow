// Domain: repository-global State Flow configuration, independent of session runtime and semantic state.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from "./history.js";
import { isObject } from "./json.js";
import { discoverStateFlowPlacement, INTEGRATED_CONFIG_FILE, validateSyncWhitelist, } from "./placement.js";
import { captureScopeSelection, DEFAULT_SCOPE_SELECTION } from "./selection.js";
import { isStateFlowMode } from "./snapshot.js";
function readRegularConfigJson(path) {
    let stat;
    try {
        stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat)
            return undefined;
        if (!stat.isFile() || stat.isSymbolicLink()) {
            throw new Error("configuration path must be a regular non-symlink file");
        }
        return JSON.parse(readFileSync(path, "utf8"));
    }
    catch (error) {
        throw new Error(`Cannot read State Flow configuration: ${path}`, { cause: error });
    }
}
function parseMemoryConfig(path) {
    const defaults = {
        mode: "off",
        scopes: DEFAULT_SCOPE_SELECTION,
        inactiveMode: "off",
        logging: false,
        showSuccessfulPatches: true,
        historyLimit: DEFAULT_HISTORY_LIMIT,
    };
    const value = readRegularConfigJson(path);
    if (value === undefined)
        return defaults;
    // autoStart/passiveBootstrap/passiveTools are read-only compatibility inputs; explicit mode is authoritative.
    const allowed = new Set(["scopes", "mode", "autoStart", "passiveBootstrap", "passiveTools", "logging", "showSuccessfulPatches", "historyLimit"]);
    if (!isObject(value) || Object.keys(value).some((key) => !allowed.has(key))) {
        throw new Error(`State Flow configuration contains unknown settings: ${path}`);
    }
    if (Object.hasOwn(value, "mode") && !isStateFlowMode(value.mode))
        throw new Error(`State Flow mode must be "active", "passive" or "off": ${path}`);
    if (Object.hasOwn(value, "autoStart") && typeof value.autoStart !== "boolean")
        throw new Error(`State Flow autoStart must be a boolean: ${path}`);
    if (Object.hasOwn(value, "passiveBootstrap") && typeof value.passiveBootstrap !== "boolean")
        throw new Error(`State Flow passiveBootstrap must be a boolean: ${path}`);
    if (Object.hasOwn(value, "passiveTools") && typeof value.passiveTools !== "boolean")
        throw new Error(`State Flow passiveTools must be a boolean: ${path}`);
    if (Object.hasOwn(value, "logging") && typeof value.logging !== "boolean")
        throw new Error(`State Flow logging must be a boolean: ${path}`);
    if (Object.hasOwn(value, "showSuccessfulPatches") && typeof value.showSuccessfulPatches !== "boolean")
        throw new Error(`State Flow showSuccessfulPatches must be a boolean: ${path}`);
    if (Object.hasOwn(value, "historyLimit") && (!Number.isSafeInteger(value.historyLimit) || value.historyLimit < 0 || value.historyLimit > MAX_HISTORY_LIMIT))
        throw new Error(`State Flow historyLimit must be an integer from 0 to ${MAX_HISTORY_LIMIT}: ${path}`);
    let scopes = DEFAULT_SCOPE_SELECTION;
    if (Object.hasOwn(value, "scopes")) {
        try {
            scopes = captureScopeSelection(value.scopes);
        }
        catch {
            throw new Error(`Invalid State Flow scopes configuration: ${path}`);
        }
    }
    const legacyInactive = value.passiveBootstrap !== false || value.passiveTools !== false ? "passive" : "off";
    const hasLegacyMode = Object.hasOwn(value, "autoStart") || Object.hasOwn(value, "passiveBootstrap") || Object.hasOwn(value, "passiveTools");
    const mode = isStateFlowMode(value.mode) ? value.mode : value.autoStart === true ? "active" : hasLegacyMode ? legacyInactive : "off";
    return {
        mode,
        scopes,
        inactiveMode: isStateFlowMode(value.mode) ? inactiveModeFor(value.mode) : hasLegacyMode ? legacyInactive : "off",
        logging: value.logging === true,
        showSuccessfulPatches: value.showSuccessfulPatches !== false,
        historyLimit: typeof value.historyLimit === "number" ? value.historyLimit : DEFAULT_HISTORY_LIMIT,
    };
}
/**
 * Parse `<agentDir>/state-flow.json`, which defines ONLY the declarative Integrated Git backup scope.
 * Agent memory settings stay in `<storeRoot>/config.json` without duplication.
 */
function parseIntegratedSyncManifest(path) {
    const value = readRegularConfigJson(path);
    if (value === undefined)
        throw new Error(`Cannot read State Flow configuration: ${path}`);
    const allowed = new Set(["include", "exclude"]);
    if (!isObject(value) || Object.keys(value).some((key) => !allowed.has(key))) {
        throw new Error(`State Flow integrated manifest contains unknown settings (memory settings belong in state-flow/config.json): ${path}`);
    }
    return validateSyncWhitelist(value.include, value.exclude, path, { allowDefaultInclude: true });
}
/** Read repository-global memory config (`state-flow/config.json`) and optional integrated sync manifest (`state-flow.json`). */
export function loadStateFlowConfig(agentDir = getAgentDir(), repositoryRoot) {
    const placement = discoverStateFlowPlacement(agentDir, repositoryRoot);
    const directory = placement.storeRoot;
    const shared = parseMemoryConfig(placement.configPath);
    if (placement.mode === "integrated" && placement.integratedConfigPath) {
        const whitelist = parseIntegratedSyncManifest(placement.integratedConfigPath);
        return {
            directory,
            ...shared,
            integrated: Object.freeze({
                gitRoot: placement.gitRoot,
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
/** Explicit modes never carry a separate passive policy: only Off stays off when inactive. */
export function inactiveModeFor(mode) {
    return mode === "off" ? "off" : "passive";
}
