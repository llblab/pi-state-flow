import { type SyncWhitelistConfig } from "./placement.ts";
import { type ScopeSelection } from "./selection.ts";
import { type InactiveMode, type StateFlowMode } from "./snapshot.ts";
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
/** Read repository-global memory config (`state-flow/config.json`) and optional integrated sync manifest (`state-flow.json`). */
export declare function loadStateFlowConfig(agentDir?: string, repositoryRoot?: string): StateFlowConfig;
/** Only an explicit operator action edits the default. Never admit root config as semantic storage. */
export declare function saveDefaultMode(config: StateFlowConfig, mode: StateFlowMode): Promise<void>;
/** Explicit modes never carry a separate passive policy: only Off stays off when inactive. */
export declare function inactiveModeFor(mode: StateFlowMode): InactiveMode;
