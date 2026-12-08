import assert from "node:assert/strict";
import { parse } from "yaml";

/** Test consumer independent of the emitter. Read only the header, never parse body bytes as YAML. */
export function readPresentation(text: string) {
	if (!text.startsWith("---\n")) return { metadata: parse(text), body: undefined };
	const end = text.indexOf("\n---\n", 4);
	assert.ok(end > 3, "expected a closing frontmatter delimiter and a body");
	return { metadata: parse(text.slice(4, end)), body: text.slice(end + 5) };
}

export function contextPayload(text: string): any {
	const doc = readPresentation(text);
	assert.ok(typeof doc.body === "string" && typeof doc.metadata.context === "string", "expected State Flow context data");
	return JSON.parse(doc.body);
}

export function isContext(text: unknown, kind: string): text is string {
	return typeof text === "string" && text.startsWith(`---\ncontext: State Flow ${kind}\n`);
}
