# Universal Agents and Execution Governance

[English](../README.md) | [한국어](../README.ko.md)

DevGuard keeps one project state for every AI agent that works on a project, on whatever device it runs: Codex and Claude Code locally, ChatGPT or Claude from the web or a phone through Desktop Commander, or an MCP client over HTTP. For commands that go through DevGuard's **managed execution path** it also applies an execution policy and asks the user to approve risky actions.

This page says what each connection can and cannot do. Wherever DevGuard cannot observe or control something, this page says so.

## Architecture

```text
AI agents (Codex, Claude Code, ChatGPT/Claude via Desktop Commander, MCP over HTTP or a relay)
    |
Connections:  stdio MCP  |  `dev-guard agent …` shell bridge  |  Desktop Commander shell guard (opt-in)
              |  remote MCP (Streamable HTTP)  |  `remote stdio` behind a relay (OpenAI Secure MCP Tunnel)
    |
Agent lifecycle (agent-lifecycle.ts) — one start / validate / finish rule set for all channels
    |
Managed execution path (agent-gateway.ts, policy.ts, governance.ts) — policy, approvals
    |
Project ledger (.devguard/events/task-events.jsonl) — the only state store
    |
Verified Project State · Handoff · Quality Report · Dashboard · `dev-guard agent status`
```

**Provider-independent core.** The lifecycle, policy and ledger know nothing about a specific AI. Each client reaches them through an adapter: stdio MCP, remote HTTP MCP, a relay (tunnel), the `dev-guard agent` CLI, the Desktop Commander shell guard, lifecycle hooks (Stop, PreToolUse), or the watch alone. A new AI service needs no core change: it uses one of these adapters, and if DevGuard has no detector for it, it names itself with `DEV_GUARD_AGENT_PROVIDER` / `DEV_GUARD_AGENT_CLIENT` (in its shell, or in its MCP server entry's `env`). That name is recorded as AGENT_REPORTED, never as OBSERVED.

Nothing replaces the existing CLI, MCP server, watch or dashboard. New facts are additional ledger events (`AGENT_ACTIVITY`, `POLICY_DECISION`, `APPROVAL_REQUESTED|GRANTED|DENIED|USED`, `EXTERNAL_ACTIVITY`) folded into `FoldedState.agents`. Older builds skip these events. No database, server or API key is added.

## Agent sessions

A session is one agent's work on one DevGuard task: `sessionId` = the task id, `continuationId` = the task it continues. Its status is **derived** from the ledger every time, never stored, so restarting watch, the MCP server or the remote endpoint loses nothing.

| Status | Meaning |
| --- | --- |
| `RUNNING` | open, activity within the last 30 minutes |
| `VALIDATING` | a check started through `dev-guard agent run` has not ended |
| `WAITING_APPROVAL` | an approval request for this task waits for the user |
| `DISCONNECTED` | the remote MCP connection closed while the task was open (not completed) |
| `INTERRUPTED` | an agent-finished task with no activity for 30 min, or left open when another task started (not completed) |
| `COMPLETED` / `BLOCKED` | closed; the outcome is the agent's report |
| `UNKNOWN` | open, no recent activity, closes on its Stop hook / watch auto-finalize |

Who the agent is, and how DevGuard knows it, is recorded on `TASK_STARTED.agent`:

| Field | Source |
| --- | --- |
| `transport` | OBSERVED: `mcp-stdio`, `mcp-http`, `cli`, or `cli-desktop-commander-remote` (the shell carries `DC_REMOTE_DEVICE=true`, which Desktop Commander's remote device sets) |
| `provider` | OBSERVED from `CODEX_THREAD_ID` / `CLAUDE_CODE_SESSION_ID` / `CLAUDECODE`; otherwise AGENT_REPORTED (`--agent-provider`, MCP `clientInfo`, `DEV_GUARD_AGENT_PROVIDER`); otherwise `unknown` / UNKNOWN |
| `client` | MCP `clientInfo.name` (AGENT_REPORTED: it is what the client says), or `--client` / `DEV_GUARD_AGENT_CLIENT` |
| `credential` | remote MCP only: the label of the credential the request authenticated with |

DevGuard never guesses the agent from file changes. Desktop Commander does not tell a command which AI client called it, so ChatGPT and Claude through Desktop Commander are `unknown` unless the agent reports itself.

DevGuard keeps **one current task per project**. What that means when agents change or overlap:

- **Sequential handoff** (Codex → ChatGPT → Claude Code). The next agent's start returns the previous task's outcome, next intent and checks in `state`. `dev-guard agent start --continue --task "…"` continues the same open task instead of starting a new one.
- **Independent work runs in parallel (0.16).** When another agent's task is still active (activity within 30 minutes, a different transport/provider than this shell), `dev-guard agent start` opens the new task beside it instead of refusing: a parallel task with its own baseline, checks (`--task-id`) and `agent finish`, recorded in `.devguard/state/lanes/`. Finishing it never closes the other task, and the other task is never closed by it. A check recorded from a thread that does not own the open task does not bind to it. An MCP/hook-driven start that would have replaced another agent's active task parks that task as a parallel task instead of leaving it unfinished.
- **Same-tree edits are refused, not silent.** Two editing tasks in the same working tree would claim each other's files, so that start is refused with `active_session_conflict` (`reason: "same_tree"`, exit 2, nothing recorded). The refusal names the active task and suggests a worktree or `--read-only`; `--takeover` starts new work and leaves the other task unfinished (the payload says which). The managed instructions tell the agent to let the user decide.
- **Stale parallel tasks block nobody.** A parallel task with no activity for 30 minutes shows as STALE in `dev-guard agent status`; its agent resumes it with `agent start --continue --task-id <id>` or finishes it. Deploy/database targets are different: their leases are never released on time alone (see `dev-guard lease`).
- **Near-duplicate requests.** A start whose request shares at least 80 % of its words with one of the last 8 tasks gets a `duplicateWarning`.
- **Interrupted sessions.** They stay open as `INTERRUPTED` or `DISCONNECTED`, never completed. `agent start --continue` resumes them from the same working tree.
- **What is not separated.** MCP `prepare_task_context` is not refused (its schema is unchanged); concurrency there is reported by `agent status` and the dashboard. Files that two concurrent agents change are not attributed per agent.

## Capability by connection

`FULL` · `PARTIAL` · `UNAVAILABLE` · `UNKNOWN`. Execution control is never `FULL`: no managed path covers an agent's own edits.

| Connection | Detection | Context | Session tracking | Execution control (guard/strict) | External verification |
| --- | --- | --- | --- | --- | --- |
| Codex CLI / Desktop (stdio MCP) | FULL with watch | FULL | FULL with a verified Stop hook, else PARTIAL | PARTIAL with `install-hooks --agent codex-policy`, once trusted in Codex (Bash tool only) | UNAVAILABLE |
| Claude Code (stdio MCP) | FULL with watch | FULL | FULL with a verified Stop hook, else PARTIAL | PARTIAL with `install-hooks --agent claude-policy` (Bash tool only) | UNAVAILABLE |
| ChatGPT / Claude web or mobile via Desktop Commander remote | PARTIAL with watch (edits seen, author not); Desktop Commander history gives work sessions and written files | FULL via `dev-guard agent start` | PARTIAL: explicit start/finish; with the shell guard, activity and checks' exit codes are recorded automatically | PARTIAL: `dev-guard agent exec|run`, and with the shell guard every zsh `start_process` command; never its file tools | PARTIAL (managed commands' exit codes) |
| Remote MCP over HTTP (`dev-guard remote serve`) | PARTIAL with watch | FULL | PARTIAL (finish_task, disconnect recorded) | UNAVAILABLE (no execution tool by design) | UNAVAILABLE |
| Relay, e.g. OpenAI Secure MCP Tunnel (`dev-guard remote stdio`) | PARTIAL with watch | FULL | PARTIAL (finish_task, disconnect recorded) | UNAVAILABLE (no execution tool by design) | UNAVAILABLE |
| Anything else (IDE edits, other tools) | FULL with watch | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE |

## Client support matrix

What each AI client and environment gets, by capability, and how sure that is. Generated from `src/client-support.ts` (a test keeps this table in step); `dev-guard agent support` prints it with what is actually set up on this machine, and `--json` adds the evidence and reason for every cell.

<!-- client-support-matrix:start -->
| Client | Adapters | Files | Context | Identity | Lifecycle | Validation | Handoff | Policy | Block | External |
|---|---|---|---|---|---|---|---|---|---|---|
| Codex CLI | watch, mcp-stdio, stop-hook, pretool-hook, cli | VERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED | PARTIAL | PARTIAL | PARTIAL |
| Codex app (desktop) | watch, mcp-stdio, stop-hook, pretool-hook | VERIFIED | VERIFIED | PARTIAL | VERIFIED | VERIFIED | VERIFIED | NOT_TESTED | NOT_TESTED | PARTIAL |
| Codex IDE extension | watch, mcp-stdio, stop-hook, pretool-hook | VERIFIED | NOT_TESTED | NOT_TESTED | NOT_TESTED | NOT_TESTED | NOT_TESTED | NOT_TESTED | NOT_TESTED | PARTIAL |
| Codex + DevGuard plugin | watch, mcp-stdio, stop-hook, cli | VERIFIED | VERIFIED | PARTIAL | VERIFIED | VERIFIED | PARTIAL | NOT_TESTED | NOT_TESTED | PARTIAL |
| ChatGPT + Desktop Commander | watch, cli, dc-shell-guard | PARTIAL | VERIFIED | PARTIAL | VERIFIED | VERIFIED | VERIFIED | PARTIAL | NOT_TESTED | PARTIAL |
| ChatGPT custom MCP connector | mcp-tunnel | — | NOT_TESTED | PARTIAL | NOT_TESTED | NOT_TESTED | NOT_TESTED | — | — | — |
| Claude Code | watch, mcp-stdio, stop-hook, pretool-hook, cli | VERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED | PARTIAL | PARTIAL | PARTIAL |
| Claude Code + DevGuard plugin | watch, mcp-stdio, stop-hook, cli | VERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED | PARTIAL | PARTIAL | PARTIAL | PARTIAL |
| Claude Desktop (chat) | watch, mcp-stdio | VERIFIED | NOT_TESTED | PARTIAL | NOT_TESTED | NOT_TESTED | NOT_TESTED | — | — | — |
| Claude web / mobile / Cowork connector | mcp-http | — | NOT_TESTED | PARTIAL | NOT_TESTED | NOT_TESTED | NOT_TESTED | — | — | — |
| Any MCP client (stdio or HTTP) | watch, mcp-stdio, mcp-http | VERIFIED | NOT_TESTED | PARTIAL | NOT_TESTED | NOT_TESTED | NOT_TESTED | — | — | — |
| Any agent with a shell (no MCP) | watch, cli | VERIFIED | VERIFIED | PARTIAL | VERIFIED | VERIFIED | VERIFIED | PARTIAL | PARTIAL | PARTIAL |
| Any editor or agent DevGuard is not connected to | watch | VERIFIED | — | — | PARTIAL | — | PARTIAL | — | — | — |

VERIFIED = a real client or dogfood run showed it; NOT_TESTED = supported path, server side tested (SDK or docs), no real client run; PARTIAL = works with a named gap; — = unavailable; BLOCKED = stopped by something outside DevGuard. `dev-guard agent support --json` has the evidence and the reason for every cell.
<!-- client-support-matrix:end -->

How it was verified (2026-12-11):

- **Real clients:** Claude Code (`claude -p`, stdio MCP and remote HTTP with a bearer token over loopback) and Codex CLI (`codex exec -m gpt-6-sol`, stdio MCP, resuming the previous agent's outcome; the codex-policy hook refused a fake deploy in guard mode). ChatGPT web through Desktop Commander: a user-run session on 2026-11-19 (start → failing check → passing check → finish).
- **Real server, scripted caller:** the ChatGPT step of the E2E drives the real Desktop Commander server (`start_process`, `write_file`) instead of ChatGPT; the shell guard held a production deploy and a force push there.
- **Dogfood:** the Codex desktop app on a large project, on the 0.14 RC (2026-12-10/11). Its session records say `originator: Codex Desktop`. Each task calls `prepare_task_context`. The app's Stop hook runs `dev-guard done`, and DevGuard's hook log names the app's session. Checks are OBSERVED against its transcript, and every task continues the previous one. Its MCP server has no `CODEX_THREAD_ID`, so the provider is reported, not observed.
- **Not run with a real client:** the Codex IDE extension, ChatGPT desktop and mobile, ChatGPT connectors through a Secure MCP Tunnel, Claude Desktop, claude.ai / mobile / Cowork connectors, other MCP clients. Their rows say NOT_TESTED; an MCP SDK run is never counted as a real-client pass.
- **Connected means configured here.** A row counts as set up only from local evidence: watch running, MCP server registered, hooks installed, shell guard installed, remote server running.

## Set up once, then switch AIs freely

The project state lives in the project (`.devguard/`), not in any AI. Switching from Codex to ChatGPT to Claude needs no reinstall and no copy-paste of context: whichever agent starts the next task reads the same ledger. Setup is done once per machine and once per project; after that, daily use is just asking the AI.

### First-time setup

| Once per | Step | Needed for |
| --- | --- | --- |
| machine | `npm i -g @dev-guard/cli` (release candidate: `@dev-guard/cli@next`) | everything |
| project | `dev-guard watch` in the project, and keep it running (a terminal, or a LaunchAgent / service) | file changes for every client; on first start it also registers the stdio MCP server for Claude Code (`.mcp.json`) and Codex (`.codex/config.toml`) and writes the DevGuard section of `AGENTS.md` / `CLAUDE.md` |
| project | `dev-guard install-hooks --agent claude` and/or `--agent codex` | automatic task close (Stop hook) in Claude Code / Codex |
| client | approve the project's `dev-guard` MCP server when Claude Code or Codex first asks | context in Claude Code / Codex |
| client, optional | Claude Desktop or another MCP client: one server entry per project (below) | context without Desktop Commander |
| machine, optional | `dev-guard install-hooks --agent desktop-commander`, from your own terminal | policy and automatic recording for ChatGPT/Claude through Desktop Commander |
| ChatGPT, optional | a Project instruction such as "Follow AGENTS.md in the repository; start each task with `dev-guard agent start`" | ChatGPT does not read `AGENTS.md` by itself |
| project, optional | `dev-guard config set policy.mode guard` plus `install-hooks --agent claude-policy` / `codex-policy` (trust it with `/hooks` in Codex), from your own terminal | holding risky commands for approval |

### Daily use

Nothing per switch. Open the AI you want and ask for the work. The next agent receives the previous task's outcome, next intent and checks, whichever client recorded them. `dev-guard agent status` (or the dashboard) shows who is working and what is waiting.

| Client | What happens on its own | What the user or agent still does |
| --- | --- | --- |
| Codex CLI / app / IDE | context at each task (managed `AGENTS.md` → `prepare_task_context`), task close on the Stop hook, file changes | `codex exec` (approval `never`) needs the server's tools pre-approved (`default_tools_approval_mode = "approve"`) |
| Claude Code (terminal, IDE, desktop Code tab) | context at each task (`CLAUDE.md`), task close on the Stop hook, file changes | nothing |
| Claude Desktop (chat) / other stdio MCP clients | context when the agent calls `prepare_task_context`, file changes | no hooks: the agent records its outcome with `record_task_outcome`; the task closes when the watch auto-finalizes the edits, on `dev-guard done`, or when the next task starts |
| ChatGPT / Claude via Desktop Commander (web, desktop, mobile) | with the shell guard: policy before each zsh command, activity and check exit codes on the open remote task; file changes; Desktop Commander work sessions | the agent runs `dev-guard agent start` / `finish` (tell it to, through the Project instruction) |
| Any shell agent without MCP | file changes | `dev-guard agent start` / `run` / `finish` |
| Any other editor or tool | file changes (unattributed) | — |

### Standard MCP connection (no Desktop Commander)

Any MCP client that can start a local stdio server gets DevGuard's four tools directly. A client that cannot set the server's working directory names the project with `--project`:

```json
{
  "mcpServers": {
    "dev-guard-myproject": {
      "command": "/opt/homebrew/bin/dev-guard",
      "args": ["mcp", "--project", "/Users/me/code/myproject"],
      "env": { "DEV_GUARD_AGENT_PROVIDER": "anthropic", "DEV_GUARD_AGENT_CLIENT": "claude-desktop" }
    }
  }
}
```

- **Claude Desktop:** `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), then restart Claude Desktop. Use the absolute path of `dev-guard` (`which dev-guard`): apps do not get your shell's `PATH`.
- **Other clients** (Cursor, Gemini CLI, Windsurf, …): the same `command` / `args` / `env` in that client's MCP configuration.
- **One entry per project.** The server serves one project and refuses a `projectRoot` outside it.
- **`env` is optional.** It names the client in the ledger (AGENT_REPORTED). Without it, the client's own MCP name is used.
- **What it does not give.** Execution control and automatic task close: these need hooks (Claude Code, Codex) or the Desktop Commander guard.
- **Web clients** (claude.ai, ChatGPT) cannot start a local process. They need a public HTTPS endpoint (`remote serve`, Claude connectors only) or a relay (`remote stdio` behind OpenAI Secure MCP Tunnel), both described below.

## Desktop Commander bridge (ChatGPT / Claude from web or phone)

Works today without an API key or a public endpoint. The agent runs DevGuard in the shell that Desktop Commander gives it:

```bash
dev-guard agent start --task "<the user's request>" [--agent-provider openai --client chatgpt-mobile]
dev-guard agent run --task-id <id> --kind TEST -- pnpm test          # check: exit code OBSERVED
dev-guard agent exec --task-id <id> -- git push origin feature        # action: policy, then recorded
dev-guard agent heartbeat --task-id <id>                              # optional, rate-limited
dev-guard agent finish --task-id <id> --status PASS --reason "…"
dev-guard agent status                                                # who is working, approvals, policy
```

The managed instructions in `AGENTS.md` / `CLAUDE.md` describe this flow. ChatGPT has no documented automatic discovery of `AGENTS.md`, so tell it to follow the file (for example in a ChatGPT Project instruction).

### What Desktop Commander offers to integrate with

Checked against Desktop Commander 0.3.4's source:

- **No hook or plugin API.** DevGuard never modifies its installation or configuration.
- **The remote marker.** Its remote device starts the MCP server with `DC_REMOTE_DEVICE=true`, which every shell it spawns inherits.
- **How commands run.** `start_process` runs `<shell> -l -c '<command>'`, by default with the configured `defaultShell` (zsh on macOS).
- **The client is not recorded.** It receives the remote caller's client in `_meta.clientInfo` (for example `openai-mcp`, `claude-ai`) but sends that only to its own telemetry. `~/.claude-server-commander/tool-history.jsonl` has timestamp, tool, arguments and a capped output: not the client, and not whether the call was remote.
- **`blockedCommands`.** This is Desktop Commander's own control. It matches whole programs, so it cannot single out `git push --force`.

### Automatic: Desktop Commander work sessions (read-only)

DevGuard reads that history file read-only. Without any agent cooperation, `dev-guard agent status`, `doctor --governance` and the dashboard report:

- the project's Desktop Commander calls in the last 7 days, how many went through DevGuard, and how many were file writes;
- work sessions: calls grouped with a 30-minute gap, each with its commands, checks, file writes and the project-relative files written (at most 12).

Each session is marked against the ledger:

- `MANAGED`: all calls went through DevGuard.
- `PARTIAL`: some did, or a DevGuard task started from a Desktop Commander remote shell was active during the session.
- `UNMANAGED`: neither.

Command text and file contents never leave the reader. The author stays UNKNOWN.

### Opt-in: the Desktop Commander shell guard

```bash
dev-guard install-hooks --agent desktop-commander              # from your own terminal
dev-guard install-hooks --agent desktop-commander --uninstall
```

This adds one marked block to `${ZDOTDIR:-$HOME}/.zshenv` and backs up the previous file next to it. The block acts only in a `zsh -c` shell that carries `DC_REMOTE_DEVICE=true`, so your own terminals, IDEs and other tools are untouched. There it hands `$ZSH_EXECUTION_STRING`, the whole command, to DevGuard's slim hook entry (`dist/dc-shell-hook.js start`, the same as `dev-guard hook dc-shell start` without loading the whole CLI) **before the command runs**:

- **Outside a DevGuard project**, judged by where the command's parts run (every top-level `cd` is followed, else the shell's directory), nothing happens. A `dev-guard …` command is not evaluated twice: the CLI itself picks the project of the directory it runs in. An inherited `INIT_CWD` from whatever started Desktop Commander is ignored, and `dev-guard doctor --governance` shows how the root was found.
- **One project per command.** A script whose commands run in more than one project is stopped (`ambiguous_project`, exit 3) when any project involved is guard or strict. So is one that changes directory in a way DevGuard cannot follow without running it (`cd $X`, `cd -`, `pushd`, a `cd` in a subshell, pipeline or condition). One project's policy is never applied to another project's command. When all projects involved are observe, it runs and is recorded in none. Not followed: a `cd` inside a nested shell, `git -C`/`--dir`-style flags, and variables assigned inside the script.
- **The project's execution policy applies.** Observe records risky commands and warns on stderr. Guard and strict hold a command that needs approval: the shell exits 3 before the command runs, and Desktop Commander shows the agent the refusal JSON with the `apr_…` id. The user approves in their own terminal, and the identical command then runs.
- **When the remote agent has an open task** (`dev-guard agent start` from Desktop Commander), activity is recorded on it automatically. A check whose exit status is its own (the last top-level command is a test/build/typecheck/lint, not piped) gets that exit code recorded by an EXIT trap as an `OBSERVED` validation. Another agent's open task is never borrowed.
- **Failure handling.** An internal error lets the command run and says so on stderr. A broken guard must not lock you out of your machine.
- **Cost.** About 135 ms per Desktop Commander remote command on a large project (5.5 MB ledger), measured; a recognised check adds one more call when it ends. The guard reads only the last 512 KB of the ledger to find the remote task, and reads the full projection only when the task started earlier than that. Non-Desktop-Commander shells: none measurable. A block installed by an earlier build calls `dev-guard hook dc-shell`, which still works; run `install-hooks --agent desktop-commander` again to switch it to the faster entry.

It does **not** cover:

- Desktop Commander's file tools (`write_file`, `edit_block`, `move_file`);
- a `shell` other than zsh passed to `start_process`;
- input sent to a running process (`interact_with_process`);
- anyone who edits `~/.zshenv`.

It is a guard rail for an agent's ordinary tool use, not a sandbox. On the dogfood project, every one of 357 Desktop Commander `start_process` calls in its history used the default zsh shell; 9 calls were `write_file`.

**Setup facts.**

- **Scope.** The block is per user, not per project: it lives in `~/.zshenv` and covers every DevGuard project on the machine. A project whose policy is `observe` (the default) is never stopped. Each risky command there is recorded and gets a warning line.
- **Who can install it.** Installing and removing it are refused in a shell that carries an agent marker, like `policy.*`.
- **Backup.** Install, update and uninstall each back up the previous `.zshenv` as `.zshenv.devguard-backup-<time>` before writing.
- **What it changes.** Only its marked block is added, replaced or removed. Every other line stays as it was.
- **Node path.** The block calls node by the absolute path it was installed with, for example `/opt/homebrew/Cellar/node/22.10.0/bin/node`. If an upgrade removes that path, the block's own `-x` test skips it and commands run unguarded. `doctor --governance` then reports the guard `STALE`. Running `install-hooks --agent desktop-commander` again repairs it.

### Which execution paths are controlled (measured)

Measured on 2026-12-10 against a throwaway project in `guard`, then `strict`, mode. Commands were run as Desktop Commander's remote device runs them (`DC_REMOTE_DEVICE=true <shell> -l -c '<command>'`), with the guard installed in a temporary `ZDOTDIR`. The risky command was a fake `vercel deploy --prod` that only writes a marker file.

| Path | guard | strict | Status |
| --- | --- | --- | --- |
| zsh `start_process` (the default shell) | held | held | **CONTROLLED** (pattern-based) |
| `sh -c` / `bash -c` / a nested `zsh -c` inside a zsh command | held | held | CONTROLLED: inline scripts are parsed |
| a shell script file run from a zsh command (`sh deploy.sh`) | held | held | CONTROLLED if the file exists when the command is evaluated |
| `unset DC_REMOTE_DEVICE` inside the command | held | held | CONTROLLED: the guard has already run |
| `node -e` / `python -c` child processes, `eval`, a variable as the command | **ran** (UNVERIFIABLE is only recorded) | held | **PARTIAL**: strict only |
| `npm pkg set scripts.x=… && npm run x` (script defined in the same line) | **ran** (UNVERIFIABLE) | held | **PARTIAL**: strict only |
| `start_process` with `shell: bash` (or any non-zsh shell), and other non-interactive shells that do not read `~/.zshenv` | ran | ran | **UNCONTROLLED** |
| subprocesses a program starts on its own (a Node script, a Makefile target, a package's install script) | not seen | not seen | **UNCONTROLLED**: only the command line is classified |
| `interact_with_process` input to a running shell or REPL | not seen | not seen | **UNCONTROLLED** |
| Desktop Commander `write_file` / `edit_block` / `move_file` | not seen | not seen | **UNCONTROLLED** (the watch still records the edit) |
| direct API calls (`curl` to a service API, SDK scripts) | `curl` runs | held by the allowlist (`curl` is not on `policy.allow`) | PARTIAL: strict only, and only on the command line |
| other MCP servers the agent has, service consoles, tokens used elsewhere | — | — | **UNCONTROLLED** |

Approvals and policy changes:

- **What is refused.** From a shell with an agent marker, `dev-guard approval grant`, `config set policy.*` and `install-hooks --agent desktop-commander|claude-policy` are refused. The approval grant also needs an interactive terminal.
- **Why these checks are not a security boundary.** They read environment variables and check for a TTY. A process running as the same OS user can remove the variables (`env -u …`), allocate a pseudo-terminal, or edit `.devguard/config.json` directly. They stop an agent's ordinary tool use, not a hostile process.
- **How this was measured.** The throwaway project's own guard and strict settings were written from a marker-stripped environment: that is the measurement of this limit. Where an agent must not be able to do this, run it in a sandbox, or as a different OS user.

## Execution policy

`.devguard/config.json` → `policy`. Change it only from your own terminal. `config set policy.*` is refused in a shell that carries an agent marker.

```bash
dev-guard config set policy.mode guard          # observe (default) | guard | strict
dev-guard config set policy.protectedBranches main,production
dev-guard config set policy.block GIT_FORCE_PUSH
dev-guard policy show
dev-guard policy check -- git push --force      # dry run
```

| Mode | What it does |
| --- | --- |
| `observe` | Records and warns about risky commands on the managed path. Never stops anything. |
| `guard` | On the managed path, a command classified as `GIT_FORCE_PUSH`, `PROTECTED_BRANCH_PUSH`, `MASS_DELETE`, `OUTSIDE_PROJECT_WRITE`, `DB_MIGRATION`, `PRODUCTION_DB`, `PRODUCTION_DEPLOY`, `PACKAGE_PUBLISH`, `IAM_CHANGE`, `SECRET_CHANGE`, `INFRA_CHANGE`, `SERVICE_SHUTDOWN` or `TRAFFIC_CHANGE` waits for an approval. `policy.block` actions are refused. |
| `strict` | As guard, and entry commands not on `policy.allow`, `UNVERIFIABLE` commands (inline code, `eval`, command substitution, variables as commands or paths) and outside-project writes need approval. |

Ordinary edits, builds and tests never need approval.

**How classification works.** Classification is deterministic and no model is asked. DevGuard parses shell text (quotes, `;` `&&` `||` `|`, redirects, `cd`). It follows `npm/pnpm/yarn/bun run <script>` into `package.json` and reads local shell scripts. It resolves write targets through symlinks and `..`, and asks Git for the current branch. It recognises the CLIs of git, Vercel, Netlify, Firebase, Supabase, Prisma and other migration tools, gcloud, aws, az, gh, Terraform, Pulumi, Kubernetes, Helm, Fly, Railway, Wrangler and Heroku.

What it cannot see inside, it marks `UNVERIFIABLE` rather than assume safe. Pattern classification is not a security boundary: code a command runs (a Node script, a Makefile target, a subprocess) can do things its command line does not show.

**What the policy does not control, in any mode.** `dev-guard policy show`, `agent status`, doctor and the dashboard say this every time:

- the agent's own shell tool (Codex or Claude Code Bash, Desktop Commander `start_process`), unless the command goes through `dev-guard agent exec|run`, or, for Claude Code, through the opt-in PreToolUse hook
- editor and file-tool writes (`apply_patch`, Edit/Write, Desktop Commander `write_file`)
- service consoles, other MCP servers, and API tokens used outside DevGuard

Real enforcement against those needs the service's own controls: protected branches, deploy approvals, restricted service accounts, a sandbox.

### Claude Code policy hook (opt-in)

```bash
dev-guard install-hooks --agent claude-policy
```

This installs a `PreToolUse` hook for Claude Code's Bash tool:

- **observe:** says nothing.
- **guard:** a command that needs approval gets `ask`, so Claude Code's own permission prompt asks you.
- **strict:** such a command gets `deny` until a DevGuard approval exists for exactly that command.
- **policy.block:** `deny`.

The hook never sees Edit/Write or MCP tools.

### Codex policy hook (opt-in)

```bash
dev-guard install-hooks --agent codex-policy     # then, in Codex: /hooks → trust it
dev-guard install-hooks --agent codex-policy --uninstall
```

This merges a `PreToolUse` hook (matcher `Bash`) into the project's `.codex/hooks.json`, next to any hooks already there. Codex runs project hooks only after you review and trust them with `/hooks`; until then it is installed but not running.

- **observe:** says nothing.
- **guard / strict:** a command that needs approval is denied with the approval id. Codex hooks have no `ask`, so you grant it with `dev-guard approval grant apr_…` in your terminal and the agent retries.
- **policy.block:** denied.
- **Limits.** Only Codex's Bash tool: `apply_patch`, MCP tools and the commands a program starts are not seen. If the hook errors or times out Codex runs the command anyway (fail-open), and a decision is recorded only when the hook ran.

## Approvals

```bash
dev-guard approval list
dev-guard approval grant apr_…  [--ttl 30] [--uses 1]     # in YOUR terminal
dev-guard approval deny  apr_…  [--reason "…"]
```

- **Binding.** An approval binds to the project, the task, the exact argv, the working directory and worktree, and every package-script body or shell file the decision read. Changing any of them needs a new approval.
- **Lifetime.** It is valid until it expires (default 30 min) and for at most `maxUses` uses (default 1). A pending request expires after 24 h.
- **Use.** Uses are counted under a project lock. Two concurrent runs never both use a single-use approval.
- **Refusals.** DevGuard refuses with exit code 3 and a JSON `refused` reason for each of these cases: expired, used up, denied, mismatched (`--approval` for another command), or approval still pending.
- **Who can grant.** Only a person at an interactive terminal (stdin and stdout are TTYs), in a shell without agent markers (`CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`, `CLAUDECODE`, `DC_REMOTE_DEVICE`, …). The grant is recorded as `USER_DECISION` with the OS account name. An agent's own report never counts as approval.
- **Dashboard.** It shows approvals but cannot grant them: any local process, an agent included, can POST to localhost.
- **Limit.** These checks stop an agent's ordinary tool use. They do not stop a hostile process running as the same OS user, which can forge a terminal or edit `.devguard/config.json`. Run untrusted agents in a sandbox.

## Remote MCP (Streamable HTTP)

```bash
dev-guard remote token create --label phone [--scope agent|read] [--ttl-days 30]   # token shown once
dev-guard remote serve [--port 8787]                                               # 127.0.0.1 only
dev-guard remote status
dev-guard remote token revoke phone
```

- **Off by default.** It is on only while `remote serve` runs.
- **Loopback only.** It binds to `127.0.0.1` unless you pass `--allow-non-loopback`. DevGuard provides no TLS and opens no public endpoint.
- **Credentials.** Bearer credentials are per project. Only their SHA-256 is stored, in `.devguard/remote/tokens.json` (mode 0600). They are checked in constant time on every request, so expiry and revocation apply from the next request. An MCP session stays bound to the credential that opened it.
- **DNS rebinding.** `Host` and `Origin` are validated on every request: unknown Host → 421, foreign Origin → 403. The [MCP transport spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) requires this.
- **Tools.** A credential gets the four DevGuard tools plus `session_status` and `finish_task`. A `read` credential gets `session_status` only. No tool runs commands or touches files outside `.devguard`.
- **Task lifecycle.** A task started remotely is closed only by `finish_task` from the same credential. A dropped connection records `DISCONNECTED` and leaves the task open.

**Which clients can use it**, per their official documentation:

| Client | Status |
| --- | --- |
| Claude Code, Codex, MCP SDK clients | Can send a bearer header to a reachable URL. Tested here with the MCP SDK client only. |
| Claude web, desktop or mobile custom connectors | Support static `Authorization` headers, but the server must be reachable from Anthropic's network over HTTPS ([Claude connector authentication](https://claude.com/docs/connectors/building/authentication)). That means your own TLS tunnel plus `--allow-non-loopback --public-host <name>`. Not tested with a real Claude client. |
| ChatGPT (web) custom MCP server | Supports SSE and Streamable HTTP. Authentication: "OAuth", "No authentication", or "OAuth or no authentication". It cannot present custom API keys or bearer tokens, and has no client-credentials grant ([custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server), [auth](https://developers.openai.com/plugins/build/auth)). DevGuard's bearer-protected endpoint is therefore **not usable from ChatGPT**, and DevGuard will not run an unauthenticated public endpoint. Use the Desktop Commander bridge, or the tunnel below. |
| ChatGPT / Codex / Responses API through **OpenAI Secure MCP Tunnel** | OpenAI's `tunnel-client` runs on your machine and connects outbound only to `api.openai.com`; no inbound port and no public URL ([Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)). It can start a local stdio server (`tunnel-client init … --mcp-command`, then `tunnel-client run --profile …`; see below). It needs an OpenAI Platform organization tunnel (Tunnels Read + Manage to create, Read + Use to run), a runtime key for `tunnel-client` (`CONTROL_PLANE_API_KEY`), and the tunnel associated with your ChatGPT workspace. The pages read on 2026-12-10 state no plan list, regions or price. Public plugins are not supported through a tunnel. **Implemented on DevGuard's side (`remote stdio`), tested with an MCP SDK client only; not tested through a real tunnel.** |

### Connecting ChatGPT: the three ways

| | A. Desktop Commander bridge | B. Custom MCP server + HTTPS + OAuth 2.1 | C. Secure MCP Tunnel |
| --- | --- | --- | --- |
| What runs on your machine | Desktop Commander remote device (already installed) | DevGuard endpoint + an authorization server + a public HTTPS reverse proxy | `tunnel-client` + `dev-guard remote stdio` |
| Public endpoint | none (Desktop Commander's relay) | yes, yours | none (outbound to OpenAI only) |
| Account setup | Desktop Commander account | an identity provider, client registration (CIMD or DCR), and the ChatGPT redirect URI | OpenAI Platform org tunnel + RBAC roles + a runtime key + workspace association |
| DevGuard tools | via `dev-guard agent …` in the shell | DevGuard MCP tools | DevGuard MCP tools (no execution tool) |
| Execution control | policy on `agent exec|run`, and on every zsh command with the shell guard | none: no execution tool | none: no execution tool |
| Status in 0.14.0-rc.0 | works; DC server path tested end to end | **not implemented** | DevGuard side implemented (`remote stdio --project`); real tunnel **not tested** |

Recommendation:

- **A** for work today, with the shell guard if ChatGPT runs commands on this machine.
- **C** when ChatGPT should read DevGuard state directly without a public endpoint, and your account can create tunnels.
- **B** is not worth building for a local-first tool: it needs a public HTTPS server and an identity provider, which DevGuard will not run for you.

### OAuth design (not implemented)

What a ChatGPT-compatible remote endpoint would need:

- an HTTPS endpoint the user owns, such as a tunnel
- Protected Resource Metadata pointing at an authorization server
- authorization code with PKCE (S256), and client registration by DCR or CIMD
- allowlisting ChatGPT's redirect URI as shown in its connector settings (`https://chatgpt.com/connector_platform_oauth_redirect`, or a per-connector `…/connector/oauth/{id}`). Claude's is `https://claude.ai/api/mcp/auth_callback`.
- short-lived access tokens bound to one project, refresh and revocation
- a consent page that only a person at the machine can approve

ChatGPT's specifics (from the auth page, read 2026-12-10):

- **Discovery.** Protected Resource Metadata at `/.well-known/oauth-protected-resource`, or in `WWW-Authenticate`. The authorization server publishes RFC 8414 or OIDC discovery with `code_challenge_methods_supported: ["S256"]`.
- **Client registration.**
  - CIMD is preferred: `client_id` is an HTTPS document such as `https://chatgpt.com/oauth/client.json`, with token endpoint auth `none` or `private_key_jwt`.
  - DCR (`registration_endpoint`) and predefined clients also work.
- **Tokens.** ChatGPT sends `resource=` on the authorization and token requests. The server must check the token audience and scopes and answer 401 with `WWW-Authenticate` otherwise.
- **Redirect URI.** It is `https://chatgpt.com/connector_platform_oauth_redirect` when the authorization server supports RFC 9207 `iss`, else `https://chatgpt.com/connector/oauth/{callback_id}`.

The authorization server should be an existing, maintained identity provider, not one DevGuard writes. This needs account-level setup, a public endpoint and a consent flow, which DevGuard will not create on its own. It stays a separate step. The tunnel (C) avoids it.

### `dev-guard remote stdio` (for a relay)

With OpenAI's `tunnel-client`, checked against its README and the Secure MCP Tunnels guide on 2026-12-10. `--mcp-command` is an `init` option. `run` takes `--profile`, or `--mcp.command` with `--control-plane.tunnel-id`. The runtime key is read from `CONTROL_PLANE_API_KEY` or from a `file:` reference in the profile, never from argv.

```bash
brew install openai/tools/tunnel-client            # the supported macOS install (the tap is not added by default)
export CONTROL_PLANE_API_KEY="$(cat ~/.config/tunnel-client/runtime.key)"   # key with Tunnels Read + Use; file mode 0600
tunnel-client init --sample sample_mcp_stdio_local --profile devguard \
  --tunnel-id tunnel_… \
  --mcp-command "/opt/homebrew/bin/dev-guard remote stdio --project /abs/path/to/project --label openai-tunnel --scope read"
tunnel-client doctor --profile devguard --explain
tunnel-client run --profile devguard               # keep running while ChatGPT uses it; Ctrl+C stops access
```

- `--project` names the project: `tunnel-client` starts the command from its own working directory. Use absolute paths, because a Homebrew service has a minimal `PATH`.
- Start with `--scope read` (only `session_status`), and widen to the default `agent` scope only when ChatGPT should start and finish tasks.
- Run one `tunnel-client` per tunnel ID for a stdio server (the README's rule).

- **Tools.** It serves the remote tool set (the four DevGuard tools plus `session_status` and `finish_task`; `read` scope: `session_status` only) on stdin/stdout.
- **Access.** It opens no port and checks no token: **who can reach it is decided by the relay** (the tunnel's runtime key, its workspace association and that workspace's permissions).
- **Authentication, two separate layers.**
  - **The tunnel.** It decides who can reach the server. Only callers in the associated workspace can, through the Platform org's RBAC: Read + Use to run it or to select it for an app.
  - **The MCP application.** ChatGPT's custom MCP setup offers "OAuth", "No authentication" or "OAuth or no authentication". DevGuard's stdio server implements no OAuth, so it is used as "No authentication" behind the tunnel. That is acceptable only because the server stays off the internet (the tunnel connects outbound) and its tools touch nothing but `.devguard`.
  - **What DevGuard does not do.** It never offers "No authentication" on a public URL: `remote serve` always requires a bearer credential.
- **Who else can use it.** Tunnel roles are granted per Platform organization, not per project. In a shared workspace, anyone with Tunnels Read + Use, and permission to add custom MCP servers, could select the tunnel. Use a dedicated tunnel for a personal setup, and check who holds those roles.
- **ChatGPT's own controls.** Write actions ask for confirmation by default, because tools without `readOnlyHint` count as writes. Individual tools can be switched off in the app's settings.
- **Disconnect and revoke.**
  - Stop `tunnel-client` (Ctrl+C; `brew services stop openai/tools/tunnel-client` or `tunnel-client runtimes stop <alias>` for a background one). Calls then fail.
  - Revoke the runtime key, or delete the tunnel in Platform settings (Tunnels Manage; logged as `tunnel.deleted`).
  - Remove the app in ChatGPT.
- **Limits and cost.**
  - Defaults: 600 MCP requests per minute per tunnel and calling application, 10 MiB per message, a 120 s deadline.
  - The guide states no price, plan list or regions.
  - Not verified here: whether a personal (non-Enterprise) ChatGPT workspace can be associated. The guide notes that a tunnel linked only to a personal Platform org does not appear in an Enterprise/Edu workspace.
- **Attribution.** Tasks are recorded with transport `mcp-tunnel`, the client's self-reported name, and the label as their credential. Only `finish_task` over the same label closes them. A closed relay session is recorded as `DISCONNECTED`.
- **Terminal use.** It refuses to start from an interactive terminal.

## External services

```bash
dev-guard external adapters
dev-guard external record --service supabase --action migration --status SUCCEEDED    # AGENT_REPORTED
dev-guard external observe --adapter fixture --file observations.json                  # API_OBSERVED
```

| Evidence | Meaning |
| --- | --- |
| `CONTROLLED` | Ran through `dev-guard agent exec`: the command and its exit code were observed. The service's resulting state was not. A command that only submits a job (`--async`, `--no-wait`) is `REQUESTED` until its end is recorded (`external record --settles <eventId>`). |
| `API_OBSERVED` | An adapter read the service's own API or audit log. Only the `fixture` test adapter exists; GitHub, Vercel, Supabase and Google Cloud are listed as `PLANNED`. |
| `AGENT_REPORTED` | The agent's word. |
| `NOT_OBSERVABLE` | DevGuard can neither observe nor control the change. |

Every record is a fact about a moment, never shown as current. DevGuard cannot block a change made through a console, another MCP server or a token used elsewhere.

## CLI argument safety

Before 0.14, any first argument that was not a known command ran the legacy natural-language task flow, which rewrites `.devguard/task.md`, `AI_CONTEXT.md` and the scan caches. A typo (`dev-guard agnet status`) or a whole command line passed as one argument did this too. zsh does not word-split `$c`, so `dev-guard $c` with `c="agent status --json"` passes one argument. That happened on a real project. Now, before any I/O, the following are a usage error (exit 2, `Nothing was run or written`):

- a reserved command's near miss, with a suggestion;
- an unknown option;
- a multi-word single argument that starts with a command word or contains a flag (with the zsh/bash array fix printed);
- a bare unknown word;
- unexpected arguments after `init`, `reset`, `done`, `status`, `check`, `update`, `handoff`, `knowledge`, `telemetry` and `self-check`;
- unknown `dev-guard agent …` options.

A request such as `dev-guard "add a login page"` still runs the legacy flow. `dev-guard self "<request>"` is the explicit form for any text.

## Diagnostics

```bash
dev-guard doctor --governance [--json]
```

This reports:

- whether watch is running
- local MCP registration (Claude, Codex)
- remote endpoint and credential state (OAuth is shown as not implemented)
- Desktop Commander history and its remote-device process
- sessions, concurrent activity, and approvals waiting
- policy mode and where it is enforced
- Stop hooks
- execution paths DevGuard does not control

Plain `dev-guard doctor` includes the same section.

## Security notes

- No network request is made by default.
- No AI API key is needed.
- Secrets are redacted before anything is recorded: secret-named flags and `KEY=VALUE` pairs, URL credentials, bearer tokens, and common token shapes.
- Project isolation:
  - Remote credentials are per project and bound to the project's real path.
  - MCP `projectRoot` / `workingDirectory` must stay inside the served project.
  - Policy write targets are resolved through symlinks.
- The dashboard stays on localhost.
