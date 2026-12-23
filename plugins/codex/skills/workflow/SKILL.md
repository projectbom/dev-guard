---
name: workflow
description: DevGuard task workflow. Use at the start of every coding or code-analysis task in a project set up for DevGuard (it has a .devguard/ folder), after running any build, test, typecheck or manual check, and when a task ends. Covers prepare_task_context, record_validation_result, record_task_outcome and DevGuard's thread rollover advice.
---

# DevGuard task workflow

DevGuard is the verified state layer for this project: task context, validation evidence and handoff live in the project's `.devguard/` folder and are shared with every other agent and the `dev-guard` CLI working on it. The DevGuard MCP server of this plugin provides the tools below.

## Start of a task

1. Call `prepare_task_context` with the user's concrete request **before** searching or reading project files. Put every file the user named in `explicitInputs` (repo-relative paths).
2. Read the TARGET ranges it returns first. Open a CANDIDATE only for a concrete gap. REFERENCE files are background.
3. Follow its `nextAction`, constraints, the carried-over dirty-work warning and any unresolved validation from the previous task.
4. Do not run repository-wide searches until the returned ranges leave a concrete gap.
5. DevGuard binds each call to the workspace Codex recorded for this thread. If a tool answers that the workspace is not observable, call it again with `projectRoot` set to the absolute path of the project root.

## Evidence

- After you actually run a build, typecheck, test, lint, manual QA step or runtime check, call `record_validation_result` with the exact command, the exit code you saw and PASS/FAIL/UNKNOWN. Never record a check you did not run.
- DevGuard matches the command against your own transcript: a match is OBSERVED, anything else is AGENT_REPORTED. A result from an earlier task, another session or another worktree is never this task's PASS. A check becomes STALE when the files it covered change; run it again instead of reusing it.
- Treat NOT_OBSERVABLE, UNKNOWN, STALE and BLOCKED as "not verified", never as success.

## End of a task

- Call `record_task_outcome` once with PASS, FAIL, STOPPED, BLOCKED or UNKNOWN (one sentence each for reason / blockedOn / nextIntent).
- Call `record_user_decision` only for a decision the user explicitly stated.
- The plugin's Stop hook runs `dev-guard done` for you when the turn ends; you do not need to run it.

## Threads

- When a tool result reports thread state `SOON` or `NEW_THREAD`, end your final reply for the task with its `userNotice` sentence. Say nothing about threads for `LOW` or `UNKNOWN`.
- A separate or large next task belongs in a fresh thread; the next agent (this one, Claude Code, or the CLI) resumes from DevGuard's state with `prepare_task_context`.

## Never

- Edit generated files under `.devguard/context/`, `.devguard/reports/`, `.devguard/prompts/` or `.devguard/runtime.json`.
- Present DevGuard's command checks as a security sandbox.
