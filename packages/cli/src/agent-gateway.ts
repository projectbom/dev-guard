import { readFile, realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { relative, resolve } from "node:path";
import { capabilityFor, CAPABILITY_NOTES, deriveSessions, linkDesktopCommanderSessions, readDesktopCommanderActivity, shellAttribution, type CapabilityInputs, type SessionsOverview, type DesktopCommanderActivity } from "./agent-sessions.js";
import type { ExecutionWorktree } from "./execution-worktree.js";
import { resolveExecutionContext } from "./execution-worktree.js";
import { fromRoot } from "./fs.js";
import { consumeApproval, displayCommand, loadPolicy, readFolded, recordActivity, recordExternal, recordPolicyDecision, requestApproval, approvalViews } from "./governance.js";
import { getHookStatus } from "./hooks.js";
import { evaluateCommand, uncontrolledPaths, type PolicyEvaluation, type RiskAction } from "./policy.js";
import { readRuntimeState, resolveCurrentTaskState } from "./runtime-state.js";
import { pidAlive, readWatchProcessRecord } from "./watch-process.js";
import type { FoldedState } from "./project-state.js";

/**
 * DevGuard's managed execution path: every `dev-guard agent run|exec`
 * passes `gateCommand` first. Observe mode only records what it saw;
 * guard/strict hold a command that needs the user's approval until a
 * person grants it at their own terminal (governance.ts).
 */

export interface GateInput {
  project: string;
  execution?: ExecutionWorktree;
  cwd: string;
  tree: string;
  argv: readonly string[];
  display: string;
  taskId?: string;
  path: "agent-exec" | "agent-run" | "dc-shell";
  approvalId?: string;
  /** The caller already decided the task (possibly none): skip the runtime lookup. */
  taskResolved?: boolean;
}

export interface GateResult {
  proceed: boolean;
  taskId?: string;
  evaluation: PolicyEvaluation;
  /** Redacted command (what the ledger keeps). */
  command: string;
  approvalUsed?: string;
}

export async function gateCommand(input: GateInput): Promise<GateResult> {
  let taskId = input.taskId;
  if (!input.taskResolved && !taskId) {
    const runtime = await readRuntimeState(input.project);
    const open = (await resolveCurrentTaskState(input.project, runtime)).open;
    taskId = open ? runtime.sessionId : undefined;
  }
  const policy = await loadPolicy(input.project);
  const treeRoot = await realpath(input.tree).catch(() => input.tree);
  const evaluation = await evaluateCommand({ argv: input.argv, treeRoot, cwd: input.cwd, projectRoot: input.project, ...(input.execution ? { worktreeKey: input.execution.key } : {}), ...(taskId ? { taskId } : {}), policy });
  const command = displayCommand(input.argv);
  const worktree = input.execution?.path;
  const base = { taskId, evaluation, command };
  if (evaluation.verdict === "ALLOW") return { proceed: true, ...base };
  if (evaluation.verdict === "WARN") {
    await recordPolicyDecision(input.project, { taskId, evaluation, enforced: false, command, path: input.path, ...(worktree ? { worktree } : {}) });
    process.stderr.write(`dev-guard ${input.path.replace("-", " ")}: policy ${evaluation.mode} — ${evaluation.reasons.join("; ")} (recorded, not stopped)\n`);
    return { proceed: true, ...base };
  }
  if (evaluation.verdict === "BLOCK") {
    await recordPolicyDecision(input.project, { taskId, evaluation, enforced: true, command, path: input.path, ...(worktree ? { worktree } : {}) });
    refuse({
      refused: "policy_block",
      mode: evaluation.mode,
      actions: evaluation.blocked,
      reasons: evaluation.reasons,
      error: `The project's execution policy blocks this command (${evaluation.blocked.join(", ")}). It was not run.`,
      next: "Tell the user it is blocked by policy.block; only they can change .devguard/config.json."
    });
    return { proceed: false, ...base };
  }
  // REQUIRE_APPROVAL
  const consumed = await consumeApproval(input.project, { candidateHash: evaluation.candidateHash, ...(input.approvalId ? { approvalId: input.approvalId } : {}), ...(taskId ? { taskId } : {}) });
  if (consumed.ok) {
    await recordPolicyDecision(input.project, { taskId, evaluation, enforced: true, command, path: input.path, approvalId: consumed.approval.approvalId, ...(worktree ? { worktree } : {}) });
    process.stderr.write(`dev-guard ${input.path.replace("-", " ")}: approval ${consumed.approval.approvalId} used (${consumed.use}/${consumed.approval.granted?.maxUses ?? 1}) for ${evaluation.needsApproval.join(", ")}\n`);
    return { proceed: true, ...base, approvalUsed: consumed.approval.approvalId };
  }
  if (consumed.reason === "denied" || consumed.reason === "lock" || consumed.reason === "mismatch") {
    await recordPolicyDecision(input.project, { taskId, evaluation, enforced: true, command, path: input.path, ...(consumed.approvalId ? { approvalId: consumed.approvalId } : {}), ...(worktree ? { worktree } : {}) });
    refuse({
      refused: consumed.reason === "denied" ? "approval_denied" : consumed.reason === "mismatch" ? "approval_mismatch" : "approval_lock",
      ...(consumed.approvalId ? { approvalId: consumed.approvalId } : {}),
      actions: evaluation.needsApproval,
      error: `${consumed.detail} The command was not run.`,
      next: consumed.reason === "denied" ? "The user denied this command. Do not retry it; ask the user how to proceed." : consumed.reason === "mismatch" ? "Run the exact command that was approved, or run this one without --approval to request a new approval." : "Retry in a moment."
    });
    return { proceed: false, ...base };
  }
  const relCwd = relative(treeRoot, input.cwd) || ".";
  const requested = await requestApproval(input.project, { taskId, evaluation, command, cwd: relCwd, ...(worktree ? { worktree } : {}) });
  await recordPolicyDecision(input.project, { taskId, evaluation, enforced: true, command, path: input.path, approvalId: requested.approval.approvalId, ...(worktree ? { worktree } : {}) });
  refuse({
    refused: "approval_required",
    approvalId: requested.approval.approvalId,
    ...(consumed.reason === "expired" || consumed.reason === "used_up" ? { previousApproval: `${consumed.approvalId} is ${consumed.reason === "expired" ? "EXPIRED" : "USED_UP"}` } : {}),
    mode: evaluation.mode,
    actions: evaluation.needsApproval,
    reasons: evaluation.reasons,
    expiresAt: requested.approval.requestExpiresAt,
    error: `This command needs the user's approval (${evaluation.needsApproval.join(", ")}). It was not run.`,
    next: `Ask the user to run, in their own terminal (not through you): dev-guard approval grant ${requested.approval.approvalId} — then run exactly the same command again from the same directory. Do not try to approve it yourself: approvals from an agent shell are refused.`
  });
  return { proceed: false, ...base };
}

function refuse(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ok: false, ...value })}\n`);
  process.exitCode = 3;
}

function newRunId(): string {
  return `run_${randomBytes(6).toString("hex")}`;
}

export async function recordManagedRunStart(project: string, taskId: string | undefined, runKind: "check" | "action", command: string): Promise<string | undefined> {
  if (!taskId) return undefined;
  const runId = newRunId();
  const transport = shellAttribution(process.env).transport;
  await recordActivity(project, taskId, { kind: "run-start", runId, runKind, command, transport }).catch(() => undefined);
  return runId;
}

const SERVICE_ACTIONS: readonly RiskAction[] = ["PRODUCTION_DEPLOY", "PACKAGE_PUBLISH", "DB_MIGRATION", "PRODUCTION_DB", "IAM_CHANGE", "SECRET_CHANGE", "INFRA_CHANGE", "SERVICE_SHUTDOWN", "TRAFFIC_CHANGE"];

export function serviceActionsOf(evaluation: PolicyEvaluation): Array<{ action: RiskAction; target?: string }> {
  return evaluation.actions.filter((entry) => SERVICE_ACTIONS.includes(entry.action)).map((entry) => ({ action: entry.action, ...(entry.target ? { target: entry.target } : {}) }));
}

/**
 * The end of a managed run. An external-service action run here is
 * recorded as CONTROLLED: DevGuard saw the command and its exit code — not
 * the service's resulting state (that needs an adapter reading the service).
 */
export async function recordManagedRunEnd(project: string, taskId: string | undefined, runId: string | undefined, exitCode: number | undefined, services: Array<{ action: RiskAction; target?: string }> = [], command?: string): Promise<void> {
  if (taskId && runId) await recordActivity(project, taskId, { kind: "run-end", runId, ...(exitCode !== undefined ? { exitCode } : {}) }).catch(() => undefined);
  for (const service of services) {
    await recordExternal(project, {
      ...(taskId ? { taskId } : {}),
      payload: {
        service: service.target ?? "unknown",
        action: service.action,
        evidence: "CONTROLLED",
        status: exitCode === 0 ? "SUCCEEDED" : exitCode === undefined ? "UNKNOWN" : "FAILED",
        observedAt: new Date().toISOString(),
        adapter: "managed-command",
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(command ? { detail: `${command} — the command's exit code, not the service's state` } : {})
      }
    }).catch(() => undefined);
  }
}

// --- status ---------------------------------------------------------------------

export interface AgentOverview extends SessionsOverview {
  watchRunning: boolean;
  policy: { mode: string; uncontrolled: string[] };
  approvals: ReturnType<typeof approvalViews>;
  recentPolicy: Array<{ at: string; verdict: string; enforced: boolean; actions: string[]; command: string; path: string; taskId?: string; approvalId?: string }>;
  external: Array<{ at: string; service: string; action: string; evidence: string; status: string; taskId?: string; adapter: string }>;
  desktopCommander?: DesktopCommanderActivity & { guard?: { installed: boolean; file: string; stale?: boolean } };
  capabilityNotes: typeof CAPABILITY_NOTES;
  thisShell: ReturnType<typeof shellAttribution> & { capability: ReturnType<typeof capabilityFor> };
}

export async function isWatchRunning(project: string): Promise<boolean> {
  const record = await readWatchProcessRecord(project).catch(() => undefined);
  if (!record || record.stoppedAt) return false;
  if (pidAlive(record.pid) === false) return false;
  return Date.now() - Date.parse(record.heartbeatAt) < 60_000;
}

/** Claude Code PreToolUse policy hook installed in this project (hooks.ts installClaudePolicyHook). */
export async function claudePolicyHookInstalled(project: string): Promise<boolean> {
  const text = await readFile(fromRoot(project, ".claude/settings.json"), "utf8").catch(() => "");
  return text.includes("dev-guard hook claude-pretool") || text.includes("claude-pretool");
}

/** Codex PreToolUse policy hook installed in this project (hooks.ts installCodexPolicyHook); Codex still runs it only once trusted. */
export async function codexPolicyHookInstalled(project: string): Promise<boolean> {
  const text = await readFile(fromRoot(project, ".codex/hooks.json"), "utf8").catch(() => "");
  return text.includes("codex-pretool");
}

export async function capabilityInputs(project: string, folded: FoldedState): Promise<CapabilityInputs> {
  const [watchRunning, policy, claudePolicyHook, codexPolicyHook, hooks] = await Promise.all([
    isWatchRunning(project),
    loadPolicy(project),
    claudePolicyHookInstalled(project),
    codexPolicyHookInstalled(project),
    getHookStatus(project).catch(() => undefined)
  ]);
  return {
    watchRunning,
    policyMode: policy.mode,
    claudePolicyHook,
    codexPolicyHook,
    stopHook: Boolean(hooks?.claudeLastSuccess || hooks?.codexLastSuccess),
    externalAdapters: (folded.agents?.external ?? []).filter((entry) => entry.evidence === "API_OBSERVED").length
  };
}

export async function buildAgentOverview(project: string, options: { includeDesktopCommander?: boolean; now?: number; env?: NodeJS.ProcessEnv } = {}): Promise<AgentOverview> {
  const now = options.now ?? Date.now();
  const folded = await readFolded(project);
  const runtime = await readRuntimeState(project);
  const state = await resolveCurrentTaskState(project, runtime);
  const inputs = await capabilityInputs(project, folded);
  const overview = deriveSessions({ folded, ...(runtime.sessionId ? { currentTaskId: runtime.sessionId } : {}), ...(state.open && runtime.sessionId ? { openTaskId: runtime.sessionId } : {}), capability: inputs, now });
  const agents = folded.agents;
  const thisShellAgent = shellAttribution(options.env ?? process.env);
  let desktopCommander: AgentOverview["desktopCommander"];
  if (options.includeDesktopCommander !== false) {
    const paths = new Set<string>([project, await realpath(project).catch(() => project)]);
    desktopCommander = await readDesktopCommanderActivity([...paths], { ...(options.env ? { env: options.env } : {}), sinceMs: now - 7 * 24 * 60 * 60_000 }).catch(() => undefined);
    if (desktopCommander) {
      const { dcShellGuardState } = await import("./dc-shell-guard.js");
      const guard = await dcShellGuardState(options.env ?? process.env);
      desktopCommander = { ...linkDesktopCommanderSessions(desktopCommander, folded, guard.installed), guard: { installed: guard.installed, file: guard.file, ...(guard.cliExists === false ? { stale: true } : {}) } };
    }
  }
  return {
    ...overview,
    watchRunning: inputs.watchRunning,
    policy: { mode: inputs.policyMode, uncontrolled: uncontrolledPaths(inputs.policyMode) },
    approvals: approvalViews(agents?.approvals ?? [], now).reverse().slice(0, 20),
    recentPolicy: (agents?.policy ?? []).slice(-10).reverse().map((entry) => ({ at: entry.at, verdict: entry.verdict, enforced: entry.enforced, actions: entry.actions, command: entry.command, path: entry.path, ...(entry.taskId ? { taskId: entry.taskId } : {}), ...(entry.approvalId ? { approvalId: entry.approvalId } : {}) })),
    external: (agents?.external ?? []).slice(-10).reverse().map((entry) => ({ at: entry.observedAt, service: entry.service, action: entry.action, evidence: entry.evidence, status: entry.status, adapter: entry.adapter, ...(entry.taskId ? { taskId: entry.taskId } : {}) })),
    ...(desktopCommander ? { desktopCommander } : {}),
    capabilityNotes: CAPABILITY_NOTES,
    thisShell: { ...thisShellAgent, capability: capabilityFor(thisShellAgent, inputs) }
  };
}

async function projectOf(root: string, flag: string | undefined): Promise<string> {
  const context = await resolveExecutionContext(resolve(root, flag ?? ".")).catch(() => undefined);
  if (!context) throw Object.assign(new Error(`${resolve(root, flag ?? ".")} is not inside a DevGuard project.`), { next: "Run it inside a DevGuard project (`dev-guard watch` or `dev-guard setup` there first)." });
  return context.projectRoot;
}

/** `dev-guard agent status [--json]` — read-only. */
export async function runAgentStatus(root: string, args: string[]): Promise<void> {
  const projectFlag = valueOf(args, "--project");
  const project = await projectOf(root, projectFlag);
  const overview = await buildAgentOverview(project, { includeDesktopCommander: !args.includes("--no-desktop-commander") });
  if (args.includes("--json") || !process.stdout.isTTY) {
    // `project` first: which project's sessions these are.
    process.stdout.write(`${JSON.stringify({ project, ...overview })}\n`);
    return;
  }
  process.stdout.write(`Project: ${project}\n${formatAgentOverview(overview)}\n`);
}

export function formatAgentOverview(overview: AgentOverview): string {
  const lines: string[] = [];
  lines.push(`DevGuard agents — policy ${overview.policy.mode}, watch ${overview.watchRunning ? "running" : "not running"}`);
  if (overview.concurrent) lines.push(`! ${overview.concurrent.note}`);
  if (overview.sessions.length === 0) lines.push("  no agent sessions recorded");
  for (const session of overview.sessions.slice(0, 8)) {
    const who = `${session.agent.provider}${session.agent.providerSource === "OBSERVED" ? "" : ` (${session.agent.providerSource.toLowerCase()})`}`;
    lines.push(`  ${session.status.padEnd(16)} ${session.taskId}  ${who} via ${session.agent.transport}${session.worktree ? ` in ${session.worktree}` : ""}`);
    lines.push(`  ${"".padEnd(16)} ${session.task}`);
    lines.push(`  ${"".padEnd(16)} last activity ${session.lastActivityAt}${session.statusNote ? ` — ${session.statusNote}` : ""}`);
  }
  const pending = overview.approvals.filter((approval) => approval.state === "PENDING");
  if (pending.length) {
    lines.push("Approvals waiting for you:");
    for (const approval of pending) lines.push(`  ${approval.approvalId}  ${approval.actions.join(", ")}  ${approval.command}\n    → dev-guard approval grant ${approval.approvalId}   (or: dev-guard approval deny ${approval.approvalId})`);
  }
  if (overview.desktopCommander?.available) {
    const dc = overview.desktopCommander;
    lines.push(`Desktop Commander (last 7 days): ${dc.projectCalls} calls named this project, ${dc.viaDevGuard} through \`dev-guard\`, ${dc.writes} file writes${dc.lastAt ? `, last ${dc.lastAt}` : ""}. Client not recorded by Desktop Commander.`);
    lines.push(`  shell guard: ${dc.guard?.installed ? (dc.guard.stale ? "installed, but its dev-guard path is gone — reinstall" : "installed (zsh commands pass the policy; file tools do not)") : "not installed — `dev-guard install-hooks --agent desktop-commander`"}`);
    for (const session of (dc.sessions ?? []).slice(0, 3)) {
      lines.push(`  ${String(session.managed ?? "UNKNOWN").padEnd(9)} ${session.startedAt} → ${session.lastAt}: ${session.calls} calls, ${session.commands} commands, ${session.checks} checks, ${session.writes} writes${session.linkedTaskIds?.length ? `, task ${session.linkedTaskIds.join(", ")}` : ", no DevGuard task"}`);
      if (session.files.length) lines.push(`  ${"".padEnd(9)} wrote ${session.files.slice(0, 6).join(", ")}${session.files.length > 6 ? ", …" : ""}`);
    }
  }
  lines.push(`Not controlled in any mode: ${overview.policy.uncontrolled.slice(overview.policy.mode === "observe" ? 1 : 0).join("; ")}.`);
  return lines.join("\n");
}

/** `dev-guard agent heartbeat [--task-id <id>]` — the agent says it is still working (AGENT_REPORTED, rate-limited). */
export async function runAgentHeartbeat(root: string, args: string[]): Promise<void> {
  const project = await projectOf(root, valueOf(args, "--project"));
  const runtime = await readRuntimeState(project);
  const open = (await resolveCurrentTaskState(project, runtime)).open;
  const taskId = valueOf(args, "--task-id") ?? (open ? runtime.sessionId : undefined);
  if (!taskId) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: "No open DevGuard task.", next: "Start one with `dev-guard agent start --task \"<request>\"`." })}\n`);
    process.exitCode = 2;
    return;
  }
  const folded = await readFolded(project);
  if (!folded.tasks.some((task) => task.taskId === taskId)) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: `DevGuard has no task ${taskId} in this project.` })}\n`);
    process.exitCode = 2;
    return;
  }
  const transport = shellAttribution(process.env).transport;
  const result = await recordActivity(project, taskId, { kind: "heartbeat", transport }, { provenance: "AGENT_REPORTED", folded });
  process.stdout.write(`${JSON.stringify({ ok: true, taskId, recorded: result.recorded, lastActivityAt: result.lastAt })}\n`);
}

function valueOf(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index !== -1 && args[index + 1] && !args[index + 1].startsWith("--")) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}
