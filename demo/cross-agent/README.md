# Cross-agent demo

A reproducible walk-through of DevGuard's verified project state across two agents, in a throwaway Git repository.

```bash
npm install -g @dev-guard/cli@next   # 0.17.0-rc.0 or newer, once it is published
node demo/cross-agent/run-demo.mjs
```

From a clone with a local build, point it at that build instead: `DEV_GUARD_CLI=$PWD/packages/cli/dist/index.js node demo/cross-agent/run-demo.mjs`. Add `--keep` to keep the demo project and inspect `.devguard/`.

| Step | What happens | What DevGuard shows |
|---|---|---|
| Setup | `dev-guard setup --plugin all` | no project MCP entry or Stop hook; the plugins provide them |
| 1 | Claude Code starts a task (`agent start`) | the task, its caller `claude (observed)` and the file to read first |
| 2 | Claude edits and runs `npm test` through `agent run` | `TEST unit PASS (exit 0) — OBSERVED` |
| 3 | Claude's session ends; the plugin Stop hook fires | `TASK_CLOSED` for Claude's task |
| 4 | Codex starts the next task | it continues Claude's task, and Claude's check is listed as verified |
| 5 | Codex changes the file that check covered | the old PASS is no longer verified: it is STALE |
| 6 | Two tasks start in two Git worktrees | two separate tasks; the second is marked as a parallel task |
| 7 | Both try `vercel --prod` with `policy.mode guard` | A holds `deploy:vercel`; B is refused (`resource_busy`, exit 3); A's lease is released when its run ends |

What is real: the DevGuard CLI and the plugin launcher's Stop hook, called the way Claude Code and Codex call them. What is simulated: the agents. Each one is its thread id in the environment and its Stop-hook payload; no model is called and nothing leaves the machine. `vercel` is a local fake script; no deploy happens. Step 7 sets the policy with `dev-guard config set`, which DevGuard allows only from a shell without an agent marker (the demo starts from such an environment).

Verified on macOS with Node.js 22. The fake `vercel` is a POSIX shell script, so step 7 needs macOS or Linux.
