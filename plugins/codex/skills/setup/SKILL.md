---
name: setup
description: Set up DevGuard in the current project, or check the DevGuard CLI. Use when the user asks to set up, install, enable, initialize or update DevGuard, or when a DevGuard tool says the dev-guard CLI is missing or too old, or that the project is not set up.
---

# Set up DevGuard for Codex

The plugin is a thin launcher: it needs the `dev-guard` CLI (npm package `@dev-guard/cli`, Node.js 22+) and a project set up once. No account, API key or network service is involved.

1. Check the CLI: run `dev-guard --version`.
   - Not found, or older than 0.17.0-rc.0: tell the user to install it themselves with `npm install -g @dev-guard/cli@0.17.0-rc.0`. Do not install global packages on your own.
2. Explain what setup writes before running it, in the project root only:
   - `.devguard/` (local state, added to `.gitignore`), the Code Index and Project Knowledge;
   - a marked DevGuard section in `AGENTS.md` and `CLAUDE.md` (text outside the markers is kept);
   - with `--plugin codex`: **no** project-level MCP entry or Stop hook for Codex — this plugin provides them. The choice is saved in `.devguard/config.json`.
3. With the user's agreement, run in the project root: `dev-guard setup --plugin codex`
   - Add `--dry-run` first if the user wants to see the plan without writing anything.
   - If setup lists "Project entries next to the plugin" (DevGuard's own `.mcp.json` / settings / `.codex` entries from an earlier CLI setup), they would make DevGuard's tools appear twice. Offer `dev-guard setup --plugin codex --prune-project-entries`: it removes only DevGuard's own entries, and warns when a file is tracked by Git (teammates may rely on it).
4. Codex runs plugin hooks only after the user trusts them: ask the user to open `/hooks` in Codex and trust the DevGuard Stop hook once (it runs `dev-guard done` when a turn ends).
5. Tell the user to restart the Codex session so the DevGuard tools load, and that `dev-guard watch` (optional) keeps the index fresh and opens the local dashboard.

Undo: `dev-guard setup --no-plugin` returns to project-level entries. Removing the plugin never deletes `.devguard/`.
