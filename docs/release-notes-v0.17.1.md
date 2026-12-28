# DevGuard v0.17.1 — reliability fixes (release candidate)

`@dev-guard/cli` 0.17.1-rc.0 / `@dev-guard/core` 0.12.0-rc.0 (unchanged). Plugins 0.17.1-rc.0 (launcher logic unchanged; they still accept a CLI from 0.17.0-rc.0 on).

Six defects found in an audit of a large project in daily use (177 worktrees, a 20 MB task ledger, two AI agents), and three gaps found while reviewing the fixes (leases, assumed checks, archive size). There are no new features beyond what the fixes need, and no new dependencies.

## Fixes

### 1. Git Observer: no worktree is left out for good

0.17.0 looked at the first 64 worktrees only, and still called the observation complete.

- Every registered worktree is identified (up to 2,000 per project). Up to 64 are read per poll, in turn, so each one gets its turn.
- `dev-guard status`, the dashboard and `prepare_task_context` show how many worktrees are observed, waiting or failing, and when each was last observed.
- While anything is waiting, failing or left out by a limit, the observation is reported as incomplete, never as normal.
- Worktrees are never deleted.

### 2. Ledger rotation no longer stops for good

Rotation was refused whenever the state checkpoint passed 4 MiB, so a large ledger grew without end.

- Size alone never blocks a rotation. Past 4 MiB, detail that nothing current depends on leaves the checkpoint and stays in the totals. Open tasks, decisions, failures still in force and valid checks stay.
- Before a rotation replaces the previous `.1`, that file is compressed into `.devguard/events/archive/`, read back and compared by hash. If that fails, nothing is rotated.
- The user is told when the archive passes 64 MiB, or grows by 16 MiB in 7 days: in `dev-guard ledger`, `doctor --governance`, the Quality Report and Handoff, and to the agent in `prepare_task_context` (`state.storageWarning`). DevGuard never deletes or moves the archive. Moving its files to other storage yourself is safe: current state does not depend on them.
- A ledger that 0.17.0 blocked rotates on the next write. A process killed at any step leaves a readable ledger, and the next rotation completes.

### 3. A request that was accepted is not a finished job

`gcloud … --async`, `vercel --no-wait` and similar commands exit 0 once the service accepts the request. 0.17.0 recorded that as `SUCCEEDED`.

- New status `REQUESTED`: accepted, end not observed. A check that only submits a job is `UNKNOWN`, never `PASS`.
- The exit code of a script counts for a step only when it proves something about that step (`deploy | tail`, `deploy; echo ok` do not).
- `dev-guard external record … --settles <eventId>` records the real end of a request.
- `dev-guard external reconcile [--apply]` lists earlier records that claim too much. `--apply` appends a correction with its reason; the original record is never changed.

**The target stays protected until the change is settled.** The lease on a deployment, database, infrastructure or registry target used to end with the command, so another task could change the same target while an accepted request was still running.

- A run whose change is not known to have ended leaves its lease `PENDING`: a request it did not wait for, a command that was killed or timed out, or an exit code that proves nothing. Under guard/strict, another task's change of that target is refused (`resource_busy`); observe reports it.
- It ends when the holding task or the user records the outcome (`external record --settles <id> … --status SUCCEEDED|FAILED`), or with `dev-guard lease release`. Time, a later run, or another agent's report never ends it. An agent cannot release a lease with `--effect unknown`; only the user can, in their own terminal.
- Every run of the holding task is kept separately, so a retry does not drop the protection of an earlier request. A lease file that cannot be read still protects its target.
- `agent finish` lists what a task leaves unsettled.

### 4. A check run in an independent clone belongs to that clone

0.17.0 credited such a check to the main working tree.

- DevGuard looks up where the command ran in the agent's own transcript, identifies the repository from Git, and records that tree's code fingerprint.
- A clone's check is `UNBOUND`: it never becomes evidence for the main tree. When the place cannot be determined, the result is undetermined and has no fingerprint.
- A reported `PASS` whose place was only assumed (`ASSUMED`: not seen running, no directory given) is recorded but `UNBOUND`. It is never evidence, never makes a report pass, and never replaces a failure or a confirmed pass. A reported failure still counts. To have such a pass counted, the agent records it with the exact command, or with `workingDirectory`.
- `record_validation_result` accepts a clone as `workingDirectory`; the CLI has `--working-directory`.
- Earlier results whose command names a known clone are now `UNCERTAIN` instead of current.

### 5. Decisions reach the work they belong to

0.17.0 delivered every open hold to every task. The holds filled the list and pushed out the project's own rules.

- A `TASK` decision goes to its task and recorded continuations, `LINEAGE` to its line of work, and `PROJECT` to everyone. `PROJECT` decisions always have room.
- Other work's holds are counted, not delivered. They stay in force where they belong.
- A decision given in another agent thread is not written onto the open task.

### 6. Doctor shows the real integration state

- `doctor --plugin` tells apart: installed, enabled for this project (and by which file), Codex hook trust, and last run. A plugin that is off for the user and on for the project is recognised.
- `doctor --mcp` and `doctor --governance` no longer ask for a project MCP entry or a Stop hook that the plugin provides.
- A version table covers the CLI, the CLI on `PATH`, running MCP servers, the watch, hooks and the Desktop Commander shell guard. Each mismatch names its fix. A server started before the installed build was written is reported as outdated.

## Before and after

Apple M1 Pro, Node.js 22.10, on a copy of the audited project's ledger. The observer ran read-only against the real repository.

| | 0.17.0-rc.0 | 0.17.1-rc.0 |
| --- | --- | --- |
| Worktrees observed | 64 of 177, reported complete | 177 of 177 after 3 polls |
| Commits of the last 8 days not observed | 47 of 73 | 4 of 73 |
| Time per poll (after the first) | 580–608 ms | 258–270 ms |
| Git calls per poll | 135 | 51–58 |
| Ledger rotation | blocked (checkpoint 5.36 MB) | done (checkpoint 3.50 MB) |
| Live ledger after rotation | 10.48 MB, growing | 3.50 MB |
| Replaced generation | — (0.17.0 deletes it when it rotates) | archived, 9.33 → 1.79 MB, byte-identical |
| Rotation attempt (5 runs) | 0.89–0.93 s, then blocked | 1.51–1.63 s, completed |
| Reading the whole ledger | about 335 ms | 164 ms |
| Peak memory of the rotating process (5 runs) | 269–278 MB | 244–321 MB |
| Decisions delivered to the last 30 tasks | 150, all holds of other work | 150: 79 same line, 67 project, 4 linked work |

## Compatibility and rollback

- Existing ledgers, configuration, MCP tools and plugin protocol 1 are unchanged. New event fields are optional. Nothing is migrated.
- 0.17.0-rc.0 reads a ledger this version has rotated: same open tasks, decisions and check lists. It shows the totals as this version judged them (8 checks run in clones no longer count as current). It ignores the archive. To go back, install 0.17.0-rc.0 and restart the watch and the agents.
- After an update, restart the watch and the agent sessions. `dev-guard doctor --plugin` shows which parts still run an older build.

## Known limitations

- Commits made and removed together with their worktree before the observer's next turn cannot be seen. The 4 unobserved commits above appear to be such cases.
- The live ledger settles near 3.5 MB on the audited project, not at the 2 MiB trigger: its valid checks and decisions need that room.
- The archive grows and is never deleted automatically. An older build that rotates the ledger still deletes its `.1` without archiving it.
- DevGuard does not ask the service whether a change finished. A `PENDING` lease waits for the holding task or the user, and an agent's report of the end is recorded as `AGENT_REPORTED`. Commands that only submit a change (`kubectl apply`, `helm` without `--wait`, `--async`) therefore need that extra step before another task may change the same target.
- 0.17.0-rc.0 shows a `PENDING` lease as `ORPHANED` and also refuses other tasks. A new run of the holding task under 0.17.0-rc.0 replaces the lease and drops the earlier protection.
- Agents whose transcript DevGuard cannot read have to pass `workingDirectory` for a `PASS` to count. Checks recorded before 0.17.1 carry no place and are judged as before.
- Codex compares the trusted hash with the hook when it runs. The doctor can only say that a trust is recorded.
- Desktop Commander's shell guard is updated only from your own terminal: `dev-guard install-hooks --agent desktop-commander`.
