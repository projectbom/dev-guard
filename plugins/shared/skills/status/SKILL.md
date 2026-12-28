---
name: status
description: Show DevGuard's verified project state, plugin health, the local dashboard or a handoff. Use when the user asks for DevGuard status, doctor, dashboard, whether earlier checks still hold, which task is open, or how to continue in another agent.
---

# DevGuard status

Run these in the project root and summarise the result for the user. They only read state, except where noted.

- `dev-guard status` — watch state, quality verdict and next action.
- `dev-guard doctor --plugin` — is this project served by the plugin, is the plugin installed for {{CLIENT_LABEL}} / {{OTHER_LABEL}}, are DevGuard's project entries duplicating it, has the plugin's Stop hook run here.
- `dev-guard agent status` — open agent sessions, policy and approvals.
- `dev-guard lease list` — deploy/database/infra resources held by a task. A PENDING or ORPHANED lease means the change is not known to have finished: check the service first; only your own task's lease may be settled by you, any other by the user at their own terminal.
- `dev-guard dashboard` — opens the local dashboard in the browser (a local server; nothing leaves the machine). Start it only when the user asks.
- `dev-guard handoff` — writes the handoff for the next session (it writes `.devguard/` reports).

Validation shown as STALE, UNKNOWN, NOT_OBSERVABLE or BLOCKED is not verified: report it as such. To continue in another agent, the next agent calls `prepare_task_context` in the same project; DevGuard's state carries over without copying anything.
