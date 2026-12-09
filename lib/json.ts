import { createHash } from "node:crypto";

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }

/** Expected rejection of input data. This is not evidence about any stored owner. */
export class InvalidStateFlowData extends Error {}

// Native decoder messages can echo private input. They are evidence for internal diagnosis,
// not a public Error.cause chain (which the transport deliberately flattens).
const nativeDecoderCauses = new WeakMap<InvalidStateFlowData, Error>();

export function nativeDecoderCause(error: unknown): Error | undefined {
	return error instanceof InvalidStateFlowData ? nativeDecoderCauses.get(error) : undefined;
}

function rejectedDecode(message: string, cause: Error): InvalidStateFlowData {
	const error = new InvalidStateFlowData(message);
	nativeDecoderCauses.set(error, cause);
	return error;
}

export function decodeUtf8(bytes: Uint8Array, label: string): string {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	try { return decoder.decode(bytes); }
	catch (cause) {
		if (!(cause instanceof TypeError) || (cause as NodeJS.ErrnoException).code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw cause;
		throw rejectedDecode(`${label} is not valid UTF-8`, cause);
	}
}

export function decodeJson(source: string, label: string): unknown {
	try { return JSON.parse(source); }
	catch (cause) {
		if (!(cause instanceof SyntaxError)) throw cause;
		throw rejectedDecode(`${label} contains invalid JSON`, cause);
	}
}

export interface MissingDeletion {
	/** JSON Pointer paths relative to the patched object. */
	path: string;
	unavailablePath: string;
}

interface PatchDeletions {
	missing: MissingDeletion[];
	removed?: string[];
}

const ARRAY_INDEX_SELECTOR = /^\[(0|[1-9]\d*)\]$/;

function isIndexedArrayPatch(value: JsonObject): boolean {
	const keys = Object.keys(value);
	return keys.length > 0 && keys.every((key) => ARRAY_INDEX_SELECTOR.test(key));
}

interface OverlayPathLayer {
	value?: JsonValue;
	/** Optional counterfactual value at the exact requested object key, not a sibling or ancestor. */
	restored?: JsonValue;
}

/** Follow just the requested path through lower-to-higher, stored (null-free) overlay layers. */
export function hasOverlayPath(layers: readonly OverlayPathLayer[], members: readonly (string | number)[]): boolean {
	for (const [depth, member] of members.entries()) {
		let shape: "array" | "object" | "scalar" | undefined;
		let first = 0;
		const next: OverlayPathLayer[] = [];
		for (const [index, { value, restored }] of layers.entries()) {
			// Normalization can remove an emptied object ancestor, but never removes array slots.
			const current = value === undefined && restored !== undefined && typeof member === "string" ? {} : value;
			if (current === undefined) continue;
			const object = isObject(current);
			const restoresObjectKey = restored !== undefined && typeof member === "string" && !ARRAY_INDEX_SELECTOR.test(member);
			const indexed = shape === "array" && object && !restoresObjectKey && isIndexedArrayPatch(current);
			const ownShape = Array.isArray(current) ? "array" : object ? "object" : "scalar";
			if (!indexed && !(shape === "object" && ownShape === "object")) {
				shape = ownShape;
				first = index;
			}
			const fits = typeof member === "number" ? shape === "array" : shape === "object";
			if (!fits) continue;
			const key = indexed ? `[${member}]` : member;
			const child = object && Object.hasOwn(current, key) ? current[key]
				: Array.isArray(current) && typeof member === "number" && Object.hasOwn(current, member) ? current[member] : undefined;
			const restore = !indexed && restored !== undefined;
			next[index] = depth === members.length - 1
				? { value: child ?? (restore ? restored : undefined) }
				: { value: child, restored: restore ? restored : undefined };
		}
		layers = next.slice(first).filter(Boolean);
	}
	return layers.some(({ value }) => value !== undefined);
}

function applyOwnedValue(
	current: JsonValue | undefined, value: JsonValue, owned: boolean,
	deletions: PatchDeletions | undefined, path: string, unavailablePath?: string,
): JsonValue {
	// Preserve inherited-object merge semantics without borrowing prototype objects.
	if (!owned && current !== null && typeof current === "object") current = structuredClone(current);
	return Array.isArray(current) && isObject(value) && isIndexedArrayPatch(value)
		? applyOwnedArrayPatch(current, value, deletions, path, unavailablePath)
		: isObject(value)
			? applyOwnedPatch(isObject(current) ? current : {}, value, deletions, path, unavailablePath ?? (!isObject(current) ? path : undefined))
			: structuredClone(value);
}

function applyOwnedArrayPatch(
	state: JsonValue[], patch: JsonObject, deletions: PatchDeletions | undefined, path: string, unavailablePath?: string,
): JsonValue[] {
	let next = state;
	for (const [selector, value] of Object.entries(patch)) {
		const index = Number(ARRAY_INDEX_SELECTOR.exec(selector)![1]);
		if (!Number.isSafeInteger(index) || index >= next.length) {
			throw new InvalidStateFlowData(`State patch array index ${selector} is out of bounds for length ${next.length}`);
		}
		if (value === null) throw new InvalidStateFlowData(`State patch array index ${selector} cannot be deleted; replace the whole array instead`);
		const owns = Object.hasOwn(next, index);
		const current = next[index];
		const materialized = applyOwnedValue(current, value, owns, deletions, `${path}/${index}`, unavailablePath);
		if (owns && Object.is(current, materialized)) continue;
		if (next === state) next = state.slice();
		next[index] = materialized;
	}
	return next;
}

/** Internal path-copying step; callers must own the detached draft and collect failures privately. */
export function applyOwnedPatch(
	state: JsonObject, patch: JsonObject, deletions?: PatchDeletions, path = "", unavailablePath?: string,
): JsonObject {
	let next = state;
	for (const [key, value] of Object.entries(patch)) {
		const owns = Object.hasOwn(next, key);
		const target = deletions ? `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}` : "";
		if (value === null) {
			if (!owns) {
				deletions?.missing.push({ path: target, unavailablePath: unavailablePath ?? target });
				continue;
			}
			if (next === state) next = { ...state };
			delete next[key];
			deletions?.removed?.push(target);
			continue;
		}
		const current = next[key];
		const materialized = applyOwnedValue(current, value, owns, deletions, target, unavailablePath ?? (!owns ? target : undefined));
		// Deletion-only patches must not fabricate absent ancestor objects; explicit {} still writes.
		if (!owns && current === undefined && isObject(value) && Object.keys(value).length > 0
			&& isObject(materialized) && Object.keys(materialized).length === 0) continue;
		if (owns && Object.is(current, materialized)) continue;
		if (next === state) next = { ...state };
		Object.defineProperty(next, key, { value: materialized, enumerable: true, configurable: true, writable: true });
	}
	return next;
}

/** Remove empty object fields without removing array slots or mutating the input. */
export function pruneEmptyObjects(value: JsonObject): JsonObject;
export function pruneEmptyObjects(value: JsonValue): JsonValue;
export function pruneEmptyObjects(value: JsonValue): JsonValue {
	if (Array.isArray(value)) {
		let next = value;
		for (let index = 0; index < value.length; index++) {
			const pruned = pruneEmptyObjects(value[index]!);
			if (pruned === value[index]) continue;
			if (next === value) next = value.slice();
			next[index] = pruned;
		}
		return next;
	}
	if (!isObject(value)) return value;
	let next = value as JsonObject;
	for (const [key, child] of Object.entries(value)) {
		const pruned = pruneEmptyObjects(child);
		const empty = isObject(pruned) && Object.keys(pruned).length === 0;
		if (!empty && pruned === child) continue;
		if (next === value) next = { ...value };
		if (empty) delete next[key];
		else Object.defineProperty(next, key, { value: pruned, enumerable: true, configurable: true, writable: true });
	}
	return next;
}

/** Detach at the mutable public boundary; share untouched paths only inside the owned draft. */
export function applyPatch(state: JsonObject, patch: JsonObject, missingDeletions?: MissingDeletion[]): JsonObject {
	const collected = missingDeletions ? [] as MissingDeletion[] : undefined;
	const next = applyOwnedPatch(structuredClone(state), patch, collected && { missing: collected });
	if (collected) missingDeletions!.push(...collected);
	return next;
}

export function isObject(value: JsonValue | unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validatePatch(value: unknown): asserts value is JsonObject {
	if (!isObject(value)) throw new InvalidStateFlowData("State patch must be a JSON object");
	if (!isJsonValue(value)) throw new InvalidStateFlowData("State patch must contain finite, acyclic JSON data");
}

export function canonicalJson(value: JsonValue | unknown): string {
	if (!isJsonValue(value)) throw new Error("Value must be finite, acyclic JSON data");
	return JSON.stringify(orderValue(value));
}

/** Deterministic-by-construction presentation JSON; preserves intentional object insertion order. */
export function presentationJson(value: JsonValue | unknown): string {
	if (!isJsonValue(value)) throw new Error("Value must be finite, acyclic JSON data");
	return JSON.stringify(value);
}

export function sameJson(left: JsonValue | unknown, right: JsonValue | unknown): boolean {
	if (left === right) {
		if (!isJsonValue(left)) throw new Error("Values must be finite, acyclic JSON data");
		return true;
	}
	if (!isJsonValue(left) || !isJsonValue(right)) throw new Error("Values must be finite, acyclic JSON data");
	return equalJsonValues(left, right);
}

function equalJsonValues(left: JsonValue, right: JsonValue): boolean {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right)) {
		return Array.isArray(left) && Array.isArray(right) && left.length === right.length
			&& left.every((value, index) => equalJsonValues(value, right[index]!));
	}
	if (isObject(left) || isObject(right)) {
		if (!isObject(left) || !isObject(right)) return false;
		const keys = Object.keys(left);
		return keys.length === Object.keys(right).length
			&& keys.every((key) => Object.hasOwn(right, key) && equalJsonValues(left[key]!, right[key]!));
	}
	return false;
}

export function hashJson(value: JsonValue | unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function orderValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => orderValue(item));
	if (!isObject(value)) return value;
	return Object.fromEntries(
		Object.keys(value).sort().map((key) => [key, orderValue(value[key])]),
	);
}

export function containsNull(value: unknown): boolean {
	if (value === null) return true;
	if (Array.isArray(value)) return value.some((item) => containsNull(item));
	if (!isObject(value)) return false;
	return Object.values(value).some((item) => containsNull(item));
}

function checkJsonValue(value: unknown, requireDense: boolean, ancestors = new WeakSet<object>()): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object") return false;
	if (ancestors.has(value)) return false;
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			if (!requireDense) return value.every((item) => checkJsonValue(item, false, ancestors));
			for (let index = 0; index < value.length; index++) {
				if (!Object.hasOwn(value, index) || !checkJsonValue(value[index], true, ancestors)) return false;
			}
			return true;
		}
		if (!isObject(value)) return false;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return false;
		if (Reflect.ownKeys(value).some((key) => typeof key === "symbol")) return false;
		return Object.values(value).every((item) => checkJsonValue(item, requireDense, ancestors));
	} catch {
		return false;
	} finally {
		ancestors.delete(value);
	}
}

export function isJsonValue(value: unknown, ancestors = new WeakSet<object>()): value is JsonValue {
	return checkJsonValue(value, false, ancestors);
}

/** Acyclic finite JSON that also rejects sparse-array holes (which Array.prototype.every skips). */
export function isDenseJsonValue(value: unknown): value is JsonValue {
	return checkJsonValue(value, true);
}
