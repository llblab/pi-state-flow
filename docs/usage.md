# Usage and recovery

For the concept and installation, start with the [README](../README.md). This guide covers operating State Flow; the [architecture](architecture.md) owns its internal contracts.

## Session behavior

### Off, Memory and Flow

State Flow has three distinct model-facing states. **Flow versus Memory changes the agent's workflow, not the existence of disk memory.**

- **Flow:** Both `state_flow_read` and `state_flow_patch` are available, subject to host restrictions and valid memory authority.
  - Prompts require the agent to consolidate future-relevant results into state before ending an iteration.
  - The final meaningful semantic patch preserves the decisions, outcomes and continuation needed once the completed conversation leaves model projection.
  - The next iteration starts from accepted state and its new input, not from the previous iteration's completed reasoning.
  - The native trace stays inspectable: a clean model context does not mean deleting Pi history.
- **Memory:** Both memory tools are available, existing state except the `response` plane is projected into context, and the agent may read or patch memory as useful.
  - The last Flow answer is not repeated in automatic memory context, Stop handoffs or state updates. Its stored value and explicit `state_flow_read` access remain intact; native/user/tool history is not redacted.
  - Ordinary conversation continuity remains: there is no Flow-style iteration-ending context reset and no mandatory consolidation pressure.
  - Accepted patches still reach the same canonical store, with the same validation and ownership guarantees.
- **Off:** Neither memory tool is exposed to the model, and State Flow injects no protocol, bootstrap/state context or frozen Memory handoff. Stored memory and the native conversation trace are not deleted.

One session-owned `mode` selects these behaviors; there are no separate tool or projection switches. Host restrictions and genuinely unavailable or corrupt memory are fenced independently of the mode.

**Choosing `Memory` versus `Flow`:**

- **Prefer `Memory`** for exploration, code reading, Q&A, and targeted memory lookups or edits: the head stays frozen across user turns and patches (preserving the within-session prompt-prefix cache), `state_flow_patch` imposes no sibling-tool barrier, and conversation continuity remains intact.
- **Prefer `Flow`** for long, noisy debugging, test-fix, and multi-step implementation loops: accepted state carries continuity across runs while completed-run transcript noise drops out of model projection between runs, and completed-history compaction can shorten the native prefix at ≥24,000 tokens.

**Completion is semantic, not ceremonial.** In Flow mode, necessary final state changes must be accepted before relying on state-only continuation. That does not require:

- an empty `state_flow_patch` when memory is already current;
- an extra model turn;
- a special finalization tool.

In Flow mode, `state_flow_patch` is an inference barrier, not automatically the end of an iteration; Memory has no such barrier. The runtime separately completes the run and captures the accepted ordinary answer only in Flow participating Session. With Session excluded, completion is lifecycle-only unless another semantic change is accepted; no answer is backfilled or relocated.

**Two meanings of “bootstrap”:**

- “Bootstrap from state” means building model context from durable memory.
- The implementation's `meta.bootstrap` is narrower: it marks the one transition run that keeps an existing conversation when Flow mode is first enabled, so that conversation can be compiled into state. It is not re-entered on every active iteration.

Native compaction is separate from model-context projection; its safety checks and usage threshold still apply.

Flow, Memory and Off select the session's workflow and model-facing access, not a different storage algorithm. Native Off attachment defers memory acquisition, including creation of a fork's private memory, until Memory or Flow is explicitly selected. Once acquired, a fork owns Session state copied from the parent's current memory and lives independently in its selected mode. See [fork support](#fork-support-and-limits).

### Lifecycle operations

**`/state flow`** activates the current Pi branch over validated current same-session memory, initializing absent storage when safe. No remote is required.

- Starting mid-conversation keeps Pi's active context for one complete bootstrap run, during which the agent must compile future-relevant information into state.
- Repeating Flow with the same captured scopes leaves the in-progress run unchanged; a different explicit selection is an owned reselection, not an already-active no-op.
- On an attached branch, activation waits asynchronously for a coherent canonical cohort; pending repeats share the wait.
- Until acceptance, the existing inactive mode and any write fence stay in effect.
- Cancelling a pending Flow from Off preserves later acquisition choices; ordinary cancellation creates no write fence.
- Memory, Off or a branch selection can withdraw an obsolete activation. An error after acceptance does not undo accepted memory.
- After a classified temporary current-memory acquisition failure on an already Flow attachment, the next owned user prompt may attempt current acceptance once before inference. The fence stays in place until that acceptance succeeds; only the new prompt is prepared. Unknown, unsupported, unsafe, foreign or permission failures require a new explicit operation or independently valid attachment. Off makes no automatic attempt.

Use `/state` alone to see the current mode, participating scopes and new-session default without changing them. Retired `/state-flow`, `/state-flow-default`, `/state-flow-status` and older per-mode commands are rejected locally on interactive and RPC input, not forwarded as chat or executed as aliases. After `off`, `memory` or `flow`, add optional owner names in any order: `/state flow session`, `/state memory cwd global`, `/state off cwd session`. Any nonempty unique subset of `global cwd session` is valid; autocomplete offers only unused matching tokens and replaces the full argument prefix. Omitting owner names preserves the captured choice. Unknown/duplicate names, flags and comma-separated forms fail before policy or mode changes. `/state` never edits global defaults. Off scope changes record native policy only, without reading or initializing canonical memory. Flow explicitly owns acquisition where independently permitted; Memory observation alone cannot acquire missing Session or borrow pending fork permission.

All seven nonempty owner sets are supported: `global`, `cwd`, `session`, `global cwd`, `global session`, `cwd session`, and `global cwd session`. Omission of global `scopes` defaults to all three; changing a current selection never moves or migrates data between owners.

Selection is not materialization:

- **Wanted:** The owner is selected by captured policy; wanted arity chooses flat versus explicit-owner grammar.
- **Available:** A validated read view exists for that owner. Pre-runtime Memory can observe shared owners while wanted Session is verified as deliberately unacquired; this is not a substitute for required private memory.
- **Absent:** A selected shared owner has been observed wholly absent. Deferred, unreadable, and reset-but-not-accepted owners are distinct; they do not count as absent.
- **Excluded:** The owner is outside the wanted policy. Model reads/writes reject it rather than widening selection.

If the selected cohort cannot be admitted, Memory keeps native conversation available and Flow keeps its inference fence. A read directed at one independently provable owner can still succeed under the same wanted grammar. That disposable inspection installs no runtime, establishes no Effective overlay, and clears no fence. A refused mixed-owner read does not become a batch of partial values. Exact current evidence may be readable after an unconfirmed attempt; missing files do not confirm the attempt’s outcome. Detailed terminal status and Telegram distinguish unavailable Effective from available exact inspection actions.

To discover current owner structure, use `projection: "keys"`, for example `{"paths":["global.strategy","cwd.strategy","session.strategy"],"projection":"keys"}` when all three owners participate. A confirmed absent shared owner or absent plane reports `meta.type: "absent"`; an unacquired Memory Session reports `meta.type: "unavailable"`. Both use empty `keys` and keep their positions in the result. With the default `value` projection, a single path returns `value`; multiple paths return ordered `values` with any path error represented as `[null, {"code":"…"}]` in its slot. Both `path` and `paths` accept a string or a nonempty list, but cannot be combined. See the [read contract](architecture.md#model-tools) for the exact boundary. Reads never initialize storage. A legitimate first Session patch on an eligible non-fork branch can acquire private memory through normal atomic acceptance; do not send an empty patch to initialize it.

How each lifecycle event behaves:

- **New session:** Captures global `mode` and `scopes`, defaulting to Off and all three owners.
  - An inactive default is recorded once in an owner-bound native v2 policy record containing `{mode, scopes}`, without creating semantic storage.
  - A Flow default accepts the selected owners; if Session participates it initializes a distinct private layer, never another session's continuation. Shared-only choices create no hidden Session semantics.
- **Resume:** Keeps the selected session's mode; later global default changes do not override it.
  - Memory/Flow attach the current same-session memory and its retained history.
  - Off attaches native policy only, without probing semantic files or emitting recovery warnings.
- **Tree navigation:** Restores the selected branch's mode, but never rewinds memory: State Flow does not depend on the Pi step. Memory/Flow acquire the current JSON state of the selected owners under their existing authority, never an old semantic revision. Off defers acquisition until a mode is explicitly selected.
- **Fork:** The child inherits its parent's captured policy. With Session selected, admitted acquisition copies parent-current private memory into a fresh child owner, independent of the native step. Off or Session-excluded forks defer private copying; later admitted Session acquisition copies the parent's then-current state once.
- **Abort inference:** Stops generation or an outstanding response-publication wait. Already accepted patches stay durable, so work and corrected direction can continue in the same session.
  - Cancellation before response acceptance keeps the previous response and the unfinished run.
  - Cancellation after acceptance never rolls it back.
  - Abort does not require immediate remote replication.
- **Native boundary continuation:** A companion may continue through Pi's `turn_end` or `agent_before_settle` boundary without a new user prompt. State Flow keeps projecting current memory and the accepted response across those requests and later patches. It does not restore the completed specification or request another turn itself.
- **Memory:** `/state memory` enables memory tools immediately and projects an available validated view. A pre-runtime branch may observe selected shared memory without initializing it. With an accepted runtime, [mode-only persistence](architecture.md#passive-persistence) changes no semantic files and refuses peer changes to the accepted basis instead of adopting them.
- **Off:** `/state off` removes memory tools and context, and immediately clears semantic caches.
  - It cancels owned restoration/fork, activation, preparation, response, patch and Memory-persistence waits.
  - It saves only native policy and continuation/fork bookmarks. Existing canonical bytes, including the old stored runtime mode, stay untouched even when malformed or busy.
  - Repeated mode-only Off with the same captured choice is inert; explicit different scopes change native policy only. Already accepted data is preserved, and a later explicit Memory/Flow reacquires memory.
  - Global defaults and other sessions remain unchanged.
- **If Memory reports “memory writes paused”:** Memory still applies and keeps readable memory and native conversation. Reopening or inspecting memory can show validated peer changes without clearing the write fence; Off carries the fence without reading memory. To resume writes, explicitly select Memory again or select Flow: either must [successfully accept current memory](architecture.md#passive-persistence). A retry is not a storage repair.
- **Continue in Memory after Flow:** The same physical session projects a frozen state handoff, any interrupted current request and tool trajectory (including late results), and the conversation after Stop. Which earlier conversation is kept:
  - Outside an unfinished bootstrap, a proven active boundary excludes completed earlier conversation.
  - If native split-turn compaction removed the original request anchor, Stop keeps the available summary and tools instead, without reconstructing discarded raw input.
  - An unfinished bootstrap keeps all available native context, or the earlier passive boundary it received. Repeated Start/Stop cannot move that boundary past uncompiled conversation.
  - An interrupted run keeps its captured anchor even after Pi becomes idle, and falls back to all available context when that anchor is unknown.
  - Only Stop after a completed idle run keeps just the later conversation plus foreign custom context. A native compaction summary created after Stop keeps its complete available tool suffix and later refinements, even when the original user anchor is no longer present. Earlier summaries do not reopen completed history. Other extensions' custom context survives in every case.
  - Mid-tool Start and repeated Start/Stop keep the first user event already observed while disabled, so a later Stop does not mistake that busy run for idle.
  - Reload/resume/tree preserve this projection; new or forked physical sessions do not inherit it.
  - Flow restart uses the retained projection for one bootstrap run. Off keeps this boundary for a later Memory/Flow selection but never projects it.
- **Completed-history compaction:** After an accepted run settles without queued input, State Flow asks Pi for a native compaction boundary, but only when public context usage reaches 24,000 tokens. No extra model summary is requested.
  - Pi keeps the complete latest run in active history, from its original request through steering, tools, foreign context and final answer, and keeps the complete append-only JSONL/tree.
  - State Flow uses the native first-user anchor, independent of image-normalization hints or later steering; images and earlier tool results stay available to the model. Uncertain projection keeps available context without changing that anchor.
  - A missing or ambiguous native anchor skips compaction instead of choosing the last steering message.
  - On resume, native `buildContextEntries()` and TUI rendering omit the older completed prefix.
  - Unknown or smaller usage skips the request, and custom Pi retention settings may still decline it benignly.
  - These prevent State Flow-owned shortening: foreign custom context in the prefix that would be removed, bootstrap/abort/error, Stop and pending input. Pi's context-invisible `codemode-store` metadata does not block shortening: it stays on the full native branch, so `load()` and deletions survive compaction and resume. Unknown metadata and all `custom_message` entries remain protected.
  - Obsolete or inactive owned requests are canceled before their hook can fall through to a model summary, and a late completion cannot clear a newer request.
  - Ordinary manual/threshold/overflow compaction stays native and may preserve unfinished work not yet patched into memory.

State Flow does not undo tool effects. After an interruption or a return to an older branch, check the relevant workspace or external system before repeating consequential operations. Restored memory is not restored reality.

### Fork support and limits

**What a fork copies.** When Session participates and private acquisition is admitted, native fork replacement copies the parent's **current** Session stream and matching provenance into the child's own storage, independent of the Pi step it forked from.

- Off records only child-owned native pending-fork policy; parent-header/store reads and copying wait for admitted Memory/Flow acquisition, including after cold reload.
- With Session excluded, enabled modes accept selected shared owners plus child lifecycle metadata without reading/copying parent-private memory. Later explicit Session acquisition requires that child's deferred-copy proof and an absent private target; an acquired child never recopies.
- Selected Global/CWD values and provenance stay current. Applying a smaller `historyLimit` may fold selected shared tails under CAS; excluded semantic files stay unchanged.
- Parent-private data and history stay intact. The selected mode is kept, so an inactive source does not become Flow automatically.

**The child's own history.** The child starts at step zero with a new temporal origin.

- Its copied tail obeys the configured retention limit, but pre-origin records are not additional aligned causal boundaries addressable through `effective[n]` or scoped paths.
- The child's own transitions build its hot window, and owned checkpoints support normal reload/resume.
- Parent Stop projection is not inherited, including after a child reload.

**Requirements for the initial copy:** a native fork start event, a regular canonical direct-parent session file, matching CWD/identity, a readable current temporal source and an unoccupied child semantic target. A lifecycle-only child must additionally prove its own deferred-copy authority before private acquisition. Missing or unsafe evidence or a CAS conflict leaves the copy unavailable rather than importing unrelated private state. Explicit Start can retry an unaccepted copy in the same loaded fork once the cause is corrected.

**Limits:**

- Selecting a copied parent step through the child's `/tree` keeps current child-owned memory; it neither rewinds nor recopies parent data.
- Cold recovery before first private acceptance requires child-owned pending-fork authority; an accepted shared-only child also retains its matching deferred lifecycle proof. Missing files alone and startup paths without valid fork authority cannot authorize copying.
- In-memory parent locators and cross-CWD imports remain unsupported.
- File-only copying requires an exact still-available source cohort.

See the [contract](fork-contract.md) and the [SDK compatibility boundary](compatibility.md#public-host-seams). Do not rewrite UUIDs or delete pointers to force recovery.

## Configuration

An optional global `config.json` lives at the root of the State Flow repository, normally `~/.pi/agent/state-flow/config.json`:

```json
{
  "mode": "off",
  "scopes": ["global", "cwd", "session"],
  "logging": false,
  "showSuccessfulPatches": true,
  "historyLimit": 7
}
```

The canonical store is `state-flow/` beneath the Pi agent directory (resolved through Pi's standard `getAgentDir()` / `PI_CODING_AGENT_DIR`, never hardcoded to `~/.pi/agent/`). State Flow supports two repository placement modes using one unified Git backup mechanism and the same `state-flow/config.json` memory configuration:

- **Standalone Mode (default):** `state-flow/` is its own independent Git repository (optional) and uses `state-flow/config.json`. Existing stores, configurations, and behavior stay unchanged.
- **Integrated Mode:** the Pi agent directory itself is the exact root of a Git repository (including a linked Git worktree), `state-flow/` is **not** a nested Git repository, `state-flow/config.json` keeps its existing memory-configuration role, and `<agentDir>/state-flow.json` defines **only** the declarative Integrated Git backup scope (`include` and optional `exclude`).

### Standalone and Integrated placement

Placement is discovered automatically at load time using exact Git toplevel verification (`git rev-parse --show-toplevel` with sanitized Git environment variables, rejecting symlinked `.git` metadata and arbitrary ancestor repositories):

- **Standalone priority on ambiguity:** if a nested `state-flow/.git` repository coexists with `<agentDir>/state-flow.json`, State Flow keeps Standalone Mode for backward compatibility, never merges repositories or removes `.git`, and reports an ambiguity diagnostic on session start and in `/state-status`. Having `state-flow/config.json` alongside `<agentDir>/state-flow.json` without nested `state-flow/.git` is normal Integrated Mode, not an ambiguity.
- **No implicit initialization:** if `<agentDir>/state-flow.json` exists while `<agentDir>` is not an exact Git repository root, State Flow still validates `state-flow.json` (failing closed if malformed) but does not initialize Git, use an ancestor repository, or activate Integrated backup.
- **Explicit SDK override:** passing a custom `repositoryRoot` outside `<agentDir>/state-flow` always uses Standalone Mode rooted at that directory.

**Minimal Integrated `state-flow.json`:**

An empty object `{}` activates the curated explicit Pi + PiKit default whitelist below (never a whole-directory catch-all). You can customize `include` and/or `exclude` explicitly:

```json
{
  "include": [
    "state-flow.json",
    "state-flow/",
    "settings.json",
    "keybindings.json",
    "models.json",
    "mcp.json",
    "telegram.json",
    "AGENTS.md",
    "skills/",
    "prompts/",
    "themes/",
    "recipes/"
  ],
  "exclude": [
    "recipes/drafts/**"
  ]
}
```

`<agentDir>/state-flow.json` accepts **only** `include` and `exclude` (memory settings like `mode`, `scopes`, and `historyLimit` belong exclusively in `state-flow/config.json` without duplication):

- `include` (optional when using the curated Pi + PiKit default above; if supplied, must be a non-empty array of normalized relative POSIX paths, directory prefixes such as `skills/` or `recipes/`, or globs such as `skills/**`, `themes/*.json`): defines the maximum set of paths State Flow is authorized to capture automatically. Whole-directory catch-alls (`*`, `**`, `**/*`, `.`), absolute paths, backslashes, `..` traversal, and `.git` patterns are rejected.
- `exclude` (optional array of relative POSIX patterns; defaults to `["recipes/drafts/**"]` when `include` is also omitted): always takes precedence over `include`.
- **Built-in safety exclusions:** `.git`, nested Git repositories (any subdirectory containing `.git`), State Flow locks/quarantine/migration-backups/diagnostic logs (`**/.state-flow-publication.lock`, `state-flow-quarantine/**`, `state-flow-migration-backups/**`, `tmp/pi-state-flow/**`), common runtime caches (`**/node_modules/**`, `**/.cache/**`, `**/*.log`), and known credential files (`auth.json`, `mcp-auth.json`, `credentials.json`, `secrets.json`, `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `.npmrc`, `.netrc`, `.pypirc`) are always excluded regardless of `include`.
- **Non-destructive whitelist narrowing:** removing a path from `include` stops State Flow from automatically capturing it; it never deletes the file from disk or rewrites Git history.
- **Portable configs with secrets:** `telegram.json` and `models.json` are portable when they reference environment variables (e.g., `$TELEGRAM_BOT_TOKEN`, `$OPENAI_API_KEY`); literal Telegram bot tokens, provider API keys, PEM private keys, and credential-bearing URLs are blocked before commit or push with redacted diagnostics.

**Integrated Git semantics and safety:**

- Git stays Git: State Flow operates strictly on the currently attached branch and configured upstream. It never switches branches, selects `main`/`master`, creates dedicated branches, force-pushes, or runs destructive resets.
- The whitelist limits automatic file capture by State Flow without becoming a Git ACL: ordinary manual user commits (such as updating `.gitignore`) remain valid, while `push` still transmits commit history rather than individual whitelisted files.
- Missing upstream commits locally and skips push; detached `HEAD`, in-progress Git operations (`MERGE_HEAD`, `REBASE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG`), or unresolved conflicts pause sync safely.
- Unrelated user-staged files outside the whitelist remain untouched in the user's Git index and never enter State Flow's commits; conflicting staged changes on allowed sync candidates or staged forbidden/sensitive files refuse sync safely.
- Already-tracked forbidden/sensitive files or gitlinks in `HEAD` (even when listed in `.gitignore`), symlinks inside included unexcluded paths, and plaintext secrets in candidate files refuse sync with redacted diagnostics.
- Before pushing, State Flow verifies upstream ancestry (refusing diverged history) and inspects outgoing commits (`upstream..HEAD`, or all reachable commits on first push) to block forbidden/excluded paths, symlinks, gitlinks, or plaintext secrets in outgoing history.
- When only an allowed user config file changes (with no semantic memory change), the next settled turn commits and pushes it through the existing `agent_before_settle` lifecycle without creating synthetic semantic updates or advancing memory revisions.

### Migrating from Standalone Mode to Integrated Mode

Migration preserves your existing Git objects, commit history, branches, and remote by moving `state-flow/.git` up to `<agentDir>/.git`. State Flow never moves or deletes `.git` automatically.

**Check special Git cases first:**

- **Linked Git worktrees:** if `<agentDir>/state-flow/.git` is a regular file (`gitdir: ...`) rather than a directory, do **not** run `mv`; migrate from the main repository or recreate the worktree at `<agentDir>`.
- **Custom `core.worktree`:** inspect `git -C <agentDir>/state-flow config --get core.worktree` before moving `.git` and adjust or unset it if present.
- **In-progress Git operations or dirty index:** finish or abort any merge, rebase, cherry-pick, or conflict before moving `.git`.
- **Nested Git repositories:** subdirectories inside `<agentDir>` that contain their own `.git` (such as cloned extensions under `extensions/`) must not be staged as gitlinks.

**Safe manual migration sequence:**

1. **Stop active Pi processes** using this store so no writer holds canonical or backup locks.
2. **Verify and back up:** check `git -C <agentDir>/state-flow status` and create a safety backup of `<agentDir>` (for example `cp -a ~/.pi/agent ~/.pi/agent.backup`).
3. **Move `.git` to `<agentDir>`:** run `mv <agentDir>/state-flow/.git <agentDir>/.git` (preserving history, branches, tags, and remote configuration).
4. **Create `<agentDir>/state-flow.json`:** write `{}` for the curated Pi + PiKit default whitelist, or an explicit `{"include": [...], "exclude": [...]}` manifest. Keep your existing `<agentDir>/state-flow/config.json` in place.
5. **Prepare `.gitignore` and verify secret hygiene:** add `<agentDir>/.gitignore` covering `auth.json`, `mcp-auth.json`, `sessions/`, `tmp/`, `install/`, `npm/`, `node_modules/`, `.cache/`, `*.log`, `recipes/drafts/`, `state-flow-quarantine/`, and `state-flow-migration-backups/`. Ensure `telegram.json` and `models.json` use `$ENV_VAR` references rather than literal tokens.
6. **Stage explicitly (never run blanket `git add -A` over `<agentDir>`):** remove the old root-relative tracked index entries (`git -C <agentDir> ls-tree -r --name-only -z HEAD | xargs -0 git -C <agentDir> rm --cached --quiet --`), then explicitly add only `.gitignore`, `state-flow.json`, `state-flow/`, and your chosen portable paths (for example `git -C <agentDir> add -- .gitignore state-flow.json state-flow/ settings.json keybindings.json models.json mcp.json telegram.json AGENTS.md skills/ prompts/ themes/ recipes/`).
7. **Inspect, commit, and push normally:** review `git -C <agentDir> status` and `git -C <agentDir> diff --cached --stat` (confirming renames into `state-flow/` and zero secrets or nested repos), create the migration commit, and run ordinary `git push`.
8. **Start Pi and verify:** run `/state-status` to confirm `placement.mode: integrated` with no `placement_diagnostics`.

### Shared settings

`<storeRoot>/config.json` (normally `~/.pi/agent/state-flow/config.json`) owns these agent memory settings in both Standalone and Integrated modes:

- `mode`: `"flow"`, `"memory"` or `"off"`; defaults to `"off"`. It supplies the default only for genuinely new sessions.
  - Flow initializes missing storage when safe.
  - Memory reads existing memory without publishing; its first explicit patch may initialize absent storage without starting an episode or compaction.
  - Off exposes neither memory tools nor State Flow context.
- `scopes`: Missing means `global`, `cwd`, `session`. Any of the seven nonempty unique subsets is supported; order is canonicalized without rewriting the file. For example, `"scopes": ["cwd"]` selects project-only memory. The default is captured once for a new or not-yet-captured legacy branch; an existing choice survives reload, tree navigation and later default edits, and forks inherit their parent branch's choice. Mode-only commands/Telegram actions preserve it. Use explicit owner tokens on a mode command or the Telegram scope toggles to change only this branch. Never edit accepted lifecycle files to select scopes. Disabled owners cannot be read/patched as model memory or relocated into another owner. Without Session, native answers are delivered but not stored/backfilled; a fork defers private acquisition rather than creating a hidden Session stream. See [native seven-selection integration](scope-selection-contract.md#retained-native-seven-selection-integration) and the [capture boundary](scope-selection-contract.md#configured-scope-defaults-and-native-capture).
- `logging`: Defaults to `false`. When enabled, rejected patch executions, Flow barrier blocks, preparation failures and accepted-answer reconciliation failures are recorded locally at `tmp/pi-state-flow/logs.jsonl` beneath the agent directory. Older `tmp/state-flow` logs are left untouched and are not migrated. Asynchronous Git push failures are recorded there even when this setting is off.
- `showSuccessfulPatches`: Defaults to `true`. In interactive Pi, `state_flow_patch` rows show pretty-printed JSON arguments once in the call, with blank lines between adjacent memory sections; the result shows the acceptance or no-op acknowledgement, never a second patch. Set it to `false` to hide call arguments and keep the compact acknowledgement. Rejected calls retain their arguments and error acknowledgement; State Flow adds no private validation turn.
- `historyLimit`: Defaults to `7` and accepts integers from `0` through `100`. It counts accepted semantic transitions, **not elapsed time or conversation length**, and bounds materialized-history and scope patch-history offsets.
  - Lowering it on reload/restore/fork folds excess tails forward without losing current state; selected boundaries outside the new window become unavailable.
  - Zero keeps only current checkpoints.
  - Raising it affects only future retention and cannot reconstruct discarded history.

**Session configuration.** A session's `config.json` uses the same `mode` key for its concrete choice; accepted v2 lifecycle also records concrete `scopes`. Session mode controls leave global defaults untouched. Persisted lifecycle values keep their original spelling; see [mode compatibility](compatibility.md#mode-configuration-compatibility).

- Before canonical runtime acceptance, an owner-bound native v2 policy record captures `{mode, scopes}` instead of a manufactured storage pair or accepted semantic boundary. A captured branch/fork choice survives later global-default edits.
- Off stays native-only even after an accepted runtime: its mode/bookmark overrides the earlier canonical mode without needing store access or granting semantic authority.
- Use `/state-default` to check the current and new-session modes. `/state-default memory` enables ordinary chat with memory tools for new sessions; `flow` and `off` are also accepted. This changes only the root `mode`, never the current session, its scopes, or semantic state. Do not use `state_flow_patch` for settings.
- Legacy flag decoding is read-only; see [mode compatibility](compatibility.md#mode-configuration-compatibility).

**Memory model-facing footprint.** When selected, Memory declares both memory tools even with no canonical store. Its system-prompt section and projected memory message appear only after a validated memory view is loaded. New sessions default to Off, which exposes none of these surfaces. With unavailable memory the tools may still reject reads or writes: declared tools do not prove usable storage.

**Loading rules.** The default command takes effect for future sessions here immediately. After a manual edit or a change in another running instance, use `/reload` or restart Pi. A missing file uses defaults without creating a configuration file. Malformed JSON, unknown keys or invalid values fail loading rather than silently selecting another store.

`PI_CODING_AGENT_DIR` changes both the default State Flow repository and its global configuration location. State Flow has no source-directory or Knowledge-root configuration. SDK repository overrides are documented under [embedding](architecture.md#embedding); an overridden repository owns its own root `config.json`.

### Diagnostic logging and privacy

**What gets recorded:**

- Rejected `state_flow_patch` executions may include the exact attempted arguments and useful draft text, plus the error category and tool/call identity.
- The `barrier-block` category records only the blocked tool name, call id, reason and batch tool names, never sibling arguments or reasoning. Memory has no patch barrier, and with logging off no barrier blocks are recorded.
- Asynchronous push failures keep the available redacted Git error in the log regardless of `logging`. Interactive warnings stay short, appear once per failure streak and reset on success. If logging the push failure is unavailable, one warning shows the available detail instead.
- Successful patches are not logged, and reasoning bodies are excluded.

**What logs are not:** semantic state, scope metadata, Pi checkpoints or publication input. If the log path overlaps a custom state repository, capture fails closed instead of committing it. A logging failure changes no accepted state and produces at most one local warning. Logs stay local unless you move them; rotation and deletion are up to the operator.

**How errors are displayed.** State Flow-authored errors and warnings appear as one compact line:

- Nested and aggregate causes are flattened into transportable text instead of relying on `Error.cause`.
- Long operands are elided with `…` before prose is shortened, so the operation, the exact offending scope, the target basename/suffix and the actionable reason stay visible. Unicode pairs are never split, and prose apostrophes are not mistaken for quoted paths.
- Enabled diagnostic records keep the full target and the rejected input for investigation.
- An explicit Start retry reports its final failure once instead of repeating its startup warning.
- Tool failures keep the required blank line beneath their heading.

Treat logs and state files as private. Removing a secret from current state does not erase older offsets, Git history, native sessions or remote copies.

## Status and controls

`/state-status` shows an operator-only document. Compare `mode` (this session) with `new_session_mode` (future sessions). When Effective is available, a YAML header between two `---` lines precedes the complete, unfenced JSON snapshot. The terminal uses Pi's secondary foreground for the header and primary foreground for the body. The command contributes nothing to the model context or native transcript. The accepted forms are `/state-status`, `/state-status full` and `/state-status context`.

- The short header reports both modes, selected owners, Effective availability and exact revisions when available. It flags a different materialized set, mixed owner availability, integrated placement, bootstrap, stale artifact count and any blocking or write errors.
- Use `/state-status full` for the same JSON with expanded diagnostics: storage paths, owner keys and availability, step, retained history and per-owner tails, artifact counts and invalidations, and footprint.
- Use `/state-status context` for prepared model memory only. Its YAML header names `mode`, `selected_scopes`, the `context` kind, the `note` that this is projected model memory rather than exact provider input or transcript, the exact UTF-8 `bytes` of the serialized payload when a body exists, availability (per-owner details appear only when Effective is not available) and any blocking or write errors. A `current accepted-view projection` body contains the serialized `state` and, when available, `lazy_navigation`; hidden `lazy` bodies stay omitted, `Memory` excludes `response` from automatic context, and `Flow` includes an accepted `response`. The command is observational and never becomes model input itself.
- The `context` kinds are `current accepted-view projection` for accepted available memory, `frozen handoff` for the captured Memory Stop handoff whose body is preserved verbatim, and `unavailable` in Off or when no accepted available projection exists. A frozen handoff body has the shape `{state, continuation}`: it keeps the captured projected state and its continuation notice, excludes `response` and hidden `lazy` bodies, and carries no `lazy_navigation`. Unavailable renders bare YAML with no JSON body and no `bytes`. `bytes` counts the serialized payload as UTF-8, not UTF-16 code units or provider tokens, so non-ASCII content is measured at the actual byte boundary.
- A `context` inspection does not acquire owners, mutate memory, write canonical files or native entries, and it does not replace or truncate `/state-status full`: full still shows the complete Effective overlay including admitted `lazy` and external-plane content before and after context inspection.
- `footprint` gives the UTF-8 sizes of present nonempty planes and the intent-owned versus total top-level entries of `tactics` and `lazy`. It does not impose a threshold or generate a model notice.
- The full/summary JSON is the available Effective overlay in global → CWD → session order, including admitted `lazy` and external-plane content. It is not truncated. A blank line separates top-level planes. An accepted empty view is `{}`; absent, uninspected or unavailable evidence produces bare YAML and no JSON body or invented revisions.

The commands present the already available snapshot; they do not acquire unavailable owners, read source files, refresh artifacts or mutate memory. There is no `state_flow_status` model tool. The current tool descriptions name the mode and selected scopes even before first publication; selection is not evidence that a view exists. Use `state_flow_read` for an authorized explicit value, structure or history inspection. Its JSON results and structured details are unchanged. Automatically projected model context has a separate, minimal YAML header and still omits lazy bodies.

**Revisions and indicators:**

- The terminal indicator shows an accent `state` label and the dim mode and selected scopes in `g` (Global), `c` (CWD), `s` (Session) order. For example, `state memory gc` excludes Session and `state flow s` selects only Session. Letters mean selected, not necessarily available. Off shows `state off` without scope initials. The session keeps its selection for later use. Failed Flow restoration stays visible as `flow (blocked)`, never as an apparently inactive mode.
- Global, CWD and Session own independent semantic revisions. One atomic transition advances each materially changed scope once, including session-only response reconciliation.
- Effective has no scalar counter. The `revisions` mapping in terminal status and Telegram inspection includes the exact owners of the observation, with no excluded or invented counters. Compact mode indicators do not show revisions.

### Telegram controls

When `pi-telegram` is available, its main-menu section shows the selected initials when enabled, e.g. `State: flow gcs`, `State: memory gcs` or `State: off`. Failed Flow restoration shows `State: flow (blocked) gcs` and recovery guidance in the submenu; the Flow control can retry current-memory acceptance. The adapter is optional; the Pi commands work without it. All Telegram controls use the same lifecycle owners as the terminal commands.

**Mode controls:**

- The mode row changes **this session**. It opens with an inert **STATE:** heading cell; the **DEFAULT:** row mirrors it cell for cell and picks the mode **new sessions** start in, with no subpage. Both preserve participating scopes, and `/state-default` sets the default directly. Tapping either heading cell answers the callback without changing anything.
- The checkmarks below toggle this session’s Global, CWD and Session scopes while idle. At least one must remain selected. These buttons change participation, not stored data. Use the separate inspection buttons below them to read memory.
- Telegram Flow requested during a run waits for settlement; Memory and Off apply immediately. Off withdraws an old deferred Start, and scope changes cannot revive it when settlement arrives.
- The first accepted Memory click refreshes the selected button after memory restoration or write-fence recovery, including while the agent is busy. A later mode or branch selection still suppresses an obsolete menu update.
- Ordinary successful controls add no redundant mode receipt; diagnostic outcomes stay visible.
- Off exposes neither tool nor State Flow model context.

**Menu layout:**

- The main view and Help separate the heading from the body with one blank line. Help titles itself with its own page name, not the section name with a mode value, then lists modes and scopes in the pi-telegram settings shape: `<code>-</code> <code>value</code>: explanation`, with lowercase monospace values and no section headings; Effective follows the scopes it merges. Its guidance is one trailing `<blockquote>` instead of list entries, and no menu uses a middle dot between clauses. The compact view shows the current mode and any pending start or recovery warnings as text; selected scopes appear only on their own `✓`/`○` buttons, and the table headings `STATE:` and `DEFAULT:` name their rows. Help leads with what each mode makes reach the agent, then how scopes combine into Effective; its quote distinguishes stored memory, Effective as selected scopes composed in order, and Projected as memory prepared for the model. The `DEFAULT:` row is named only where it is offered, not explained. Its navigation is the transport's standard Back row to the section. Only selected owners receive inspection actions; unavailable memory is not fabricated.
- With one selected owner there is no separate effective state: the agent reads that owner directly, so neither an Effective line nor button appears. With two or three, Effective shows the validated available overlay of those selected owners only, in Global→CWD→Session order. Excluded owners do not contribute or gain an inspection action. Help explains Effective only when it is offered.

**Memory inspection:**

- Rich inspection shows a YAML header with the inspected scope and its observed revisions, followed by literal pretty-printed JSON in expandable per-field sections. An empty observation needs only bare metadata.
- Per-field previews retain the existing line and message budgets. If the complete snapshot fits one message, nothing is omitted. Otherwise previews keep only complete JSON lines and name the first omitted line (one-based within that field); if the first line cannot fit, only the notice appears. The single-message preview does not page through omitted lines. These presentation limits never truncate stored memory or successful `state_flow_read` results.
- A failed-Memory write fence does not grant repair or cached fallback: explicit operator inspection still validates current canonical memory through a disposable reader. Peer-accepted current values remain observable without clearing the fence or installing a model cache.
- Inspection waits cancelably for its required current authority, even when model tools are disabled. It does not initialize, publish or advance storage.
- Data and displayed revisions come from the same observation; absent or invalid memory stays unavailable.
- Stop, session/tree changes and shutdown cancel obsolete observations.
- The button acknowledges immediately, and a late failure appears in the menu instead of an expired callback popup.

**Inspecting while Off.** Explicit Off inspection reads current stored memory through a disposable reader.

- Session, and any Effective view containing selected Session, require the existing validated same-session private authority; a missing private layer/revision is not fabricated. A selected shared-only Effective view uses shared observation and does not read excluded Session bodies.
- These reads install no model/runtime cache, change no bytes or mode, clear no write fence, and leave pending fork acquisition intact for a future Memory/Flow selection.
- Automatic Off callbacks never acquire memory. Explicit inspection is read-only even in Off, but the Telegram surface still restricts targets to the captured owners. Obsolete excluded-owner or singleton-Effective callbacks reject before invoking readers; selection changes during acknowledgement/observation withdraw stale results. This presentation rule is not confidentiality, transcript erasure or private-acquisition authority.

The [scope admission matrix](scope-selection-contract.md#functional-acceptance-boundary) records deterministic SDK/presentation witnesses and required proof dependencies. Scripted provider plus fake presentation is not actual Telegram delivery or live-model quality evidence.

Open implementation work is tracked in [BACKLOG.md](../BACKLOG.md).

## Storage and recovery

Use a dedicated directory. State storage and registered artifact sources have separate responsibilities:

```text
<agentDir>/state-flow/   global config, accepted state, and runtime metadata
<any exact registered path>   optional external source owned outside State Flow
```

Files per scope:

- Each scope materializes an anchored semantic-only `checkpoint.json` plus semantic-only lines in `patches.jsonl`.
- Scope `meta.json` holds temporal boundaries, CWD ownership where applicable, and runtime-owned artifact evidence.
- The session additionally uses `config.json` for behavior and `runtime.json` for branch/run recovery metadata. A full prompt is kept there only while its run is unfinished.
- CWD/session directories mirror Pi's native naming, while canonical identities are validated separately.

See the [storage contract](architecture.md#storage-and-identity) for the exact layout.

### Missing, partial, and malformed storage

A missing field in a valid checkpoint is not a missing file. Read only known built-in fields and admitted external roots; missing module definitions do not discard retained data. [Value reads](architecture.md#model-tools) return `null` for confirmed absence. An unacquired Session is **unavailable**, and an excluded owner is not readable at all.

- **Shared files:** A wholly absent Global/CWD triple is empty for authorized current acceptance. One or two surviving files make the triple incomplete. A fresh patch can initialize a wholly absent shared triple in the same publication; an older replay targeting it refuses. Read-only observation never initializes storage.
- **Memory before acquisition:** No accepted runtime is required to read an observed shared owner or report a confirmed absent shared value. This does not prove private ownership, supply an earlier history boundary or guarantee that the next patch can acquire Session.
- **Missing or unreadable Session:** An expired Pi step does not decide recovery; Start and attachment look for current same-session memory. A healable fault can trigger a visible reset of the affected owner, after preserving any surviving bytes privately. Read the warning for the owner and quarantine path, when present. Keep the record and do not copy individual files back over live state. The [filesystem recovery contract](filesystem-recovery.md#self-healing) defines when quarantine is allowed.
- **Memory remains unavailable:** Flow reports `flow (blocked)` and stops live inference before the provider. Shared reads may remain available if separately validated; Session is not silently replaced and writes stay blocked. Fix the reported cause and select Flow or Memory to retry current acceptance. Choose Off for native chat without memory access. In Memory, distinguish a [write fence](architecture.md#passive-persistence) from unavailable data: a readable view does not clear the fence.

An unavailable source does not prove an artifact was removed. See [artifact routing](architecture.md#artifact-routing) for source/provenance rules and [fork support](#fork-support-and-limits) for pending parent copies.

### Canonical files and optional Git backup

Canonical scope/runtime files own the current materialization and retained hot history, whether or not Git is available. Pi checkpoints record mode and run lifecycle for a branch, not a Git commit or a memory revision to rewind to. Restart and branch navigation always attach the current files; historical states remain available only through explicit `state_flow_read` offsets within retained history.

**Local backup commit:**

- After an accepted turn has reconciled its response, Pi's final actionable `agent_before_settle` boundary may create one best-effort backup commit when Git is available. The local attempt completes before settlement continues.
- The capture waits cancelably when Pi supplies an operation signal. When that signal is absent at settlement, an occupied backup/storage mutex explicitly defers the backup until a later accepted turn instead of trapping Abort. Deferral neither changes memory nor starts a push.
- Off and shutdown cancel owned pending local attempts. Only cleanup of already-acquired locks/resources may continue; Off admits no new capture.

**Remote push:**

- If the attached branch has an explicitly configured remote/ref, State Flow starts a non-interactive asynchronous push of the exact current commit, without force. Settlement does not wait for the network.
- Within one Pi process, an in-flight push per repository makes overlapping attempts skip; a later accepted turn retries the latest backup, without a durable queue.
- Off terminates only its own admitted push and suppresses canceled reporting; an overlapping caller cannot revoke another owner's push. Normal completion of the agent operation does not revoke independent push ownership.
- Shutdown cancels its own pushes and waits for that repository's in-flight push to close or time out.
- Cancellation never rolls back already accepted local or remote commits.

Commit or push failure is diagnostic-only; repeated push failures warn once per failure streak and stay locally diagnosable. Git availability never changes semantic authority, step or retained lineage.

### Moving a store and supported formats

**Moving a store.** An SDK `repositoryRoot` override or a different `PI_CODING_AGENT_DIR` selects a location; it does not relocate existing state or retained history. Copy the complete canonical store while all writers are quiescent, or use a genuinely new Pi session for an independent store. Copying only current checkpoints, without their tails and metadata, cannot preserve retained boundaries.

**Supported formats.** State Flow accepts only canonical checkpoint/tail files, temporal metadata and the separate session config/runtime contract.

**Retired `contract`/`working` cohorts are refused, not converted.** State Flow 1.0.0 ended the temporary conversion window. A scope whose metadata still declares version 1 or 2 now fails with an explicit message naming the scope: open the store once with a State Flow 0.x release so its owned Flow/Start acceptance converts it, then upgrade. Renaming JSON keys by hand is never supported.

- Retired root names stay reserved: `contract` and `working` written into a current checkpoint or patch reject, including deletion attempts, and are never reinterpreted as user-defined planes.
- Self-healing never applies to this refusal. A retired cohort is a known old format, not corruption, so its bytes are left exactly as they are.
- Core-only writes use scope metadata v3; retained external-module descriptors select v4. Both use Strategy/Tactics. On owned semantic acceptance, descriptor upgrades and V2-to-Baseline conversion use the same backup, lock/CAS and rollback checks without advancing revisions/causal identities for representation alone. Ordinary inspection and runtime-only mode persistence do not convert files. Upgrade/quiesce all writers before enabling the new code: already-deployed low-level readers cannot be universally fenced by a format number.
- Unsupported checkpoint envelopes, combined session metadata, `state.json`, hashed layouts and semantic Pi checkpoint envelopes are not conversion inputs. Normal admission does not rewrite them; [quarantine](filesystem-recovery.md#self-healing) has its own authority and refusal rules.
- Canonical semantic objects lacking optional fields, such as `intents` or `lazy`, are valid sparse state and do not cross this boundary.
- Before a descriptor upgrade or V2-to-Baseline conversion is canonically published, the storage owner writes and verifies an exact-byte JSON backup at `<parent-of-store>/<store-name>-migration-backups/<sha256>.json` (created with directory mode 0700, file mode 0600 on the verified platform; existing non-private paths reject). It lists converted scopes and updated paths alongside the transaction's owned file basis, relative paths, identities, Base64 originals and explicit missing entries, including required Session config/runtime. The manifest's `targetVersion` concerns scope metadata; `lifecycleConversion: {sourceVersion: 2, targetVersion: "baseline"}` records a separate upgrade and can accompany an empty `convertedScopes`. It never discovers unrelated projects/sessions or source bodies. The returned publication exposes `migrationBackup`; completed backups survive rollback and exact retries reuse them. Backup failure blocks canonical writes.
- This backup is recovery evidence outside canonical authority, not a Git commit, journal, automatic fallback or power-loss guarantee. Quiesce writers and request a reviewed complete-cohort recovery before downgrade/restoration; do not overwrite intervening foreign data or restore just one file. Retain backups privately.

### Conflicts and interrupted publication

**Patches.** `state_flow_patch` waits asynchronously for a live cooperating writer, with native cancellation and no ordinary-contention deadline. It then applies authored Global/CWD operations to the current canonical values:

- Unmentioned fields survive.
- Overlapping assignments follow successful acceptance order.
- Correct repeats return `State already current.` without another semantic revision.
- Session stays private; invalid or unavailable evidence and an independently changed private cohort still fail closed.

Do not repeat external actions while memory publication waits.

**Final answers.** Flow final-answer reconciliation waits cancelably, then completes the run over current selected memory and saves the response only when Session participates. Session-excluded completion does not write a hidden private/shared answer. Stop, session/tree changes, shutdown and a superseding answer cancel obsolete waits without modifying newer work. A failed or canceled publication leaves the prior response and unfinished run intact; it never requests a repair inference.

**Run preparation.** Run preparation and missing-artifact maintenance wait cancelably before the first enabled inference, accepting current shared memory and lifecycle together. If preparation fails, State Flow aborts that native operation rather than sending a rejected or stale draft to the provider; previously accepted memory stays available. Cancellation can leave the new request without a specification checkpoint, so its native conversation is conservatively preserved through idle Stop/reload. Boundary continuation never replays a completed specification.

**Other waits:**

- Telegram shared inspection also awaits exclusion, read-only.
- Backup capture uses the awaited API too, with the no-signal settlement exception described above.
- [Memory persistence](architecture.md#passive-persistence) waits cancelably after the local mode change; Off withdraws the wait without acquiring the store.
- Current-head Start similarly waits before enabling the mode, cancellable by Stop, selection, shutdown and any available native operation signal.
- Startup, tree, auto-start, fork and failed-Stop reload restoration (including Start's initial attachment and fork retry) also await exclusion. Until acceptance, the mode stays in the selected inactive policy and private memory reports the pending selection. Off stays Off; later inactive choices survive read-only recovery without cancelling it.

**Locks.** Interrupted, malformed or unreadable locks are never stolen. Reconcile the owner rather than deleting locks or state directories just because an operation is slow. File-cohort exclusion, exact prepared bytes and compare-and-swap checks are not kernel-atomic multi-file transactions against nonparticipating writers.

**After a crash.** Fatal process termination can leave an incomplete canonical file cohort. Before repairing:

1. Quiesce all store writers.
2. Preserve the complete store plus the selected Pi retained-boundary references.
3. Reconcile the exact files against the last complete checkpoint/tail/metadata cohort.

No automatic crash repair or power-loss durability is promised, and Git backup has no semantic recovery authority.

**Concurrent shared streams.** Independently valid shared streams may require a fresh composed origin, without inventing cross-writer history. Authored patches use that current basis; raw precomputed replay still refuses an advanced target instead of applying stale normalized changes. Rollback restores only bytes that still match that publisher's output and preserves detected external changes. See [performance evidence](performance.md) for measured contention and the [acceptance map](temporal-acceptance.md) for the tested boundaries; the [backlog](../BACKLOG.md) owns open implementation work.

## Lazy navigation and historical reading

With one participating owner, `lazy.releasePlan` reads current data, `effective[3].lazy.releasePlan` selects a retained older boundary, and `patches[0]` reads that owner's latest retained patch. Ordinary `lazy.items[3]` still indexes an array. For multiple owners and the full read rules, see [model tools](architecture.md#model-tools). For the lazy catalog, see [model context presentation](architecture.md#model-context-presentation).

Lazy bodies require an explicit read. With Session participating, `session.lazy.releasePlan` reads current detail and `session[3].lazy.releasePlan` reads a retained older value if useful. See [progressive reads](lazy-state.md#progressive-reads), [reactive hints and task-driven history](architecture.md#model-tools), and [intent ownership](lazy-state.md#intent-ownership).

In Memory and Flow, a successful exact read of a registered Skill can suggest where to save a reusable lesson. Reading alone saves nothing. Memory retains ordinary tool batching; Flow still requires a separate patch call. Off does not track Skill reads.

Artifact freshness/invalidations and optional Skill acquisition hints keep their exact source/scope targets. Hints expose possibilities and diagnostic evidence; the current task decides whether action is necessary.

## Requested memory consolidation

Consolidation is a one-off native Pi operation that synthesizes source memory for broader use. It neither transfers ownership nor changes mode or participation. It requires an idle, enabled session whose selected owners, including the destination, are already accepted and available. Off, excluded, unacquired, blocked or otherwise unavailable owners block it, so choose a valid selection explicitly before requesting consolidation. Memory suffices and does not store a Session answer.

- `/state-consolidate` or `/state-consolidate cwd`: review Session memory under this exact CWD, other than the session doing the consolidating; write only to CWD.
- `/state-consolidate global ["/work/api", "/work/worker"]`: review only the named CWD owners and write only to Global; no private Sessions are inspected. A bare `global` does not authorize discovering projects.
- `/skill:state-flow` followed by a recognized request also requests that operation. The [consolidation Skill reference](../skills/state-flow/references/consolidation.md) owns the exact accepted text forms, including casing, terminal punctuation and optional Skill prefix; other phrasing may surface the Skill guidance, but does not grant source access.

The slash command is `/state-consolidate`; no alias exists. Submit the slash forms as ordinary interactive or RPC input. They are not registered commands and do not appear in autocomplete: Pi 1.0.0's detached command dispatch cannot safely carry the authorization. The native run expands the registered State Flow Skill when available. Pasted instructions, model/tool arguments, extension-submitted messages and automatic phase changes do not authorize inspection.

**Catalog coverage and paging.** A CWD source listing is paged rather than a single read: each `sources` call returns operation-local candidate handles, `skipped` unverifiable entries, an optional `excluded.currentSession` count, `truncated`, `partial` and an optional `nextCursor`. Pass `nextCursor` back as `cursor` in the same operation until it is absent; a skipped-only page may still carry a cursor. Cursors are single-use and operation-local (only a terminal page replays once), while Global is a single page and rejects cursors. The current Session is always excluded and never a source; an absent `excluded.currentSession` marker grants no access. `truncated: true` means that page hit a listing cap, whereas `partial: true` means the store changed or became unavailable during listing, so report partial coverage and never claim completeness. `skipped` entries are non-admitted targets, not empty or absent memory.

**Value paging.** Object `keys` pages return at most 64 sorted keys with `nextOffset` as the next key-page `offset`; arrays and strings report `length`. A non-string `value` over 16 KiB serialized must be narrowed with `keys`. A string `value` is paged within the same 16 KiB serialized bound using `offset` and `{value, nextOffset}` as UTF-16 code-unit offsets; surrogate pairs are never split and invalid offsets reject. Every page is an independent current capture, so recheck `revision` and `boundary` between offsets and discard a partial concatenation if they change. These are inspection result limits, not storage caps.

The agent lists candidates and reads one branch at a time, verifies the destination before and after the patch, and reports skipped sources or unresolved contradictions. Correct synthesis can require no patch. On a stale destination or a publication that would also change protected owners, reconcile or stop instead of working around the fence. See the [Skill procedure](../skills/state-flow/SKILL.md#requested-memory-consolidation) and [acquisition contract](architecture.md#consolidation-inspection).

## Memory and source acquisition

The agent should use sufficient materialized knowledge before rereading files. It reads for a concrete gap, an exact-source/edit operation, an evidenced invalidation, a contradiction or failure, an explicit request, or bounded maintenance, not simply because a new session began.

**Artifact maintenance:**

- It inspects only exact registered paths owned by selected scopes, using `size + mtimeNs`, without directory traversal or generic content hashing. Excluded owners receive no automatic source maintenance or relocation.
- Proven-missing paths are pruned from their exact owning scopes. Unavailable, relative, directory and symlink paths are preserved.
- Changed sources keep their artifact value and receive a runtime-only model `hint` until a stable read and same-path compilation update the hidden provenance.
- Model patches cannot author or delete runtime provenance or hints.

**Skills.** Only exact registered Pi Skill reads enter the separate hash protocol. Public Pi source provenance maps user Skills to global, project Skills to CWD and temporary Skills to session. Matching compiled hashes need no update, and an uncompiled read stays volatile without blocking unrelated patches.

**Packaged Skill.** [State Flow](../skills/state-flow/SKILL.md) is the agent's operational reference; `/skill:state-flow` opens it explicitly. Routine handoffs reconcile touched state. A dedicated curation pass still requires an explicit request; see the [curation and transfer contract](architecture.md#operational-guidance-and-memory-curation).

Artifact/compiler details and model-tool contracts belong in the [architecture](architecture.md#artifact-routing).
