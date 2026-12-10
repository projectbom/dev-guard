# DevGuard v0.14.0 — Universal Agents and Execution Governance (release candidate)

`@dev-guard/cli` **0.14.0-rc.0**. `@dev-guard/core` is unchanged (0.11.0, not republished).

**Status:** release candidate. Nothing is tagged or published to npm.

DevGuard keeps one project state for every AI agent that works on a project:

- Codex and Claude Code locally;
- ChatGPT or Claude through Desktop Commander's remote device;
- MCP clients over Streamable HTTP or behind a relay.

On the paths it manages, it applies an execution policy with user approvals. Details and limits: [universal-agents.md](./universal-agents.md).

## Highlights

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
  - **OAuth.** ChatGPT's OAuth 2.1 requirements are documented; OAuth itself is not implemented.
- **Dashboard.** The Agents panel now shows:
  - Desktop Commander sessions, with file-change detection, task link and execution control as separate facts;
  - the shell guard's state;
  - a **Control scope** list: per path, whether DevGuard records, enforces or does not control it.
- **Doctor.** `doctor --governance` reports the shell guard (installed / not / stale) and the relay path.
- **Also in this release** (from the earlier RC draft):
  - agent sessions derived from the ledger;
  - the `observe` / `guard` / `strict` policy with deterministic classification;
  - approvals bound to the exact command, granted only from a person's own terminal;
  - the opt-in Claude Code Bash hook;
  - the loopback remote MCP endpoint with hashed bearer credentials;
  - external-service evidence levels.

## Verification

| Kind | Result |
| --- | --- |
| Unit + integration tests | **579 / 579 PASS**: the 566 earlier tests, plus 5 for argument dispatch and 8 for Desktop Commander, conflicts and relay |
| MCP SDK tests | PASS: stdio, Streamable HTTP and `remote stdio` exercised with the MCP SDK client inside the suite |
| End-to-end run on a throwaway project (`packages/cli/scripts/e2e-universal-agents.mjs`) | Full run: 16 of 17 steps PASS, 1 BLOCKED (Codex), detailed below. After the shell-guard speed-up, rerun without the Claude Code steps (`--no-claude`): 13 PASS, 1 BLOCKED (Codex), 1 NOT TESTED (Claude Code, skipped on purpose) |
| Real ChatGPT (web/mobile) through Desktop Commander's cloud relay | **NOT TESTED**: needs the user's ChatGPT session |
| Real ChatGPT through Secure MCP Tunnel | **NOT TESTED**: needs an OpenAI Platform tunnel and runtime key |
| Real Claude web/desktop custom connector | **NOT TESTED**: needs a public HTTPS URL |
| Real Codex CLI | **BLOCKED**: `codex exec` refused the account's configured model (`gpt-6.1-sol … not supported when using Codex with a ChatGPT account`); an MCP SDK stand-in passed the same step |

End-to-end steps:

- **Real Claude Code (stdio MCP).** Claude Code 2.1.197 (`claude -p`) started a task over stdio MCP and recorded its outcome. It was attributed `claude` / OBSERVED, `mcp-stdio`. **Real client: PASS.**
- **Real Desktop Commander 0.3.4 server.** It ran in remote mode, with an MCP client sending the remote device's `_meta` in place of ChatGPT's relay:
  - `agent start` through `start_process` received the previous agent's outcome;
  - a `write_file` edit was seen by `dev-guard watch` and linked to the remote task's session;
  - the tests, run as a plain command, were recorded as `OBSERVED` PASS on that task;
  - a production deploy and a force push were held for approval and did not run;
  - `agent finish` and the Handoff carried the next intent.
- **Resume.** The MCP SDK stand-in for Codex resumed with that outcome and next intent.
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
  - agents' own shell tools without a hook (Codex);
  - editor writes, service consoles and other MCP servers.
- **Concurrent agents are refused or reported, not tracked in parallel.** MCP `prepare_task_context` is not refused (its schema is unchanged), and files are not attributed per agent.
- **The legacy `task.md` overwritten on the dogfood project was not restored.** No copy exists in the ledger, history, Git or a backup, so it was not reconstructed.

## Compatibility

- **Ledger.** New event types (`AGENT_ACTIVITY`, `POLICY_DECISION`, `APPROVAL_*`, `EXTERNAL_ACTIVITY`) are ignored by older builds. The policy `path` gains `dc-shell`, and the transport gains `mcp-tunnel`.
- **Defaults are unchanged.** Policy mode is `observe`, the remote endpoint is off and the shell guard is not installed. No network calls, no API key.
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
   - optionally, Secure MCP Tunnel with the user's OpenAI Platform tunnel;
   - Codex CLI with a model the account supports.
2. Tag `v0.14.0` and `npm publish`, only with explicit approval. npm publishing needs a valid npm login (E401 at the 0.13 release).
