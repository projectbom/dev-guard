# DevGuard v0.14.0 — Universal Agents and Execution Governance (release candidate)

`@dev-guard/cli` **0.14.0-rc.0**. `@dev-guard/core` is unchanged (0.11.0, not republished).

**Status:** release candidate. Nothing is tagged or published to npm.

DevGuard keeps one project state for every AI agent that works on a project:

- Codex and Claude Code locally;
- ChatGPT or Claude through Desktop Commander's remote device;
- MCP clients over Streamable HTTP or behind a relay.

On the paths it manages, it applies an execution policy with user approvals. Details and limits: [universal-agents.md](./universal-agents.md).

## Highlights

- **Universal compatibility (provider-independent core).**
  - **Support matrix.** `dev-guard agent support [--json|--markdown]` lists every AI client and environment (Codex CLI/app/IDE, ChatGPT through Desktop Commander or a connector, Claude Code, Claude Desktop, claude.ai/mobile/Cowork connectors, any MCP client, any shell agent, watch only) against nine capabilities, each `VERIFIED`, `SUPPORTED_NOT_TESTED`, `PARTIAL`, `UNAVAILABLE` or `BLOCKED` with its evidence (real client, dogfood, real server, server test, docs). It overlays what is actually set up on this machine; a client never shows as connected from the table alone. The docs table is generated from the same source and a test keeps it in step. `doctor --governance` and the dashboard's Agents panel point to it.
  - **New clients without core changes.** Any client names itself with `DEV_GUARD_AGENT_PROVIDER` / `DEV_GUARD_AGENT_CLIENT` (shell or MCP server entry `env`), recorded as AGENT_REPORTED and never above an observed marker.
  - **Codex policy hook (opt-in).** `install-hooks --agent codex-policy` adds a Codex `PreToolUse` hook for its Bash tool to `.codex/hooks.json` (merged, `--uninstall` removes only it). After you trust it with `/hooks`, guard/strict deny a risky command with an approval id (Codex hooks have no "ask"). Verified with real Codex: a fake deploy was refused before it ran. Fail-open if the hook errors, as Codex defines.
- **Watch: no more EMFILE on large macOS projects.** When the directories in scope reach the 4,096-path FSEvents cap, or `EMFILE` happens while running, the watch switches to one recursive watch of the project root with the same ignore rules, and reports `READY` instead of `DEGRADED`. `DEV_GUARD_WATCH_BACKEND=chokidar` restores the old watcher.
- **Watch: a copied source tree no longer pins a CPU core (bug fix).** Every watcher event used to read, parse and rewrite `runtime.json` and re-render the console block. A copied source tree is thousands of events, and on the dogfood project `runtime.json` is 5.2 MB. Events that queue while one batch is handled now go into the next batch, with one runtime write and one render per batch. On an empty-file mirror of the dogfood project (8,415 directories, 52,116 files) three copies of a 286-directory, 1,620-file tree took ~3.5 min at 100 % CPU before, with an empty `runtime.json`. With the dogfood project's real 5.2 MB `runtime.json` they now take 3.9 s (1.9 s CPU); removing them takes 1.3 s CPU. Every path is still recorded. At most 50 `change:` lines are printed per batch.
- **Watch: auto-finalize no longer stalls on a vanished temp file (bug fix).** After a project's first completion, a path that no longer exists counts as that completion's own write, not new work (atomic-write and editor temp files). Its event still cancelled the running auto-finalize grace timer, and nothing re-armed it. The watch then waited in `ready_for_done` until the next real edit. Found while verifying the dogfood restart. That project itself was not affected, because its verified Codex Stop hook owns completion there. Projects that rely on the inactivity fallback (no verified Stop hook) were affected. The timer is now cancelled only by new work. A test reproduces the stall on the previous build.
- **`dev-guard mcp --project <dir>`.** For MCP clients that start the server from their own directory (Claude Desktop has no working-directory setting). An unknown `mcp` argument is now a usage error instead of being ignored. [universal-agents.md](./universal-agents.md#set-up-once-then-switch-ais-freely) describes first-time setup versus daily use per client and the standard MCP connection without Desktop Commander.

- **CLI argument safety (bug fix).**
  - **The bug.** An unknown first argument used to run the legacy natural-language task flow. That flow rewrites `.devguard/task.md`, `AI_CONTEXT.md` and the scan caches. On a real project, zsh passed `"agent status --json"` unsplit as one argument and overwrote that project's `task.md`.
  - **Now refused.** These are usage errors (exit 2) decided before any I/O: typos of commands, unknown options, a command line squeezed into one argument, a bare unknown word, stray arguments after `init`, `reset`, `done`, `status` and other fixed-argument commands, and unknown `dev-guard agent` options.
  - **Still works.** Requests such as `dev-guard "add a login page"`. `dev-guard self "<text>"` is the explicit form.
  - **Read-only commands.** These are tested to write nothing: `doctor`, `doctor --governance`, `agent status`, `policy show|check`, `approval list`, `remote status`, `ledger` and help.
- **Desktop Commander, automatic.** Desktop Commander has no hook API, so DevGuard works from what it does expose:
  - **Work sessions (read-only, no setup).** From Desktop Commander's own history: calls, commands, checks, written files, and whether the work went through DevGuard (`MANAGED` / `PARTIAL` / `UNMANAGED`). The author stays UNKNOWN, because Desktop Commander does not record the client.
  - **Shell guard (opt-in).** Installed with `install-hooks --agent desktop-commander`. Every zsh command that Desktop Commander's remote device runs inside a DevGuard project passes the execution policy **before it runs**. In guard/strict mode, a risky command is held for the user's approval. With a remote task open, activity and checks' real exit codes are recorded automatically, without the agent wrapping anything. Its file tools are not covered.
- **Several agents, one project.**
  - **Handoff.** Codex → ChatGPT → Claude Code carries the outcome, next intent and checks forward.
  - **Conflicts.** `agent start` refuses to silently replace another agent's active task (`active_session_conflict`). `--continue` takes that task over; `--takeover` starts new work and leaves it unfinished.
  - **Duplicates.** A near-duplicate request gets a warning.
- **ChatGPT without a public server.**
  - **`remote stdio`.** `dev-guard remote stdio` serves DevGuard's remote tool set over stdio for OpenAI's Secure MCP Tunnel (`tunnel-client --mcp-command`), which connects outbound only.
  - **`--project <dir>`.** `tunnel-client` starts the command from its own directory, so `remote stdio` names the project explicitly.
  - **Setup.** Documented against OpenAI's tunnel-client README and Secure MCP Tunnels guide (2026-12-10): `tunnel-client init … --mcp-command`, then `run --profile`, with the runtime key in `CONTROL_PLANE_API_KEY`. The earlier `tunnel-client run --mcp-command` line was wrong.
  - **Authentication.** ChatGPT offers "OAuth", "No authentication" or both. Behind the tunnel, DevGuard is used without authentication: the tunnel's RBAC and the workspace decide who can reach it, and its tools touch only `.devguard`. DevGuard never serves unauthenticated on a public URL.
  - **OAuth.** OAuth itself is not implemented.
- **Dashboard.** The Agents panel now shows:
  - Desktop Commander sessions, with file-change detection, task link and execution control as separate facts;
  - the shell guard's state;
  - a **Control scope** list: per path, whether DevGuard records, enforces or does not control it.
- **Doctor.** `doctor --governance` reports the shell guard (installed / not / stale) and the relay path. Stale now also covers a node path that no longer exists (e.g. after a node upgrade), which silently switched the guard off.
- **Strict mode fixes (found by the control-path measurement).**
  - **Wrapper shells.** Strict mode used to check only the first program against `policy.allow`. Behind the Desktop Commander guard every command arrives as `zsh -l -c '…'`, so strict held even `git status`. A shell's inline script is now judged by the programs inside it.
  - **Package scripts.** A package script that does not exist when the command is evaluated, or that an earlier command of the same line rewrites (`npm pkg set scripts.x=… && npm run x`), is now `UNVERIFIABLE` instead of assumed safe.
- **Also in this release** (from the earlier RC draft):
  - agent sessions derived from the ledger;
  - the `observe` / `guard` / `strict` policy with deterministic classification;
  - approvals bound to the exact command, granted only from a person's own terminal;
  - the opt-in Claude Code Bash hook;
  - the loopback remote MCP endpoint with hashed bearer credentials;
  - external-service evidence levels.

## Project identity fix (found by the real ChatGPT E2E)

The first real ChatGPT + Desktop Commander run on the throwaway project (policy `guard`) answered `cd <project> && dev-guard policy show` with **another project's** `observe` policy, and `agent status` listed that project's sessions. Release blocker; fixed before any release.

**Cause.** The Desktop Commander remote had been started with `npx @wonderwhy-er/desktop-commander remote` in another project weeks earlier. npm sets `INIT_CWD` to the directory a command was started from, and every remote shell inherited it. The CLI chose its project as `INIT_CWD || cwd`, so the inherited directory won over the directory the command ran in. The shell guard was not involved: it skips `dev-guard …` commands, and its own lookup uses the command's directory.

**What changed.**

- **The working directory decides.** `INIT_CWD` only re-roots the CLI from a package directory up to the workspace it was started from (`pnpm --filter <pkg> …`). That happens only when the working directory is inside `INIT_CWD`, `INIT_CWD` is itself a project (`.git` or `.devguard`), and no separate tree lies in between: no nested repository, linked worktree or `.devguard/config.json`. Paths are compared by real path, so `/tmp` and `/private/tmp`, or a symlink, name the same directory. Nothing falls back to another or a recent project.
- **Every `cd` of a Desktop Commander script is followed**, not only a leading one. A script can run commands in more than one project. It can also change directory in a way that cannot be followed without running it: `cd $X`, `cd -`, `pushd`, or a `cd` inside a subshell, pipeline or condition. In both cases the script is stopped (`refused: "ambiguous_project"`, exit 3) when any project involved is guard or strict. Involved projects are the ones its commands run in, the ones such a `cd` names (a literal path or an exported variable), and the shell's start directory. When every project involved is observe, the script runs and is recorded in no project, rather than in the wrong one.
- **Where the shell starts.** The guard trusts `$PWD` only when it is really the shell's directory.
- **Diagnostics.** `policy show` and `agent status --json` name the project that answered. `doctor` and `doctor --governance` show how the root was found, including an `INIT_CWD` that was ignored and why.
- **Codex notify wrapper.** The generated wrapper tries `$PWD` before `INIT_CWD`, and uses `INIT_CWD` only when `$PWD` is inside it. An installed wrapper changes only when it is reinstalled. It reads the payload's `cwd` first, so `INIT_CWD` was a late fallback there.

**Not followed** (unchanged limits, now written down): a `cd` inside a nested shell (`zsh -c "cd …"`), tool flags that act elsewhere (`git -C`, `pnpm --dir`), and variables assigned inside the script itself. A `cd $X` from an observe or unmanaged directory, to a place not named by an exported variable, cannot be traced to a project.

**Ledger check (read-only).** The dogfood project's ledger has no event from the E2E session. Its one Desktop Commander `POLICY_DECISION` that day (09:55Z) is a command that itself `cd`s into the dogfood project. It has no approvals. The E2E commands were read-only lookups.

## Verification

| Kind | Result |
| --- | --- |
| Unit + integration tests | **596 / 596 PASS**: 9 for project identity and policy isolation (an observe and a guard project, `cd` across them from a shell started in the other with its `INIT_CWD` inherited, separate repositories, a linked worktree, a symlink, `/tmp` vs `/private/tmp`, concurrent shells, approval and ledger isolation, `--project` against the real working directory). The three end-to-end ones were also run against the previous build and all fail there, the first with exactly the E2E's wrong `observe`. The 587 before them: the 566 earlier tests, plus 5 for argument dispatch, 8 for Desktop Commander, conflicts and relay, 1 for strict-mode shell wrappers and package scripts, 1 for the Codex policy hook, 2 for the client support matrix and generic self-identification (now also `mcp --project`), and 4 for the recursive watch backend, burst batching and the auto-finalize stall (both new watch tests fail on the previous build) |
| MCP SDK tests | PASS: stdio, Streamable HTTP and `remote stdio` exercised with the MCP SDK client inside the suite |
| End-to-end run on a throwaway project (`packages/cli/scripts/e2e-universal-agents.mjs`) | 2026-12-11 full run: 16 of 17 PASS, with step 11 (real Codex) FAIL: `codex exec` refuses MCP tool calls that need approval. With the throwaway server's tools pre-approved (`--codex-model gpt-6-sol`, `--no-claude`): 13 PASS, the real Codex step included |
| Dogfood project watch, restarted on this RC (2026-12-11) | The 0.13.0 watch had been DEGRADED since 2026-12-09 22:34:06 KST. That is when its log has the first EMFILE (4,140 errors at once); the log has none before. Since then no directory watch worked, so new files and folders went unseen. The cause was a 286-directory source copy that pushed the scope past the 4,096 cap. On restart, the scope was 8,415 directories, so the RC chose the recursive watch: READY, 0 errors, 79 fds, idle ≈0.24 s CPU/min, RSS 175–200 MB. Live probes in a gitignored folder: a new directory, file and edit were seen, and a 2,462-file copy was recorded as exactly the 1,906 in-scope paths in 1.75 s of CPU. A deletion was not recorded (see "Not in this release"). Dashboard and record agree (READY, recursive). The ledger was kept byte for byte and only appended to. During the outage, 17,342 files changed in scope, all gitignored per-task copies; Git-visible work was covered by 26 Stop-hook completions and 110 Git Observer events, so nothing needed replaying |
| Real ChatGPT (web/mobile) through Desktop Commander's cloud relay | **FAIL, then fixed; rerun needed.** The first run (on `f430bba`) found the project identity defect above. The fix is verified locally in a real `zsh -l -c` with the installed guard and the remote's inherited environment: the throwaway project answers `guard`, 0 sessions, nothing from the other project, and neither ledger changed. The real ChatGPT run has not been repeated |
| Real ChatGPT through Secure MCP Tunnel | **NOT TESTED**: needs an OpenAI Platform tunnel, a runtime key and workspace association. `tunnel-client` is not installed here |
| Desktop Commander guard: execution-path matrix | Measured in guard and strict mode, from zsh, sh/bash/nested shells, inline code, `eval`, npm scripts and a non-zsh shell: [universal-agents.md](./universal-agents.md#which-execution-paths-are-controlled-measured) |
| Real Claude web/desktop custom connector | **NOT TESTED**: needs a public HTTPS URL |
| Real Codex desktop app (dogfood, 0.14 RC) | **PASS** for context, task close by its Stop hook, OBSERVED checks and handoff, from the dogfood project's own sessions (originator `Codex Desktop`). Identity is reported, not observed: the app's MCP server has no `CODEX_THREAD_ID`. Its policy hook was not run. The Codex IDE extension is not tested |
| Real Codex CLI | **PASS** (Codex CLI 0.157.0, `gpt-6-sol` for the run only). The configured `gpt-6.1-sol` is not in this account's model catalog (`codex debug models`); the user's config was not changed. `codex exec` needs `mcp_servers.<name>.default_tools_approval_mode="approve"` (or an interactive approval) for DevGuard's tools |

End-to-end steps:

- **Real Claude Code (stdio MCP).** Claude Code 2.1.197 (`claude -p`) started a task over stdio MCP and recorded its outcome. It was attributed `claude` / OBSERVED, `mcp-stdio`. **Real client: PASS.**
- **Real Desktop Commander 0.3.4 server.** It ran in remote mode, with an MCP client sending the remote device's `_meta` in place of ChatGPT's relay:
  - `agent start` through `start_process` received the previous agent's outcome;
  - a `write_file` edit was seen by `dev-guard watch` and linked to the remote task's session;
  - the tests, run as a plain command, were recorded as `OBSERVED` PASS on that task;
  - a production deploy and a force push were held for approval and did not run;
  - `agent finish` and the Handoff carried the next intent.
- **Resume.** Real Codex (`codex exec`, stdio MCP) resumed with that outcome and next intent.
- **Real Claude Code (remote MCP).** Claude Code called `dev-guard remote serve` over Streamable HTTP with a bearer credential. **Real client: PASS.**
- **Dashboard.** `/api/overview` showed both sessions, the Desktop Commander session (`PARTIAL`, linked, `ENFORCED_SHELL_ONLY`) and the control scope.

## Measurements

| Check | Result |
| --- | --- |
| Shell guard, per Desktop Commander remote command | Dogfood project (5.5 MB ledger, read-only, an allowed command): ~0.8 s before the speed-up → **~135 ms** (130–150 ms, 5 runs), through a slim hook entry. Through the full CLI (`dev-guard hook dc-shell start`): ~240 ms. A recognised check adds one more call when it ends. Other shells: no measurable cost |
| Dogfood project, Desktop Commander history (7 days) | 330 project calls, 0 through DevGuard. All 357 `start_process` calls in the history used the default zsh shell, so the guard would have covered them all; 9 `write_file` calls would not |
| `agent status --json` on the dogfood project (read-only) | 0.68 s |

## Not in this release (stated, not hidden)

- **OAuth 2.1 is not implemented.**
  - ChatGPT cannot use DevGuard's bearer-protected HTTP endpoint (it does not send custom API keys).
  - Use the Desktop Commander bridge, or `remote stdio` behind Secure MCP Tunnel.
- **Execution control is partial, never complete.** Not covered:
  - Desktop Commander's file tools, a non-zsh `shell`, and `interact_with_process` input;
  - in guard mode: inline code (`node -e`), `eval`, variables as commands and package scripts defined in the same line. These are recorded as `UNVERIFIABLE`; only strict holds them;
  - subprocesses a program starts on its own;
  - agent-marker and TTY checks against a process that removes the markers or allocates a pseudo-terminal: they stop ordinary tool use, not a hostile process;
  - Codex's own shell tool unless the codex-policy hook is installed and trusted; `apply_patch` and MCP tools always;
  - editor writes, service consoles and other MCP servers.
- **Concurrent agents are refused or reported, not tracked in parallel.** MCP `prepare_task_context` is not refused (its schema is unchanged), and files are not attributed per agent.
- **A deletion after a completion is not a pending change in the watch.** The event arrives, but a missing path cannot be told apart from a temp file, so it is dropped (unchanged from 0.13). `dev-guard done` still lists deletions of tracked files from `git status`. A follow-up can count a missing path as a change when Git tracks it.
- **Completion of a huge untracked change set is slow.** `dev-guard done` clusters the diff by matching each changed file against every "Untracked file" line (`@dev-guard/core`, unchanged in this release). With thousands of pending untracked files and no `.gitignore` (52,116 untracked files, 5,719 pending on the mirror) it ran for more than 5 minutes. With the dogfood project's real `.gitignore` and tracked set it takes 0.9–1.2 s, including a 1,620-file copy into an untracked, not ignored folder.
- **The legacy `task.md` overwritten on the dogfood project was not restored.** No copy exists in the ledger, history, Git or a backup, so it was not reconstructed.

## Compatibility

- **Ledger.** New event types (`AGENT_ACTIVITY`, `POLICY_DECISION`, `APPROVAL_*`, `EXTERNAL_ACTIVITY`) are ignored by older builds. The policy `path` gains `dc-shell`, and the transport gains `mcp-tunnel`.
- **Defaults are unchanged.** Policy mode is `observe`, the remote endpoint is off and the shell guard is not installed. No network calls, no API key.
- **Project root.** An inherited `INIT_CWD` no longer overrides the working directory (see "Project identity fix"). It is used only when the working directory is inside it. A tool that starts `dev-guard` in a directory outside the project it means, naming the project only through `INIT_CWD`, now acts on the directory it runs in.
- **CLI.** A mistyped command, or text that looks like a command line, that used to run the legacy task flow now exits 2. Quote real requests, or use `dev-guard self "<text>"`.
- **MCP.** The four MCP tool schemas are unchanged.

## Upgrade and rollback

A global `dev-guard` that runs a checkout's `dist/` picks up a rebuild for every *newly started* process: CLI commands, hooks and MCP servers. A running `dev-guard watch` keeps the code it loaded until it restarts.

1. **Before.**
   - Note the running watch's version: `dev-guard status` (`watch` line) or `.devguard/state/watch-process.json` (`cliVersion`).
   - Check that no agent task is active: `dev-guard agent status`.
   - Copy `.devguard/config.json`.
2. **Upgrade.** Build or install 0.14.0-rc.0, then restart the watch at a quiet moment: `launchctl kickstart -k gui/$UID/<label>` for a LaunchAgent, or Ctrl+C and `dev-guard watch`. Old MCP servers pick up the new code when their client restarts them.
3. **Verify.** `dev-guard --version`, `dev-guard doctor --governance`, `dev-guard agent status`.
4. **Rollback.** Check out or install 0.13.0 and rebuild, restart the watch the same way, and run `install-hooks --agent desktop-commander --uninstall` if the guard was installed. The ledger needs no migration in either direction: 0.13 ignores the 0.14 event types.

## Release steps still open

1. User-side tests:
   - ChatGPT web/mobile through Desktop Commander, with the prompt in the final report;
   - optionally, Secure MCP Tunnel with the user's OpenAI Platform tunnel.
2. Tag and publish, only with explicit approval:
   - npm `latest` is 0.13.0. A release candidate goes out under a prerelease dist-tag, so `npm i -g @dev-guard/cli` keeps installing 0.13.0:
     `cd packages/cli && pnpm publish --tag next --access public` (pnpm rewrites `workspace:*` to core 0.11.0). `--tag next` is mandatory: without it npm publishes under `latest`, prerelease or not. An earlier version of this note said npm refuses that; npm 10.9.0 does not. 0.14.0-rc.0 was never published; its changes ship in 0.15.0-rc.0, and the procedure is now [releasing.md](./releasing.md).
   - Check afterwards: `npm dist-tag ls @dev-guard/cli` shows `latest: 0.13.0` and `next: 0.14.0-rc.0`. A tester installs it with `npm i -g @dev-guard/cli@next`.
   - `latest` moves only with the final 0.14.0: `npm dist-tag add @dev-guard/cli@0.14.0 latest`.
   - Publishing needs a valid npm login (`npm whoami` answered E401 on the release machine on 2026-12-11).
