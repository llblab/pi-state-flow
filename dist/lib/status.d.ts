import type { ArtifactInvalidationReason } from "./artifact.ts";
import type { RecentTransitionWindow } from "./history.ts";
import type { RecoveryIncident } from "./healing.ts";
import { type Snapshot, type StateFlowMode } from "./snapshot.ts";
import { type SemanticState, type ScopeStateValues, type StateScope } from "./state.ts";
import { type JsonObject } from "./json.ts";
import { type ScopeSelection } from "./selection.ts";
import type { RetainedModules } from "./semantic-module.ts";
import type { ScopeRevisions, TransitionBoundary } from "./temporal.ts";
export declare const STATUS_KEY = "state";
export type Colorize = (color: "accent" | "dim", text: string) => string;
export type StaleArtifactReason = ArtifactInvalidationReason | "source-removed";
export interface StaleArtifactDiagnostic {
    scope: StateScope;
    path: string;
    reason: StaleArtifactReason;
}
export type OwnerAvailability = "excluded" | "not inspected" | "available" | "absent" | "unacquired" | "deferred" | "unavailable" | "reset, not accepted";
export interface MemoryAvailability {
    readonly owners: Readonly<Record<StateScope, OwnerAvailability>>;
    readonly effective: "available" | "absent" | "unavailable" | "not inspected";
    readonly inferenceBlocked: boolean;
}
/** Interpret admitted evidence only. This result is not an admission check or a freshness lease. */
export declare function deriveMemoryAvailability(snapshot: Snapshot, wanted: ScopeSelection, evidence?: {
    present?: readonly StateScope[];
    absentShared?: readonly StateScope[];
    privateDisposition?: "unacquired" | "deferred";
    recovery?: readonly RecoveryIncident[];
}): MemoryAvailability;
/** Safe static labels shared by operator surfaces; no source paths or raw error text. */
export declare function memoryAvailabilityLines(availability: MemoryAvailability): string[];
export interface StatusDiagnostics {
    defaultMode?: StateFlowMode;
    repositoryRoot: string;
    cwdScopeKey: string;
    sessionScopeKey: string;
    /** Omission retains all-three compatibility; a subset must be explicit, never inferred from missing data. */
    selection?: ScopeSelection;
    /** Captured policy may request Session while only shared owners are observable. Never a materialization grant. */
    requestedSelection?: ScopeSelection;
    scopeStates: ScopeStateValues;
    /** Legacy overlay override. Explicit selected observations derive only from scopeStates. */
    effectiveState?: SemanticState;
    recent: RecentTransitionWindow;
    historyLimit: number;
    temporal?: {
        head: TransitionBoundary;
        historyDepth: number;
        tailCounts: Partial<Record<StateScope, number>>;
        revisions: Partial<ScopeRevisions>;
        modules?: Partial<Record<StateScope, RetainedModules>>;
    };
    staleArtifacts: readonly StaleArtifactDiagnostic[];
    durableStateError?: string;
    publicationError?: string;
    availability?: MemoryAvailability;
    placement?: {
        mode: "integrated";
        gitRepository: string;
        configPath: string;
    };
    placementDiagnostics?: readonly string[];
}
export declare function assertScopeRevisionVector(revisions: Partial<ScopeRevisions>, selection: ScopeSelection): void;
/** Shared compact value; Off never inspects the selection. */
export declare function modeIndicator(mode: StateFlowMode, selection: ScopeSelection, blocked: boolean): string;
/** Show the selected mode even in Off. Only enabled modes advertise participating scopes. */
export declare function compactStatus(snapshot: Snapshot, selection: ScopeSelection, colorize: Colorize): string;
/** Operator-only footprint: serialized plane sizes and intent-owned share of top-level tactics/lazy entries. */
export declare function scopeFootprint(states: ScopeStateValues, selection?: ScopeSelection): JsonObject;
export declare function detailedStatus(snapshot: Snapshot, diagnostics: StatusDiagnostics, colorize?: (color: "dim" | "text", text: string) => string, detail?: "summary" | "full"): string;
