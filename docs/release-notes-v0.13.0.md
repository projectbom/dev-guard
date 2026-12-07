# DevGuard v0.13.0 — Current-State Truth

`@dev-guard/cli` 0.13.0. `@dev-guard/core` is unchanged (0.11.0, not republished); no core source or API changed.

0.12 recorded the past accurately but kept too much of it as "current". This release makes the projection decide correctly what is still true. Details: [verified-project-state.md](./verified-project-state.md).

## Highlights

- **Blocker lifecycle.** `IN_FORCE`, `PARKED`, `RESOLVED`, `SUPERSEDED`, `UNKNOWN`, with stable `blk_…` ids in the prepare `state`. A PASS closes only its own line, never every blocker. A hold parks work without resolving it.
- **`resolves`, `parks`, `verbatim`.** Optional inputs on `record_task_outcome` and `record_user_decision` (MCP and CLI). An unknown id is reported back in `unknownReferences`.
- **Deterministic task links.** Shared identifiers, same thread with overlapping words, or a task addressing what the previous task said it needed. Time order alone never links two tasks.
- **Freshness by file role.** Evidence and output written after a check no longer stale it. Inputs still do. A package-level check now also reaches its workspace dependencies. Unknown relations are `UNCERTAIN`, never CURRENT.
- **`POINT_IN_TIME`.** Cloud, remote and browser observations are facts about a moment, and never count as current.
- **Logical check identity.** Run-unique names supersede through masked commands, or through names within one line of work. A FAIL recorded after its fix no longer replaces the later PASS.
- **`AMBIGUOUS` provenance.** Script-aware matching sees reruns inside heredoc and multi-line scripts. Conflicting runs are `AMBIGUOUS`, never promoted to OBSERVED.
- **One count per surface.** Prepare, `current.json`, Handoff, Quality Report and the dashboard read one snapshot with a revision, and report totals ("showing 3 of 7"). The legacy `staleCount` now comes from the projection, and Handoff status follows the recorded outcome.
- **Instructions.** STOPPED is no longer described as "not a defect", and known commands no longer call for a `--help` check. Existing installs get this after they refresh their managed instructions.

## Measurements

From a read-only replay of a real dogfood project's ledger (906 events, 680 transcript validations) and a scratch copy with 24 of its real requests. Some figures are hand-judged, as marked.

| Metric | Before | After |
| --- | ---: | ---: |
| Blockers in force (of 63 recorded) | 35 | 0 |
| Parked / resolved / superseded / unknown | none | 1 / 21 / 33 / 8 |
| Packets after a PASS that list any blocker | 27 of 27 | 19 of 27 (all independent of the PASS's line) |
| Stale at task close | 321 of 388 | 119 of 388 |
| MISMATCH | 9 | 2 (both real; the other 7 became 6 MATCHED, 1 AMBIGUOUS) |
| Observed validations | 430 | 500 |
| Prepare median | 5,673 ms | 5,673 ms |
| Prepare payload median | 8,264 bytes | 8,729 bytes |
| TARGET and CANDIDATE routing | | identical on 24 of 24 |

## Ledger rotation integrity (P0)

On a large dogfood project, the first Git Observer run rotated the 2 MiB ledger. The checkpoint kept 6 of 10 open tasks and 150 of 400 live checks, and the rotation deleted the previous `.1`.

**Root cause.** `compactForCheckpoint` kept a task only if it was one of the 30 newest, had a live blocker, or had a kept check. The four oldest open tasks had none of these. Checks were capped at 150 (and at 400 in every fold) by count. The rotation renamed first and wrote the checkpoint afterwards, so a failed checkpoint write meant the next rotation deleted the only copy. The checkpoint also sat at the head of the new live file, using 1.17 of the 2 MiB budget.

**What changed:**

- The checkpoint is written before the rename and names the last line it covers. A racing writer's events are read after it, and a failed write renames nothing.
- Only settled history is retired, as counts added back to the totals.
- Each checkpoint is compared with the fold before it is written. It falls back to less retirement, never to dropping current state.
- An oversized checkpoint, or too little disk, BLOCKS the rotation and is reported.
- `dev-guard ledger [repair [--apply]]` shows the rotation history and runs the dry-run-first, append-only repair.
- Only events count toward the 2 MiB budget, not checkpoints. A repair therefore never makes the next append rotate and delete the original `.1`.
- The new live file starts with a seed copy of the checkpoint. An MCP server still running an older build reads the full state from it. Its own (old-style) rotation can no longer fold a generation from empty, and the next rotation by 0.13 recovers everything (about +4 ms per read).

| Dogfood project (read-only replay of its ledger) | Before | After repair |
| --- | ---: | ---: |
| Open tasks | 6 | 10 |
| Unresolved failures | 1 | 3 |
| Blockers in force / parked / unknown | 2 / 3 / 9 | 2 / 3 / 9 |
| Git cursor (3 worktrees) | | identical |
| Checkpoint size | 1.17 MB | 0.93 MB |
| Events per rotation | 0.93 MB | 2.0 MB |
| Checkpoint bytes written per MiB of events | 1.32 MB | 0.47 MB |

## Watch fixes found while stabilizing

- **Ctrl+C at the end of startup was lost.** The watch swapped its startup signal listener for the shutdown listener (remove, then add). Node closes a signal's handle when its listener count reaches 0, and a SIGINT already caught for that handle is never delivered to the new one. A Ctrl+C in that turn left the watch running. Seen as the full-suite timeout in `single-watch.test.js`: under load, 6 of 128 stops hung. Now one listener stays registered for the whole run and only its target changes: 0 of 64 under the same load.
- **Ctrl+C right after the watch said READY took the startup-cancel path.** Ctrl+C was handed to the real shutdown only at the very end of startup, after `printState` had read `runtime.json` and `state.json`. The process record, and the file watcher's `readyAt`, could already be written during those reads. A Ctrl+C in that window exited 130 without stopping the Git Observer, and the record never got `stoppedAt`. Seen once in about 13 full-suite runs (`Ctrl+C right when startup hands over`). The handover now happens before the record is first written, with no `await` after the file watcher and the Git Observer start. A heartbeat still in flight no longer overwrites the stopped record. Contract: exit 130 means "cancelled before the watch was running" (lock released), and any stop after that is the full shutdown with exit 0. A new test holds that window open with a preload: the old build exits 130 there and the fixed one exits 0. 16 of 16 runs of both Ctrl+C tests passed under 4-way parallel load.
- **No browser from tests, agents or remote runs.** The dashboard opened the default browser with `open <url>`, which ignores `BROWSER`. So the dashboard-mode tests that relied on `BROWSER=echo` opened real browser tabs on every full run. The dashboard now opens a browser only when stdout is a terminal and neither `CI` nor `DEV_GUARD_NO_BROWSER=1` is set. Otherwise it prints the URL. Test children get `DEV_GUARD_NO_BROWSER=1` from `fixtureEnv()`. `dev-guard dashboard` in a terminal still opens it, and `--no-open` / `--no-dashboard` are unchanged.
- **A nested clone made right after its directory was watched.** A directory's "not a separate tree" answer is cached for 2 s. An edit there within those 2 s of `git init` counted as a change of the main task, and the watcher was not rebuilt until some later event (`low-overhead-watch.test.js`, whose own wait also raced the previous finalize). A `.git` entry seen inside a watched directory now drops that cached answer immediately.

## Low-Overhead Watch, phase 2 (watch scope)

Root cause of the EMFILE errors on the dogfood project: on macOS libuv keeps every directory watch of a process in one FSEvents stream of at most 4,096 paths. Past that, the stream cannot start and every directory watch fails, not only the excess (4,096 empty directories: 0 errors; 4,100: 4,100 EMFILE). Startup also slows sharply near the cap, and closing n working directory watches costs O(n²).

- **Verified caches are never traversed.** npm `_cacache` (`index-v5`/`content-v2`), pnpm store `v<N>/` (`files/` + `index/` below a pnpm-named directory), Playwright browsers (`INSTALLATION_COMPLETE` next to `.links`) and `CACHEDIR.TAG`. Decided in chokidar's `ignored` before the directory is read, cached by inode, never by name.
- **`watch.exclude`.** Project-relative paths in `.devguard/config.json` (`dev-guard config set watch.exclude a,b`). Matched by path segment. Absolute, outside-the-project, `.devguard`, root and glob entries are rejected. Shown at start and in status.
- **Honest state.** File watcher `STARTING` / `READY` / `DEGRADED` / `STOPPED` / `UNKNOWN` in the console, `dev-guard status`, the dashboard and `watch-process.json`. Any registration error is `DEGRADED`, with a warning at 85 % of the cap.
- **A cache that appears while watched.** A directory that becomes a verified cache while the watch runs is treated like a new separate Git tree. Its events are not project changes, and the existing ready-before-swap rebuild drops it. The overlap does not double the directory watches, because chokidar shares one `fs.watch` per path between the watchers of a process.
- **Shutdown** no longer closes the watches one by one. Closing n working directory watches costs O(n²) on macOS, about 45 s for 3,000. `process.exit` releases them at once.

Measured with the default rules and no `watch.exclude`. The first two rows come from a read-only traversal of the real project tree. The rest come from a real `dev-guard watch` run on an empty-file mirror of the tree that the phase-1 watch traverses (same names, same 4,570 directories and 23,043 files).

| Metric | Phase 1 | Phase 2 |
| --- | ---: | ---: |
| Watched directories (dogfood project) | 4,570 | 3,006 |
| fs.watch handles (dogfood project) | 27,613 | 25,353 |
| EMFILE errors | 4,146 | 0 |
| Start to ready | 108 s | 3.0 s |
| CPU until ready | 32 s | 5 s |
| Idle CPU | 0.44 s/min (FSEvents stream had failed) | 0.84 s/min |
| Ctrl+C to exit | 0.8 s (broken watches) | 0.03 s (45 s with working watches before the shutdown fix) |
| A 200-directory nested clone appears while watched | — | rebuild, 0 EMFILE |

Not entered on the dogfood project: the npm `_cacache` (about 1,030 directories), the empty pnpm store skeleton (514 directories, 0 files) and 3 Playwright browser installs. Copied source trees under `.local/` and an untracked deployment run-output directory (765 directories, 8,061 files, listed by `git status`) stay watched: excluding them is the user's call (`watch.exclude`).

## Single Watch Architecture

`dev-guard watch` is the one command. The Git Observer is on by default. It finds main + linked worktrees itself and records commits, branch switches, HEAD rewrites and uncommitted changes of separate worktrees as observed activity, never as a task, completion or validation. Opt out with `--no-git-observer`, `DEV_GUARD_GIT_OBSERVER=0` or `watch.gitObserver: false`. Uncommitted changes come from a bounded `git status --porcelain`: once at start, then only on an index move or an edit signal (one recursive watch per separate worktree on macOS/Windows, ≤ 16, only with headroom under the directory-watch cap), else every 5 minutes. A project runs one watch: a second one reports the running pid and exits without stopping it. Cloud-only work is `NOT_OBSERVABLE`.

Scratch fixture (main 60 dirs / 600 files, 2 linked worktrees × 400 dirs / 4,000 files, 30 s poll; 95 s idle, then a new file in one worktree every 5 s for 95 s, 19 edits):

| | observer off | default (on) |
|---|---|---|
| CPU, whole run | 0.93 s | 1.03 s |
| RSS at end / peak | 93.7 / 122.8 MB | 97.0 / 126.0 MB |
| open fds | 638 | 638 |
| file-watcher dirs / errors | 66 / none | 66 / none |
| git subprocesses (observer) | 0 | 4 `rev-parse`, 4 `worktree list`, 5 `status` |
| Git ledger events | 0 | 8 (incl. 3 `WORKTREE_DIRTY` for 19 edits) |

## Dogfood audit fixes (12-06)

Found by auditing the dogfood project's work since the 11-20 build (75 sessions, 44 tasks, 137 prepares).

- **Observed execution worktrees.** 0 of 44 tasks recorded where they ran, while about 17 % of commands ran in linked or external worktrees. `done` now records `observedWorktrees` from the task's transcript commands (`cwd`, `cd`, `pushd`, `git -C`). MCP tools accept `workingDirectory` and otherwise inherit the open task's tree (never an adapter task's or another thread's). Worktrees are never guessed from the task text: in the audited sessions the named worktree often differed from the one used.
- **`untaskedGitWork`.** In the audit, ChatGPT web Local Work sessions committed in worktrees with no DevGuard task. Prepare now lists such work per worktree (commits, branch switches, uncommitted edits, first/last time). A Git change belongs to a task only by observation, never by time alone.
- **Checkpoint size.** Settled `UNCERTAIN` checks beyond the shown cap are retired as counts. Replay: 3.59 → 2.43 MB, validations 538 → 239.
- **Completion baseline over 5,000 files.** Unrecorded files are compared by mtime with the completion time instead of always counting as changed.
- **Read plan.** At most 3 routed CANDIDATEs, code/config only. Age-based TARGET demotion was measured and rejected: old TARGET documents were read more often (19 of 81) than fresh ones (5 of 39).

## Compatibility

Existing `.devguard/` state is not migrated. Events only gain optional fields, an older `current.json` still renders, and `schemaVersion` stays 1. Running watch and MCP processes keep the code they loaded until they restart. A watch of an older build still running blocks a new `dev-guard watch` on the same project (by its heartbeat) until it is stopped by hand.
