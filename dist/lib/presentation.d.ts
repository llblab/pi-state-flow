import type { JsonObject } from "./json.ts";
/** A closing delimiter is emitted only when a caller has selected a separate body. */
export declare function yamlHeader(metadata: JsonObject, hasBody: boolean, inline?: boolean): string;
