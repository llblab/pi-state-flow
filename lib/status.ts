import type { ArtifactInvalidationReason } from "./artifact.ts";
import type { RecentTransitionWindow } from "./history.ts";
import { ownedTopLevelKeys } from "./ownership.ts";
import { yamlHeader } from "./presentation.ts";
import type { RecoveryIncident } from "./healing.ts";
import { conciseDiagnostic } from "./protocol.ts";
import { isActiveRestorationBlocked, modeName, type Snapshot, type StateFlowMode } from "./snapshot.ts";
import { assertScopeStateValues, overlayStates, projectSemanticState, type SemanticState, type ScopeStateValues, type StateScope } from "./state.ts";
import { applyPatch, isObject, type JsonObject } from "./json.ts";
import { captureScopeSelection, DEFAULT_SCOPE_SELECTION, type ScopeSelection } from "./selection.ts";
import type { RetainedModules } from "./semantic-module.ts";
import type { ScopeRevisions, TransitionBoundary } from "./temporal.ts";

export const STATUS_KEY = "state";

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

export type ContextStatusProjection =
	| { kind: "current accepted-view projection"; payload: string }
	| { kind: "frozen handoff"; payload: string }
	| { kind: "unavailable" };

export interface ContextStatusDiagnostics {
	selectedScopes: ScopeSelection;
	readonly availability?: MemoryAvailability;
	readonly materializationError?: string;
	readonly publicationError?: string;
	readonly context: ContextStatusProjection;
}

/** Interpret admitted evidence only. This result is not an admission check or a freshness lease. */
export function deriveMemoryAvailability(snapshot: Snapshot, wanted: ScopeSelection, evidence: {
	present?: readonly StateScope[];
	absentShared?: readonly StateScope[];
	privateDisposition?: "unacquired" | "deferred";
	recovery?: readonly RecoveryIncident[];
} = {}): MemoryAvailability {
	const selected = captureScopeSelection(wanted);
	const classify = (scope: StateScope): OwnerAvailability => {
		if (!selected.includes(scope)) return "excluded";
		if (snapshot.config.mode === "off") return "not inspected";
		if (snapshot.meta.validation?.attempt !== 0 && evidence.present?.includes(scope)) return "available";
		const recovery = evidence.recovery?.findLast(incident => incident.scopes.includes(scope)
			&& ["attempted", "incomplete", "reset", "missing"].includes(incident.fact));
		if (recovery?.fact === "incomplete" || recovery?.fact === "attempted") return "unavailable";
		if (snapshot.meta.validation?.attempt !== 0) {
			if (scope === "session" && evidence.privateDisposition) return evidence.privateDisposition;
			if (scope !== "session" && evidence.absentShared?.includes(scope)) return "absent";
		}
		return recovery?.fact === "reset" || recovery?.fact === "missing" ? "reset, not accepted" : "unavailable";
	};
	const owners = { global: classify("global"), cwd: classify("cwd"), session: classify("session") };
	const observed = selected.filter(scope => scope !== "session" || owners.session !== "unacquired" || snapshot.config.mode !== "passive");
	const effective = snapshot.config.mode === "off" ? "not inspected"
		: !observed.length || observed.some(scope => owners[scope] !== "available" && owners[scope] !== "absent") ? "unavailable"
			: observed.some(scope => owners[scope] === "available") ? "available" : "absent";
	return { owners, effective, inferenceBlocked: isActiveRestorationBlocked(snapshot) };
}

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
	temporal?: { head: TransitionBoundary; historyDepth: number; tailCounts: Partial<Record<StateScope, number>>; revisions: Partial<ScopeRevisions>; modules?: Partial<Record<StateScope, RetainedModules>> };
	staleArtifacts: readonly StaleArtifactDiagnostic[];
	durableStateError?: string;
	publicationError?: string;
	availability?: MemoryAvailability;
	placement?: { mode: "integrated"; gitRepository: string; configPath: string };
	placementDiagnostics?: readonly string[];
}

function assertScopeNumbers(values: Partial<ScopeRevisions>, selection: ScopeSelection, label: string): void {
	if (!isObject(values) || Object.keys(values).length !== selection.length
		|| Object.keys(values).some(scope => !selection.includes(scope as StateScope))
		|| selection.some(scope => !Object.hasOwn(values, scope))) throw new Error(`Invalid State Flow selected ${label}`);
	for (const scope of selection) if (!Number.isSafeInteger(values[scope]) || values[scope]! < 0) throw new Error(`Invalid State Flow selected ${label}`);
}

export function assertScopeRevisionVector(revisions: Partial<ScopeRevisions>, selection: ScopeSelection): void {
	assertScopeNumbers(revisions, captureScopeSelection(selection), "revision vector");
}

/** Shared compact value; Off never inspects the selection. */
export function modeIndicator(mode: StateFlowMode, selection: ScopeSelection, blocked: boolean): string {
	if (mode === "off") return "off";
	const label = mode === "active" && blocked ? "flow (blocked)" : modeName(mode);
	return `${label} ${captureScopeSelection(selection).map(scope => scope[0]).join("")}`;
}

/** Show the selected mode even in Off. Only enabled modes advertise participating scopes. */
export function compactStatus(snapshot: Snapshot, selection: ScopeSelection, colorize: Colorize): string {
	const value = modeIndicator(snapshot.config.mode, selection, isActiveRestorationBlocked(snapshot));
	return `${colorize("accent", STATUS_KEY)} ${colorize("dim", value)}`;
}

function countArtifacts(states: ScopeStateValues, scope: StateScope): number {
	return Object.keys(states[scope]!.artifacts ?? {}).length;
}

const STATUS_PLANES = ["intents", "strategy", "tactics", "artifacts", "response", "lazy"] as const;
const encoder = new TextEncoder();

function isPresentPlane(value: unknown): boolean {
	if (value === undefined || value === "") return false;
	return typeof value !== "object" || value === null || Object.keys(value).length > 0;
}

/** Operator-only footprint: serialized plane sizes and intent-owned share of top-level tactics/lazy entries. */
export function scopeFootprint(states: ScopeStateValues, selection: ScopeSelection = DEFAULT_SCOPE_SELECTION): JsonObject {
	const selected = captureScopeSelection(selection);
	assertScopeStateValues(states, selected);
	const footprint: JsonObject = {};
	for (const scope of selected) {
		const state = states[scope]!;
		const planes = new Set<string>([...STATUS_PLANES, ...Object.keys(state)]);
		const bytes = Object.fromEntries([...planes].filter(plane => Object.hasOwn(state, plane) && isPresentPlane(state[plane]))
			.map(plane => [plane, encoder.encode(JSON.stringify(state[plane])).length]));
		if (!Object.keys(bytes).length) continue;
		const owned = ownedTopLevelKeys(scope, state);
		const shares = Object.fromEntries((["tactics", "lazy"] as const).flatMap(plane => {
			const value = state[plane];
			const keys = isObject(value) ? Object.keys(value) : [];
			return keys.length === 0 ? [] : [[plane, { owned: keys.filter(key => owned[plane].has(key)).length, total: keys.length }]];
		}));
		footprint[scope] = { plane_bytes: bytes, ...(Object.keys(shares).length ? { intent_owned: shares } : {}) };
	}
	return footprint;
}

/** Operator-facing model memory projection: exact serialized payload and its UTF-8 size, never a provider estimate. */
export function contextStatus(snapshot: Snapshot, diagnostics: ContextStatusDiagnostics, colorize?: (color: "dim" | "text", text: string) => string): string {
	const selection = captureScopeSelection(diagnostics.selectedScopes);
	const projection = diagnostics.context;
	if (projection.kind !== "current accepted-view projection" && projection.kind !== "frozen handoff" && projection.kind !== "unavailable") {
		throw new Error("Invalid State Flow context status projection");
	}
	if (projection.kind !== "unavailable" && typeof projection.payload !== "string") {
		throw new Error("State Flow context status requires serialized model memory JSON");
	}
	const payload = projection.kind === "unavailable" ? undefined : projection.payload;
	const blocked = diagnostics.availability?.inferenceBlocked ?? isActiveRestorationBlocked(snapshot);
	const metadata: JsonObject = {
		mode: modeName(snapshot.config.mode),
		selected_scopes: [...selection],
		context: projection.kind,
		note: "projected model memory only; not exact provider input or transcript",
		...(payload === undefined ? {} : { bytes: encoder.encode(payload).length }),
		...(diagnostics.availability === undefined ? {} : { availability: {
			effective: diagnostics.availability.effective,
			...(diagnostics.availability.effective === "available" ? {} : { owners: diagnostics.availability.owners }),
		} }),
		...(blocked ? { inference_blocked: true,
			inference_notice: "Flow memory restoration failed. Use /state flow to retry or select Memory/Off for native context." } : {}),
		...(diagnostics.materializationError === undefined ? {} : { materialization_error: conciseDiagnostic(diagnostics.materializationError) }),
		...(diagnostics.publicationError === undefined ? {} : { publication_error: conciseDiagnostic(diagnostics.publicationError) }),
	};
	const header = yamlHeader(metadata, payload !== undefined, true);
	const muted = colorize ? colorize("dim", header) : header;
	return payload === undefined ? muted : `${muted}\n\n${colorize ? colorize("text", payload) : payload}`;
}

export function detailedStatus(snapshot: Snapshot, diagnostics: StatusDiagnostics, colorize?: (color: "dim" | "text", text: string) => string, detail: "summary" | "full" = "full"): string {
	const selection = diagnostics.selection;
	const explicit = selection !== undefined;
	const selected = captureScopeSelection(explicit ? selection : DEFAULT_SCOPE_SELECTION);
	const requested = diagnostics.requestedSelection === undefined ? selected : captureScopeSelection(diagnostics.requestedSelection);
	const available = diagnostics.temporal !== undefined && diagnostics.durableStateError === undefined
		&& (diagnostics.availability === undefined || diagnostics.availability.effective === "available");
	if (available) {
		if (selected.some(scope => !requested.includes(scope))) throw new Error("State Flow materialization exceeds requested scopes");
		assertScopeStateValues(diagnostics.scopeStates, selected);
		assertScopeRevisionVector(diagnostics.temporal!.revisions, selected);
		assertScopeNumbers(diagnostics.temporal!.tailCounts, selected, "tail counts");
	}
	// A selected observation derives its overlay from exact owners, never a stale all-owner override.
	const materialized = !available ? undefined : explicit
		? selected.reduce<SemanticState>((state, scope) => applyPatch(state, projectSemanticState(diagnostics.scopeStates[scope]!, diagnostics.temporal!.modules?.[scope])), {})
		: diagnostics.effectiveState ?? projectSemanticState(overlayStates(...selected.map(scope => diagnostics.scopeStates[scope]!)));
	// Only top-level plane boundaries gain whitespace; nested user JSON stays unchanged.
	const stateJson = materialized === undefined ? undefined : JSON.stringify(materialized, null, 2).replace(/,\n(?=  ")/g, ",\n\n");
	const stale = !available ? [] : diagnostics.staleArtifacts.flatMap(notice => {
		const scope = notice.scope;
		return selected.includes(scope) ? [{ scope, path: notice.path, reason: notice.reason }] : [];
	});
	const temporal = available ? diagnostics.temporal : undefined;
	const reported = diagnostics.availability?.effective;
	const effective = available ? "available" : reported === "absent" || reported === "not inspected" ? reported : "unavailable";
	const blocked = diagnostics.availability?.inferenceBlocked ?? isActiveRestorationBlocked(snapshot);
	const full = detail === "full";
	const owners = diagnostics.availability?.owners;
	const showOwners = owners && (full || requested.some(scope => owners[scope] !== effective));
	const metadata: JsonObject = {
		mode: modeName(snapshot.config.mode),
		...(diagnostics.defaultMode ? { new_session_mode: modeName(diagnostics.defaultMode) } : {}),
		selected_scopes: [...requested],
		...(available && selected.length !== requested.length ? { materialized_scopes: [...selected] } : {}),
		availability: { effective, ...(showOwners ? { owners: full ? owners : Object.fromEntries(requested.map(scope => [scope, owners[scope]])) } : {}) },
		...(temporal ? { revisions: temporal.revisions } : {}),
		...(blocked ? { inference_blocked: true,
			inference_notice: "Flow memory restoration failed. Use /state flow to retry or select Memory/Off for native context." } : {}),
		...(diagnostics.durableStateError === undefined ? {} : { materialization_error: conciseDiagnostic(diagnostics.durableStateError) }),
		...(diagnostics.publicationError === undefined ? {} : { publication_error: conciseDiagnostic(diagnostics.publicationError) }),
		...(diagnostics.placement ? { placement: { mode: diagnostics.placement.mode, ...(full ? {
			git_repository: diagnostics.placement.gitRepository, config: diagnostics.placement.configPath,
		} : {}) } } : {}),
		...(diagnostics.placementDiagnostics?.length ? {
			placement_diagnostics: diagnostics.placementDiagnostics.map(item => conciseDiagnostic(item)),
		} : {}),
	};
	if (full) {
		const scopeKeys = {
			...(selected.includes("cwd") ? { cwd: diagnostics.cwdScopeKey } : {}),
			...(selected.includes("session") ? { session: diagnostics.sessionScopeKey } : {}),
		};
		metadata.repository = diagnostics.repositoryRoot;
		if (Object.keys(scopeKeys).length) metadata.scope_keys = scopeKeys;
		metadata.history = { max_depth: diagnostics.historyLimit, ...(temporal
			? { retained_depth: temporal.historyDepth, tails: temporal.tailCounts }
			: { availability: "unavailable" }) };
		if (temporal) {
			metadata.runtime = { step: snapshot.meta.step, ...(snapshot.meta.bootstrap ? { bootstrap: true } : {}) };
			const artifacts = Object.fromEntries(selected.map(scope => [scope, countArtifacts(diagnostics.scopeStates, scope)]));
			if (Object.values(artifacts).some(Boolean)) metadata.artifacts = artifacts;
			const footprint = scopeFootprint(diagnostics.scopeStates, selected);
			if (Object.keys(footprint).length) metadata.footprint = footprint;
		}
		if (stale.length) metadata.artifact_invalidations = stale;
	} else {
		if (temporal && snapshot.meta.bootstrap) metadata.bootstrap = true;
		if (stale.length) metadata.stale_artifacts = stale.length;
	}
	const header = yamlHeader(metadata, stateJson !== undefined, !full);
	const muted = colorize ? colorize("dim", header) : header;
	return stateJson === undefined ? muted : `${muted}\n\n${colorize ? colorize("text", stateJson) : stateJson}`;
}
