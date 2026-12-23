# DevGuard v0.17.0 — Claude Code and Codex plugins (release candidate)

`@dev-guard/cli` 0.17.0-rc.0 / `@dev-guard/core` 0.12.0-rc.0 (unchanged). Plugins 0.17.0-rc.0 for Claude Code and Codex, distributed from this repository's marketplace.

DevGuard now has an official plugin for **Claude Code** and one for **Codex**. Both are thin launchers over the same `dev-guard` CLI. Each provides DevGuard's MCP tools, a Stop hook that records each turn's completion, and three skills (`workflow`, `setup`, `status`). Everything they record goes into the project's own `.devguard/`, the same state the standalone CLI and the other agent use. The plugins contain no analyzer, ledger, verifier or policy engine. Setup, migration, compatibility, troubleshooting, uninstall and limits are in the [plugin guide](./plugins.md).

**Upgrading from npm `latest` (0.13.0):** read [v0.14.0](./release-notes-v0.14.0.md), [v0.15.0](./release-notes-v0.15.0.md) and [v0.16.0](./release-notes-v0.16.0.md) too. 0.16.0-rc.1 was tagged on GitHub but not published to npm.

## What is new

### Plugins (`plugins/claude-code`, `plugins/codex`, generated from `plugins/shared`)

- **Launcher** `scripts/dev-guard-plugin.mjs` (Node.js built-ins only). It finds the CLI you installed (`DEV_GUARD_CLI`, else `dev-guard` on `PATH`; never a project's `node_modules`), and refuses a CLI older than 0.17.0-rc.0 with the install command. It never downloads or updates anything. With no usable CLI, the MCP server still starts with one tool, `dev_guard_setup_status`, which explains what to install. The Stop hook never blocks the agent, and outside a DevGuard project it exits without starting the CLI.
- **Claude Code:** `.claude-plugin/plugin.json`, `.mcp.json` (uses `${CLAUDE_PLUGIN_ROOT}`), `hooks/hooks.json` (Stop), skills. Passes `claude plugin validate --strict`.
- **Codex:** `.codex-plugin/plugin.json`, `.mcp.json` (relative path with `cwd: "."`, because Codex 0.157 does not substitute `${PLUGIN_ROOT}` in MCP configs), `hooks/hooks.json` (Stop, with `${PLUGIN_ROOT}`), skills. The Stop hook runs only after the user trusts it in Codex's `/hooks`; DevGuard never writes trust entries.
- **Marketplaces:** `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`, both named `dev-guard`. The repository can be added as a marketplace in either agent.
- `scripts/sync-plugins.mjs` generates both plugin folders and the marketplace files from `plugins/shared` and the CLI version. `--check` reports drift, and the test suite and the release preflight run it.

### CLI (additive; existing commands, MCP tools and files unchanged)

- `dev-guard mcp --workspace claude|codex [--plugin-protocol <n>]`: the plugin's MCP server.
  - Claude Code: binds to `CLAUDE_PROJECT_DIR` (observed).
  - Codex: the server starts in the plugin cache with no project in its environment. Each tool call is bound to the workspace recorded in the calling thread's rollout (`_meta.threadId` → `$CODEX_HOME/sessions/.../rollout-*-<threadId>.jsonl` → `session_meta.cwd` → Git toplevel; observed). When that cannot be observed, the call refuses and records nothing, unless the agent passes an absolute `projectRoot`, which is used as an agent-reported binding.
  - The four tools, their names and schemas are unchanged.
- `dev-guard hook plugin-stop --client claude|codex`: the plugin's Stop hook.
  - It does nothing outside a project set up for DevGuard.
  - It defers to DevGuard's own project Stop hook if the project still registers one, so one Stop gives one completion.
  - Otherwise it runs `done` + `status` like the project hook script. It writes the same `.devguard/hook-state/` lines with `via=plugin`, so watch hands completion to it the same way.
  - Hook input is size-bounded, the session id is sanitized, and child processes get argument arrays.
- `dev-guard setup --plugin claude|codex|all [--prune-project-entries]` / `--no-plugin`.
  - It stores `integrations` in `.devguard/config.json`.
  - setup, watch and `install-hooks` then leave out the project MCP entry and Stop hook for those clients.
  - `--prune-project-entries` removes only entries that are exactly DevGuard's own, and keeps and names hand-edited ones.
  - A wrong value is a usage error (exit 2) that writes nothing.
- `dev-guard doctor --plugin [--json]` (read-only): plugin installed or enabled in each agent, project integrations, duplicate entries, each with its fix.
- `dev-guard agent support`: new rows "Claude Code + DevGuard plugin" and "Codex + DevGuard plugin".
- Plugin protocol 1. The CLI refuses a newer protocol with the update command, and keeps older ones working.

### Repository

- README / README.ko: what DevGuard is for, how it differs, and the three install paths, on the first screen.
- New docs: [plugins.md](./plugins.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).
- [demo/cross-agent](../demo/cross-agent/README.md): a reproducible run of Claude → Codex takeover → STALE after a change → parallel worktrees → deploy-lease conflict, with real CLI commands in a throwaway repository.
- `scripts/release-preflight.mjs` checks that the plugins are in sync.

## Compatibility

- **Existing projects keep working unchanged.** Without `setup --plugin`, setup, watch, hooks and MCP behave exactly as in 0.16. No `.devguard` state is migrated. The only new config key is `integrations`, which older CLIs ignore.
- **Core is unchanged** (0.12.0-rc.0).
- **Rollback:**
  1. Uninstall the plugin.
  2. Run `dev-guard setup --no-plugin`.
  3. Install the earlier CLI.

## Verification

All on macOS:

- **Tests:** build plus the CLI suite: 660 tests, 660 pass, including 22 new plugin tests.
- **Packed CLI:** installed into a temporary prefix, with isolated agent configs and throwaway repositories.
- **Claude Code 2.1.197:**
  - plugin validate (strict); marketplace add; install, details, disable, enable, version update, uninstall and reinstall.
  - A real session with the plugin recorded the task, an observed `npm test` (verification MATCHED), the outcome, and the plugin Stop hook's TASK_CLOSED.
- **Codex CLI 0.157.0:**
  - marketplace add, plugin add, version update, remove, reinstall, disable through `config.toml`.
  - Through `codex app-server`: the plugin hooks are listed (untrusted until trusted), the MCP server lists the four tools, and `prepare_task_context` bound through the thread's rollout. It continued the Claude Code task in the same `.devguard/`.
  - The Stop hook command with Codex-shaped payloads: a foreign thread's Stop did not close the task; the owning thread's did, including from a subfolder.
- **Performance:** no regression against 0.16.0-rc.1 on the same fixture. MCP startup, `prepare_task_context`, `done`, watch startup, RSS and idle CPU are within run-to-run noise. The plugin layer adds about 35 ms at MCP startup, about 170 ms per Stop hook, and 38 ms for a Stop in a non-DevGuard folder. Table: [plugins.md → Cost of the plugin layer](./plugins.md#cost-of-the-plugin-layer).

## Known limitations

- **Codex:** a real Stop hook after a model turn has not been observed yet. Every part up to it was verified without a model call, which avoided refreshing the maintainer's Codex login in an isolated home.
- **GitHub marketplace installs** (`owner/repo`) are unverified until the plugins are on GitHub. The verified path is a local clone.
- **Not run:** desktop apps (Claude desktop, ChatGPT/Codex desktop), Linux and Windows.
- **Not submitted to a public plugin directory.** OpenAI's public plugin directory does not accept plugins with lifecycle hooks and limits local MCP to approved partners. Claude Code's official marketplace needs a separate submission.
- **Cloud sessions:** plugins do not run in Claude Code on the web or in ChatGPT/Codex cloud tasks. Work done only there stays `NOT_OBSERVABLE` until it reaches a local worktree.
