# Command Reference

[English](../README.md) | [한국어](../README.ko.md)

## Main Commands

```bash
dev-guard watch
dev-guard setup [--dry-run]
dev-guard setup --plugin claude|codex|all [--prune-project-entries] | --no-plugin
dev-guard init
dev-guard install-hooks
dev-guard install-hooks --agent claude
dev-guard install-hooks --agent codex
dev-guard install-hooks --agent codex-notify
dev-guard install-hooks --agent codex-notify --install-dispatcher
dev-guard install-hooks --agent all
dev-guard done
dev-guard handoff
dev-guard status
dev-guard reset
dev-guard doctor --hooks --dry-run
dev-guard doctor --hooks
dev-guard doctor --agents
dev-guard doctor --mcp [--json]
dev-guard doctor --plugin [--json]
dev-guard ledger tasks [--older-than <days>] [--json]
dev-guard ledger reconcile [--apply] [--older-than <days>] [--json]
dev-guard privacy scan [--json]
```

- `setup`: optional. Runs the same preparation the first `watch` runs automatically (config, Code Index, Project Knowledge, `AGENTS.md`/`CLAUDE.md` section, Claude Code/Codex MCP, completion hooks, MCP check), prints a summary, and exits without watching. Idempotent and non-interactive; `--dry-run` writes nothing. Never required before `watch`.
- `setup --plugin claude|codex|all`: for projects that use the DevGuard plugin for Claude Code and/or Codex. Records `integrations` in `.devguard/config.json` and leaves out the project-level MCP entry and Stop hook for those clients (the plugin provides them); everything else is prepared as usual. It lists DevGuard entries already in the project that would now run twice; `--prune-project-entries` removes only entries that are exactly DevGuard's own (a hand-edited entry is kept and named). `--no-plugin` returns to project-level entries. A wrong value is a usage error (exit 2) and writes nothing. See [plugins.md](./plugins.md).
- `init`: advanced/recovery — create only the `.devguard` config/templates (no project analysis, no `docs/*` templates). Existing files are not overwritten.
- `watch`: recommended watcher; finalizes via a runtime-verified Claude/Codex Stop hook once one exists, and falls back to its own inactivity-based auto-finalize until then — either way, finalization itself is idempotent, so a hook firing repeatedly (or racing a manual `done`) for the same unchanged code state never produces more than one real completion.
- `install-hooks`: install Claude/Codex completion strategy scripts and supported config.
- `done`: manually process pending changes and generate history, reports, quality verdict, and handoff prompt.
- `handoff`: regenerate only `.devguard/reports/project-handoff.md` from current `.devguard/` artifacts.
- `status`: show pending changes, last processed task, recent history, quality verdict, and next action.
- `reset`: clear pending runtime state only. It preserves `.devguard/state.json` and history.
- `doctor --hooks --dry-run`: inspect hook files, permissions, config commands, and logs without executing hooks.
- `doctor --hooks`: execute hook scripts directly, then report whether logs and status were updated. This can run `done` and `status`.
- `doctor --mcp`: read-only. Lists every DevGuard MCP registration that can serve this project (project `.mcp.json`, project and user `.codex/config.toml`, `~/.claude.json` global and per-project entries, Claude Desktop) and the project each one records into. Errors: a project entry that records into another project (`CROSS_PROJECT`), a user-level entry pinned to one project with `--project`/`cwd` (`USER_LEVEL_PINNED`), a target that is missing or has no `.devguard/`. Warnings: same-name user/project entries (`SHADOWED`), no entry for a client (`NOT_REGISTERED`), and a dev-guard that runs from a development checkout (`DEV_CHECKOUT`: rebuilding it changes every project's MCP, hooks and watch at once). Every finding names its fix; `dev-guard setup` rewrites only the project's own dev-guard entry. Exit 1 when there is an error. Plain `doctor` prints a one-line summary of the same check.
- `doctor --plugin`: read-only. Shows whether the DevGuard plugin is installed, enabled for this project (user setting, then the project's), trusted (Codex Stop hook) and last run, and which version the CLI, running MCP servers, watch, hooks and Desktop Commander shell guard use. Reads Claude Code (`installed_plugins.json` under `$CLAUDE_CONFIG_DIR` or `~/.claude`) and Codex (`config.toml` under `$CODEX_HOME` or `~/.codex`), the project's `integrations`, and DevGuard entries that would run twice next to the plugin, each with its fix.
- `ledger tasks`: read-only. Every task in the ledger by status — `COMPLETED`, `FAILED`, `STOPPED`, `BLOCKED`, `INTERRUPTED` (replaced by later work without `done`), `RESUMED` (a later task continues it), `RECONCILED`, `RUNNING` — and the tasks that were never closed.
- `ledger reconcile`: dry-run by default. Plans closing long-open tasks (no activity for `--older-than` days, default 7) as `INTERRUPTED` (replaced by later work) or `ABANDONED` (no later work). `--apply` appends one `TASK_RECONCILED` event per task (provenance `DERIVED`, with the reason and the replacing task); nothing is deleted or rewritten. Never touched: the current task, a task waiting for approval or running a check, and any task with recent activity. A later `done` of a reconciled task still closes it normally and replaces the label.
- `privacy scan`: read-only. Counts (never values) of emails, tokens, keys and credential assignments still present in `.devguard` records written before 0.15. New records are masked when written; earlier append-only records are kept as they are, and documents generated from them are masked.

## Watch Options

```bash
dev-guard watch --manual
dev-guard watch --stable-after 20
dev-guard watch --depth 8
dev-guard watch --poll
dev-guard watch --include-lockfiles
dev-guard watch --compact
```

`watch` is event-driven for file tracking. It never runs build/test or git commit itself. Completion is idle-time (inactivity-based) ONLY until a Claude/Codex Stop hook is runtime-verified for this project — after that, the hook owns completion and `watch` no longer finalizes from idle state. `--manual`/`--no-auto-complete` disable the idle-time fallback outright, for debugging; they are not required for normal use.

## Usage Modes

### Auto Mode Recommended

```bash
dev-guard install-hooks
dev-guard watch
```

Claude Code uses Stop Hook. Codex should prefer user-level notify when available; Codex Stop Hook remains available but requires `/hooks` trust. A strategy must be runtime verified before Auto Mode should be treated as working.

### Manual Mode Fallback

```bash
dev-guard watch --manual
dev-guard done
```

Use Manual Mode when hooks cannot be installed, trusted, or run. `watch` only accumulates pending changes; the user explicitly runs `done`.

## Hook Commands

```bash
dev-guard install-hooks
dev-guard install-hooks --force
dev-guard status
dev-guard done
dev-guard handoff
```

`install-hooks` creates or updates completion strategy files:

- `.claude/settings.json`
- `.codex/hooks.json`
- `.devguard/hooks/claude-stop.sh`
- `.devguard/hooks/codex-stop.sh`
- `.devguard/hooks/codex-notify.sh`
- `.devguard/hooks/codex-event-listener.ts`

It also checks for the legacy `devguard/` directory. If only the legacy directory exists, it is migrated to `.devguard/`. If both directories exist, dev-guard preserves user data and warns instead of merging automatically.

In a project set up with `setup --plugin`, `install-hooks` (and the first `watch`) leaves out the Claude Code or Codex Stop hook the plugin provides. The plugin's hook runs `dev-guard hook plugin-stop --client claude|codex`, which does the same `done` + `status` and writes the same `.devguard/hook-state/` lines (with `via=plugin`). If the project still registers DevGuard's own Stop hook, the plugin's hook defers to it, so one Stop gives one completion.

Claude Code Stop hooks use `.claude/settings.json` with `hooks.Stop[].hooks[]`. The dev-guard command handler uses `${CLAUDE_PROJECT_DIR}/.devguard/hooks/claude-stop.sh`.

Codex notify is the preferred Codex strategy when the user config can be updated. Official Codex config ignores `notify` in project-local `.codex/config.toml`, so dev-guard only creates `.devguard/hooks/codex-notify.sh` and reports the required user-level `~/.codex/config.toml` step.

Codex has a single user-level `notify` command. If an existing notify is configured, dev-guard must not overwrite it. Use the dispatcher install when you want dev-guard and the existing notify, such as the Codex Computer Use notifier, to run together:

```bash
dev-guard install-hooks --agent codex-notify --install-dispatcher
```

This creates `~/.codex/dev-guard-notify-dispatcher.sh`, backs up `~/.codex/config.toml` as `~/.codex/config.toml.devguard-backup-YYYYMMDD-HHmmss`, and changes `notify` to the dispatcher. The dispatcher preserves the original notify command in `ORIGINAL_NOTIFY=(...)`, forwards all Codex arguments to both commands, and skips dev-guard quietly when the current project has no `.devguard/hooks/codex-notify.sh`.

Uninstall/recovery:

```bash
cp ~/.codex/config.toml.devguard-backup-YYYYMMDD-HHmmss ~/.codex/config.toml
```

Codex Stop hooks use `.codex/hooks.json` with `hooks.Stop[].hooks[]`. The dev-guard command handler resolves from the git root with `"$(git rev-parse --show-toplevel)/.devguard/hooks/codex-stop.sh"`. This strategy requires `/hooks` trust before runtime execution.

`turn.completed` is not a Codex hook event. It belongs to `codex exec --json` JSONL output. `.devguard/hooks/codex-event-listener.ts` is a separate helper for that stream and is not referenced from `.codex/hooks.json`.

Without `--force`, existing Claude settings are merged safely and existing Codex hook settings are left untouched. With `--force`, dev-guard regenerates its scripts and normalizes old dev-guard hook entries while preserving unrelated hook handlers.

Installed hooks still need runtime verification. Codex may require both project trust and hook definition trust. If `watch` reaches `ready_for_done` but no hook log or Last Hook Trigger appears, open Codex TUI and run `/hooks` to review/trust the dev-guard Stop hook. Claude Code hooks require a Claude Code runtime that loads the project `.claude/settings.json`; verify with `.devguard/logs/claude-hook.log` and `dev-guard status`.

Strategy and hook diagnostics:

```bash
dev-guard doctor --agents
dev-guard doctor --agents --fix --dry-run
dev-guard doctor --agents --fix
dev-guard doctor --hooks --dry-run
dev-guard doctor --hooks
```

Use `doctor --agents` to see Claude Stop Hook, Codex notify, Codex Stop Hook, Codex JSONL listener, and manual fallback status. It also checks `~/.codex/AGENTS.md` and `~/.claude/CLAUDE.md` for an obsolete "read DevGuard markdown first" block (`WARN` with file and lines, or `PASS`). `--fix --dry-run` previews the removal without writing; `--fix` asks `Continue? [y/N]` (default No; a non-interactive stdin means No), writes a byte-identical backup next to the file, removes only the recognized block in one pass, and re-runs the detector. Ambiguous text is refused with the lines to review by hand. `watch` and `setup` never edit these files. Use the dry run to inspect file paths and command targets. Use the active check to execute the hook scripts directly; it can run `dev-guard done` and `dev-guard status`. If runtime completion still does not fire, use the manual fallback:

```bash
dev-guard done
```

## Completion Output

`dev-guard done` writes:

- `.devguard/reports/last-run.md`
- `.devguard/history.jsonl`
- `.devguard/reports/history-summary.md`
- `.devguard/reports/decision-candidates.md`
- `.devguard/reports/quality-report.md`
- `.devguard/prompts/next-codex-prompt.md`
- `.devguard/reports/project-handoff.md`

## Handoff Command

```bash
dev-guard handoff
```

`handoff` does not analyze git changes, update history, call an LLM, run tests, or modify source files. It reads the current `.devguard/` artifacts and rewrites only:

- `.devguard/reports/project-handoff.md`

Use it when a Claude/Codex context window overflows and you need a compact resume file for a new thread. The file is organized around `Goal`, `Outstanding`, `Quality`, `Next`, `Changed`, `History`, and `Project`, with the most important section ordered first by quality state.

## Agent Sessions And Execution Governance

Details, limits and the capability matrix: [universal-agents.md](./universal-agents.md).

Agents without an MCP connection to DevGuard (for example ChatGPT or Claude through Desktop Commander) use the shell bridge:

- `dev-guard agent start --task "<request>" [--agent-provider <name>] [--client <name>] [--continue [--task-id <id>] | --takeover] [--parallel] [--read-only]`: open a task; the agent finishes it. While another agent's task is active, the new task runs beside it as a parallel task (its own baseline, checks and finish; JSON `parallel`), unless both would edit the same working tree: then it is refused (`active_session_conflict`, `reason: "same_tree"`, nothing recorded) — use another worktree, `--read-only` (claims no files), or `--takeover` (leaves the other task unfinished). `--continue --task-id <id>` resumes a parallel task after a reconnect (same tree only). A near-duplicate of a recent request gets a `duplicateWarning`.
- `dev-guard lease list [--json]` | `dev-guard lease release <resource> --effect succeeded|failed|unknown [--note <text>]`: deploy/database/infrastructure/publish targets held by a task. A managed command that changes such a target takes its lease and gives it back when its change is known to have ended. A run that only submitted the change (`--async`), was cut off, or whose exit code proves nothing leaves it PENDING, until the holding task or the user records the end (`dev-guard external record --settles <eventId> --service <s> --action <a> --status SUCCEEDED|FAILED`) or releases it; another task's run on the same target is refused under guard/strict (`resource_busy`) and reported under observe. A lease whose holder disappeared is ORPHANED and is never released on time alone: a person checks the target and releases it (refused from an agent shell unless that agent's own task holds it, proven — never by a task id it names: the holding task is open in that shell's own working tree, current or parallel, and was started by the same agent thread, matched by its observed thread id; anything unproven is left to a person; `--effect unknown` is always left to a person), and the release is recorded. PENDING leases follow the same rule.
- `dev-guard agent run --task-id <id> [--kind BUILD|TYPECHECK|TEST|LINT|MANUAL_QA|RUNTIME_SMOKE|CUSTOM] -- <command>`: run a check through the policy and record its exit code as OBSERVED.
- `dev-guard agent exec --task-id <id> [--approval <apr_id>] -- <command>`: run any other command through the policy (push, deploy, migration, …). Exit code 3 with a JSON `refused` reason when it is blocked or waits for approval.
- `dev-guard agent heartbeat --task-id <id>`: mark the session alive (rate-limited to one per minute).
- `dev-guard agent finish --task-id <id> --status PASS|FAIL|STOPPED|BLOCKED|UNKNOWN --reason "<text>"`: close the task.
- `dev-guard agent status [--json]`: sessions, concurrent activity, approvals waiting, policy mode, uncontrolled paths.

Policy and approvals (change policy only from your own terminal: agent shells are refused):

- `dev-guard policy show`: mode, approval and block lists, and what the policy does not control.
- `dev-guard policy check -- <command>`: dry-run the classification of a command.
- `dev-guard approval list | show <id>`: approval requests and their state.
- `dev-guard approval grant <id> [--ttl <minutes>] [--uses <n>]`: approve one request. Needs an interactive terminal without agent markers and the answer `yes`.
- `dev-guard approval deny <id> [--reason "<text>"]`.
- `dev-guard install-hooks --agent claude-policy`: opt-in Claude Code `PreToolUse` hook for the Bash tool.
- `dev-guard install-hooks --agent desktop-commander [--uninstall]`: opt-in Desktop Commander shell guard: a marked block in `${ZDOTDIR:-$HOME}/.zshenv` that puts every zsh command Desktop Commander's remote device runs inside a DevGuard project through the policy, and records it on the remote agent's open task (checks with their exit code). Its file tools are not covered.

Remote MCP over Streamable HTTP (off unless running; 127.0.0.1 by default):

- `dev-guard remote token create --label <name> [--scope agent|read] [--ttl-days <n>]`: shown once; only its hash is stored.
- `dev-guard remote token list | revoke <id|label>`.
- `dev-guard remote serve [--port <n>] [--allow-non-loopback --public-host <name>]`.
- `dev-guard remote status`.
- `dev-guard remote stdio [--project <dir>] [--scope agent|read] [--label <name>]`: the same tools over stdio for a relay that starts a local command, such as OpenAI's Secure MCP Tunnel (`tunnel-client init … --mcp-command "dev-guard remote stdio --project <dir>"`, then `tunnel-client run --profile <name>`). No port, no token: access is the relay's. Setup: [universal-agents.md](./universal-agents.md#dev-guard-remote-stdio-for-a-relay).

External service records:

- `dev-guard external adapters`: available and planned adapters.
- `dev-guard external reconcile [--apply]`: lists earlier records that claim more than the command's exit code proved (for example an `--async` submit recorded as `SUCCEEDED`); `--apply` appends corrections and changes no record.
- `dev-guard external record --service <name> --action <what> --status REQUESTED|SUCCEEDED|FAILED|UNKNOWN [--settles <eventId>] [--target] [--ref] [--detail] [--task-id]`: AGENT_REPORTED.
- `dev-guard external observe --adapter fixture --file <observations.json>`: API_OBSERVED (test adapter).

Diagnostics: `dev-guard doctor --governance [--json]` (also included in plain `dev-guard doctor`), including the shell guard state.

Argument safety: an unknown or mistyped command, an unknown option, a whole command line passed as one argument (`dev-guard "$c"`, or zsh's unsplit `$c`), or a stray argument after a fixed-argument command exits 2 and writes nothing. `dev-guard --version` prints the CLI version.

## Advanced / Legacy Commands

These commands remain available but are no longer the main onboarding path:

- `dev-guard "<requirement>"`: generate a task and compact prompt through the older task flow. Only text that reads as a request runs it; text that starts with a command word or contains a flag is refused. `dev-guard self "<requirement>"` always runs it.
- `dev-guard task-ai "<requirement>"`: AI-backed task generation.
- `dev-guard prompt`: generate a prompt from current project context.
- `dev-guard check --local`: run local scope checks directly.
- `dev-guard review --heuristic`: run local heuristic review directly.
- `dev-guard review`: provider-backed review when configured.
- `dev-guard fix-prompt`: generate a fix prompt from review output.
- `dev-guard report --compact`: print a compact handoff summary.
- `dev-guard scan`: build `.devguard` project memory cache.
- `dev-guard refresh`: incrementally update project memory cache.
- `dev-guard update`: preview managed docs update candidates.
- `dev-guard update --write`: write managed docs blocks only.
- `dev-guard doctor`: print config/provider/git/runtime diagnostics.
- `dev-guard telemetry`: print privacy-safe drift telemetry summary.
- `dev-guard configure ai`: configure provider/model.
- `dev-guard config set`: update config values.

Locale can be pinned for user-facing output:

```bash
dev-guard config set locale ko-KR
dev-guard config set locale en-US
```

The dashboard, quality report, and project handoff follow this locale. The dashboard language toggle persists the same setting. AI-facing prompts such as `.devguard/prompts/next-codex-prompt.md` stay in English.

OpenAI API keys are optional; the core workflow makes no OpenAI calls. AI is an explicit opt-in for `task-ai`, `review`/`fix-prompt`, and the optional `done` Quality Report summary:

```bash
dev-guard configure ai --provider openai --model gpt-4o-mini
dev-guard config set openaiApiKey <key>   # or: export DEV_GUARD_OPENAI_API_KEY="<key>"
```

`OPENAI_API_KEY` is also read as a key source for AI commands, but on its own it does not enable the `done` AI summary.

Stored keys are never printed. If you store a key in `.devguard/config.json`, keep that file out of git.

## Development Helpers

These are mostly for developing dev-guard itself:

- `dev-guard self "<requirement>"`
- `dev-guard self-check`

## Help

```bash
dev-guard --help
dev-guard help advanced
```
