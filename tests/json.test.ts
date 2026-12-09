import assert from "node:assert/strict";
import test from "node:test";
import { applyPatch, canonicalJson, validatePatch } from "../index.ts";
import { hasOverlayPath, isDenseJsonValue, isJsonValue, isObject, presentationJson, pruneEmptyObjects, sameJson, type JsonObject, type JsonValue, type MissingDeletion } from "../lib/json.ts";

test("empty-object pruning is recursive, immutable and idempotent without deleting array slots", () => {
	const state = JSON.parse('{"empty":{},"chain":{"leaf":{}},"kept":{"empty":{},"value":0},"items":[{},{"empty":{}},[{"empty":{}}]],"array":[],"flag":false,"text":"","__proto__":{"empty":{}}}');
	const before = structuredClone(state);
	const next = pruneEmptyObjects(state);
	assert.deepEqual(next, { kept: { value: 0 }, items: [{}, {}, [{}]], array: [], flag: false, text: "" });
	assert.deepEqual(state, before);
	assert.equal(pruneEmptyObjects(next), next);
	assert.deepEqual(pruneEmptyObjects({}), {});
	assert.equal(Object.getPrototypeOf(next), Object.prototype);
	const prototype = pruneEmptyObjects(JSON.parse('{"__proto__":{"empty":{},"kept":true}}'));
	assert.equal(Object.hasOwn(prototype, "__proto__"), true);
	assert.deepEqual(prototype.__proto__, { kept: true });
	assert.equal(Object.getPrototypeOf(prototype), Object.prototype);
});

test("presentation JSON preserves intentional insertion order without relaxing JSON validation", () => {
	assert.equal(presentationJson({ intents: {}, strategy: {}, tactics: {} }), '{"intents":{},"strategy":{},"tactics":{}}');
	assert.throws(() => presentationJson({ invalid: undefined }), /finite, acyclic JSON/);
});

test("isDenseJsonValue rejects sparse arrays, non-finite numbers, symbols and cycles while preserving valid JSON", () => {
	const sparse = new Array<number>(2);
	sparse[1] = 1;
	assert.equal(isJsonValue(sparse), true, "existing isJsonValue semantics stay unchanged");
	assert.equal(isDenseJsonValue(sparse), false);
	assert.equal(isDenseJsonValue({ nested: [0, sparse] }), false);
	assert.equal(isDenseJsonValue(Number.NaN), false);
	assert.equal(isDenseJsonValue({ [Symbol("hidden")]: 1 }), false);
	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	assert.equal(isDenseJsonValue(cyclic), false);
	assert.equal(isDenseJsonValue({ ok: [null, true, 0, "text", { nested: [] }] }), true);
});

test("recursively merges patches and applies null deletion", () => {
	const state = { inventory: { a: "item", b: "other" }, attempts: ["x"] };
	const next = applyPatch(state, { inventory: { a: null, c: "new" } });
	assert.deepEqual(next, { inventory: { b: "other", c: "new" }, attempts: ["x"] });
	assert.deepEqual(state, { inventory: { a: "item", b: "other" }, attempts: ["x"] });
});

test("deletion-only patches do not create missing ancestors or remove existing parents", () => {
	const deletions: Parameters<typeof applyPatch>[1][] = [{ child: null }, { child: { leaf: null }, other: null }];
	for (const deletion of deletions) {
		assert.deepEqual(applyPatch({}, { missing: deletion }), {});
		assert.deepEqual(applyPatch({ missing: {} }, { missing: deletion }), { missing: {} });
		assert.deepEqual(applyPatch({ missing: { keep: true } }, { missing: deletion }), { missing: { keep: true } });
	}
	assert.deepEqual(applyPatch({ parent: { child: 1 } }, { parent: { child: null } }), { parent: {} });
});

test("missing-deletion diagnostics identify exact targets and the first unavailable component", () => {
	const state = { present: { remove: true }, scalar: 1, items: [{ keep: true }] };
	const patch = {
		present: { remove: null, absent: null },
		missing: { child: { leaf: null }, keep: true },
		scalar: { child: null },
		items: { "[0]": { absent: null } },
		"a/b~c": { leaf: null },
	};
	const missing: MissingDeletion[] = [];
	assert.deepEqual(applyPatch(state, patch, missing), applyPatch(state, patch));
	assert.deepEqual(missing, [
		{ path: "/present/absent", unavailablePath: "/present/absent" },
		{ path: "/missing/child/leaf", unavailablePath: "/missing" },
		{ path: "/scalar/child", unavailablePath: "/scalar" },
		{ path: "/items/0/absent", unavailablePath: "/items/0/absent" },
		{ path: "/a~1b~0c/leaf", unavailablePath: "/a~1b~0c" },
	]);
	assert.deepEqual(state, { present: { remove: true }, scalar: 1, items: [{ keep: true }] });
	assert.throws(() => applyPatch(state, { absent: null, items: { "[1]": true } }, missing), /out of bounds/);
	assert.equal(missing.length, 5, "rejected patches must not leak partial diagnostics");
});

test("new object patches process deletion markers while preserving writes and explicit empty objects", () => {
	const patch = { missing: { deleted: null, nested: { deleted: null, keep: false }, empty: {}, items: [] } };
	const expected = { missing: { nested: { keep: false }, empty: {}, items: [] } };
	assert.deepEqual(applyPatch({}, patch), expected);
	assert.deepEqual(applyPatch({ missing: "replaced" }, patch), expected);
	assert.deepEqual(applyPatch({}, { missing: {} }), { missing: {} });
	assert.equal(patch.missing.deleted, null, "caller deletion markers remain intact");
});

test("public patch results stay detached from basis and caller patch containers", () => {
	const state = { keep: { nested: { value: 0 } }, items: [{ note: "kept" }, { note: "old" }] };
	const patch = { items: { "[1]": { note: "changed" } }, added: { notes: [{ text: "caller" }] } };
	const next = applyPatch(state, patch) as typeof state & { added: { notes: Array<{ text: string }> } };
	next.keep.nested.value = 9;
	next.items[0]!.note = "draft";
	patch.added.notes[0]!.text = "changed outside";
	assert.equal(state.keep.nested.value, 0);
	assert.equal(state.items[0]!.note, "kept");
	assert.equal(next.added.notes[0]!.text, "caller");
	next.added.notes[0]!.text = "changed inside";
	assert.equal(patch.added.notes[0]!.text, "changed outside");
	const prototypeData = applyPatch({}, JSON.parse('{"__proto__":{}}'));
	assert.notEqual(prototypeData.__proto__, Object.prototype, "ordinary prototype-named data cannot borrow the global prototype");
	(prototypeData.__proto__ as { isolated?: boolean }).isolated = true;
	assert.equal(({} as { isolated?: boolean }).isolated, undefined);
	assert.equal(Object.getPrototypeOf(prototypeData), Object.prototype);
});

test("preserves prototype-named merge semantics and signed zero during path copying", () => {
	const next = applyPatch({ value: 0 }, JSON.parse('{"__proto__":{"absent":null},"value":-0}'));
	assert.equal(Object.hasOwn(next, "__proto__"), true);
	assert.deepEqual(next.__proto__, {});
	assert.notEqual(next.__proto__, Object.prototype);
	assert.equal(Object.is(next.value, -0), true);
	const array = applyPatch({ values: [0] }, { values: { "[0]": -0 } });
	assert.equal(Object.is((array.values as number[])[0], -0), true);
});

test("copies cold data once at the public boundary while patching owned paths", () => {
	const state = { cold: { payload: "COLD-COW-MARKER" }, hot: { items: [{ value: 0 }, { value: 1 }] } };
	const clone = globalThis.structuredClone;
	let coldCopies = 0;
	globalThis.structuredClone = ((value: unknown, options?: any) => {
		if (JSON.stringify(value)?.includes("COLD-COW-MARKER")) coldCopies++;
		return clone(value, options);
	}) as typeof structuredClone;
	let next: ReturnType<typeof applyPatch>;
	try { next = applyPatch(state, { cold: {}, hot: { items: { "[1]": { value: 2 } } } }); }
	finally { globalThis.structuredClone = clone; }
	assert.equal(coldCopies, 1, "internal path updates must not repeatedly deep-copy the detached cold subtree");
	assert.deepEqual(next, { cold: { payload: "COLD-COW-MARKER" }, hot: { items: [{ value: 0 }, { value: 2 }] } });
	assert.notEqual(next.cold, state.cold);
});

test("patches existing array indices recursively without adding an edit language", () => {
	const state = {
		memory: ["first", "second", { note: "old", keep: true }, ["nested", { value: "old" }]],
	};
	const next = applyPatch(state, {
		memory: {
			"[1]": "corrected",
			"[2]": { note: "new" },
			"[3]": { "[1]": { value: "new", added: true } },
		},
	});
	assert.deepEqual(next, {
		memory: ["first", "corrected", { note: "new", keep: true }, ["nested", { value: "new", added: true }]],
	});
	assert.deepEqual(state.memory[3], ["nested", { value: "old" }]);
});

test("path-local presence agrees with the full overlay across object, array, and replacement boundaries", () => {
	const roots: JsonObject[] = [{}, { field: false }, { field: {} }, { field: { child: 1 } }, { field: { child: { leaf: true } } },
		{ field: [{ child: true }, { child: false }] }, { field: { "[0]": { other: true } } }, { field: { "[0]": { child: {} }, child: {} } }];
	const paths = [["field"], ["field", "child"], ["field", "child", "leaf"], ["field", "[0]", "child"], ["field", 0],
		["field", 0, "child"], ["field", 0, "other"], ["field", 1, "child"], ["field", 2, "child"]] as const;
	for (const lower of roots) for (const middle of roots) for (const higher of roots) {
		const layers = [lower, middle, higher].map(value => ({ value }));
		const effective = applyPatch(applyPatch(lower, middle), higher);
		for (const path of paths) {
			let cursor: JsonValue | undefined = effective;
			for (const key of path) cursor = typeof key === "number" ? (Array.isArray(cursor) ? cursor[key] : undefined)
				: isObject(cursor) && Object.hasOwn(cursor, key) ? cursor[key] : undefined;
			assert.equal(hasOverlayPath(layers, path), cursor !== undefined, JSON.stringify({ layers, path }));
		}
	}
	assert.equal(hasOverlayPath([{ value: { field: [{ child: true }] } }, { value: { field: { "[0]": {} } }, restored: false }], ["field", "child"]), true,
		"restoring an authored object key makes an otherwise indexed upper object a replacement");
	assert.equal(hasOverlayPath([{ value: { field: [{}] }, restored: false }, { value: { field: { "[0]": { sibling: true } } } }], ["field", 0, "child"]), true,
		"indexed overlay retains a restored field at the same slot");
});

test("rejects invalid indexed changes atomically while preserving whole-value replacement", () => {
	const state = { memory: ["first", "second"], nested: { values: [1] } };
	const invalidPatches: Parameters<typeof applyPatch>[1][] = [
		{ memory: { "[2]": "missing" } },
		{ memory: { "[9007199254740992]": "unsafe" } },
		{ memory: { "[0]": null } },
		{ nested: { values: { "[1]": 2 } } },
	];
	for (const patch of invalidPatches) assert.throws(() => applyPatch(state, patch), /array index/);
	assert.deepEqual(state, { memory: ["first", "second"], nested: { values: [1] } });
	assert.deepEqual(applyPatch(state, { memory: { replacement: true } }), {
		memory: { replacement: true }, nested: { values: [1] },
	});
	assert.deepEqual(applyPatch({ record: { "[0]": "ordinary" } }, { record: { "[0]": "updated" } }), {
		record: { "[0]": "updated" },
	});
});

test("rejects non-object and lossy patches without imposing a size limit", () => {
	assert.throws(() => validatePatch([]), /JSON object/);
	assert.throws(() => validatePatch({ value: Number.POSITIVE_INFINITY }), /finite, acyclic JSON data/);
	const cyclic: any = {};
	cyclic.self = cyclic;
	assert.throws(() => validatePatch(cyclic), /finite, acyclic JSON data/);
	assert.doesNotThrow(() => validatePatch({ value: "x".repeat(1_000_000) }));
});

test("materializes __proto__ as ordinary JSON data without changing object prototypes", () => {
	const patch = JSON.parse('{"__proto__":{"compiled_skills":{"example":"safe"}}}');
	const next = applyPatch({}, patch);
	assert.equal(Object.getPrototypeOf(next), Object.prototype);
	assert.equal(Object.hasOwn(next, "__proto__"), true);
	assert.deepEqual(next.__proto__, { compiled_skills: { example: "safe" } });
	assert.equal(({} as { compiled_skills?: unknown }).compiled_skills, undefined);
});

test("canonical JSON rejects values that JSON.stringify would lose or rewrite", () => {
	assert.throws(() => canonicalJson(undefined), /finite, acyclic JSON data/);
	assert.throws(() => canonicalJson(Number.NaN), /finite, acyclic JSON data/);
	const cyclic: any = {};
	cyclic.self = cyclic;
	assert.throws(() => canonicalJson(cyclic), /finite, acyclic JSON data/);
});

test("orders state keys deterministically and compares semantic JSON without hashing", () => {
	assert.equal(
		canonicalJson({ z: 1, hot: "h", stable: "s", a: 2 }),
		'{"a":2,"hot":"h","stable":"s","z":1}',
	);
	assert.equal(sameJson({ z: 1, nested: { b: 2, a: 1 } }, { nested: { a: 1, b: 2 }, z: 1 }), true);
	assert.equal(sameJson({ nested: [1, 2] }, { nested: [2, 1] }), false);
	assert.equal(sameJson({ value: 0 }, { value: -0 }), true);
	assert.throws(() => sameJson({ value: Number.NaN }, { value: Number.NaN }), /finite, acyclic/);
	const cyclic: any = {};
	cyclic.self = cyclic;
	assert.throws(() => sameJson(cyclic, cyclic), /finite, acyclic/);
});
