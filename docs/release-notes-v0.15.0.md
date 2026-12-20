# DevGuard v0.15.0 — Precision (release candidate)

`@dev-guard/cli` 0.15.0-rc.0 / `@dev-guard/core` 0.11.0 (unchanged, not republished). No new dependencies, no new process, no new ledger file. Existing `.devguard` state, settings and MCP/hook registrations keep working; nothing is migrated in place except the Code Index (pruned, see below).

**Upgrading from npm `latest` (0.13.0):** 0.14.0-rc.0 was never published, so this release candidate also contains everything in [v0.14.0](./release-notes-v0.14.0.md) (universal agents and execution governance). Read both notes.

This release fixes the structural problems found by the 2026-12-18 audit of a large dogfood monorepo (≈ 16.6K dirty files, 490 tasks, independent clones and linked worktrees, Codex and Claude Code). Every fix is generic: nothing is specific to that project.

## Fixes

### 1. Independent clones were never observed (Git Observer)

**Root cause.** The watch knew the separate Git trees inside the project (it excludes them from the file watcher), but never handed them to the Git Observer. Clone discovery ran only for `discoveryRoots`, which no caller set. Meanwhile the watch log claimed "the Git observer records its commits". Commits made in independent clones (e.g. by an isolated Codex environment) were therefore invisible.

**Fix.** The watch passes the clone directories it found to the observer (re-scanned every 10 minutes and whenever the set changes). Each clone is classified by Git evidence, never by path likeness: same normalized `origin`; a local-path `origin` chain (≤ 3 hops) to the project or to an accepted clone; or, with no `origin`, a shared root commit. A clone with a different `origin` or unrelated history is another repository: logged once, nothing recorded. A clone of this project shares the project's commit lineage, so a commit that reaches both (push/pull) is recorded once, not twice. The watch log now says exactly what happens to each clone. A `prepare_task_context` call that names an independent clone as `projectRoot` is refused with the reason and the fix (`git worktree add`, then `workingDirectory`). `workingDirectory` pointing at a clone, and `agent start` run inside one, are refused as "not set up"; nothing is recorded in either case.

### 2. Code Index grew without bound and was then discarded (Code Index)

**Root cause.** The initial build was capped, but every later edit added its file without any budget, including evidence JSON and release artifacts. On the dogfood project the index reached 13,401 entries / 53.5 MB (infra evidence 6,365, release artifacts 5,556; 12,280 JSON). Past the generic 50 MB JSON safety limit, every read treated the index as invalid: `prepare_task_context` silently lost all code ranking, and the watch rebuilt it, only to grow again.

**Fix.** An admission policy and a budget (`codeIndex.maxFiles`, default 2000, 200–20000). Source and tool configuration first, then Markdown, then data JSON only under source directories; other JSON and `watch.exclude` paths are never indexed. Eviction goes by lowest tier, then least recently updated, and never removes a file the current edit just indexed. An oversized index from an earlier version is read once (ceiling 512 MB), pruned and rewritten compact instead of being discarded. The watch then adds at most 400 missing source files per start, so a restart never rebuilds the index.

### 3. Quality Report: BLOCKED at the top, PASS as the verdict (Quality)

**Root cause.** The verdict came only from change-set heuristics, which can be `PASS` with zero checks. The header came from the verified projection (the task outcome). The QA summary counted every still-current check of all time, including other tasks' builds from weeks earlier.

**Fix.** The verdict is reconciled with the projection (see [verified-project-state.md](./verified-project-state.md#quality-verdict-and-the-verified-state-015)). This task's FAIL/STOPPED/BLOCKED outcome or failed check → `BLOCKED`. An unrelated earlier task's stop still in force → `NEEDS_REVIEW`. Changed code without a check of this task → `NEEDS_REVIEW`, "not verified". Earlier tasks' checks are shown as a count and never count for this task. The heuristics stay visible as `changeSetVerdict`. A "0s" duration is no longer shown for checks whose duration is unknown.

### 4. Long-open tasks could not be told apart or closed safely (Task state)

**Root cause.** A task replaced by later work without `done` stayed "open" forever (24 on the dogfood project, some with PASS/STOPPED outcomes). Open tasks are exempt from retirement, and status could not distinguish completed, failed, stopped, resumed and interrupted work.

**Fix.** Task status now distinguishes `COMPLETED`, `FAILED`, `STOPPED`, `BLOCKED`, `INTERRUPTED`, `RESUMED` (continued by a later task) and `RECONCILED`. `dev-guard ledger tasks` shows them all. `dev-guard ledger reconcile` (dry-run first, `--apply`) closes tasks with no activity for N days (default 7) by appending `TASK_RECONCILED` events with the reason and the replacing task. It never deletes or rewrites anything, never touches the current task, a pending approval, a running check or recent work, and a later real `done` still wins. Reconciled tasks survive ledger rotation without being reopened.

### 5. Project Knowledge went stale silently (Project Knowledge)

**Root cause.** Knowledge was refreshed only at watch start (a launchd watch runs for days). It describes the main checkout only, so when the work lands in worktrees and upstream while the main checkout stays behind, it was "fresh" for a tree nobody edits (dogfood: 131 commits behind `origin/main`).

**Fix.** The watch re-checks the Knowledge fingerprint every 30 minutes while idle. A refresh only replaces DevGuard's own generated file, and a failed one keeps the previous file. `prepare_task_context` warns when Knowledge is stale, or when the checkout is ≥ 20 commits behind its upstream (local refs only, never a fetch): "read the code".

### 6. Secrets and personal data in records (Privacy)

**Root cause.** Task requests, check summaries/commands, history and change-log entries were written verbatim, so a pasted token or email address was copied into the ledger, `runtime.json` and every generated report.

**Fix.** Record-time masking (`privacy.ts`) before anything reaches the ledger, history, change log, `runtime.json` task text/check summaries, or a generated report/prompt/context document. It covers private keys, URL credentials, Bearer/Basic tokens, JWTs, common API key formats, `secret = value` assignments and personal emails. Code, hashes, env references, placeholders, `git@`/no-reply and service-account addresses are kept. UUIDs are opt-in (`privacy.maskUuids`). Records written before 0.15 are kept byte-for-byte (append-only integrity, rotation/repair refolds unchanged); `dev-guard privacy scan` counts what they still contain, without printing values.

### 7. MCP bound to the wrong project went unnoticed (MCP)

`dev-guard doctor --mcp` lists every DevGuard MCP registration (Claude Code project/local/user, Codex project/user, Claude Desktop) and the project each one records into. Cross-project and pinned user-level entries are errors with the fix; shadowed entries, missing registrations and a development-checkout build are warnings. Plain `doctor` prints a one-line summary. Wrong-root MCP calls were already refused; they now also name the independent-clone case.

### 8. Storage hygiene and bounded runtime state

- `runtime.json` `qaResults` is bounded to 400 entries (every check of the current task is always kept). It had 4,185 entries / 3.3 MB on the dogfood project.
- At watch start, orphaned atomic-write temp files (writer gone, > 1 h old; e.g. 10 zero-byte files left by an ENOSPC) and rotated logs untouched for 30 days are removed, with one line printed. No record file is ever touched.
- `doctor` no longer says the Codex notify dispatcher is unused when it runs through `--previous-notify`.

## Measurements (dogfood-project copy, read-only source)

Measured on a local copy of the project: Git clone plus its 16,583 dirty files plus a copy of its `.devguard`. The project itself and its running watch/MCP were not touched.

| | 0.14.0-rc.0 | 0.15.0-rc.0 |
| --- | --- | --- |
| Code Index on disk | 53.5 MB, 13,401 entries; grew to 54.4 MB after one `done` | 8.0 MB / 1,000 entries after the one-time prune; 11.2 MB / 1,561 after two watch starts (top-up ≤ 400/start, budget 2000) |
| Code Index usable by `prepare_task_context` | **no** (over the 50 MB limit → treated as invalid, no code ranking) | yes |
| `agent start` (prepare), same healthy index | 5.4–5.5 s | 5.4–5.5 s (identical routing) |
| `agent start` routing with the 0.14 index | path-only; routed a `docs/releases/…/migrations/*.sql` evidence file as CANDIDATE | code-ranked targets |
| `done` on the same state | 31.8 s | 4.4 s |
| `runtime.json` after one recorded check | 4.0 MB (`qaResults` 4,191 entries, 3.66 MB) | 2.43 MB (`qaResults` 400 entries, 0.34 MB) |
| Quality verdict with a STOPPED outcome at the top | `PASS` | `NEEDS_REVIEW` (earlier task's stop) / `BLOCKED` (this task's) |
| Independent clone commit | not recorded | recorded once (`LIVE`, lineage = project); foreign repo skipped |
| Privacy hits in new records | — | 0 (an email and an API key in a check summary were masked in both `runtime.json` and the ledger) |

Regression runs on that copy (0.15 build, isolated `HOME`):

- **Watch `kill -9` and restart:** the stale lock was taken over and 0 ledger lines were added (no duplicate Git events). The index was not rebuilt.
- **Two sibling copies of the same repository** (same `origin`), each with its own watch and two concurrent `agent start`s: each ledger holds only its own tasks.
- **MCP:** a cross-project `.mcp.json` was found by `doctor --mcp` (exit 1) and fixed by `setup`. A wrong-root and an inside-clone `prepare_task_context` were refused with the reason, and the same server then served the right root.
- **Mixed versions:** the 0.14 build reads a 0.15 ledger (with `TASK_RECONCILED`) without error. `ledger reconcile --apply` closed 17 of 34 open tasks (all older than 7 days). Forcing a rotation check left the task state identical.

Test suite: 614 tests, all passing (596 before: 17 new in `v015-precision.test.js`, 1 new rotation test, 1 clone test updated for the once-per-lineage rule); typecheck and `pnpm -r build` pass. The repository has no lint script.

## Upgrade notes

- **Development checkout as the live binary.** If `dev-guard` runs from a Git checkout of DevGuard (`doctor --mcp` warns `DEV_CHECKOUT`), rebuilding that checkout changes every project's MCP server, hooks and watch at once, mid-task. Install the released package for projects in daily use, and develop DevGuard in a separate worktree.
- **Restart running MCP servers and the watch after upgrading.** Until then they keep running the old code: an old watch never observes clones, and an old MCP server never masks what it writes. Old processes still read the new ledger correctly, but a ledger rotation done by a 0.14 process (an MCP server that was not restarted, or after a rollback) writes a checkpoint that does not know `TASK_RECONCILED`: the tasks it settled show as open again. Run `dev-guard ledger reconcile --apply` once more after the old processes are gone; it settles them again (verified on a 0.14 → 0.15 → 0.14 rotation → 0.15 run).
- **The first watch start prunes the Code Index** (one compact rewrite) and reports `pruned to the index policy`. To keep more files, set `codeIndex.maxFiles`.

## Known limits

- `runtime.json` `currentTask.changedFilesAtCreation` still lists every dirty path at task start (16,299 paths, ≈ 2 MB on the dogfood project). It is kept for compatibility with running 0.14 MCP servers that read it.
- Records written before 0.15 are not rewritten. `privacy scan` reports them; rotated generations (`*.1`) go away at their next rotation.
- Clone classification needs a local `origin` URL or shared history. A clone without `origin` whose history was rewritten from the root is treated as another repository (fail-closed). So is a clone whose `origin` is a local bare repository (for example a local mirror): a bare repository is not followed as a working tree, so its commits are not observed.
- Codex passes only an allowlist of environment variables to MCP servers. With a custom `CODEX_HOME`, the DevGuard MCP server looks for Codex transcripts in `~/.codex` and records checks as `UNVERIFIED` (`transcript-unavailable`) instead of `OBSERVED`. Add `env_vars = ["CODEX_HOME"]` to `[mcp_servers.dev-guard]` in that case. The default `~/.codex` needs nothing.
- Upstream lag is measured against local refs: it is as fresh as the last `git fetch`.

## Release candidate limits

Read these before installing `@dev-guard/cli@next`.

- **Linux is not a supported platform yet.** On GitHub-hosted Ubuntu (node 22), 5 tests fail:
  - the Codex notify-payload log bound;
  - rotation with several concurrent appenders;
  - two single-watch end-to-end tests;
  - cache-directory evidence.

  The same 5 fail on the 0.14.0-rc.0 commit, so they are not regressions. CI reports the Ubuntu job without blocking on it. The suite and the watch backends (FSEvents, recursive `fs.watch`) were written against macOS.
- **macOS file-watch tests are timing-sensitive on hosted runners.** In one of eight macOS CI jobs on the release commits, 5 watch tests (watch-scope 6, 7b, 7c, 7d and the dashboard soak) timed out within the same two minutes waiting for file events. Re-running that job on the same commit passed. Every other job passed with only the fd-limit test skipped. On a loaded machine, a change can reach the watch late. It is not lost: the next `done` or Git check still sees it.
- **Clients that are not verified.** Status comes from `dev-guard agent support`:
  - Verified with a real client: Codex CLI and Claude Code.
  - Partly verified: Codex app (verified from dogfood; session identity partial), ChatGPT + Desktop Commander (context, lifecycle and handoff verified; risky-action blocking not tested with a real session), and generic CLI agents.
  - `SUPPORTED_NOT_TESTED` (built to the documented interface, never run against the real client): Codex IDE extension, ChatGPT custom MCP connector, Claude Desktop, Claude connectors and other MCP clients.
  - No client gets execution control. Policy and risky-action blocking are `PARTIAL` at best, and `UNAVAILABLE` for connector-only clients.
- **Upgrade from 0.13.0 or 0.14:** see [Upgrade notes](#upgrade-notes) and [Known limits](#known-limits). Restart MCP servers and the watch after installing.

## Publishing

Release candidate: npm dist-tag `next` (`latest` stays 0.13.0), GitHub pre-release `v0.15.0-rc.0` on the approved commit. Procedure and checks: [releasing.md](./releasing.md) and `node scripts/release-preflight.mjs --tag next --expect-sha1 <sha1>`.
