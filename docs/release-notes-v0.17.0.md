# DevGuard v0.17.0 — Claude Code and Codex plugins (release candidate)

`@dev-guard/cli` 0.17.0-rc.0 / `@dev-guard/core` 0.12.0-rc.0 (unchanged). Plugins 0.17.0-rc.0 for Claude Code and Codex, distributed from this repository's marketplace.

DevGuard now has an official plugin for **Claude Code** and one for **Codex**. Both are thin launchers over the same `dev-guard` CLI. Each provides DevGuard's MCP tools, a Stop hook that records each turn's completion, and three skills (`workflow`, `setup`, `status`). Everything they record goes into the project's own `.devguard/`, the same state the standalone CLI and the other agent use. The plugins contain no analyzer, ledger, verifier or policy engine. Setup, migration, compatibility, troubleshooting, uninstall and limits are in the [plugin guide](./plugins.md).

**Upgrading from npm `latest` (0.13.0):** read [v0.14.0](./release-notes-v0.14.0.md), [v0.15.0](./release-notes-v0.15.0.md) and [v0.16.0](./release-notes-v0.16.0.md) too. 0.17.0-rc.0 contains every change of 0.16.0-rc.1 (lease release ownership included). 0.16.0-rc.1 is on npm under `next`, and 0.17.0-rc.0 replaces it there. There is no separate 0.16 publish.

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
- `dev-guard install-hooks` with no agent (or `--agent all`) leaves out the agents the project serves through the plugin, as setup and watch do, so it never undoes a migration. `--agent claude|codex` still installs, and the output notes that the plugin's Stop hook defers to that hook. (Found in the release verification: a bare `install-hooks` re-registered the Claude Code Stop hook.)
- `dev-guard setup --no-plugin` re-registers DevGuard's Stop hook for each agent that was on the plugin, merged next to the user's hooks. Before, it restored only the MCP entries, and setup's summary still said "Completion hook: ready". The summary now reports a hook as ready only when the agent config names DevGuard's Stop script. (Found in the release verification.)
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

- **Tests:** build plus the CLI suite: 661 tests, 661 pass, including 23 new plugin tests. Hosted CI: macOS on Node 22 and 24 (required) green. On Ubuntu (experimental), every plugin test passes; 5 watch/timing tests fail there, the same 5 as on `main`.
- **From GitHub (2026-12-23):**
  - Claude Code and Codex both added the marketplace from `projectbom/dev-guard` (release branch ref) and installed byte-identical plugin files. They updated to a bumped version pushed to a throwaway branch, then uninstalled and removed the marketplace cleanly.
  - The README's new-user path worked from a fresh clone.
- **Real Codex model turns (Codex CLI 0.157, separate login and home, hook trusted by the user in `/hooks`):**
  - The plugin's MCP tools bound to the project through the thread's rollout, and `npm test` was MATCHED.
  - The plugin Stop hook (`via=plugin`) closed the task.
  - In plain `codex exec`, MCP calls were refused by Codex's approval policy. The CLI fallback worked, and the Stop hook did not close the task twice.
- **Migration and rollback** of a project set up by CLI 0.13.0, with real Claude Code sessions:
  - With the old project entries still registered, the plugin Stop hook deferred and there was one completion.
  - After `--prune-project-entries`, there was one DevGuard MCP server and the plugin Stop hook closed the task.
  - `setup --no-plugin` restored the project entries byte-identical.
  - CLI 0.16.0-rc.1 and 0.13.0 then worked on the same `.devguard/`.
- **Black-box install smoke** of the packed CLI: 32/32, including the 0.16.0-rc.1 lease ownership checks (another task's agent shell, and a same-tree `--task-id`, cannot release a lease).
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

- **GitHub installs were verified from the release branch ref.** The unpinned `projectbom/dev-guard` form reads the default branch, which carries the plugins once this release is merged.
- **Not run:** desktop apps (Claude desktop, ChatGPT/Codex desktop) and Windows. Linux is covered only by the automated plugin tests on hosted Ubuntu CI. No real agent session was run on Linux.
- **`codex exec` with approval policy `never`** refuses MCP calls, which is Codex behaviour. Use the CLI there, or `--approve-for-me`.
- **Not submitted to a public plugin directory.** OpenAI's public plugin directory does not accept plugins with lifecycle hooks and limits local MCP to approved partners. Claude Code's official marketplace needs a separate submission.
- **Cloud sessions:** plugins do not run in Claude Code on the web or in ChatGPT/Codex cloud tasks. Work done only there stays `NOT_OBSERVABLE` until it reaches a local worktree.
