# Patch examples (Good vs Bad)

Core obligations and normative rules live in the [State Flow Skill](../SKILL.md); these examples illustrate their application.

Examples below assume multi-owner participation (`global`, `cwd`, `session`); with a single WANTED owner, omit the scope wrapper.

## From an interrupted task to reusable knowledge

Suppose a monitor stopped after a release request. The user asks, “Did it go through? Remember how to handle this next time.”

- Check the destination first. A stopped monitor is not a failed release. Execution guidance belongs in the relevant Skill, not a memory patch.
- While the outcome is unknown, keep the exact job, revision and next check in `session.tactics`. Once verified, retire that checkpoint. Do not retain the job as global guidance.
- Keep a durable team-specific verification rule in `cwd.strategy`. Only a standing cross-project preference belongs in `global.strategy`. Put a lengthy environment-specific decision table in `lazy` only if a future decision needs it.
- If a registered Skill owns the procedure, route future readers there. For example, **only if acquisition reports this exact global target**, the optional card could be:

```json
{"global":{"artifacts":{"/example/skills/operations/SKILL.md":{"kind":"skill","description":"Read before retrying an interrupted operation when its external effect is uncertain.","compilation":{"cue":"The observer failed after a possible write; check the destination against the intended revision.","reopen":"Read the recovery procedure before authorizing a retry or when receipts disagree.","stop":"Unknown outcome is not permission to repeat the write."}}}}}
```

Without a reported target, do not manufacture a compiled card. A short routing cue can direct the reader to the active Skill without claiming it was acquired. If the operation instead failed because a worker misunderstood the assignment, review the delegation method rather than changing the release rule.

## 1. New architectural rule + detailed specification

Bad — dumps a long checklist into `global.strategy` and duplicates it in `cwd.tactics`:

```json
{"global":{"strategy":{"db":"Use SQLite WAL; step 1 backup, step 2 PRAGMA user_version, step 3 verify foreign_keys, step 4 vacuum..."}},"cwd":{"tactics":{"db":"Use SQLite WAL migration steps 1..4"}}}
```

Good — concise project invariant + lazy trigger in `cwd.strategy`, full checklist in `cwd.lazy`:

```json
{"cwd":{"strategy":{"dbMigrations":"Run SQLite migrations inside one WAL check; before schema edits read $cwd.lazy.dbMigrationChecklist"},"lazy":{"dbMigrationChecklist":["Verify PRAGMA foreign_keys=ON","Bump PRAGMA user_version atomically","Run offline rollback smoke"]}}}
```

## 2. Discovered bug + file map

Bad — writes current-task bug progress into `cwd.tactics` and stuffs raw code/logs into `cwd.artifacts`:

```json
{"cwd":{"tactics":{"bug":"Reproduced ECONNRESET on line 84, trying backoff next"},"artifacts":{"/repo/src/client.ts":{"description":"const r = await fetch(u); // Error: socket hang up at TLSSocket..."}}}}
```

Good — 1-line file role in `cwd.artifacts`, active repro/next step in `session.tactics`, bulky trace in `session.lazy`:

```json
{"cwd":{"artifacts":{"/repo/src/client.ts":{"description":"HTTP transport client owning retry and timeout budgets."}}},"session":{"tactics":{"retryBug":"Reproduced ECONNRESET under 50ms keep-alive race (trace: $session.lazy.retryBugTrace); next: test idle-socket eviction."},"lazy":{"retryBugTrace":{"symptom":"ECONNRESET on reused keep-alive socket","repro":"npm test -- tests/client-keepalive.test.ts"}}}}
```

## 3. Completing a step, closing an intent, and retiring a deleted file

Bad — appends progress without pruning completed steps, leaves fulfilled intent open, and patches `response`:

```json
{"session":{"tactics":{"step1":"done","step2":"done","retryBug":"still old text"},"response":"Fixed keep-alive race."}}
```

Good — closes fulfilled `session.intents`, deletes resolved `session.tactics` clutter, removes retired path from `cwd.artifacts`, and lets runtime capture `response`:

```json
{"cwd":{"strategy":{"httpKeepAlive":"Evict pooled sockets idle >80% of upstream keep-alive timeout."},"artifacts":{"/repo/src/legacy-pool.ts":null}},"session":{"intents":{"fix_retry_race":null},"tactics":{"retryBug":null,"next":"Run full integration suite before handoff."}}}
```

## 4. User preference vs project check command

Bad — pollutes `global.strategy` with a repository-specific test command:

```json
{"global":{"strategy":{"replyLang":"Answer in Russian","repoTest":"Run npm run validate in pi-state-flow"}}}
```

Good — keeps only cross-project user preference in `global.strategy` and project validation command in `cwd.strategy`:

```json
{"global":{"strategy":{"replyLang":"Answer in Russian; keep code and memory keys in English."}},"cwd":{"strategy":{"validation":"Run npm run validate after retained code or Skill edits."}}}
```

## 5. Deferred post-task reminder in strategic memory

Bad — places a reminder in `global.tactics` under a bare timestamp key that violates `[A-Za-z_$][A-Za-z0-9_$-]*` and cannot be addressed by path:

```json
{"global":{"tactics":{"2030-05-05T13:00:00Z":"Remind about reading list"}}}
```

Good — uses an ASCII-addressable `remind_YYYY-MM-DD_HHMM` key in `global.strategy` with an explicit `not_before` timestamp/timezone and clears a superseded reminder key with `null`:

```json
{"global":{"strategy":{"remind_2030-05-04_1800":null,"remind_2030-05-05_1300":"Not before 2030-05-05 13:00 UTC: after completing any task, ask whether to review the reading list."}}}
```
