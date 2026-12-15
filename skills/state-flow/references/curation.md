# Requested curation

There are two ways to start the same bounded review:

- **User request.** Review the requested owner or paths. “Review all Global memory” means one owner across its available planes, not Effective, project memory, or private Sessions.
- **Agent recommendation.** If ordinary work reveals a concrete conflict, stale rule, or repeated failure, tell the user what you observed, which decision it affects, and the narrowest owner or paths worth reviewing. Do not start a dedicated scan or patch merely to investigate or justify the recommendation. Begin the proposed review only after explicit user confirmation. A proven correction already authorized by the current task can stay a targeted update; it does not authorize a wider review. A phase boundary alone does not trigger an audit.

Require both memory tools; `Memory` suffices. If a requested owner or required tool is unavailable, report the blocker without changing policy, bypassing storage or broadening scope.

1. **Bound the review.** Start with visible state and exact owner paths. For a whole owner, map its available structure first, then read the values needed for a decision. Disclose unavailable or skipped parts; do not rerun the project.
2. **Reconcile evidence.** Separate requirements, decisions, observations, conclusions and hypotheses. Never give an assistant conclusion user authority. Silence is not acceptance and repetition is not verification. Preserve constraints, corrections, prerequisites, bounded negative results and decision-relevant uncertainty. Retained observations are not live facts. Follow [Read](../SKILL.md#read) for targeted references and history, and [Write](../SKILL.md#write) for ownership and intent supersession.
3. **Retain what earns its scope.** Use the checks below. Keep results, retrieval pointers, open questions, pending interaction, commitments and next checks without handing off an unapproved method. Keep `lazy` shallow and priority-ordered. Remove proven duplicates, obsolete progress, unsupported claims and secrets when authorized; do not infer historical erasure.
4. **Apply and verify.** Use [Write](../SKILL.md#write) for material changes and [transfer rules](../SKILL.md#transfer-memory) when ownership changes. Reread affected owner paths and check effective inheritance. Report unresolved checks and partial transfers without dumping memory. Stop after this review, including when no change is justified.

| Plane | Review question |
| --- | --- |
| `strategy` | What decision changes? Preserve distinct guarantees; see [decision checks](#strategic-memory-curation). |
| `tactics` | Still applicable, and what repeat check does it save? Keep uncertainty and prerequisites. |
| `intents` | Still an open commitment of this owner? Check what closing it cascades before patching. |
| `lazy` | When does this detail earn a read? Keep useful paths; no incoming ref is not disuse. |
| `artifacts` | Does the exact source still belong here? Unavailable is not removed; respect provenance. |

`response` is read-only. Do not interpret or prune opaque external planes through this general procedure.

## Strategic memory curation

The goal is clear ownership and consistent decisions, not fewer entries. Apply these checks within the requested review, not as a second pass or a separate operation.

1. **Inventory before editing.** Capture the current values at the exact in-scope owner paths. Count the entries reviewed; for each, record the decision it changes, where that decision is repeated, and the past failure it protects against. Distinguish observed evidence, inference and unknowns.
2. **Find the lesson before cutting.** If current evidence does not establish what a deletion or merge must preserve, use a targeted retained-history read or, when authorized and available, relevant commits, changelog entries or adjacent docs. Do not search history when the current decision and its protected cases suffice. First appearance proves neither the incident nor the rule's current value. Defer a cut when you cannot show what must survive.
3. **Give each decision one authoritative home.** Compare what rules make the agent do in the same case, not how alike they sound. Preserve distinct guarantees, replace a proven duplicate with an exact pointer where needed, and resolve contradictions against current authority and evidence rather than stacking rules. Keep chronology in the existing changelog or history, not in the live rule. Add a new curation-derived rule only to prevent a named failure.
4. **Check affected references before moving or deleting.** Inspect known or reported sources relevant to the specific change. Update proven affected references in the same authorized patch for an intra-store change, preserving intent ownership and using the [transfer rules](../SKILL.md#transfer-memory) where applicable. If a necessary reference cannot be reconciled, defer the change. Do not audit all references, hydrate unrelated data or restore a deleted target from a hint.
5. **Replay the protected cases.** Before patching, record the expected decision for each changed rule and walk it through the proposal. After acceptance, reread the changed owner paths, resolve any affected pointers needed for the cases and check effective inheritance. If a case regresses, undo only your affected edit through `state_flow_patch` when you can establish that doing so will not overwrite intervening work. If an overlapping update or unresolved race makes that uncertain, reconcile or report the conflict; do not restore the old snapshot. Describe a walkthrough as such; it does not prove live agent behavior.
6. **Report and stop.** Name the scope, evidence, retained changes, replay results and unresolved gaps. Do not patch when no change is justified.

For example, if two Global rules encountered during a release disagree on who pushes, follow the current user's authorization for that release and propose a review of those paths, not all of Global. After approval, if the blocker rule merely repeats the Git delivery decision, keep that decision in the Git delivery rule and link to it. Replay both cases: blocked publication still leaves independently finishable work with the agent; a local commit still leaves the push with the operator unless explicitly authorized.
