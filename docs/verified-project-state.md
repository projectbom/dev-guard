# Verified Project State

DevGuard is not persistent AI memory. It is a local **verified project-state layer** for coding agents:

> Models plan and code. DevGuard records what actually happened, determines what is still valid, and gives the next agent the current verified state.

No vector database, no embeddings, no LLM and no network calls are involved. Everything stays in `.devguard/`.

## Storage

```text
.devguard/events/task-events.jsonl   append-only structured events (canonical history, bounded)
        ↓  fold (pure) + freshness against the current files
.devguard/state/current.json         the current-state projection (a cache)
        ↓
prepare_task_context `state` · Quality Report · Project Handoff · Dashboard
```

- The **ledger** holds small structured events — never a conversation, a prompt, a diff, an output dump or a summary.
- The **projection** is deterministic. `current.json` can be deleted at any time; the next call rebuilds it from the ledger and the working tree.
- **Markdown** (`quality-report.md`, `project-handoff.md`) renders the projection. It is a view, not the source of truth.
- Every surface reads the same projection, so prepare, the reports and the dashboard cannot disagree about outcome, blockers, decisions or validation state.

### Event types

| Event | Provenance | Carries |
| --- | --- | --- |
| `TASK_STARTED` | OBSERVED | task text (bounded), the task it continues, user-named input paths |
| `VALIDATION_RECORDED` | OBSERVED or AGENT_REPORTED | check identity, status, normalized command, reported/observed exit code, verification, file scope |
| `TASK_OUTCOME_RECORDED` | AGENT_REPORTED | `PASS`/`FAIL`/`STOPPED`/`BLOCKED`/`UNKNOWN`, one-sentence reason, blockedOn, nextIntent, explicit supersedes / resolves |
| `USER_DECISION_RECORDED` | USER_DECISION | decision, scope (`TASK`/`LINEAGE`/`PROJECT`), decisions it supersedes, blockers it parks, whether the text is verbatim |
| `TASK_CLOSED` | OBSERVED | task-owned changed files (≤40 listed, count, fingerprints), carried dirty work as a count + hash |
| `COMMAND_OBSERVED` | OBSERVED | validation-like commands the task ran but never reported, with exit code |
| `TASK_RECONCILED` | DERIVED | (0.15, `dev-guard ledger reconcile --apply` only) closes a long-open task as `INTERRUPTED` or `ABANDONED` with the reason, its last activity and the task that replaced it; a later `TASK_CLOSED` of the same task replaces it |
| `STATE_CHECKPOINT` | DERIVED | the whole current state, written at the end of the live file just before it rotates (2 MiB); `covers` names the last line it includes |

Staleness and supersession are not events: they are derived from the events and the current files every time the projection is computed.

### Ledger retention and rotation

DevGuard keeps two files: the live `task-events.jsonl` and one rotated generation, `task-events.jsonl.1`. Once the live file holds more than 2 MiB of events after its last checkpoint, the ledger rotates. Checkpoints themselves never count toward the 2 MiB: they carry state, they are not new history.

1. Under the rotation lock, everything the ledger holds is folded and a checkpoint is planned.
2. The checkpoint is appended to the live file. `covers` names the last line it includes.
3. The live file is renamed to `.1`, replacing the previous `.1`. Its state is already in the checkpoint, and its raw events were first compressed into `.devguard/events/archive/`, read back and compared by hash. If archiving fails, the rotation stops before step 2 and nothing changes.
4. The new live file starts with a **seed**: a copy of the checkpoint with the same state and the same `covers`.

Readers apply the last checkpoint, then every event after the line it covers. That includes an event another process wrote during the rotation. If step 2 fails (for example ENOSPC), nothing is renamed and the attempt is retried later. If step 3 fails, the checkpoint waits in the live file and the next attempt only renames. If step 4 fails, reads stay correct (the checkpoint in `.1` governs); the record says `seed: FAILED`.

**Archive size.** The archive is audit history and is never deleted by DevGuard. `dev-guard ledger`, `doctor --governance`, the reports and the agent's `state.storageWarning` tell the user once it holds 64 MiB, or 16 MiB were added in the last 7 days. Current state does not read it, so its files can be moved to other storage by hand.

**Why the seed.** A process of an older build (a `dev-guard mcp` server started before the upgrade keeps its code in memory) reads only the live file's last checkpoint plus the live events, and rotates by renaming at 2 MiB of raw size. Without a checkpoint in the live file, such a rotation would fold one generation from empty and delete the `.1` that held everything else. With the seed it reads the full state, and its rotation is only as lossy as the old one always was; the next rotation by this build refolds `.1` and recovers all of it. A seed costs one more checkpoint write per rotation and about 4 ms per read on a PartnerFlow-sized ledger.

**What a checkpoint must keep.** A checkpoint keeps the following with no count limit:

- every open task (no `TASK_CLOSED`), with or without an outcome or evidence;
- the latest task and its whole line;
- every blocker in force, parked or dormant;
- every unsuperseded decision, and every released hold;
- every check of open, latest or blocker work;
- every unresolved failure and every `MISMATCH`;
- the newest 150 live checks;
- the entries each list shows;
- the Git Observer's cursors and dedupe set.

**What it may retire.** Settled history may go: superseded checks and decisions, STALE / POINT_IN_TIME / UNBOUND checks of finished work, and closed tasks nothing current depends on. These are kept as counts (`ledger.retired`) and added back to every total, so no count drops at a rotation. A check that closed tasks made STALE keeps that verdict (`settledStale`), so those tasks need not travel with it. A STALE check retired because its files changed stays retired, even if the files later change back.

**Checked, not assumed.** Before writing, the checkpoint's projection is compared with the fold's projection: every list, total, check and blocker lifecycle, open task and Git cursor. If anything differs, DevGuard falls back to retiring only superseded entries. If that still differs, it carries the fold as is. Above 4 MiB, old passed checks of closed tasks also leave the checkpoint, counted as archived. Open tasks, decisions, unresolved failures and other valid checks stay, even if the checkpoint is then still larger; size alone never blocks a rotation. Without enough free disk for the checkpoint, its seed and the archive, the rotation is **BLOCKED**: nothing is renamed and the live file keeps growing. It is retried after 256 KB more growth (FAILED: after 60 s). The reason appears in `current.json` as `ledger.rotation`.

**Audit history.** `task-events.jsonl.rotation.json` records each attempt: the status, the generation it deleted (line count, first and last event time) and what it retired. `dev-guard ledger` shows it. Detailed events older than `.1` are in the archive (`gunzip -c <file>` gives the old `.1` back). DevGuard never deletes the archive.

**Pre-0.13 ledgers.** Older versions re-seeded the live file with a lossy checkpoint: open tasks without evidence were dropped by age, and live checks beyond 150 by count. `.1` still holds the original events until the next rotation. `dev-guard ledger repair` is a dry run that shows what a refold of `.1` restores. `--apply` appends one covering checkpoint; it deletes or rewrites nothing, re-checks that both files are unchanged since the dry run, and does nothing when run again. Since checkpoints do not count toward the rotation budget, the repair does not make the next append rotate (and delete the original `.1`), although the live file is then past 2 MiB in raw size. The first rotation by 0.13 refolds `.1` the same way before deleting it. Restart long-running processes of older builds before the repair: their own rotation still triggers on raw size.

## Provenance

| | |
| --- | --- |
| `OBSERVED` | DevGuard saw it: the command and its exit code in the agent's own transcript (Codex `CommandExecution`, Claude Code Bash `tool_result`), file fingerprints, DevGuard's own self-check. |
| `AGENT_REPORTED` | The agent said so; DevGuard could not confirm it. Kept as evidence, never upgraded. |
| `USER_DECISION` | An explicit user decision passed through the agent. |
| `DERIVED` | Computed deterministically from other evidence. |

### Matching a reported validation

`record_validation_result` looks up the commands the task's own thread executed since the task began and compares normalized commands (whitespace, quotes, `cd …&&`, env assignments, `2>&1` removed):

| Reported | Transcript | Result |
| --- | --- | --- |
| PASS | same command, exit 0 | `OBSERVED` / `MATCHED` |
| FAIL | same command, non-zero | `OBSERVED` / `MATCHED` |
| PASS | same command, non-zero | `AGENT_REPORTED` / `MISMATCH` |
| any exit code | a different exit code | `AGENT_REPORTED` / `MISMATCH` |
| PASS | an older run failed; a later script contains the command but its exit code cannot judge it | `AGENT_REPORTED` / `AMBIGUOUS` |
| FAIL | the latest run passed; an earlier run failed as reported | `AGENT_REPORTED` / `AMBIGUOUS` |
| FAIL | same command, exit 0 | `AGENT_REPORTED` / `UNVERIFIED` (a script that prints a failing verdict but exits 0) |
| anything | piped into `tail`/`head`/`grep` | `AGENT_REPORTED` / `UNVERIFIED` (the exit code is the filter's) |
| anything | not found, or no transcript | `AGENT_REPORTED` / `UNVERIFIED` |

A script counts step by step: heredoc bodies are data, newlines and `;` separate statements, and the last statement decides the exit code (under `set -e`, exit 0 proves every step). A near-miss command is never promoted.

Nothing is invented: without transcript evidence a result stays `AGENT_REPORTED`. A `MISMATCH` or `AMBIGUOUS` result is never shown as verified anywhere.

## Task outcomes

| | |
| --- | --- |
| `PASS` | The task objective was completed. |
| `FAIL` | The intended work was attempted and did not meet the expected result ("expected 200, got 500"). |
| `STOPPED` | Execution stopped on purpose because a designed safety/gate condition was reached ("baseline drift detected, stopped before mutation"). |
| `BLOCKED` | Work cannot continue until an external dependency, approval or prerequisite changes ("production mutation needs approval"). |
| `UNKNOWN` | The outcome cannot be established reliably. |

### Quality verdict and the verified state (0.15)

The Quality Report's verdict is reconciled with this projection, so its header and its summary can no longer disagree (before 0.15 a report could show a STOPPED/BLOCKED outcome at the top and `PASS` as the verdict, because the verdict came from change-set heuristics only):

- the change-set heuristics are kept as `changeSetVerdict` and labelled "Change-set review (heuristics)";
- the outcome of **this task** (or of the task it directly continues): `FAIL`/`STOPPED`/`BLOCKED` → `BLOCKED`, `UNKNOWN` → `NEEDS_REVIEW`;
- an **earlier, unrelated** task's stop still in force → `NEEDS_REVIEW` ("not resolved by this task") — never `PASS` under it, never this task's failure;
- **this task's** checks: a failed one → `BLOCKED`; unknown or contradicted → `NEEDS_REVIEW`; code changed with no check of this task → `NEEDS_REVIEW` ("not verified" — a suggested command is not a result);
- checks recorded by earlier tasks are listed as a count ("not this task's verification") and never support this task's verdict.

The same reconciliation runs again when a check is recorded after `done`. The worst of all items wins; nothing raises the verdict above the heuristics.

`STOPPED` says a run ended at a gate; `BLOCKED` says it waits. Neither is presented as an unresolved failure, and neither promises nothing is wrong: an executor defect or unfinished work can be what tripped the gate, so the agent says so in `reason`.

## Supersession (deterministic, conservative)

- A validation is superseded by a later-run bound result for the **same check** (`kind::name`) or the **same normalized command**. Order is when the run happened, so a FAIL recorded after its fix never replaces the later PASS.
- Per-run names are one **logical check** when the command matches with per-run identifiers masked (`resumable-07`, `run-017`, `r07`, dates, digests), or, within one continuation chain only, when the name matches with run markers removed. Similar words alone never merge two checks.
- A failing check whose task ended in PASS, or whose line moved on, is `STALE` when nothing reran it: not a current defect, and not proof of a fix.
- Within one task, its latest outcome is the task's outcome.
- An outcome recorded by a task supersedes the outcome of every task it **continues** (same workstream, a bare "continue" request, or an explicit continue of a closed task), and of tasks it names in `supersedes`.
- A user decision is superseded only when a later decision names it in `supersedes`.
- A later, unrelated task never supersedes anything on its own.

`nextIntent` comes only from the outcome currently in force (or, for a `BLOCKED` outcome with `blockedOn`, the DERIVED "resolve the blocker first"). Otherwise it is `null`; DevGuard does not invent a next task.

## Blocker lifecycle

A task whose latest outcome is `BLOCKED` or `STOPPED` introduces one blocker, with a stable id derived from the task (`blk_…`), so it is rebuildable and needs no new event.

| State | Meaning | How |
| --- | --- | --- |
| `IN_FORCE` | Can stop work now | Nothing shows otherwise |
| `PARKED` | The user held this work: not the current action, **not resolved** | A live decision with `parks`, or hold wording sharing an identifier with the blocker. Releasing the hold (`supersedes`) brings it back |
| `RESOLVED` | Later work settled it | Explicit `resolves`, or a PASS on the same line |
| `SUPERSEDED` | Newer state replaced it; the event stays in the ledger | Explicit `supersedes`, or a non-PASS outcome on the same line |
| `UNKNOWN` | Nothing says whether it still applies | No related task in the 15 tasks since, outside the current line |

A PASS only closes blockers on its own line. Independent blockers stay in force, and a project can hold several at once.

### What links tasks

`continues` is recorded at start (workstream gate, bare "continue", or an explicit continue — `agent start --continue` / `continueCurrentTask` — of a task already closed: a closed task id is never reopened, so that continue is a new task linked to it, and is refused from another working tree), and otherwise derived deterministically, which also covers existing ledgers and restored checkpoints:

1. **Reference:** the new task names an identifier the earlier one carries: execution id, run tag, resource number, digest, a user-named file.
2. **Same thread:** the same agent thread moved on and their words overlap.
3. **Next intent:** the task right before it stated a next step or blocker that shares at least three distinctive words with this task.

Being next in time is never a link. There is no Workstream entity.

## Validation freshness

A validation is bound to the files that support it: the files the task itself touched (new dirty files plus baseline files whose content changed) and the files or directories its command names. It becomes `STALE` when one of those fingerprints changes, or when the task changed more files after the check. An unrelated change elsewhere in a large dirty tree does not stale it. When no safe scope exists (nothing identifiable, or more than 400 files), the check falls back to the whole-working-tree fingerprint — never a false `CURRENT`.

A changed file counts by its **role for that check**, not by its extension:

| Role | Examples | Effect |
| --- | --- | --- |
| Input | Files the command names; code and config it can reach; a sibling module of a script it runs | `STALE` |
| Output artifact / observation evidence | A report or evidence JSON written after the check; scratch output nothing reads | Stays `CURRENT` |
| Unrelated | Docs; another workspace package outside the check's dependencies | Stays `CURRENT` |
| Unknown dependency | Data beside a script the command runs; fixtures in a covered package | `UNCERTAIN` |

A package-level check (`pnpm --filter x …`) also reaches the package's workspace dependencies, so a later task's change there stales it even though no task-owned scope lists that file; a targeted test is not staled by a neighbouring test file. Code outside every package may still be imported, so it leaves the check `UNCERTAIN`. An opaque check (a local script, an unresolvable tsconfig, an unknown package) goes `UNCERTAIN` once code moves. `UNCERTAIN` is neither trusted nor refuted, and never counted as current.

`POINT_IN_TIME` checks saw a live system at a moment: a cloud API, a remote service, a browser, a described manual check. File edits never stale them, and no surface counts them as current or verified: they show their time.

## User decisions

Decisions carry a stable `dec_…` id and are shown as relayed by the agent unless recorded with `verbatim`. A TASK-scoped decision does not travel over a derived link, a line's LINEAGE decisions travel over its 5 most recent tasks and its recorded lineage, and a hold stays in force for as long as it parks a blocker. A hold is delivered to the work that holds it or continues it; other work only sees how many there are. `record_user_decision` stores what the user explicitly said (`Do not deploy to production.`), with a scope: `TASK` (this task and its continuations), `LINEAGE` (default: this line of continued work) or `PROJECT`. A decision is `CURRENT` until a later decision supersedes it (`SUPERSEDED`); a `TASK` decision expires (`EXPIRED`) once unrelated work starts. Decisions are carried, never enforced, and never inferred from casual wording.

## Existing projects

Nothing is migrated destructively. On the first 0.12 call, the ledger starts and the 40 most recent bound validations from `runtime.json` are imported once, marked `legacy` and `AGENT_REPORTED` / `UNVERIFIED` (DevGuard's own self-check stays `OBSERVED`), bound to the whole-tree fingerprint they were recorded with. Old history rows are never rewritten. New history rows store carried-over dirty work as `carriedDirtyCount` + `carriedDirtyHash` instead of thousands of paths; the full finalized file set lives once in `.devguard/state/finalized-files.json`.

## Agent and CLI interface

| MCP tool | CLI |
| --- | --- |
| `record_task_outcome` | `dev-guard record-outcome --status STOPPED --reason "…" [--blocked-on "…"] [--next-intent "…"] [--supersedes <id,…>] [--resolves <blk_id,…>]` |
| `record_user_decision` | `dev-guard record-decision --decision "…" [--scope LINEAGE] [--supersedes <decisionId,…>] [--parks <blk_id,…>] [--verbatim]` |
| `record_validation_result` (now returns `provenance` / `verification`) | `dev-guard record-validation …` |

`prepare_task_context` returns a compact `state` block: outcome, active blockers, active decisions, `verified` (observed) and `reported` (agent-only) checks, mismatches, stale/superseded counts and `nextIntent`.

## External Git activity (Git Observer)

`dev-guard watch` records what Git shows happened in the repository and its worktrees as `GIT_ACTIVITY_OBSERVED` ledger events: the main worktree, linked worktrees (including ones under gitignored folders such as `.local/`) and their commits and branch switches. This happens whether Claude, Codex, ChatGPT web or a person did the work. These events are an independent fact stream (`FoldedState.git`). They never start, close, pass or validate a task, and the task owner is always `UNKNOWN`. The observer is on by default; `--no-git-observer`, `DEV_GUARD_GIT_OBSERVER=0` or `watch.gitObserver: false` turn it off.

- **Uncommitted changes** of separate worktrees (`LINKED` / `CLONE`; the main worktree is the file watcher's) are `WORKTREE_DIRTY` / `WORKTREE_CLEAN` events (source `GIT_STATUS`): counts (staged / unstaged / untracked / conflicted), up to 8 paths, and a digest of the changed paths with their status codes. The same digest is one observation, and `CLEAN` only ends an observed dirty state. `git status --porcelain` runs once per worktree at start (`BACKFILL`, which does not date the worktree), then only on a signal: an index move, or an edit seen by the worktree's one recursive watch on macOS/Windows. Otherwise it runs on a 5-minute fallback (Linux, or no headroom under the directory-watch cap), at most 4 per poll in turn, under the poll's git budget. A failed check records nothing: unknown is not clean.
- **Coverage.** Up to 64 worktrees are read per poll, in turn, so none is left out for good. `dev-guard status` shows how many are observed, waiting or failing, and when each was last observed. Until every registered worktree has been read, the observation is reported as incomplete.
- **Observed vs Verified.** Git activity and uncommitted changes are `evidence: OBSERVED`. Task owner, QA PASS and deployment come only from Hook / MCP reports. `dev-guard status` prints an `Observation scope` section: cloud-only work (ChatGPT web / Codex cloud that never reached a local worktree, a remote branch not fetched here) is `NOT_OBSERVABLE`.
- **One watch per project.** `.devguard/state/watch.lock` is created exclusively. A second `dev-guard watch` (or one started while an older-build watch still heartbeats) prints the running pid and exits 1. A running watch is never stopped by DevGuard.

- **`current.json` → `gitActivity`** (derived from `FoldedState.git`): worktrees by kind (`MAIN` / `LINKED` / `CLONE`), commits, branch switches, `observationMode` (`BACKFILL` = reconstructed from Git's reflog afterwards, `LIVE` = at least one change seen as it happened) and recent activity with Git's own times. A backfilled entry whose Git time is unknown is never ranked as recent.
- **`dev-guard status`** prints `Watcher`, `Git Observer`, `Git Activity` and `Current DevGuard Task` as separate sections. Observer states: `ENABLED` (first poll pending), `RUNNING`, `DISABLED`, `DEGRADED` (repeated poll failures, a deferred worktree, or no completed poll for a while), `STOPPED` and `UNKNOWN`. With the observer off, "no Git events" is never presented as "no Git activity".
- **Running watch version.** The watch writes `.devguard/state/watch-process.json` (pid, version, build time, observer health; the watch is its only writer, and it holds no Git state). A watch built before this record existed shows `Running Watch version: UNKNOWN`. When its session started before the installed build, status says: "Watch integration may be outdated. Restart required to activate the installed Git Observer." DevGuard never restarts the watch itself.
- **Dashboard**: a read-only "External Git activity" block, plus worktree and recent-activity details. It reads the same ledger tail incrementally and never runs Git.
- **`prepare_task_context`**: a short `gitActivity` block, only once Git work (commits, switches, rewrites) or uncommitted changes in a separate worktree were recorded. It is never linked to the new task.
- **Linked worktrees and the file watcher.** A change inside a directory with its own `.git` entry (a linked worktree or a nested clone) is not a change of the project's task. The watch ignores it ("change ignored: … is a separate Git worktree") instead of recording it as pending or auto-finalizing on it. Submodules stay watched.
- **File watcher state.** `dev-guard status` (under `Watcher`), the dashboard and `watch-process.json` report the file watcher as `STARTING`, `READY`, `DEGRADED`, `STOPPED` or `UNKNOWN` (a watch that predates the field). `READY` means the initial traversal finished and every path in scope registered. Any registration error (macOS `EMFILE` above all) means some path is not watched, so it is `DEGRADED` however long the process keeps running, with a notice that points to `watch.exclude`. Verified caches and `watch.exclude` paths are never traversed; status lists the exclusions.

### Independent clones (0.15)

`dev-guard watch` passes the separate Git trees it finds inside the project to the Git Observer, which then classifies each independent clone (its own `.git`, not a linked worktree) once per scan (every 10 minutes, and whenever the set changes):

- **this project**: same normalized `origin` URL (`git@host:org/repo.git`, `https://host/org/repo`, `ssh://…` compare equal); or an `origin` that is a local path leading, within 3 hops, to the project or to an accepted clone; or, with no `origin`, a root commit shared with the project;
- **another repository**: a different `origin`, or no `origin` and no shared history. It is logged once ("not observed") and nothing of it is recorded.

A clone of this project shares the project's commit **lineage** (`worktree.lineage` on its events): a commit that reaches both the clone and the main checkout (push, pull, fetch) is recorded once, not once per repository. Clone commits are Git facts like any other observation; they never become a task, completion or validation. MCP and `dev-guard agent` still refuse to record a task from inside an independent clone and say why — use `git worktree add` (linked worktrees are first-class execution trees) or pass the project as `workingDirectory`.
