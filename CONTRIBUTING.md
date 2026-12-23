# Contributing to DevGuard

Thanks for helping. DevGuard is the verified state layer for AI coding agents: it keeps task context, validation evidence and handoff in the project's local `.devguard/`, for every agent. Contributions that keep it small, local and deterministic are the ones most likely to be merged.

## Scope

In scope: task context, validation evidence and its provenance, freshness, handoff, agent integrations (MCP, hooks, plugins), parallel-task and resource-lease protection, privacy, performance, documentation.

Out of scope: memory or chat history products, code review, an IDE, an autonomous agent, cloud services, anything that needs an API key for core behaviour. AI features stay opt-in (`task-ai`, AI `review`).

## Layout

| Path | What it is |
|---|---|
| `packages/core` | `@dev-guard/core`: scanning, diff analysis, quality checks. No I/O policy, no agent logic. |
| `packages/cli` | `@dev-guard/cli`: the `dev-guard` command, watch, MCP server, hooks, ledger, verified state. |
| `plugins/shared` | Source of the Claude Code and Codex plugins: the launcher (`dev-guard-plugin.mjs`) and skill templates. |
| `plugins/claude-code`, `plugins/codex` | Generated plugin folders. Do not edit them by hand. |
| `.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json` | Generated marketplace files for Claude Code and Codex. |
| `scripts/` | Repository scripts: plugin sync, release preflight. |
| `demo/cross-agent` | Reproducible cross-agent demo. |
| `docs/` | User and maintainer documentation. |

The plugins are thin launchers. They never contain DevGuard logic: every behaviour lives in the CLI, so the CLI, the plugins and every other agent share one engine and one `.devguard/` state. A change that needs new plugin behaviour is a CLI change plus, if needed, a launcher change.

## Build and test

Node.js 22 or newer and pnpm 9 (the version is pinned in `package.json` → `packageManager`).

```bash
pnpm install --frozen-lockfile
pnpm -r build
pnpm --filter @dev-guard/cli test
```

After editing anything in `plugins/shared` or bumping the CLI version, regenerate the plugin folders and commit the result:

```bash
node scripts/sync-plugins.mjs
node scripts/sync-plugins.mjs --check   # what CI's plugin test enforces
```

Plugin manifests can be checked with Claude Code's own validator: `claude plugin validate --strict plugins/claude-code` and `claude plugin validate --strict .`.

To develop against a real project without publishing, see [docs/local-development.md](./docs/local-development.md). Rebuilding a globally linked checkout changes every project's MCP server, hooks and watch at once; prefer a separate worktree for experiments.

## Rules for changes

- **Tests run in isolation.** CLI and MCP child processes in tests use `fixtureEnv()` from `packages/cli/test/support/fixture-env.js`, so an inherited `INIT_CWD`, agent thread id or `HOME` never points a test at a real project. Tests create their own temporary Git repositories; they never touch `~/.claude`, `~/.codex` or a real project.
- **Evidence stays honest.** Never promote AGENT_REPORTED evidence to OBSERVED, carry an earlier PASS over to changed files, or count another session's or worktree's result as the current task's. NOT_OBSERVABLE, UNKNOWN, STALE and BLOCKED are never success.
- **Contracts are additive.** MCP tool names and schemas, CLI commands, hook-state lines, ledger event types and `.devguard/` file formats keep working for existing users. New fields are additive; old readers must ignore them.
- **No new runtime dependencies** without a clear reason in the pull request. The plugin launcher uses Node built-ins only.
- **Local first.** No network calls, telemetry or self-update. Setup and uninstall change only DevGuard's own files and entries.
- **Documentation matches what was run.** Example commands and install steps in docs must have been run. Do not claim token savings, speed-ups or security guarantees that were not measured; the command policy is a guard rail, not a sandbox.
- **No private data.** Do not commit logs, transcripts or `.devguard/` content from real projects, credentials, or customer data. Fixtures are synthetic.

## Pull requests

1. Branch from `main` (`feat/…`, `fix/…`, `docs/…`).
2. Keep the change focused; explain what changed and why, and how you verified it (commands and results).
3. CI must pass: build, the CLI test suite (macOS, Node 22 and 24; Linux is reported but not yet blocking), and the package-contents check.
4. User-visible changes get a `CHANGELOG.md` entry.

## Reporting issues

Open a GitHub issue with the DevGuard version (`dev-guard --version`), your OS, Node version, which agent and integration you use (CLI, MCP, Claude Code or Codex plugin), what you ran and what happened. `dev-guard doctor` (add `--plugin` for plugin setups) output helps. Remove anything private from logs first. Report security problems privately to the maintainers rather than in a public issue.

## License

By contributing you agree that your contribution is licensed under the repository's MIT license.
