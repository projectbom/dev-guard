# Configuration And Tracking Policy

[English](../README.md) | [한국어](../README.ko.md)

## Local Runtime Files

The current event-based workflow writes runtime artifacts under `.devguard/`:

- `runtime.json`
- `state.json`
- `history.jsonl`
- `reports/`
- `prompts/`
- optional project notes such as `project.md`, `architecture.md`, `decisions.md`, and `tasks.md`

These are local by default. They are generated to help `watch`, `done`, `status`, and handoff prompts.

## Legacy `devguard/` Migration

`.devguard/` is the official internal directory.

If a project only has the legacy `devguard/` directory, dev-guard migrates it to `.devguard/`.

If both `.devguard/` and `devguard/` exist, dev-guard does not merge or delete user data automatically. `status` warns about the legacy directory. With forceful hook installation, legacy data is moved to a timestamped backup directory such as `devguard.backup-YYYYMMDD-HHmmss/`.

## Local `.devguard` Files

The `.devguard/` directory is local project state by default. Generated files are ignored:

- `task.md`
- `runs/`
- project memory cache JSON
- `code-graph.json`
- telemetry files
- runtime state, reports, logs, hooks, and prompts

Use documentation examples instead of committing local runtime files.

Example config shape:

```json
{
  "locale": "ko-KR",
  "ai": {
    "provider": "none",
    "model": "gpt-4o-mini"
  }
}
```

`locale` is optional. Supported values are `en-US` and `ko-KR`. If it is missing, DevGuard uses OS locale variables (`LC_ALL`, `LC_MESSAGES`, `LANG`) and then falls back to `en-US`. User-facing outputs follow this locale; AI-facing prompts and internal state stay in English. Changing language in the dashboard updates the same `.devguard/config.json` locale.

## Rules And Mistakes

For this public dev-guard repository, `.devguard/rules.md` and `.devguard/mistakes.md` are not tracked by default. Project-specific rules should live in each consuming project, not in the published dev-guard source package.

If a project wants to share rules with its team, it can explicitly unignore or commit those files in that project.

## API Keys

DevGuard works without an OpenAI API key — the full workflow (watch, MCP, done, reports, dashboard) is deterministic and fully supported without one. AI is an explicit opt-in used only by `task-ai`, `review` (without `--heuristic`) / `fix-prompt`, and the optional `done` Quality Report summary. That summary runs only when `ai.provider` is `openai` in `.devguard/config.json` (set by `dev-guard configure ai --provider openai` or `dev-guard config set openaiApiKey <key>`) or `DEV_GUARD_OPENAI_API_KEY` is set; a shell-wide `OPENAI_API_KEY` alone never enables it.

OpenAI API key resolution order:

1. `.devguard/config.json` via `dev-guard config set openaiApiKey <key>` or the dashboard setting
2. `DEV_GUARD_OPENAI_API_KEY`
3. `OPENAI_API_KEY`
4. no key: AI-only commands explain that AI is optional; everything else is unaffected

DevGuard never prints the key and the dashboard API only reports whether a key is configured. If you store a key in `.devguard/config.json`, treat that file as a local secret and keep it out of git.

## Execution Policy And Remote MCP

Both live in `.devguard/config.json` and change only from your own terminal: `dev-guard config set policy.*` / `remote.*` is refused in a shell that carries an AI agent marker (`CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`, `CLAUDECODE`, `DC_REMOTE_DEVICE`, `DEV_GUARD_AGENT`, …).

| Key | Default | Meaning |
| --- | --- | --- |
| `policy.mode` | `observe` | `observe` (record and warn), `guard` (risky actions on the managed path need approval), `strict` (also unknown commands, unverifiable commands and outside writes) |
| `policy.protectedBranches` | `main,master,production,release` | pushes to these need approval; commits on them are flagged |
| `policy.requireApproval` | all risk actions except `PROTECTED_BRANCH_COMMIT`, `UNVERIFIABLE`, `NOT_ALLOWLISTED` | actions held for approval in `guard` |
| `policy.block` | none | actions refused outright |
| `policy.massDeleteThreshold` | `20` | file count that makes a delete `MASS_DELETE` |
| `policy.allow` | common dev tools | `strict` entry-command allowlist |
| `policy.writableOutside` | none | absolute paths outside the project that writes may target |
| `policy.approvalTtlMinutes` | `30` | default approval lifetime |
| `policy.approvalMaxUses` | `1` | default approval uses |
| `remote.host` | `127.0.0.1` | remote MCP bind address (non-loopback also needs `--allow-non-loopback`) |
| `remote.port` | `8787` | remote MCP port |
| `remote.allowedOrigins` | none | browser origins allowed to call the endpoint |

List values are comma-separated; an empty value clears the list. Remote credentials are stored as SHA-256 hashes in `.devguard/remote/tokens.json` (mode 0600); approvals, policy decisions and agent activity are ledger events in `.devguard/events/`. All of it is local-only and untracked. See [universal-agents.md](./universal-agents.md).
