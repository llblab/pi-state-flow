import type { AtomicScopePatches, SemanticState } from "./state.ts";
export type ConsolidationRequest = {
    destination: "cwd";
} | {
    destination: "global";
    projects: readonly string[];
};
type BranchRead = {
    path: string;
    projection?: "keys" | "value";
    offset?: number;
};
export type ConsolidationRead = {
    action: "sources";
} | ({
    action: "destination";
} & Partial<BranchRead>) | ({
    action: "source";
    source: string;
} & BranchRead);
export declare function parseConsolidationCommand(args: string): ConsolidationRequest;
/** Admit only explicit whole user requests; prose, quotes and model claims do not grant a collection. */
export declare function parseConsolidationInput(input: string): ConsolidationRequest | undefined;
export declare function consolidationPrompt(request: ConsolidationRequest): string;
export declare class MemoryConsolidation {
    #private;
    readonly request: ConsolidationRequest;
    readonly cwd: string;
    readonly sessionDir: string;
    readonly currentSession: string;
    readonly root: string;
    constructor(request: ConsolidationRequest, cwd: string, sessionDir: string, currentSession: string, root: string);
    private catalog;
    read(input: unknown, check: () => void, signal: AbortSignal): Promise<object>;
    /** Called within ordinary publication exclusion; no separate write capability. */
    assertDestination(patches: AtomicScopePatches, state: SemanticState | undefined): void;
    accepted(): void;
}
export {};
