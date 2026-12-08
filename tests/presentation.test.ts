import assert from "node:assert/strict";
import test from "node:test";
import { isMap, parseDocument } from "yaml";
import { yamlHeader } from "../lib/presentation.ts";
import { readPresentation } from "./presentation-fixture.ts";

test("AX YAML preserves typed facts with Core, legacy and timestamp-enabled resolvers", () => {
	const metadata = {
		mode: "active", revision: 15, private: false, absent: null, empty: {}, excluded: [],
		"yes": "no", "012345": "1:30", "2026-11-20": "~", "<<": "?", "null": "false",
		"a:b": "user data", owners: [{ scope: "cwd", explanation: "A\r\nB\u0000\u001b\n\n" }],
		"key\twith\u0085\u2028\u2029": "/store/word\tmore\u0085NEL\u2028LS\u2029PS\u009bCSI",
	};
	const header = yamlHeader(metadata, false);
	assert.match(header, /^mode: active\nrevision: 15\nprivate: false\nabsent: null\n/);
	assert.doesNotMatch(header, /[\u0000\u001b\t\u007f-\u009f\u2028\u2029]|^---$/m);
	for (const options of [{ version: "1.1" as const }, { version: "1.2" as const }, { version: "1.2" as const, customTags: ["timestamp" as const] }]) {
		const parsed = parseDocument(header, options);
		assert.deepEqual(parsed.errors, []);
		assert.ok(isMap(parsed.contents));
		const map = parsed.toJS({ mapAsMap: true });
		assert.deepEqual([...map.keys()], Object.keys(metadata), "every key must parse as its original string before object coercion");
		assert.deepEqual(parsed.toJS(), metadata);
	}
});

test("AX frontmatter uses exact delimiters without absorbing or rewriting the selected JSON body", () => {
	const meta = { context: "State Flow runtime context", projection: "on" };
	const body = JSON.stringify({ state: { lazy: { draft: "\n---\nnext: fake\n[Read from line 2]\n" } } }) + "\n\n";
	const doc = `${yamlHeader(meta, true)}\n${body}`;
	assert.match(doc, /^---\ncontext: State Flow runtime context\nprojection: "on"\n---\n\{/);
	assert.deepEqual(readPresentation(doc), { metadata: meta, body });
	assert.deepEqual(readPresentation(yamlHeader(meta, false)), { metadata: meta, body: undefined });
});
