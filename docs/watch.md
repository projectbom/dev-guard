# Watch Mode

[English](../README.md) | [한국어](../README.ko.md)

`dev-guard watch` is the entry point for AI-agent work. The first run prepares the project (Code Index, Project Knowledge, MCP, agent instructions, completion hooks) automatically; later runs start immediately. In a Git repository it first appends `.devguard/` and `devguard.backup-*/` to `.gitignore` when Git does not already ignore them — appending only, never reordering or removing lines, never ignoring `AGENTS.md` / `CLAUDE.md` / MCP config, and never changing the Git index (an already-tracked `.devguard/` gets a warning). Preparation enumerates the project once (`git ls-files --cached --others --exclude-standard` inside git, a directory walk otherwise), reads file contents only within fixed budgets sampled across workspace packages, and re-verifies the MCP server only when its config changed. Automatic completion is agent-specific and must be runtime verified.

While it runs, the watch also (0.15): re-checks Project Knowledge against its fingerprint every 30 minutes while idle (`DEV_GUARD_KNOWLEDGE_RECHECK_MS`) and regenerates only DevGuard's own file when the project's structure or manifests changed; hands the independent clones it finds inside the project to the Git Observer, which records the commits of clones of this project once and skips other repositories (see [verified-project-state.md](./verified-project-state.md#independent-clones-015)); and at start removes orphaned temp files of dead writers and rotated logs untouched for 30 days, printing one line when it did.

```bash
dev-guard watch
```

It watches file changes, accumulates pending paths, and waits for completion. Once a Claude/Codex Stop hook is runtime-verified in this project, that hook is the completion signal (see Behavior below); until then, `watch` finalizes automatically itself after changes go quiet, so the default command below works with zero flags either way.

Manual fallback:

```bash
dev-guard watch --manual
dev-guard done
```

## Behavior

- Uses chokidar when available.
- Accumulates changed files in `.devguard/runtime.json`.
- Prints a stable state after changes settle.
- **Completion ownership is decided automatically, per project, with no flag required:**
  - If a Claude/Codex Stop hook has a *runtime-verified* success recorded in this project's `.devguard/hook-state/` (hook logs are diagnostic-only and rotated), that hook is the completion signal. `watch` itself never guesses completion from file inactivity in this mode — it only tracks files and displays whatever the hook (via `dev-guard done`) actually finalizes. This is deliberate: file inactivity means "nothing changed for a while," not "the agent believes the task is done," so it is never used as a substitute for a real signal once one exists.
  - If no strategy has a runtime-verified success yet (a brand-new project, or a pure manual-editing workflow with no agent hook installed), `watch` falls back to its own inactivity-based auto-finalize (stable after `watch.stableAfter` seconds of no changes, then `watch.autoCompleteDelay` seconds grace, then it runs the same finalization a hook would trigger). This fallback exists so a project with no agent integration still gets automatic completion with zero extra flags. The choice between hook-owned and fallback is made once, at `watch` startup — a hook that becomes verified for the first time *during* a long-running `watch` session will still finalize correctly (idempotent finalization makes any overlap with the fallback harmless either way), but `watch` will only print "Completion owner: verified Claude/Codex Stop hook" and fully stop using the fallback timer after its *next* restart.
  - `--manual` / `--no-auto-complete` / `watch.autoComplete: false` always disable the inactivity fallback regardless of hook state — useful for debugging, not the recommended default.
- Regardless of which path produced it, finalization itself (`processDoneEvent`) is an **idempotent boundary**: a duplicate completion request for the same session and the same code state (a hook firing again with no new edits, a hook and a manual `dev-guard done` racing, a hook delivered twice) is a no-op — no new history entry, no new Handoff/Quality Report, no repeated "Completion processed" display. Only a genuinely new code state (or a new task/session) produces a new completion.
- When another process runs `done`, `watch` refreshes from `.devguard/runtime.json`, `.devguard/state.json`, and `.devguard/history.jsonl`, then moves through processed/idle display state exactly once per real completion.
- Manual Mode only accumulates changes until the user runs `dev-guard done`.
- Does not run `update --write`.
- Does not run build/test.
- Does not edit source files.
- Does not commit.
- Does not call an AI provider.

Typical output:

```txt
dev-guard watch
Mode: Auto Mode
Auto completion strategy:
Claude: Stop Hook installed; runtime verified: no
Codex: Notify recommended (not installed); Stop Hook installed but requires /hooks trust
Runtime verified: no
Fallback: dev-guard done
Done trigger: verified agent strategy when runtime calls it

Watching for file changes...
Automatic completion is installed but runtime verification is still required.

watching: packages, docs, .devguard
excluded: node_modules/**, .git/**, dist/**, build/**, .next/**, coverage/**, .devguard/runtime.json, .devguard/state.json, .devguard/history.jsonl, .devguard/reports/**, .devguard/prompts/**, .devguard/logs/**, .devguard/hooks/**
depth: 8; poll: off; lockfiles: excluded; manual: off
mode: event-driven; no periodic refresh; no idle-time completion
stop: Ctrl+C

STATUS: idle
NEXT: keep editing; verify agent strategy with dev-guard doctor --agents or use dev-guard done
```

If hooks are installed but not yet verified, `ready_for_done` shows:

```txt
STATUS: ready_for_done
NEXT: automatic completion is not runtime verified yet. Run dev-guard doctor --agents or fallback: dev-guard done
```

Without hooks:

```txt
Mode: Manual Mode
Auto completion strategy:
Claude: Stop Hook not installed; runtime verified: no
Codex: Notify recommended (not installed); Stop Hook not installed but requires /hooks trust
Runtime verified: no
Fallback: dev-guard done
Done trigger: manual dev-guard done

Tip:
Run dev-guard install-hooks to enable Auto Mode.
```

## Auto Mode Recommended

`watch` installs the completion hooks automatically on first run. To reinstall them manually (recovery):

```bash
dev-guard install-hooks
dev-guard status
```

When a verified strategy fires, dev-guard runs:

```bash
dev-guard done
dev-guard status
```

`done` also writes:

- `.devguard/reports/quality-report.md`
- `.devguard/prompts/next-codex-prompt.md`
- `.devguard/reports/project-handoff.md`

Manual fallback:

```bash
dev-guard done
```

If only the overflow resume file needs to be refreshed:

```bash
dev-guard handoff
```

Codex strategy notes:

- Codex notify is preferred when you can configure user-level `~/.codex/config.toml`.
- Codex notify is a single user-level command. If another notify already exists, install the dev-guard dispatcher instead of overwriting it.
- Codex Stop Hook is available but requires `/hooks` trust.
- Codex JSONL listener is not a hook. It is a helper for piping `codex exec --json` JSONL events such as `turn.completed` and `turn.failed`.

Dispatcher install:

```bash
dev-guard install-hooks --agent codex-notify --install-dispatcher
```

The dispatcher lives at `~/.codex/dev-guard-notify-dispatcher.sh`. It runs the original notify command, such as Codex Computer Use `turn-ended`, and then runs `.devguard/hooks/codex-notify.sh` when present in the current project. The config backup is written to `~/.codex/config.toml.devguard-backup-YYYYMMDD-HHmmss`; restore that file to uninstall.

## Hook Verification

Installed hooks do not prove that the agent runtime has called them. Verify hook activation with:

```bash
dev-guard doctor --hooks --dry-run
dev-guard doctor --hooks
dev-guard doctor --agents
dev-guard status
```

`doctor --agents` shows Claude Stop Hook, Codex notify, Codex Stop Hook, Codex JSONL listener, and manual fallback status. `doctor --hooks --dry-run` checks files, permissions, config commands, command targets, and existing logs without running hooks. `doctor --hooks` directly executes the hook scripts and can run `dev-guard done` and `dev-guard status`.

Codex can require separate project trust and hook definition trust. If Auto Mode does not complete after `STATUS: ready_for_done`, open Codex TUI and run `/hooks` to review/trust the dev-guard Stop hook.

Claude Code hooks require Claude Code to be installed and the project `.claude/settings.json` to be loaded. Confirm actual execution through `.devguard/logs/claude-hook.log` and `dev-guard status`.

If hook runtime execution is not verified yet, use the manual fallback:

```bash
dev-guard done
```

If the terminal appears stuck at `ready_for_done`, run `dev-guard status`. Pending files may already be cleared by an external hook/notify or manual `done`; the watcher will refresh its display from runtime state.

## Context Overflow Recovery

If Claude/Codex stops because the context window is full:

```bash
dev-guard handoff
```

Start a new Claude/Codex thread and attach or ask it to read:

```txt
.devguard/reports/project-handoff.md
```

The resume file is intentionally compressed. It is meant to get the next agent oriented in 1-2 minutes, not to preserve the full history.

## Options

```bash
dev-guard watch --manual
dev-guard watch --stable-after 10
dev-guard watch --depth 4
dev-guard watch --poll
dev-guard watch --include-lockfiles
dev-guard watch --compact
```

- `--manual`: force Manual Mode even when hooks are installed.
- `--no-auto`: alias for `--manual`.
- `--stable-after <sec>`: wait time before reporting ready state.
- `--depth <n>`: limit watcher depth. Default is `8`.
- `--poll`: use polling, useful when native file watching hits `EMFILE`.
- `--include-lockfiles`: include lockfile changes in watch events.
- `--compact` / `--ultra`: keep output short.

## Excluded Paths

Watch excludes heavy/generated paths:

- `node_modules/**`
- `.git/**`
- `.next/**`
- `dist/**`
- `build/**`
- `coverage/**`
- `.devguard/runtime.json`
- `.devguard/state.json`
- `.devguard/history.jsonl`
- `.devguard/reports/**`
- `.devguard/prompts/**`
- `.devguard/logs/**`
- `.devguard/hooks/**`

Lockfiles are excluded by default from watch events, but git diff analysis in `done` can still see them.

## EMFILE Recovery

On macOS every directory watch of one process shares a single FSEvents stream capped at 4,096 paths; past the cap every watch fails with `EMFILE`. Since 0.14 the watch handles this itself:

- **At start.** When the directories in scope reach the cap, the watch uses **one recursive watch of the project root** instead of one watch per directory. The same ignore rules (`watch.exclude`, verified caches, linked worktrees, `node_modules`, `--depth`) are applied to every event, so nothing extra reaches the task.
- **While running.** If `EMFILE` still happens (a large tree appears later), the watcher is rebuilt once with the recursive watch, and the watch state returns to `READY`.
- `dev-guard status` and the dashboard show it as "one recursive watch of the project root (no per-directory limit)".
- `DEV_GUARD_WATCH_BACKEND=chokidar` keeps the per-directory watcher; `fs-recursive` forces the recursive one; `auto` is the default. Other platforms keep the per-directory watcher.

If you still see `EMFILE: too many open files`, try:

```bash
dev-guard watch --poll
dev-guard watch --depth 4
```

You can also run from a narrower project path or increase the OS file descriptor limit.
