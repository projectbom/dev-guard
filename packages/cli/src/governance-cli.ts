import { describeCliRoot, resolveCliRoot } from "./project-root.js";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { approvalState } from "./agent-governance.js";
import { resolveExecutionContext, sameExecution } from "./execution-worktree.js";
import { agentShellMarkers, ApprovalError, approvalViews, denyApproval, grantApproval, loadPolicy, readFolded } from "./governance.js";
import { evaluateCommand, uncontrolledPaths } from "./policy.js";
import { listParallelTasks } from "./parallel-tasks.js";
import { identityFromShellEnv, toOwner } from "./thread-ownership.js";
import { readRuntimeState, resolveCurrentTaskState } from "./runtime-state.js";

async function projectRoot(root: string): Promise<{ project: string; tree: string; worktreeKey?: string }> {
  const context = await resolveExecutionContext(resolve(root)).catch(() => undefined);
  if (!context) throw new Error(`${resolve(root)} is not inside a DevGuard project.`);
  return { project: context.projectRoot, tree: context.execution?.absPath ?? context.projectRoot, ...(context.execution ? { worktreeKey: context.execution.key } : {}) };
}

function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** `dev-guard approval list|grant|deny|show`. */
export async function runApproval(root: string, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  try {
    const { project } = await projectRoot(root);
    if (!sub || sub === "list") {
      const folded = await readFolded(project);
      const views = approvalViews(folded.agents?.approvals ?? []).reverse();
      const shown = rest.includes("--all") ? views : views.filter((view) => view.state === "PENDING" || view.state === "GRANTED");
      if (rest.includes("--json") || !process.stdout.isTTY) {
        process.stdout.write(`${JSON.stringify({ approvals: shown, total: views.length })}\n`);
        return;
      }
      if (shown.length === 0) {
        console.log(`No ${rest.includes("--all") ? "" : "pending or active "}approvals.${views.length ? ` (${views.length} settled: --all)` : ""}`);
        return;
      }
      for (const view of shown) {
        console.log(`${view.approvalId}  ${view.state}${view.state === "GRANTED" ? ` (${view.uses}/${view.maxUses} used, until ${view.expiresAt})` : view.state === "PENDING" ? ` (asks until ${view.expiresAt})` : ""}`);
        console.log(`  ${view.actions.join(", ")}${view.target ? ` → ${view.target}` : ""}`);
        console.log(`  ${view.command}  [${view.worktree ? `${view.worktree}:` : ""}${view.cwd}]${view.taskId ? `  task ${view.taskId}` : ""}`);
        if (view.state === "PENDING") console.log(`  → dev-guard approval grant ${view.approvalId}   |   dev-guard approval deny ${view.approvalId}`);
      }
      return;
    }
    if (sub === "show") {
      const id = rest[0];
      const approval = (await readFolded(project)).agents?.approvals.find((entry) => entry.approvalId === id);
      if (!approval) throw new ApprovalError(`No approval ${id ?? "(none given)"} in this project.`, "unknown");
      process.stdout.write(`${JSON.stringify({ ...approvalViews([approval])[0], reasons: undefined, candidateHash: approval.candidateHash, state: approvalState(approval) })}\n`);
      return;
    }
    if (sub === "grant") {
      const id = rest.find((arg) => !arg.startsWith("--"));
      if (!id) throw new ApprovalError("Usage: dev-guard approval grant <apr_id> [--ttl <minutes>] [--uses <n>]", "usage");
      const ttl = numberFlag(rest, "--ttl");
      const uses = numberFlag(rest, "--uses");
      const granted = await grantApproval(project, { approvalId: id, ...(ttl !== undefined ? { ttlMinutes: ttl } : {}), ...(uses !== undefined ? { maxUses: uses } : {}), interactive: interactive(), env: process.env, confirm: ask });
      console.log(`Approved ${granted.approvalId}: ${granted.granted?.maxUses} use(s) until ${granted.granted?.expiresAt}. The agent can now run exactly that command again.`);
      return;
    }
    if (sub === "deny") {
      const id = rest.find((arg) => !arg.startsWith("--"));
      if (!id) throw new ApprovalError("Usage: dev-guard approval deny <apr_id> [--reason <text>]", "usage");
      const reasonIndex = rest.indexOf("--reason");
      await denyApproval(project, { approvalId: id, ...(reasonIndex !== -1 && rest[reasonIndex + 1] ? { reason: rest[reasonIndex + 1] } : {}), interactive: interactive(), env: process.env });
      console.log(`Denied ${id}. The agent is told not to retry it.`);
      return;
    }
    throw new ApprovalError(`Unknown subcommand: ${sub}. Use: dev-guard approval list|show|grant|deny`, "usage");
  } catch (error) {
    process.stderr.write(`dev-guard approval: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof ApprovalError && error.code === "declined" ? 1 : 2;
  }
}

function numberFlag(args: readonly string[], flag: string): number | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = Number(args[index + 1]);
  if (!Number.isFinite(value) || value <= 0) throw new ApprovalError(`${flag} needs a positive number.`, "usage");
  return value;
}

/** `dev-guard policy show|check -- <command>` — read-only. */
export async function runPolicy(root: string, args: string[]): Promise<void> {
  const [sub] = args;
  const { project, tree, worktreeKey } = await projectRoot(root);
  const policy = await loadPolicy(project);
  if (!sub || sub === "show") {
    const view = {
      // Which project answered, and why this one: a mismatch with the
      // directory the command ran in is visible, never silent.
      project,
      ...(tree !== project ? { worktree: tree } : {}),
      resolvedFrom: describeCliRoot(resolveCliRoot()),
      mode: policy.mode,
      enforcement: policy.mode === "observe" ? "none — commands are recorded and warned about, never stopped" : "only for commands run through `dev-guard agent exec|run` (and Claude Code's Bash tool when the policy hook is installed)",
      requireApproval: policy.requireApproval,
      block: policy.block,
      protectedBranches: policy.protectedBranches,
      massDeleteThreshold: policy.massDeleteThreshold,
      ...(policy.mode === "strict" ? { allow: policy.allow } : {}),
      approvals: { ttlMinutes: policy.approvalTtlMinutes, maxUses: policy.approvalMaxUses, grantedBy: "a person at a local terminal: `dev-guard approval grant <id>`" },
      uncontrolled: uncontrolledPaths(policy.mode)
    };
    if (args.includes("--json") || !process.stdout.isTTY) {
      process.stdout.write(`${JSON.stringify(view)}\n`);
      return;
    }
    console.log(`Execution policy: ${view.mode}`);
    console.log(`  project: ${view.project}${view.worktree ? ` (worktree ${view.worktree})` : ""}`);
    console.log(`  enforced: ${view.enforcement}`);
    console.log(`  approval needed for: ${view.requireApproval.join(", ") || "(none)"}`);
    if (view.block.length) console.log(`  always blocked: ${view.block.join(", ")}`);
    console.log(`  protected branches: ${view.protectedBranches.join(", ")}`);
    console.log("  NOT controlled:");
    for (const line of view.uncontrolled) console.log(`    - ${line}`);
    return;
  }
  if (sub === "check") {
    const separator = args.indexOf("--");
    if (separator === -1 || separator === args.length - 1) throw new Error("Usage: dev-guard policy check -- <command> [args...]");
    const cwd = await realpath(resolve(root)).catch(() => resolve(root));
    const runtime = await readRuntimeState(project);
    const open = (await resolveCurrentTaskState(project, runtime)).open;
    const evaluation = await evaluateCommand({ argv: args.slice(separator + 1), treeRoot: await realpath(tree).catch(() => tree), cwd, projectRoot: project, ...(worktreeKey ? { worktreeKey } : {}), ...(open && runtime.sessionId ? { taskId: runtime.sessionId } : {}), policy });
    process.stdout.write(`${JSON.stringify({ mode: evaluation.mode, verdict: evaluation.verdict, actions: evaluation.actions, needsApproval: evaluation.needsApproval, blocked: evaluation.blocked, note: "dry run — nothing was run or recorded" })}\n`);
    return;
  }
  throw new Error(`Unknown subcommand: ${sub}. Use: dev-guard policy show|check -- <command>`);
}

/** Refuses a policy change from a shell an agent started. */
export function assertPolicyChangeAllowed(env: NodeJS.ProcessEnv): void {
  const markers = agentShellMarkers(env);
  if (markers.length) throw new Error(`Refused: policy settings are changed only by a person, not from a shell an AI agent started (${markers.join(", ")}).`);
}

/**
 * `dev-guard lease list [--json]` | `dev-guard lease release <resource> --effect succeeded|failed|unknown [--note <text>]`.
 * A lease whose holder is gone (ORPHANED), or whose change is not known to have
 * ended (PENDING), is never released on time alone:
 * a person checks the target and releases it here, saying what the effect
 * was; an agent shell may release only a lease its own task holds.
 */
/**
 * Whether this agent shell is proven to belong to the task holding a lease.
 * A task id string is never proof: the holding task must be open in this
 * shell's own working tree (the current task or a parallel task there) and
 * have a recorded owner thread that this shell's observed thread id
 * (CODEX_THREAD_ID / CLAUDE_CODE_SESSION_ID) matches. Anything unproven —
 * another tree's or lane's task, a closed task, a task with no recorded owner,
 * a shell with no observable thread — is not the agent's own.
 */
export async function agentOwnsLeaseTask(root: string, leaseTaskId: string | undefined): Promise<{ own: boolean; why: string }> {
  if (!leaseTaskId) return { own: false, why: "the lease names no task" };
  const context = await resolveExecutionContext(resolve(root)).catch(() => undefined);
  if (!context) return { own: false, why: "this shell is not inside the project" };
  const { projectRoot: project, execution } = context;
  const runtime = await readRuntimeState(project);
  const open = runtime.currentTask ? (await resolveCurrentTaskState(project, runtime)).open : undefined;
  const here: Array<{ taskId: string; owner?: { provider: string; threadIdHash: string } }> = [
    ...(open && runtime.sessionId && sameExecution(open.execution, execution) ? [{ taskId: runtime.sessionId, owner: open.owner }] : []),
    ...(await listParallelTasks(project)).filter((lane) => sameExecution(lane.currentTask.execution, execution)).map((lane) => ({ taskId: lane.sessionId, owner: lane.currentTask.owner }))
  ];
  const task = here.find((entry) => entry.taskId === leaseTaskId);
  if (!task) return { own: false, why: "the lease belongs to a task that is not open in this working tree" };
  if (!task.owner) return { own: false, why: "the holding task has no recorded agent thread, so ownership cannot be proven" };
  const identity = identityFromShellEnv(process.env);
  if (!identity) return { own: false, why: "this shell has no observable thread id, so ownership cannot be proven" };
  const caller = toOwner(identity);
  if (caller.provider !== task.owner.provider || caller.threadIdHash !== task.owner.threadIdHash) return { own: false, why: "the lease belongs to a task started by another agent thread" };
  return { own: true, why: "" };
}

export async function runLease(root: string, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { listLeases, readLease, releaseLease, leaseStatus } = await import("./resource-leases.js");
  try {
    const { project } = await projectRoot(root);
    if (!sub || sub === "list") {
      const leases = await listLeases(project);
      if (rest.includes("--json") || !process.stdout.isTTY) {
        process.stdout.write(`${JSON.stringify({ leases })}\n`);
        return;
      }
      if (!leases.length) {
        console.log("No resource leases held.");
        return;
      }
      for (const lease of leases) {
        console.log(`${lease.resource}  ${lease.status}  since ${lease.acquiredAt}${lease.taskId ? `  task ${lease.taskId}` : ""}`);
        console.log(`  ${lease.command}  [${lease.path}, pid ${lease.holderPid}@${lease.host}]`);
        for (const run of lease.runs ?? []) if (run.state === "PENDING") console.log(`  ended, but not known to have finished: ${run.command}\n    ${run.because ?? ""}${run.requests?.length ? ` — settle with: dev-guard external record --settles ${run.requests.join(" / ")} …` : ""}`);
        if (lease.status !== "HELD") console.log(`  → check the target, then: dev-guard lease release ${lease.resource} --effect succeeded|failed|unknown`);
      }
      return;
    }
    if (sub === "release") {
      const valueFlags = new Set(["--effect", "--note"]);
      const resource = rest.find((arg, index) => !arg.startsWith("--") && !valueFlags.has(rest[index - 1] ?? ""));
      const value = (flag: string) => {
        const index = rest.indexOf(flag);
        return index === -1 ? undefined : rest[index + 1];
      };
      if (!resource) throw new Error("Usage: dev-guard lease release <resource> --effect succeeded|failed|unknown [--note <text>]");
      const lease = await readLease(project, resource);
      if (!lease) {
        process.stdout.write(`${JSON.stringify({ ok: true, released: false, note: `No lease on ${resource}.` })}\n`);
        return;
      }
      const effectText = (value("--effect") ?? "").toUpperCase();
      if (!["SUCCEEDED", "FAILED", "UNKNOWN"].includes(effectText)) throw new Error("Say what the holder's change did: --effect succeeded|failed|unknown (check the target first).");
      const markers = agentShellMarkers(process.env);
      // An agent shell releases only a lease its own task holds, proven by
      // its working tree and its agent thread — never by a task id it names.
      const ownership = markers.length ? await agentOwnsLeaseTask(root, lease.taskId) : { own: false, why: "" };
      const ownTask = ownership.own;
      if (markers.length && !ownTask) {
        process.stdout.write(`${JSON.stringify({ ok: false, refused: "agent_shell", error: `Refused: this shell was started by an AI agent (${markers.join(", ")}) and ${ownership.why}. Ask the user to release it in their own terminal.` })}\n`);
        process.exitCode = 3;
        return;
      }
      // An agent may say how its own change ended after checking it; giving the protection up without knowing is the user's call.
      if (markers.length && effectText === "UNKNOWN") {
        process.stdout.write(`${JSON.stringify({ ok: false, refused: "effect_unknown", error: `Refused: ${resource} is protected because it is not known how the change ended. Check the target and release it with --effect succeeded or failed, or ask the user to release it in their own terminal.` })}\n`);
        process.exitCode = 3;
        return;
      }
      if (leaseStatus(lease) === "HELD" && !ownTask && !rest.includes("--force")) {
        throw new Error(`${resource} is still HELD by a live process (pid ${lease.holderPid}). Wait for it, or pass --force after confirming that run is not changing the target.`);
      }
      const released = await releaseLease(project, resource, { effect: effectText as "SUCCEEDED" | "FAILED" | "UNKNOWN", ...(value("--note") ? { note: value("--note")! } : {}), ...(ownTask && lease.taskId ? { taskId: lease.taskId } : {}) });
      process.stdout.write(`${JSON.stringify({ ok: true, released: Boolean(released), resource, effect: effectText })}\n`);
      return;
    }
    throw new Error(`Unknown lease command: ${sub}. Use list or release.`);
  } catch (error) {
    process.stderr.write(`dev-guard lease: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
