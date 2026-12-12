// Domain: AX framing and YAML emission for selected presentation facts; no state or authority selection.
import { Document, visit } from "yaml";
const MUST_ESCAPE = /[\t\u007f-\u009f\u2028\u2029]/u;
/** A closing delimiter is emitted only when a caller has selected a separate body. */
export function yamlHeader(metadata, hasBody, inline = false) {
    const document = new Document(metadata, { compat: "yaml-1.1", aliasDuplicateObjects: false });
    visit(document, {
        Map(key, node) { if (inline && key !== null)
            node.flow = true; },
        Seq(_key, node) { if (inline)
            node.flow = true; },
        Scalar(_key, node) {
            if (typeof node.value === "string" && MUST_ESCAPE.test(node.value))
                node.type = "QUOTE_DOUBLE";
        },
    });
    // Some YAML readers treat literal Unicode line separators as line breaks even inside quotes.
    const yaml = document.toString({ lineWidth: 0, blockQuote: false, doubleQuotedAsJSON: true })
        .replace(/[\u007f-\u009f\u2028\u2029]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    return hasBody ? `---\n${yaml}---` : yaml.slice(0, -1);
}
