# DevGuard v0.16.0 — Throughput (release candidate)

`@dev-guard/cli` 0.16.0-rc.1 / `@dev-guard/core` 0.12.0-rc.0 (core changed: diff-intent clustering).

> **rc.1 supersedes rc.0** (rc.0 was tagged on GitHub but never published to npm). The registry-install smoke before the CLI publish found that `dev-guard lease release` took the project's current task for the caller's: with parallel tasks, the agent of a linked worktree or a parallel lane could release a lease — even an ORPHANED one — held by the current task. An agent shell now releases a lease only when its own task holds it, proven — a task id it names is never proof: the holding task must be open in that shell's own working tree and started by the same agent thread (its observed `CODEX_THREAD_ID`/`CLAUDE_CODE_SESSION_ID` matches the task's recorded owner). Anything unproven — another worktree's or lane's task, a closed task, a task with no recorded thread, a shell with no thread id (e.g. Desktop Commander) — is left to a person. Core is unchanged (0.12.0-rc.0). Benchmarks below were measured on rc.0; the fix does not touch those paths. No new dependencies, no new process. Existing `.devguard` state, settings, approvals, ledger history and MCP/hook registrations keep working; nothing is migrated. New files appear only when used: `.devguard/state/lanes/<taskId>.json` (parallel tasks) and `.devguard/state/leases/*.json` (resource leases). Older DevGuard versions ignore the new `RESOURCE_LEASE` ledger events.

**Upgrading from npm `latest` (0.13.0):** read [v0.14.0](./release-notes-v0.14.0.md) and [v0.15.0](./release-notes-v0.15.0.md) too.

This release removes the bottlenecks found in real use on a large dogfood monorepo (≈ 16.6K dirty files, 132 linked worktrees, Codex app + ChatGPT web through Desktop Commander): `dev-guard done` that ran for minutes at 100% CPU, independent agents that blocked each other, and command checks that flagged ordinary agent commands as unverifiable. Every fix is generic.

## 1. `dev-guard done` took 200–500 s at 100% CPU (performance)

**Root causes (profiled with `--cpu-prof` on a copy of the project, real Codex session records included):**

1. **Quadratic diff clustering in core.** `inferDiffIntentClusters` built every cluster's diff by scanning the whole diff text once per changed file, and `analyzeDiff` did it a second time. With 16.6K changed files this was 199 s of a 211 s run. It is now linear: the diff is split once into an index by path (the untracked-file summary by exact path), and memberships use sets. Output is identical on the full data set (clusters and analysis compared before/after).
2. **A Stop-hook `done` after a worktree task had closed re-finalized the main tree.** The Codex Stop hook fires again ~20 s after the agent's own `done`. When that task ran in a linked worktree, the follow-up judged "changes since completion" against the main checkout — all 16.6K dirty files — and finalized them as a follow-up. The follow-up is now judged in the closed task's own worktree; if that worktree is gone, it is a cheap already-processed no-op. History is unchanged.
3. **Read-map ranking scored candidates inside the sort comparator** (O(n log n) scoring calls). Each candidate is now scored once.
4. **The working-tree content hash re-hashed every untracked file on every call.** It now keeps its temporary index between calls, keyed by HEAD and the real index's bytes, so only changed files are re-hashed; a stale or mismatching cache is rebuilt, never trusted.

Nothing was hidden behind a timeout, and no check is marked PASS early: every stage still runs, it just no longer does quadratic or repeated work.

**Measured (copy of the dogfood project, same machine):**

| scenario | 0.15.0-rc.0 | 0.16.0-rc.0 |
|---|---|---|
| hook follow-up `done` after a worktree task closed (the 7.5 min case) | 211.8 s, RSS 709 MB | 0.37 s, RSS 99 MB |
| core diff clustering, 16,583 files | 209.2 s | 0.37 s |
| worktree task `done` | 12.5 s | 8.9 s |
| content hash (repeat) | 1.9–4.5 s | 0.24–0.34 s |

**Everyday commands on the same copy (CLI, wall time, max RSS; 0.16 also hashes every baseline file now — 0.15 silently skipped that on trees this large, see below):**

| command | 0.15.0-rc.0 | 0.16.0-rc.0 |
|---|---|---|
| `status` | 0.37 s | 0.36 s |
| `agent status --json` | 0.68 s, 305 MB | 0.67 s, 300 MB |
| `agent start` (new task) | 9.83 s, 510 MB | 5.14 s, 617 MB |
| `agent start` again (unchanged) | 8.15 s, 551 MB | 4.43 s, 601 MB |
| `done`, nothing changed | 6.54 s, 466 MB | 5.06 s, 501 MB |
| `done`, 1 file changed | 5.32 s, 439 MB | 4.03 s, 407 MB |
| `done`, 200 files changed | 5.83 s, 421 MB | 4.14 s, 549 MB |

5. **Baseline file hashes were silently missing on large trees.** All dirty paths were passed to one `git hash-object` as arguments; past the OS argument limit (16K paths) it failed and the error was swallowed, so "a carried-over file was edited during this task" could not be detected there. Paths now go over stdin, and a stat-keyed cache in the tree's own Git dir (size, mtime, inode; entries modified within 2 s of the cache's write are always re-hashed — Git's racy rule) re-hashes only changed files: 3.3 s → 0.35 s per new task on 16.3K files.
6. **The projection resolved every worktree named by an old validation one by one** (one `rev-parse` each, sequentially). Git's worktree records are now read once and the worktrees that still exist are hashed concurrently.

Not reached: an unchanged `agent start` is 4.4 s, not under 3 s. What remains is a full ledger fold (no incremental fold yet) and a content scan of each of the 25 still-existing worktrees whose validations are judged — work that decides whether those checks are still current, so it is not skipped.

## 2. Independent agents no longer block each other (parallel tasks)

`dev-guard agent start` used to refuse (`active_session_conflict`) whenever another agent's task was active, and `--takeover` left that task unfinished. Now:

- **Independent work runs in parallel.** A second agent's task opens beside the current one as a *parallel task*: its own baseline, its own checks (`--task-id`), its own `agent finish`. Finishing it never closes the other task. Read-only investigation (`--read-only`) claims no files at all and reports what it observed changing.
- **Same-tree edits are still refused.** Two editing tasks in the same working tree would claim each other's files, so that start is refused with `active_session_conflict` and `reason: "same_tree"`; the answer suggests `git worktree add` or `--read-only`. `--takeover` keeps its meaning.
- **A displaced agent task is parked, not abandoned.** When an MCP/hook-driven start would have replaced another agent's active task, that task is moved beside the new one (`lifecycle.parallelTask`) and its agent keeps working on it.
- **A Stop hook closes only its own thread's task.** A Codex thread that owns a parallel task gets that task closed by its Stop hook; the current task is untouched.
- **Checks bind to the right task.** A check recorded from an agent thread that does not own the open task is recorded `UNBOUND` with the reason, never credited to another agent's task. A thread with exactly one parallel task records onto it.
- **Reconnect.** `agent start --continue --task-id <id>` resumes a parallel task after a Desktop Commander reconnect or a context reset (same tree only; another tree is refused). `agent run|exec|finish` find the tree's single parallel task when `--task-id` is omitted.
- **Stale parallel tasks block nobody.** After 30 minutes without activity a parallel task shows as `STALE` in `dev-guard agent status`, with the command to resume or finish it.

## 3. Resource leases for deploys, migrations and infrastructure

A managed command (`agent run|exec`, the Desktop Commander shell guard) that changes a deployment, database, infrastructure or package-registry target takes that target's lease (`deploy:<target>`, `database:<target>`, …) and gives it back when DevGuard sees the run end (exit code recorded). Tests, builds and read-only work never take one.

- Another task's run on the same target: refused under guard/strict (`resource_busy`, with the holder); under observe it runs and the conflict is reported (observe never stops a command).
- A holder that disappeared (crash, reboot, killed shell) leaves an `ORPHANED` lease. **It is never released on time alone** — whether the deploy or migration took effect is unknown. A person checks the target and runs `dev-guard lease release <resource> --effect succeeded|failed|unknown`; an agent shell may release only its own task's lease, proven by its working tree and its agent thread (never by a task id it names). Every acquire and release is in the ledger (`RESOURCE_LEASE`).
- `dev-guard lease list` and `dev-guard agent status` show held and orphaned leases.
- **Main integration:** before a push to a protected branch, the remote tip is read (`git ls-remote`, bounded). If another change was integrated first, the agent is told to fetch, rebase and re-run its checks; an unreachable remote is reported as unknown. Git itself still refuses a non-fast-forward push.

## 4. Command checks: fewer false "unverifiable" findings, nothing waved through

Replaying the dogfood project's recorded policy decisions, 21 of the 22 replayable `UNVERIFIABLE`/`OUTSIDE_PROJECT_WRITE` findings are gone; the remaining one is a real `gh api` write.

- **Here-documents** are data, not commands: `cat > file <<'PY' … PY` checks the redirect target only. A shell fed a here-document (`bash <<'SH'`) has its body checked like `-c` text; an interpreter fed one (`python3 - <<'PY'`, `node <<'JS'`) is still "runs inline code". An unquoted body with `$`/backticks is "here-document with expansion"; an unterminated one stays unverifiable. Here-strings (`<<<`) are data.
- **Command substitutions** are parsed: their inner commands are checked, and a substitution that only feeds `test`/`[`/`[[` or an assignment no longer makes the line unverifiable. One in command position still does.
- **Variables assigned a literal earlier in the same script** (`d=.local/x; mkdir -p $d`) are followed, including into outside-write checks. A variable set at run time stays unknown.
- **`pnpm --filter <pkg> exec|dlx`** runs the named program: no "scripts not followed" finding. `pnpm --filter <exact package name> <script>` follows that workspace package's own script; globs and paths are still not resolved.
- **The project's own linked worktrees are inside the project:** an agent in a Codex worktree writing the main tree's `.local/`, or `git -C <another worktree of this project>`, is no longer `OUTSIDE_PROJECT_WRITE`.

## 5. Desktop Commander (web ChatGPT) shell guard

- "not recorded in any project" no longer appears for ordinary scripts: here-document bodies are not scanned for `cd`, and a literal `cd` scoped to a subshell or substitution (`(cd /p/sub && pnpm test)`, `v=$(cd /p/w && git rev-parse HEAD)`) is followed without moving the shell. Unfollowable changes (`cd $X`, `cd -`, `cd` in a condition or pipeline) are still flagged as before, and a script that spans projects is still stopped when a guard project is involved.
- A deploy run through the guarded shell takes its lease and the shell's EXIT trap gives it back.

## Compatibility

- `agent start|run|exec|finish|heartbeat|status`, MCP tools, hooks and `done` keep their contracts; new fields are additive (`parallel`, `lifecycle.parallelTask`, `taskId` on `prepare_task_context`, `leases`/`parallelTasks` in `agent status`).
- `active_session_conflict` now means "same working tree" (`reason: "same_tree"`). Callers that handled it keep working; they see it less often.
- Rollback: install 0.15.0-rc.0 again. Lane and lease files are ignored by older versions; the ledger stays readable.

## Known limits

- Leases cover commands DevGuard runs or sees through the shell guard. Desktop Commander's file tools and commands outside DevGuard are not leased.
- A lease held on another host is always shown as HELD (its process cannot be checked here).
- The remote-tip check reads the remote named on the command line (default `origin`) and only for pushes to protected branches.
