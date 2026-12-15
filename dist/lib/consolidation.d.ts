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
    cursor?: string;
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
    /** Idempotently release operation-local catalog handles and continuation state. */
    dispose(): void;
    private encodeSource;
    private decodeSource;
    read(input: unknown, check: () => void, signal: AbortSignal): Promise<object>;
    /** Called within ordinary publication exclusion; no separate write capability. */
    assertDestination(patches: AtomicScopePatches, state: SemanticState | undefined): void;
    accepted(): void;
}
export interface ConsolidationReceipt {
    revalidate(): void;
}
/** One-use native admission lifecycle for consolidation: arm -> preflight -> deliver -> end. */
export declare class ConsolidationAdmission {
    #private;
    get hasActive(): boolean;
    isMarked(text: string): boolean;
    arm(input: {
        request: ConsolidationRequest;
        hasSkill: boolean;
        receipt: ConsolidationReceipt;
        current: () => boolean;
        operation: MemoryConsolidation;
    }): string;
    clearPending(): void;
    /** Cancel pending and active admission state, disposing every operation-owned stream. */
    dispose(): void;
    preflight(prompt: string): {
        admitted: boolean;
        marked: boolean;
        declare: boolean;
    };
    deliver(text: string, signal: AbortSignal): "none" | "admitted" | "rejected";
    current(signal: AbortSignal | undefined): MemoryConsolidation | undefined;
    isActiveFor(signal: AbortSignal | undefined): boolean;
    end(signal: AbortSignal | undefined): boolean;
    syncDeclaration(enabled: boolean, apply: (enabled: boolean) => void): void;
}
export {};
