import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, type RecentScopePatch } from "./history.ts";
import { hasOverlayPath, isObject, sameJson, type JsonObject, type JsonValue } from "./json.ts";
import { emptyState, projectSemanticPatch, projectStateForRead, type ScopeStateValues, type SemanticState, type StateScope } from "./state.ts";
import { readTemporalView, validateSelectedTemporalState, validateTemporalState, type SelectedTemporalState, type ScopeStream, type TemporalState, type TransitionBoundary } from "./temporal.ts";
import { captureScopeSelection, DEFAULT_SCOPE_SELECTION, type ScopeSelection } from "./selection.ts";

type ReadableTemporalState = TemporalState | SelectedTemporalState;

function retainedQueryModules(view: ReadableTemporalState, scope?: StateScope) {
	const modules = Object.assign({}, ...(scope ? [scope] : queryOwners(view)).map(owner => view.scopes[owner]?.modules ?? {}));
	return Object.keys(modules).length ? modules : undefined;
}

function queryOwners(view: ReadableTemporalState): ScopeSelection {
	return Object.hasOwn(view, "selection") || Object.hasOwn(view, "causalBasis")
		? captureScopeSelection((view as SelectedTemporalState).selection) : DEFAULT_SCOPE_SELECTION;
}

function assertQueryScope(view: ReadableTemporalState, scope: StateScope | undefined): void {
	if (scope !== undefined && !queryOwners(view).includes(scope)) throw new Error(`State Flow ${scope} scope is excluded`);
}

function queryStream(view: ReadableTemporalState, scope: StateScope, historyLimit: number): ScopeStream {
	assertQueryScope(view, scope);
	if (Object.hasOwn(view, "selection") || Object.hasOwn(view, "causalBasis")) validateSelectedTemporalState(view as SelectedTemporalState, historyLimit);
	const stream = view.scopes[scope];
	if (!stream) throw new Error(`State Flow ${scope} scope is excluded or unavailable`);
	return stream;
}

export type StateReadQuery =
	| { kind: "state"; path: string; offset: number; scope?: StateScope }
	| { kind: "patch"; path: string; offset: number; scope: StateScope };

export type StateReadResult =
	| { path: string; boundary: TransitionBoundary; state: SemanticState }
	| { path: string; boundary: TransitionBoundary; patch: RecentScopePatch["patch"] };

export type StateReadProjection = "value" | "keys" | "patch";
type ReadPathErrorCode = "invalid_path" | "scope_excluded" | "scope_unavailable" | "history_unavailable" | "path_not_found" | "invalid_selector";
export class StateReadPathError extends Error {
	readonly code: ReadPathErrorCode;
	constructor(code: ReadPathErrorCode, message: string = code) {
		super(message);
		this.code = code;
	}
}
type KeysAbsence = "absent" | "unavailable";
export type CurrentReadAvailability = Partial<Record<StateScope | "effective", KeysAbsence>>;
type StateReadMeta = { type: "object"; size: number } | { type: "array"; length: number } | { type: "string"; length: number } | { type: "number" | "boolean" | KeysAbsence };
type StateReadKeys = Record<string, string> | [];
export interface StateReadHint {
	type: "dangling-reference";
	message: string;
	paths: string[];
}

export type ProjectedStateRead =
	| { value: JsonValue; hint?: StateReadHint[] }
	| { values: JsonValue[] }
	| { meta: StateReadMeta | StateReadMeta[]; keys: StateReadKeys | StateReadKeys[] }
	| { patch: JsonValue | JsonValue[] };

export interface StateReferenceSource {
	scope: StateScope;
	path: string;
	form: "structured" | "text";
}

const MAX_REFERENCE_SOURCES = 3;
const MAX_REFERENCE_SCAN_NODES = 10_000;
const MAX_DELETION_REFERENCE_TARGETS = 32;
const REFERENCE_PATH_CHARS = "A-Za-z0-9_$.[\\]:-";
const SEMANTIC_MEMBER = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

type ValueSelector = { kind: "key"; key: string } | { kind: "index"; index: number } | { kind: "range"; start: number; end: number };

const PATH_PATTERN = /^(effective|global|cwd|session)(?:\[(\d+)\])?(?:\.patches(?:\[(\d+)\])?)?$/;
const PATCH_HISTORY_LOCATOR = /^(?:(effective|global|cwd|session)\.)?patches(?:\[\d+\])?$/;
const FLAT_SEMANTIC_ROOT = /^(?:artifacts|strategy|tactics|intents|response|lazy|x_[a-z][a-z0-9_]*)(?=\.|\[|$)/;

/** Recognize patch-history syntax only; effective still fails temporal validation. */
export function patchHistoryRoot(path: string): StateScope | "effective" | "flat" | undefined {
	const match = PATCH_HISTORY_LOCATOR.exec(path);
	return match ? (match[1] as StateScope | "effective" | undefined) ?? "flat" : undefined;
}

export function flatSemanticRoot(path: string): string | undefined {
	return FLAT_SEMANTIC_ROOT.exec(path)?.[0];
}

/** Resolve a projection root without repeating the tool name in every path. */
export function parseStateReadPath(path: string, historyLimit = DEFAULT_HISTORY_LIMIT): StateReadQuery {
	if (!Number.isSafeInteger(historyLimit) || historyLimit < 0 || historyLimit > MAX_HISTORY_LIMIT) {
		throw new Error(`State Flow history limit must be an integer from 0 to ${MAX_HISTORY_LIMIT}`);
	}
	const match = PATH_PATTERN.exec(path);
	if (!match) throw new StateReadPathError("invalid_path", "Invalid State Flow read path");
	const [, root, rootOffset, patchOffset] = match;
	if (path.includes(".patches") && rootOffset !== undefined) throw new StateReadPathError("invalid_path", "Index patches after .patches, not after the scope");
	if (path.includes(".patches") && root === "effective") throw new StateReadPathError("invalid_path", "Patch history requires an explicit scope");
	const offset = Number(patchOffset ?? rootOffset ?? "0");
	if (!Number.isSafeInteger(offset) || offset < 0 || offset > historyLimit) throw new StateReadPathError("invalid_path", `State Flow read path index must be an integer from 0 to ${historyLimit}`);
	if (patchOffset !== undefined || path.endsWith(".patches")) {
		return { kind: "patch", path, offset, scope: root as StateScope };
	}
	return { kind: "state", path, offset, ...(root === "effective" ? {} : { scope: root as StateScope }) };
}

export function readStatePath(view: ReadableTemporalState, path: string, historyLimit = DEFAULT_HISTORY_LIMIT): StateReadResult {
	const query = parseStateReadPath(path, historyLimit);
	assertQueryScope(view, query.scope);
	if (query.kind === "state") {
		const boundary = view.lineage[view.lineage.length - 1 - query.offset];
		if (!boundary) throw new Error("Requested history predates the proven temporal origin");
		return { path, boundary: structuredClone(boundary), state: projectStateForRead(readTemporalView(view, query.offset, query.scope, historyLimit), {}, retainedQueryModules(view, query.scope)) };
	}
	const record = queryStream(view, query.scope, historyLimit).patches.at(-1 - query.offset);
	if (!record) throw new Error(`Requested ${query.scope} patch predates retained hot history`);
	return { path, boundary: structuredClone(record.transition), patch: projectSemanticPatch(record.patch as JsonObject, retainedQueryModules(view, query.scope)) };
}

/** Parse semantic locator syntax without resolving values, authority or target existence. */
export function parseValuePath(path: string): { root: string; selectors: ValueSelector[] } {
	const explicitRoot = /^(?:effective|global|cwd|session)(?:\[\d+\])?(?=\.|$)/.exec(path)?.[0];
	const implicitRoot = flatSemanticRoot(path);
	if (explicitRoot === undefined && implicitRoot === undefined) {
		throw new StateReadPathError("invalid_path", "State Flow read path requires a semantic path or an effective, global, cwd, or session root");
	}
	const root = explicitRoot ?? "effective";
	const selectors: ValueSelector[] = implicitRoot === undefined ? [] : [{ kind: "key", key: implicitRoot }];
	let rest = path.slice((explicitRoot ?? implicitRoot)!.length);
	while (rest.length > 0) {
		const key = /^\.([A-Za-z_$][A-Za-z0-9_$-]*)/.exec(rest);
		if (key) {
			selectors.push({ kind: "key", key: key[1]! });
			rest = rest.slice(key[0].length);
			continue;
		}
		const range = /^\[(\d+)(?::|\.\.)(\d+)\]/.exec(rest);
		if (range) {
			selectors.push({ kind: "range", start: Number(range[1]), end: Number(range[2]) });
			rest = rest.slice(range[0].length);
			continue;
		}
		const index = /^\[(\d+)\]/.exec(rest);
		if (index) {
			selectors.push({ kind: "index", index: Number(index[1]) });
			rest = rest.slice(index[0].length);
			continue;
		}
		throw new StateReadPathError("invalid_path", "Invalid State Flow read path selector; object keys must match [A-Za-z_$][A-Za-z0-9_$-]* (ASCII), array selectors use [N] or [start..end]");
	}
	return { root, selectors };
}

function selectValue(root: JsonValue, selectors: readonly ValueSelector[], path: string): JsonValue {
	let value = root;
	for (const selector of selectors) {
		if (selector.kind === "key") {
			if (!isObject(value) || !Object.hasOwn(value, selector.key)) throw new StateReadPathError("path_not_found", `State Flow read path does not exist: ${path}`);
			value = value[selector.key]!;
			continue;
		}
		if (!Array.isArray(value)) throw new StateReadPathError("invalid_selector", `State Flow array selector requires an array: ${path}`);
		if (selector.kind === "index") {
			if (selector.index >= value.length) throw new StateReadPathError("invalid_selector", `Index ${selector.index} is outside ${path} with length ${value.length}`);
			value = value[selector.index]!;
			continue;
		}
		if (selector.start > selector.end || selector.end > value.length) throw new StateReadPathError("invalid_selector", `Range [${selector.start}:${selector.end}] is outside ${path} with length ${value.length}`);
		value = value.slice(selector.start, selector.end);
	}
	return structuredClone(value);
}

function valueKind(value: JsonValue): string {
	if (Array.isArray(value)) return "array";
	if (isObject(value)) return "object";
	return typeof value;
}

function referenceCandidates(path: string): string[] {
	if (flatSemanticRoot(path)) return [path, `effective.${path}`];
	return [path];
}

function inlineReferencePattern(path: string): RegExp {
	const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?:^|[^${REFERENCE_PATH_CHARS}])\\$${escaped}(?=$|[^${REFERENCE_PATH_CHARS}])`, "u");
}

/** Walk current semantic sources once. The consumer returns false to stop an incomplete scan. */
function scanReferenceValues(
	owners: ScopeSelection, stateFor: (scope: StateScope) => SemanticState,
	observe: (scope: StateScope, path: string, form: StateReferenceSource["form"], value: string) => boolean,
	addressableOnly = false,
): boolean {
	let visited = 0;
	const visit = (value: JsonValue, owner: StateScope, path: string): boolean => {
		if (++visited > MAX_REFERENCE_SCAN_NODES) return false;
		if (typeof value === "string") return observe(owner, path, "text", value);
		if (Array.isArray(value)) {
			for (let index = 0; index < value.length; index++) if (!visit(value[index]!, owner, `${path}[${index}]`)) return false;
		} else if (isObject(value)) {
			if (typeof value.$ref === "string" && !observe(owner, path, "structured", value.$ref)) return false;
			for (const key of Object.keys(value).sort()) {
				if (key === "$ref" && typeof value[key] === "string" || (addressableOnly ? !SEMANTIC_MEMBER.test(key) : key === "response")) continue;
				if (!visit(value[key]!, owner, `${path}.${key}`)) return false;
			}
		}
		return true;
	};
	for (const scope of owners) {
		const state = stateFor(scope);
		for (const plane of ["artifacts", "strategy", "tactics", "intents", "lazy", ...Object.keys(state).filter(key => key.startsWith("x_"))]) {
			if (Object.hasOwn(state, plane) && !visit(state[plane]!, scope, `${scope}.${plane}`)) return false;
		}
	}
	return true;
}

/** Reactively locate exact durable sources for one failed state-path resolution. */
export function findStateReferenceSources(view: ReadableTemporalState, path: string, historyLimit = DEFAULT_HISTORY_LIMIT): { sources: StateReferenceSource[]; truncated: boolean } {
	const owner = /^(global|cwd|session)(?:\[\d+\])?(?=\.|$)/.exec(path)?.[1] as StateScope | undefined;
	assertQueryScope(view, owner);
	const candidates = referenceCandidates(path);
	const patterns = candidates.map(inlineReferencePattern);
	const sources: StateReferenceSource[] = [];
	const complete = scanReferenceValues(queryOwners(view), scope => readTemporalView(view, 0, scope, historyLimit), (scope, path, form, value) => {
		if (form === "structured" ? candidates.includes(value) : patterns.some(pattern => pattern.test(value))) sources.push({ scope, path, form });
		return sources.length < MAX_REFERENCE_SOURCES;
	});
	sources.sort((left, right) => (left.form === right.form ? left.path.localeCompare(right.path) : left.form === "structured" ? -1 : 1));
	return { sources, truncated: !complete };
}

export interface DeletionReferenceReceipt {
	matches: { target: string; source: string }[];
	truncated: boolean;
}

function deletionTarget(state: SemanticState, pointer: string): { members: (string | number)[]; value: JsonValue } | undefined {
	const members: (string | number)[] = [];
	let value: JsonValue = state;
	for (const token of pointer.slice(1).split("/")) {
		const member = token.replace(/~1/g, "/").replace(/~0/g, "~");
		if (Array.isArray(value) && /^(0|[1-9]\d*)$/.test(member) && Object.hasOwn(value, member)) {
			members.push(Number(member));
			value = value[Number(member)]!;
		} else if (isObject(value) && SEMANTIC_MEMBER.test(member) && Object.hasOwn(value, member)) {
			members.push(member);
			value = value[member]!;
		} else return undefined;
	}
	return { members, value };
}

/** Report only references that lost an exact current address across an accepted explicit deletion. */
export function findDeletionReferences(owners: ScopeSelection, before: ScopeStateValues, after: ScopeStateValues,
	removed: Partial<Record<StateScope, string[]>>, beforeEffectiveKnown = false): DeletionReferenceReceipt | undefined {
	const scoped = new Set<string>();
	const aliases = new Map<string, { members: (string | number)[]; removedValues: Partial<Record<StateScope, JsonValue>>; lost?: boolean }>();
	let omittedTargets = false;
	collect: for (const owner of owners) for (const pointer of (removed[owner] ?? []).slice().sort()) {
		const target = deletionTarget(before[owner]!, pointer);
		if (!target || hasOverlayPath([{ value: after[owner] }], target.members)) continue;
		if (scoped.size === MAX_DELETION_REFERENCE_TARGETS) { omittedTargets = true; break collect; }
		const relative = target.members.map(key => typeof key === "number" ? `[${key}]` : `.${key}`).join("");
		scoped.add(owner + relative);
		const flat = relative.slice(1);
		let alias = aliases.get(flat);
		if (!alias) aliases.set(flat, alias = { members: target.members, removedValues: {} });
		alias.removedValues[owner] = target.value;
	}
	if (scoped.size === 0) return undefined;

	const beforeLayers = owners.map(owner => ({ value: before[owner] }));
	const afterLayers = owners.map(owner => ({ value: after[owner] }));
	let unverifiedEffectiveMatch = false;
	const targetFor = (reference: string): string | undefined => {
		// Read locators permit explicit current roots and zero-padded indices; neither adds a new target.
		const current = reference.replace(/^(global|cwd|session|effective)\[0+\](?=\.)/, "$1")
			.replace(/\[(0\d+)\]/g, (_, digits: string) => `[${digits.replace(/^0+(?=\d)/, "")}]`);
		if (scoped.has(current)) return current;
		const flat = current.startsWith("effective.") ? current.slice("effective.".length) : current;
		const alias = aliases.get(flat);
		if (!alias) return undefined;
		if (owners.length === 1) return `${owners[0]}.${flat}`;
		// Suppress losses that a simultaneous replacement would have caused anyway.
		alias.lost ??= hasOverlayPath(beforeLayers, alias.members) && !hasOverlayPath(afterLayers, alias.members)
			&& hasOverlayPath(owners.map(owner => ({ value: after[owner], restored: alias.removedValues[owner] })), alias.members);
		if (!alias.lost) return undefined;
		// A path-local witness cannot certify that an unobserved before-overlay was readable as a whole.
		if (!beforeEffectiveKnown) { unverifiedEffectiveMatch = true; return undefined; }
		return `effective.${flat}`;
	};

	const matches: DeletionReferenceReceipt["matches"] = [];
	const inline = new RegExp(`(?:^|[^${REFERENCE_PATH_CHARS}])\\$([${REFERENCE_PATH_CHARS}]+)`, "gu");
	function* referencesIn(form: StateReferenceSource["form"], value: string) {
		if (form === "structured") yield value;
		else for (const match of value.matchAll(inline)) yield match[1]!;
	}
	const complete = scanReferenceValues(owners, owner => after[owner]!, (_scope, source, form, value) => {
		for (const reference of referencesIn(form, value)) {
			const target = targetFor(reference);
			if (!target || matches.some(match => match.source === source && match.target === target)) continue;
			if (matches.length === MAX_REFERENCE_SOURCES) return false;
			matches.push({ target, source });
		}
		return true;
	}, true);
	const truncated = omittedTargets || !complete || unverifiedEffectiveMatch;
	return matches.length || truncated ? { matches, truncated } : undefined;
}

function missingReferenceHint(view: ReadableTemporalState, path: string, historyLimit: number): StateReadHint[] | undefined {
	const { sources, truncated } = findStateReferenceSources(view, path, historyLimit);
	if (sources.length === 0) return undefined;
	return [{
		type: "dangling-reference",
		message: `The requested value is unavailable in the selected state. These current values reference that path, not a verified new location. Use this evidence if relevant to the task${truncated ? "; additional reference owners may exist beyond the bounded scan" : ""}.`,
		paths: sources.map(({ path: sourcePath }) => sourcePath),
	}];
}

function projectKeys(value: JsonValue | undefined): { meta: StateReadMeta; keys: StateReadKeys } {
	if (value === undefined) return { meta: { type: "absent" }, keys: {} };
	if (isObject(value)) {
		return {
			meta: { type: "object", size: Object.keys(value).length },
			keys: Object.fromEntries(Object.entries(value).map(([key, child]) => [key, valueKind(child)])),
		};
	}
	if (Array.isArray(value)) return { meta: { type: "array", length: value.length }, keys: [] };
	if (typeof value === "string") return { meta: { type: "string", length: value.length }, keys: [] };
	if (value === null) throw new Error("State Flow semantic state cannot contain null");
	return { meta: { type: typeof value as "number" | "boolean" }, keys: [] };
}

function patchAtPath(view: ReadableTemporalState, root: string, selectors: readonly ValueSelector[], path: string, historyLimit: number): JsonValue {
	const rootQuery = parseStateReadPath(root, historyLimit);
	if (rootQuery.kind !== "state") throw new Error("Patch projection requires a state path");
	assertQueryScope(view, rootQuery.scope);
	if (Object.hasOwn(view, "selection") || Object.hasOwn(view, "causalBasis")) validateSelectedTemporalState(view as SelectedTemporalState, historyLimit);
	const boundary = view.lineage.at(-1 - rootQuery.offset);
	if (!boundary) throw new Error("Requested history predates the proven temporal origin");
	let patch: JsonValue = {};
	if (rootQuery.scope) {
		const stream = queryStream(view, rootQuery.scope, historyLimit);
		const record = stream.patches.find((record) => record.transition.id === boundary.id);
		if (Object.hasOwn(view, "selection") && !record && stream.checkpoint.through.id === boundary.id && boundary.parent !== null) {
			throw new Error(`Requested ${rootQuery.scope} patch predates retained hot history`);
		}
		patch = projectSemanticPatch((record?.patch ?? {}) as JsonObject, retainedQueryModules(view, rootQuery.scope));
	} else {
		const before = view.lineage.at(-2 - rootQuery.offset);
		if (Object.hasOwn(view, "selection") && !before && boundary.parent !== null && queryOwners(view).some(scope => {
			const stream = view.scopes[scope]!;
			return stream.checkpoint.through.position >= boundary.position || stream.patches.some(record => record.transition.id === boundary.id);
		})) throw new Error("Requested effective patch predates retained hot history");
		if (before) {
			const current = readTemporalView(view, rootQuery.offset, undefined, historyLimit);
			const previous = readTemporalView(view, rootQuery.offset + 1, undefined, historyLimit);
			patch = diffObjects(previous, current);
		}
	}
	for (let index = 0; index < selectors.length; index++) {
		const selector = selectors[index]!;
		if (patch === null) return null;
		if (selector.kind === "key" && isObject(patch) && Object.hasOwn(patch, selector.key)) {
			patch = patch[selector.key]!;
			continue;
		}
		if (selector.kind !== "key" && isObject(patch)) {
			const key = selector.kind === "index" ? `[${selector.index}]` : undefined;
			if (key && Object.hasOwn(patch, key)) {
				patch = patch[key]!;
				continue;
			}
		}
		if (Array.isArray(patch)) return selectValue(patch, selectors.slice(index), path);
		if (!isObject(patch)) {
			const result = readStatePath(view, root, historyLimit);
			if (!("state" in result)) throw new Error("Patch projection requires a state path");
			return selectValue(result.state, selectors, path);
		}
		return {};
	}
	return structuredClone(patch);
}

function diffObjects(previous: JsonValue, current: JsonValue): JsonValue {
	if (!isObject(previous) || !isObject(current)) return structuredClone(current);
	const patch: Record<string, JsonValue> = Object.create(null);
	for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
		if (!Object.hasOwn(current, key)) patch[key] = null;
		else if (!Object.hasOwn(previous, key)) patch[key] = structuredClone(current[key]!);
		else if (!sameJson(previous[key], current[key])) patch[key] = diffObjects(previous[key]!, current[key]!);
	}
	return patch;
}

function resolveProjectedPath(path: string, historyLimit: number) {
	const { root, selectors } = parseValuePath(path);
	const query = parseStateReadPath(root, historyLimit);
	if (query.kind !== "state") throw new Error("Value and keys projections require a state path");
	const field = selectors.length === 1 && selectors[0]?.kind === "key" ? selectors[0].key : undefined;
	return { query, selectors, field, builtIn: field !== undefined && Object.hasOwn(emptyState(), field) };
}

interface MaterializedReadRoot {
	raw: SemanticState;
	modules: ReturnType<typeof retainedQueryModules>;
	visible?: SemanticState;
}

function materializeReadRoot(view: ReadableTemporalState, query: Extract<StateReadQuery, { kind: "state" }>, historyLimit: number): MaterializedReadRoot {
	return { raw: readTemporalView(view, query.offset, query.scope, historyLimit), modules: retainedQueryModules(view, query.scope) };
}

function selectStatePath(root: MaterializedReadRoot, path: string, resolved: ReturnType<typeof resolveProjectedPath>, projection: "keys" | "value"): JsonValue | undefined {
	const { query, selectors, field, builtIn } = resolved;
	const { raw, modules } = root;
	const state = selectors[0]?.kind === "key" && selectors[0].key === "lazy" ? raw : (root.visible ??= projectStateForRead(raw, {}, modules));
	if (field !== undefined && !Object.hasOwn(state, field)) {
		if (projection === "value" && (builtIn || /^x_[a-z][a-z0-9_]*$/.test(field))) return undefined;
		if (projection === "keys" && query.offset === 0 && (builtIn || (modules && Object.hasOwn(modules, field)))) return undefined;
	}
	return selectValue(state, selectors, path);
}

/** Preserve input slots. Only typed locator failures are collected; an invalid read basis still rejects the batch. */
export function readValueBatch(view: ReadableTemporalState | undefined, paths: readonly string[], normalizePath: (path: string) => string,
	availability: CurrentReadAvailability, historyLimit = DEFAULT_HISTORY_LIMIT): { values: JsonValue[] } {
	if (paths.length < 2) throw new Error("A State Flow value batch requires at least two paths");
	const owners: readonly StateScope[] = view ? queryOwners(view) : [];
	if (view) {
		if ("selection" in view) validateSelectedTemporalState(view, historyLimit);
		else validateTemporalState(view, historyLimit);
	}
	// Reuse adjacent successful roots without retaining every historical materialization in a batch.
	let last: { scope: StateScope | undefined; offset: number; root: MaterializedReadRoot } | undefined;
	return { values: paths.map((requested): JsonValue => {
		try {
			const path = normalizePath(requested);
			const patchRoot = patchHistoryRoot(path);
			if (patchRoot !== undefined && patchRoot !== "flat" && patchRoot !== "effective") throw new StateReadPathError("invalid_path");
			const resolved = resolveProjectedPath(path, historyLimit);
			const { query: { scope, offset }, selectors, builtIn } = resolved;
			if (availability[scope ?? "effective"] === "absent") {
				if (offset !== 0) throw new StateReadPathError("history_unavailable");
				if (selectors.length === 0 || builtIn) return null;
				throw new StateReadPathError("path_not_found");
			}
			if (!view || (scope !== undefined && !owners.includes(scope))) throw new StateReadPathError("scope_unavailable");
			if (offset >= view.lineage.length) throw new StateReadPathError("history_unavailable");
			if (!last || last.scope !== scope || last.offset !== offset) last = { scope, offset, root: materializeReadRoot(view, resolved.query, historyLimit) };
			return selectStatePath(last.root, path, resolved, "value") ?? null;
		} catch (error) {
			if (!(error instanceof StateReadPathError)) throw error;
			return [null, { code: error.code }];
		}
	}) };
}

/** Project exact paths; the caller may supply current catalog statuses without inventing temporal streams. */
export function readProjectedState(view: ReadableTemporalState | undefined, paths: readonly string[], projection: StateReadProjection = "value", historyLimit = DEFAULT_HISTORY_LIMIT, availability: CurrentReadAvailability = {}): ProjectedStateRead {
	if (paths.length === 0) throw new Error("state_flow_read requires at least one path");
	if (view) queryOwners(view);
	if (projection === "patch") {
		if (!view) throw new Error("State Flow temporal runtime is unavailable");
		const patches = paths.map((path) => {
			const { root, selectors } = parseValuePath(path);
			return patchAtPath(view, root, selectors, path, historyLimit);
		});
		return { patch: patches.length === 1 ? patches[0]! : patches };
	}
	const projected = paths.map((path): ProjectedStateRead => {
		try {
			const resolved = resolveProjectedPath(path, historyLimit);
			const { query, selectors, builtIn } = resolved;
			const status = availability[query.scope ?? "effective"];
			if (status === "absent" || (projection === "keys" && status !== undefined)) {
				if (query.offset === 0 && (selectors.length === 0 || builtIn)) {
					return projection === "keys" ? { meta: { type: status }, keys: {} } : { value: null };
				}
				if (query.scope) throw new Error(`State Flow ${query.scope}: selected, unavailable for this path`);
			}
			if (!view) throw new Error("State Flow temporal runtime is unavailable");
			const value = selectStatePath(materializeReadRoot(view, query, historyLimit), path, resolved, projection);
			return projection === "keys" ? projectKeys(value) : { value: value ?? null };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const missing = /does not exist| is outside /.test(message);
			const hint = view && missing && projection === "value" && paths.length === 1 ? missingReferenceHint(view, path, historyLimit) : undefined;
			if (hint) return { value: null, hint };
			throw new Error(message, error instanceof Error ? { cause: error } : undefined);
		}
	});
	if (projected.length === 1) return projected[0]!;
	if (projection === "value") return { values: projected.map((result) => (result as { value: JsonValue }).value) };
	return {
		meta: projected.map((result) => (result as Extract<ProjectedStateRead, { meta: unknown }>).meta),
		keys: projected.map((result) => (result as Extract<ProjectedStateRead, { meta: unknown }>).keys),
	} as unknown as ProjectedStateRead;
}
