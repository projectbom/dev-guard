# DevGuard plugins for Claude Code and Codex

DevGuard ships an official plugin for **Claude Code** and one for **Codex**. Both are thin layers over the same `dev-guard` CLI: they give the agent DevGuard's MCP tools, a Stop hook that records each turn's completion, and three skills. Everything they record goes into the project's own `.devguard/` folder, the same state the standalone CLI and the other agent use.

- [How it fits together](#how-it-fits-together)
- [Requirements](#requirements)
- [Claude Code plugin setup](#claude-code-plugin-setup)
- [Codex plugin setup](#codex-plugin-setup)
- [Which project the plugin records into](#which-project-the-plugin-records-into)
- [Plugin and CLI together](#plugin-and-cli-together)
- [Migrating an existing DevGuard project](#migrating-an-existing-devguard-project)
- [Compatibility matrix](#compatibility-matrix)
- [Troubleshooting](#troubleshooting)
- [Uninstall](#uninstall)
- [Privacy and security](#privacy-and-security)
- [Known limitations](#known-limitations)
- [How this was verified](#how-this-was-verified)

## How it fits together

```text
                         DevGuard
                            |
               @dev-guard/cli + @dev-guard/core
                            |
       +--------------------+--------------------+
       |                    |                    |
   Codex plugin      Claude Code plugin    Standalone CLI
 (launcher, skills,  (launcher, skills,   (dev-guard watch,
   Stop hook, MCP)     Stop hook, MCP)     setup, done, ...)
       |                    |                    |
       +--------------------+--------------------+
                            |
              <project>/.devguard/  (one ledger per project)
                            |
                     Local dashboard
```

A plugin contains no analyzer, ledger, verifier or policy engine. Its only code is `scripts/dev-guard-plugin.mjs`, a launcher that uses Node.js built-ins only. The launcher:

1. finds the `dev-guard` CLI you installed (`DEV_GUARD_CLI`, else `dev-guard` on `PATH`; never a project's `node_modules`);
2. refuses a CLI older than the plugin's minimum and says which version to install, without downloading anything;
3. hands over to the CLI:

| Plugin part | Runs | What it does |
|---|---|---|
| MCP server `dev-guard` | `dev-guard mcp --workspace <claude\|codex>` | The same four tools as the project MCP server: `prepare_task_context`, `record_validation_result`, `record_task_outcome`, `record_user_decision`. |
| Stop hook | `dev-guard hook plugin-stop --client <claude\|codex>` | Runs `dev-guard done` + `dev-guard status` when a turn ends, exactly like the project hook script. |
| Skills | — | `workflow` (when to call which tool), `setup` (set a project up), `status` (status, doctor, dashboard, handoff). |

In Claude Code the skills are `/dev-guard:workflow`, `/dev-guard:setup` and `/dev-guard:status`, and the tools are `mcp__plugin_dev-guard_dev-guard__<tool>`. In Codex the skills are `dev-guard:workflow`, `dev-guard:setup` and `dev-guard:status`.

The plugin acts only in a project that is set up for DevGuard (`.devguard/config.json` exists). In any other folder, the MCP tools answer that DevGuard is not set up there and write nothing. The Stop hook exits there without touching anything and without starting the CLI: the launcher looks for `.devguard/config.json` in the session folder and its parents first (about 40 ms on the machine below).

## Requirements

- Node.js 22 or newer (CI tests 22 and 24), with `node` on the agent's `PATH`.
- The DevGuard CLI, version 0.17.0-rc.0 or newer:

  ```bash
  npm install -g @dev-guard/cli@0.17.0-rc.0
  ```

  The plugin never installs or updates the CLI for you. Without it, the plugin's MCP server offers one tool, `dev_guard_setup_status`, that returns the install command, and the Stop hook prints the same note in projects that are set up for DevGuard.
- No account, API key, cloud service or network access is needed.

The plugin marketplace lives in this repository: `.claude-plugin/marketplace.json` for Claude Code and `.agents/plugins/marketplace.json` for Codex. Both agents can add it straight from GitHub (`projectbom/dev-guard`), or from a local clone.

## Claude Code plugin setup

1. Add the marketplace and install the plugin (user scope by default):

   ```bash
   claude plugin marketplace add projectbom/dev-guard
   claude plugin install dev-guard@dev-guard
   ```

   From a clone instead: `git clone https://github.com/projectbom/dev-guard.git`, then `claude plugin marketplace add ./dev-guard`. To pin a branch or tag: `claude plugin marketplace add 'projectbom/dev-guard#<ref>'`.

2. Set the project up once, in its root:

   ```bash
   cd my-project
   dev-guard setup --plugin claude
   ```

   This creates `.devguard/` (added to `.gitignore`), the Code Index, Project Knowledge and the DevGuard section in `AGENTS.md` / `CLAUDE.md`. Because the plugin provides Claude Code's MCP server and Stop hook, setup does **not** write `.mcp.json` or a `.claude/settings.json` Stop hook. The choice is saved in `.devguard/config.json` (`"integrations": {"claude": "plugin"}`), so `dev-guard watch` honours it too. Add `--dry-run` to see the plan first.

3. Start a new Claude Code session in the project. Check with `/plugin` (installed and enabled) and `/mcp` (`plugin:dev-guard:dev-guard` connected). Then work as usual: the agent calls `prepare_task_context` at the start of a task, and the Stop hook records completion when each turn ends.

Update, disable, uninstall:

```bash
claude plugin marketplace update dev-guard
claude plugin update dev-guard@dev-guard      # restart Claude Code to apply
claude plugin disable dev-guard@dev-guard
claude plugin enable dev-guard@dev-guard
claude plugin uninstall dev-guard@dev-guard
```

For a one-session try without installing, use `claude --plugin-dir ./dev-guard/plugins/claude-code`.

## Codex plugin setup

1. Add the marketplace and install the plugin:

   ```bash
   codex plugin marketplace add projectbom/dev-guard
   codex plugin add dev-guard@dev-guard
   ```

   From a clone instead: `codex plugin marketplace add ./dev-guard`. To pin a branch or tag: `codex plugin marketplace add projectbom/dev-guard --ref <ref>`.

2. Set the project up once, in its root:

   ```bash
   cd my-project
   dev-guard setup --plugin codex
   ```

   Setup then writes no `[mcp_servers.dev-guard]` to `.codex/config.toml` and no `.codex/hooks.json` Stop hook for this project.

3. **Trust the Stop hook once.** Codex runs plugin hooks only after you review them. Open Codex in the project and trust the DevGuard Stop hook in `/hooks`. Until then, the MCP tools work but turns are not finalized by the hook. `dev-guard watch` falls back to finalizing after file inactivity, or you can run `dev-guard done` yourself.

4. Start a new Codex session. The skills appear as `dev-guard:workflow`, `dev-guard:setup` and `dev-guard:status`.

With `codex exec` (non-interactive, approval policy `never`), Codex refuses MCP tool calls unless they are pre-approved. This is Codex behaviour that applies to every MCP server, and DevGuard does not change it. In that case the agent can still use the CLI (`dev-guard agent start|run|finish`), and the Stop hook still runs. With `codex exec --approve-for-me`, Codex's automatic review approved DevGuard's MCP calls in our runs.

Update, disable, uninstall:

```bash
codex plugin marketplace upgrade dev-guard   # Git marketplaces only: fetches the new revision
codex plugin add dev-guard@dev-guard          # installs the marketplace's current version
codex plugin remove dev-guard@dev-guard
codex plugin marketplace remove dev-guard
```

To disable without uninstalling, set this in `~/.codex/config.toml` (or a trusted project's `.codex/config.toml`):

```toml
[plugins."dev-guard@dev-guard"]
enabled = false
```

That removes the plugin's MCP server, skills and hooks from new sessions. A `-c plugins."dev-guard@dev-guard".enabled=false` command-line override did not disable it in Codex CLI 0.157.

## Which project the plugin records into

An installed plugin runs from the agent's plugin cache (for example `~/.claude/plugins/cache/...` or `~/.codex/plugins/cache/...`). DevGuard never stores anything there. Each request is bound to the project the agent works in:

| Agent | How the project is found | Provenance |
|---|---|---|
| Claude Code | `CLAUDE_PROJECT_DIR`, which Claude Code exports to plugin MCP servers and hooks | observed |
| Codex | The MCP server starts in the plugin cache, with no project in its environment and no MCP roots. Each tool call carries `_meta.threadId`, and the thread's rollout file (`$CODEX_HOME/sessions/.../rollout-*-<threadId>.jsonl`) records the workspace (`session_meta.cwd`). DevGuard uses that directory's Git toplevel. | observed |
| Codex, no rollout (ephemeral thread, a `CODEX_HOME` the server cannot see) | The tool refuses and records nothing. The agent may retry with an absolute `projectRoot`, which is then used as an agent-reported binding. | agent-reported |

Every existing rule still applies inside that directory. The project must be set up. A linked Git worktree records into its main project with its own execution context. An independent clone inside a project is refused. A `projectRoot` outside the bound directory is refused.

For the Stop hook: Claude Code's hook uses `CLAUDE_PROJECT_DIR`, and Codex's hook uses the Git toplevel of the payload's `cwd`. These are the same directories the generated project hooks use.

## Plugin and CLI together

- **One state per project.** Claude Code (plugin or not), Codex (plugin or not) and the CLI all read and write the same `<project>/.devguard/`. A task started in Claude Code can be continued from Codex: `prepare_task_context` shows the previous task, its outcome and its validation. Different projects never share records.
- **Watch.** `dev-guard watch` is optional with the plugins. It keeps the Code Index fresh, runs the Git Observer and serves the local dashboard. Only one watch runs per project. After a plugin Stop hook has succeeded once in a project, watch treats the hook as the completion owner and stops guessing completion from file inactivity (the same rule as for project hooks).
- **One Stop, one completion.** If a project still registers DevGuard's own project-level Stop hook for an agent, the plugin's Stop hook defers to it and only logs `status=deferred`. A second `done` for the same task and code state is also skipped by DevGuard's finalization boundary.
- **Duplicate MCP servers.** If a project still has DevGuard's project-level MCP entry (`.mcp.json` / `.codex/config.toml`) and the plugin is installed, the agent sees DevGuard's tools twice. Both servers bind to the same project and ledger, so nothing is mixed, but it is noise. `dev-guard doctor --plugin` reports it, and the next section removes it.
- **Codex notify.** A user-level `notify` dispatcher installed by `dev-guard install-hooks --agent codex-notify` keeps working. The plugin does not read or change `~/.codex/config.toml`.

## Migrating an existing DevGuard project

Existing `.devguard/` state, validation history and settings are kept as they are. Nothing is converted.

```bash
cd my-project
dev-guard doctor --plugin                                       # what is installed, what would duplicate
dev-guard setup --plugin claude,codex --dry-run --prune-project-entries
dev-guard setup --plugin claude,codex --prune-project-entries
```

`--prune-project-entries` removes only entries that are exactly what DevGuard writes:
- the `dev-guard` server in `.mcp.json` / `[mcp_servers.dev-guard]` in `.codex/config.toml` with DevGuard's `npx --no-install dev-guard mcp` command;
- Stop handlers whose command is DevGuard's generated hook command, in `.claude/settings.json`, `.claude/settings.local.json` and `.codex/hooks.json`.

Your other servers, hooks, permissions and TOML tables are kept. An entry you edited by hand is kept and reported. If a changed file is tracked by Git, setup says so: teammates who use the CLI without the plugin may rely on it, so review before committing. DevGuard's generated scripts in `.devguard/hooks/` stay; they are harmless without a registration.

Afterwards, `dev-guard setup`, `dev-guard watch` and a bare `dev-guard install-hooks` (or `--agent all`) leave the plugin agents' project entries out. Naming the agent, `dev-guard install-hooks --agent claude`, is an explicit request: it installs the project hook, and the plugin's Stop hook then defers to it.

To go back to project-level entries: `dev-guard setup --no-plugin`. It writes DevGuard's MCP entries again and re-registers DevGuard's Stop hook for each agent that was on the plugin, merged next to your own hooks. In our rollback test, the four project files came back byte-identical to the entries a 0.13 setup had committed.

A project used by several people can mix both ways. Plugin users run `setup --plugin …` (the choice is stored in the gitignored `.devguard/config.json` on their own machine), and everyone else keeps the committed project entries. Plugin users then see DevGuard's tools twice, as described above.

## Compatibility matrix

| | Claude Code plugin | Codex plugin | Standalone CLI |
|---|---|---|---|
| Agent versions verified | Claude Code 2.1.197 | Codex CLI 0.157.0 | — |
| Manifest | `.claude-plugin/plugin.json` (passes `claude plugin validate --strict`) | `.codex-plugin/plugin.json` (read by Codex CLI 0.157; the newer portable root `plugin.json` is not used yet) | — |
| Install / list / disable / enable / update / uninstall / reinstall | verified (local and GitHub marketplace) | install, list, version update, remove, reinstall, config disable verified (local marketplace); install, update, remove verified from GitHub | — |
| GitHub marketplace (`owner/repo`) | verified: add, install, update to a new version, uninstall, marketplace remove (from a release branch ref) | verified: add, install, `marketplace upgrade` + add for a new version, remove, marketplace remove (from a release branch ref) | — |
| MCP tools in a real session | verified (real Claude Code sessions; one DevGuard server when the project entries are pruned) | verified in a real model turn (`codex exec --approve-for-me`), bound from the thread rollout | `dev-guard mcp` (unchanged) |
| Stop hook in a real session | verified (closes the task; defers to a project hook that is still registered) | verified: after a real model turn the trusted plugin Stop hook ran `done` and closed the task | project hooks (unchanged) |
| Skills recognized | verified (`claude plugin details`, real session) | verified (`codex debug prompt-input`) | — |
| Desktop app | not tested (Claude desktop) | not tested (ChatGPT/Codex desktop app; plugin hooks are documented for manually installed plugins there) | — |
| Web / cloud sessions | not supported: local plugins are not loaded there | not supported: local MCP and plugin hooks do not run in cloud tasks | NOT_OBSERVABLE for cloud-only work |
| macOS | verified (real sessions) | verified (real model turns) | verified (CI, required) |
| Linux | automated only: the plugin tests (launcher, MCP binding, Stop hook, setup, doctor) pass on hosted Ubuntu CI; no real agent session run | same as Claude Code | experimental CI: 5 watch/timing tests fail on Ubuntu, the same on `main` |
| Windows | not run (the launcher looks for npm's `dev-guard.cmd` layout; untested) | not run | not run, no CI |

Version policy: plugins and CLI ship with the same version number. A plugin needs a CLI at or above its `MIN_CLI_VERSION`. The CLI keeps older plugin protocols working, and refuses a newer protocol with the update command. Public plugin directories: OpenAI's public plugin directory does not accept plugins that contain lifecycle hooks, and local MCP submissions are limited to approved partners. Claude Code's official marketplace requires a separate submission. Neither has been submitted. Distribution is this repository's marketplace.

### Cost of the plugin layer

Measured on an Apple M1 Pro, Node.js 22.10, on a synthetic 2,000-file Git repository, comparing the 0.16.0-rc.1 and 0.17.0-rc.0 CLIs. Each figure is the median of 5 runs.

| | 0.16.0-rc.1 | 0.17.0-rc.0 |
|---|---|---|
| `dev-guard mcp`: spawn → initialize → tools/list | 184 ms | 183 ms |
| `prepare_task_context` tool call | 366 ms | 366–378 ms |
| `dev-guard done`, nothing new / one file changed | 263 / 405 ms | 270 / 407 ms |
| `dev-guard watch` ready, RSS after 5 s, idle CPU | 278–280 ms, 129–130 MB, 0% | 269–288 ms, 129–131 MB, 0% |
| Plugin MCP through the launcher: spawn → tools/list | — | 219 ms |
| Stop hook, one file changed: project script / plugin launcher | — | 673 / 842 ms |
| Plugin Stop hook in a folder not set up for DevGuard | — | 38 ms |

The launcher adds one Node.js start to MCP startup, about 35 ms. The plugin Stop hook adds two Node.js starts, the launcher and the `hook plugin-stop` process, about 170 ms in total. It runs once at the end of each turn. These are local measurements on one machine, not a guarantee.

## Troubleshooting

| Symptom | Check / fix |
|---|---|
| The agent has only `dev_guard_setup_status` | The CLI is missing or too old. Install it with `npm install -g @dev-guard/cli@0.17.0-rc.0`, then restart the session. If `dev-guard` is installed but GUI apps do not see your shell's `PATH`, set `DEV_GUARD_CLI` to the absolute path of `.../@dev-guard/cli/dist/index.js` in the agent's environment. |
| "DevGuard is not set up in …" | Run `dev-guard setup --plugin claude` (or `codex`) in the project root. |
| Codex: "could not observe this Codex thread's workspace" | The thread has no rollout yet (an ephemeral thread), or the server cannot see your `CODEX_HOME`. The agent can retry with an absolute `projectRoot`. |
| Codex turns are not finalized | Trust the DevGuard Stop hook in `/hooks`. `dev-guard doctor --plugin` shows whether a plugin Stop has run in this project. |
| DevGuard tools appear twice | `dev-guard setup --plugin <agent> --prune-project-entries` (see migration). |
| What does the plugin use? | Run the launcher's doctor: `node <plugin dir>/scripts/dev-guard-plugin.mjs doctor --client claude` (or `codex`). It prints the plugin version, the CLI path and version, and `dev-guard doctor --plugin`. |
| Hook log | `.devguard/logs/claude-hook.log` / `codex-hook.log`. Plugin runs carry `via=plugin`. |

## Uninstall

- `claude plugin uninstall dev-guard@dev-guard` / `codex plugin remove dev-guard@dev-guard` remove only the plugin from the agent. Then `claude plugin marketplace remove dev-guard` / `codex plugin marketplace remove dev-guard` if you no longer want the marketplace. Claude Code keeps its own copies of earlier plugin versions in `~/.claude/plugins/cache/` after uninstalling (agent behaviour; nothing loads them), and Codex leaves an empty cache folder.
- Project data is never deleted: `.devguard/`, its ledger, validation history and reports stay. After uninstalling, either run `dev-guard setup --no-plugin` so setup/watch write project-level MCP and hook entries again, or keep the project as is.
- To remove DevGuard from a project entirely, delete `.devguard/` and the DevGuard section between `<!-- dev-guard-section-start -->` and `<!-- dev-guard-section-end -->` in `AGENTS.md` / `CLAUDE.md` yourself. DevGuard does not delete your data.
- The CLI: `npm uninstall -g @dev-guard/cli`.

## Privacy and security

- Local only. The plugins and the CLI make no network calls for these features, and no data leaves the machine. The optional OpenAI summary stays opt-in and is off by default.
- Installing a plugin changes only the agent's own plugin settings. DevGuard's setup changes only the project files listed above, and only DevGuard-owned entries or marker-delimited sections. User-level files (`~/.codex/config.toml`, `~/.claude/settings.json`, shell profiles) are never written by the plugins. `dev-guard doctor --plugin` reads the agents' plugin registries to report what is installed, and never writes them.
- No project code is executed by the plugin. The launcher runs the CLI you installed. It does not run a project's `node_modules` or the project's `.devguard/hooks/*.sh`.
- Hook input is treated as untrusted. The payload is size-bounded (1 MiB) and parsed as JSON. The session id is reduced to `[A-Za-z0-9._:-]` (80 characters max). The `cwd` must be an existing absolute directory. Child processes get argument arrays, never a shell string, so paths with spaces or shell characters are passed as data.
- Thread ids are stored only as hashes. Validation commands and summaries are masked by DevGuard's existing privacy rules.
- Trust stays with the agent. Codex plugin hooks run only after you trust them in `/hooks`, and DevGuard never writes trust entries for you. Claude Code plugin hooks run with your user privileges, like every Claude Code plugin.
- DevGuard's command policy and approvals are guard rails for cooperative agents. They are not a security sandbox.

## Known limitations

- Desktop apps (Claude desktop, ChatGPT/Codex desktop) have not been run. Linux is covered only by the automated tests on hosted Ubuntu CI. Windows has not been run.
- GitHub installs were verified from the release branch (`#<ref>` / `--ref`). The unpinned `projectbom/dev-guard` form reads the default branch, which has the plugins once this release is merged.
- In `codex exec` with approval policy `never`, MCP calls are refused (Codex behaviour); the Stop hook still runs.
- Codex binding falls back to an agent-reported `projectRoot` only when the thread's rollout is not visible.
- `codex plugin marketplace upgrade` works for Git marketplaces only. For a local marketplace, run `codex plugin add dev-guard@dev-guard` again after pulling.
- Plugin hooks and MCP servers do not run in Claude Code on the web or in ChatGPT/Codex cloud tasks. Work done only there is `NOT_OBSERVABLE` until it reaches a local worktree.

## How this was verified

The release candidate was checked on macOS with the packed `@dev-guard/cli` tarball installed into a temporary npm prefix outside the repository, isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME` directories and throwaway Git fixtures:

- `claude plugin validate --strict` (plugin and marketplace). Claude Code install, list, details, disable, enable, version update, uninstall and reinstall.
- A real Claude Code session with the installed plugin. In one turn it ran `prepare_task_context`, edited files, ran `npm test` and recorded it (`verification: MATCHED`, OBSERVED), recorded the outcome, and the plugin Stop hook closed the task in the project.
- Codex: marketplace add, plugin add, version update, remove, reinstall and config disable. Through `codex app-server`: hooks listed as plugin hooks (`untrusted` until trusted), the MCP server connected with the four tools, `prepare_task_context` bound to the workspace from the thread's rollout, and the task continued the Claude Code task in the same `.devguard/`. Plugin Stop hook command with Codex-shaped payloads: a foreign thread's Stop did not close the task, the owning thread's did.
- Launcher with no CLI, an old CLI and the current CLI. Automated tests: `packages/cli/test/agent-plugins.test.js`.
- **2026-12-23, from GitHub** (CLI tarball installed into a temporary prefix; isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME`):
  - Both agents added the marketplace from `projectbom/dev-guard` at the release branch and installed the plugin. The installed files were byte-identical to `plugins/claude-code` / `plugins/codex`. A version bump pushed to a throwaway branch was picked up by `claude plugin marketplace update` + `plugin update` and by `codex plugin marketplace upgrade` + `plugin add`. Uninstall and marketplace removal left both agents with no DevGuard entry.
  - README path for a new user: fresh clone, local marketplace in both agents, `dev-guard setup --plugin claude,codex` in a new project. No project MCP or Stop entry was written, and `doctor --plugin` was OK.
  - Real Claude Code sessions, using the GitHub-installed plugin files. Plugin only: the one DevGuard MCP server was `plugin:dev-guard:dev-guard`, `npm test` was MATCHED, and the plugin Stop hook closed the task. With the project entries a CLI user already had: the plugin Stop hook logged `status=deferred`, the project hook ran once, and there was one TASK_CLOSED.
  - Real Codex model turns, in a separate login and Codex home, with the hook trusted by the user in `/hooks`. `codex exec --approve-for-me` called `prepare_task_context` and `record_validation_result` through the plugin (MATCHED), and the plugin Stop hook (`via=plugin`) closed the task. In plain `codex exec` the MCP calls were refused (approval policy `never`). The agent used the CLI, and the Stop hook ran without closing the task twice.
  - Migration of a project set up by CLI 0.13.0: `doctor --plugin` flagged both duplicates. `setup --plugin claude,codex --prune-project-entries` removed exactly DevGuard's four entries and noted that the files are tracked. Rollback with `setup --no-plugin` restored them byte-identical. CLI 0.16.0-rc.1 and 0.13.0 then ran `done` and `status` on the same `.devguard/`.
- The cross-agent demo, `node demo/cross-agent/run-demo.mjs`, runs the CLI and the plugin Stop hook through Claude → Codex takeover → STALE → parallel worktrees → lease conflict ([demo/cross-agent](../demo/cross-agent/README.md)).
