import { listParallelTasks, touchParallelTask } from "./parallel-tasks.js";
import { acquireLeases, endLeaseRun, leaseResourcesOf, listLeases, type LeaseStatus, type ResourceLease, type RunEnd } from "./resource-leases.js";
import { readFile, realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SESSION_ACTIVE_WINDOW_MS, capabilityFor, CAPABILITY_NOTES, deriveSessions, linkDesktopCommanderSessions, readDesktopCommanderActivity, shellAttribution, type CapabilityInputs, type SessionsOverview, type DesktopCommanderActivity } from "./agent-sessions.js";
import type { ExecutionWorktree } from "./execution-worktree.js";
import { externalStateOf, outcomeOfRun, type RunFacts } from "./external-state.js";
import type { FoldedExternal } from "./agent-governance.js";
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
  /** The process whose end gives a resource lease back (default: this process). */
  holderPid?: number;
}

export interface GateResult {
  proceed: boolean;
  taskId?: string;
  evaluation: PolicyEvaluation;
  /** Redacted command (what the ledger keeps). */
  command: string;
  approvalUsed?: string;
  /** Resources leased for this run (`deploy:<target>` …): given back when their change is known to have ended (`finishLeasedRun`). */
  leases?: string[];
  leaseRunId?: string;
}

/**
 * The execution policy, then the resource leases: a command allowed to
 * change a deployment, database, infrastructure or registry target takes that
 * target's lease. Held by another task: guard/strict refuse it
 * (`resource_busy`); observe runs it and says so (observe never stops).
 */
export async function gateCommand(input: GateInput): Promise<GateResult> {
  const gate = await gatePolicy(input);
  if (!gate.proceed) return gate;
  await noteRemoteIntegration(input, gate.evaluation);
  const services = serviceActionsOf(gate.evaluation);
  if (!services.length) return gate;
  const leased = await acquireLeases(input.project, {
    ...(gate.taskId ? { taskId: gate.taskId } : {}),
    actions: services,
    command: gate.command,
    path: input.path,
    holderPid: input.holderPid ?? process.pid,
    ...(input.execution?.path ? { worktree: input.execution.path } : {})
  });
  if (leased.ok) return { ...gate, ...(leased.acquired.length ? { leases: leased.acquired.map((lease) => lease.resource), leaseRunId: leased.runId } : {}) };
  const holders = leased.conflicts.map((lease) => ({ resource: lease.resource, status: lease.status, ...(lease.taskId ? { taskId: lease.taskId } : {}), command: lease.command, since: lease.acquiredAt }));
  const described = holders.length
    ? holders.map((entry) => `${entry.resource} (${entry.status}${entry.taskId ? `, task ${entry.taskId}` : ""})`).join(", ")
    : `the lease of ${leaseResourcesOf(services).map((entry) => entry.resource).join(", ")} (the lease store is busy with another DevGuard process)`;
  if (gate.evaluation.mode === "observe") {
    process.stderr.write(`dev-guard ${input.path.replace("-", " ")}: ${described} ${holders.length ? "is held by another task" : "could not be taken"} — observe mode runs it anyway (no lease taken)\n`);
    return gate;
  }
  const orphaned = holders.some((entry) => entry.status === "ORPHANED");
  const pending = holders.some((entry) => entry.status === "PENDING");
  refuse({
    refused: "resource_busy",
    holders,
    error: holders.length ? `Another task holds ${described}: its change of that target is not known to have ended. This command was not run.` : `DevGuard could not take ${described}. This command was not run.`,
    next: orphaned
      ? "The holder is gone and whether its change took effect is unknown. Ask the user to check the target, then release it in their own terminal: dev-guard lease release <resource> --effect succeeded|failed|unknown"
      : pending
      ? "That task's command ended, but whether its change finished is unknown (dev-guard lease list says why). It must be checked on the service first: the holding task records how it ended (dev-guard external record --settles <request> …), or the user checks the target and releases it in their own terminal: dev-guard lease release <resource> --effect succeeded|failed|unknown"
      : "Wait for that run to finish (dev-guard lease list), then run this command again."
  });
  return { ...gate, proceed: false };
}

/**
 * A push that integrates into a protected branch (main…): the remote tip is
 * read first (`git ls-remote`, a few seconds at most). When it moved past what
 * this tree has, another agent integrated in the meantime — the push will be
 * rejected or needs a rebase, and checks run on the old base no longer speak
 * for the result. Said on stderr; never stops the command (Git itself refuses
 * a non-fast-forward push). Unreachable remote: not checked, and said so.
 */
async function noteRemoteIntegration(input: GateInput, evaluation: PolicyEvaluation): Promise<void> {
  const integration = evaluation.actions.find((entry) => entry.action === "PROTECTED_BRANCH_PUSH" && entry.target);
  if (!integration || evaluation.actions.some((entry) => entry.action === "GIT_FORCE_PUSH")) return;
  const argv = [...input.argv];
  const gitIndex = argv.findIndex((arg) => basename(arg) === "git");
  const pushIndex = argv.indexOf("push", gitIndex + 1);
  if (gitIndex === -1 || pushIndex === -1) return;
  let cwd = input.cwd;
  for (let index = gitIndex + 1; index < pushIndex; index += 1) if (argv[index] === "-C" && argv[index + 1]) cwd = resolve(cwd, argv[index + 1]);
  const remote = argv.slice(pushIndex + 1).find((arg) => !arg.startsWith("-")) ?? "origin";
  const branch = integration.target!.replace(/^refs\/heads\//, "");
  const run = (args: string[], timeout: number) => execFileAsync("git", args, { cwd, timeout, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).then((result) => result.stdout.trim()).catch(() => undefined);
  const listed = await run(["ls-remote", "--heads", remote, `refs/heads/${branch}`], 8_000);
  const label = `dev-guard ${input.path.replace("-", " ")}`;
  if (listed === undefined) {
    process.stderr.write(`${label}: ${remote}/${branch} could not be read before this push — whether another agent integrated first is UNKNOWN\n`);
    return;
  }
  const remoteSha = listed.split(/\s+/)[0];
  if (!remoteSha) return; // a new branch on the remote
  const contained = await run(["merge-base", "--is-ancestor", remoteSha, "HEAD"], 5_000).then((value) => value !== undefined);
  if (contained) return;
  const tracking = await run(["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`], 3_000);
  process.stderr.write(`${label}: ${remote}/${branch} is at ${remoteSha.slice(0, 12)}${tracking && tracking !== remoteSha ? ` (this tree last saw ${tracking.slice(0, 12)})` : ""}, which this tree does not contain — another change was integrated first. Fetch, rebase and re-run the checks before integrating.\n`);
}

async function gatePolicy(input: GateInput): Promise<GateResult> {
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

const execFileAsync = promisify(execFile);

function refuse(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ok: false, ...value })}\n`);
  process.exitCode = 3;
}

function newRunId(): string {
  return `run_${randomBytes(6).toString("hex")}`;
}

function shownState(entry: FoldedExternal): { status: string; recordedStatus?: string; because?: string } {
  const state = externalStateOf(entry);
  return { status: state.status, ...(state.status !== entry.status ? { recordedStatus: entry.status } : {}), ...(state.because ? { because: state.because } : {}) };
}

export async function recordManagedRunStart(project: string, taskId: string | undefined, runKind: "check" | "action", command: string): Promise<string | undefined> {
  if (!taskId) return undefined;
  const runId = newRunId();
  const transport = shellAttribution(process.env).transport;
  await recordActivity(project, taskId, { kind: "run-start", runId, runKind, command, transport }).catch(() => undefined);
  return runId;
}

const SERVICE_ACTIONS: readonly RiskAction[] = ["PRODUCTION_DEPLOY", "PACKAGE_PUBLISH", "DB_MIGRATION", "PRODUCTION_DB", "IAM_CHANGE", "SECRET_CHANGE", "INFRA_CHANGE", "SERVICE_SHUTDOWN", "TRAFFIC_CHANGE"];

export interface ServiceAction {
  action: RiskAction;
  target?: string;
  run?: RunFacts;
}

export function serviceActionsOf(evaluation: PolicyEvaluation): ServiceAction[] {
  return evaluation.actions.filter((entry) => SERVICE_ACTIONS.includes(entry.action)).map((entry) => ({ action: entry.action, ...(entry.target ? { target: entry.target } : {}), ...(entry.run ? { run: entry.run } : {}) }));
}

/** Why exit 0 of this command says only that a service took the request, or undefined. */
export function requestOnlyOf(evaluation: PolicyEvaluation): string | undefined {
  return serviceActionsOf(evaluation).find((entry) => entry.run?.requestOnly)?.run?.requestOnly;
}

/**
 * The end of a managed run. An external-service action run here is
 * recorded as CONTROLLED: DevGuard saw the command and its exit code — not
 * the service's resulting state (that needs an adapter reading the service).
 * A request the command does not wait for is REQUESTED, never SUCCEEDED
 * (external-state.ts). Returns what is known, per service action.
 * `onlyOpen` (checks): only a change not known to have ended gets a record, so that it can be settled.
 */
export interface RecordedService extends ServiceAction {
  status: ReturnType<typeof outcomeOfRun>["status"];
  basis?: string;
  eventId?: string;
}

export async function recordManagedRunEnd(project: string, taskId: string | undefined, runId: string | undefined, exitCode: number | undefined, services: ServiceAction[] = [], command?: string, options: { onlyOpen?: boolean } = {}): Promise<RecordedService[]> {
  const recorded: RecordedService[] = [];
  if (taskId && runId) await recordActivity(project, taskId, { kind: "run-end", runId, ...(exitCode !== undefined ? { exitCode } : {}) }).catch(() => undefined);
  for (const service of services) {
    const outcome = outcomeOfRun(exitCode, service.run ?? {});
    const ended = outcome.status === "SUCCEEDED" || outcome.status === "FAILED";
    const eventId = ended && options.onlyOpen ? undefined : await recordExternal(project, {
      ...(taskId ? { taskId } : {}),
      payload: {
        service: service.target ?? "unknown",
        action: service.action,
        evidence: "CONTROLLED",
        ...outcome,
        observedAt: new Date().toISOString(),
        adapter: "managed-command",
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(command ? { detail: `${command} — the command's exit code, not the service's state` } : {})
      }
    }).catch(() => undefined);
    recorded.push({ ...service, status: outcome.status, ...(outcome.basis ? { basis: outcome.basis } : {}), ...(eventId ? { eventId } : {}) });
  }
  return recorded;
}

/**
 * The leases of a run that ended: given back where every change on that
 * target is known to have ended, kept PENDING where one is not. Never throws:
 * a lease that could not be updated is left as it is (ORPHANED once this
 * process is gone). Returns the resources still protected.
 */
export async function finishLeasedRun(project: string, runId: string, resources: readonly string[], services: readonly RecordedService[], exitCode: number | undefined): Promise<string[]> {
  const ends = resources.map((resource): RunEnd => {
    const mine = services.filter((service) => leaseResourcesOf([service]).some((entry) => entry.resource === resource));
    const open = mine.filter((service) => service.status !== "SUCCEEDED" && service.status !== "FAILED");
    if (!mine.length) return { resource, effect: "UNKNOWN", because: "what the command did to this target was not recorded" };
    if (!open.length) return { resource, effect: mine.some((service) => service.status === "FAILED") ? "FAILED" : "SUCCEEDED" };
    const requests = open.flatMap((service) => (service.eventId ? [service.eventId] : []));
    // A request that could not be recorded cannot be settled by id: only `lease release` ends it.
    return { resource, effect: "UNKNOWN", because: open[0].basis, ...(requests.length === open.length ? { requests } : {}) };
  });
  try {
    return (await endLeaseRun(project, runId, ends, exitCode)).pending;
  } catch (error) {
    process.stderr.write(`dev-guard: the lease of ${resources.join(", ")} could not be updated and stays (${error instanceof Error ? error.message : String(error)}). See dev-guard lease list.\n`);
    return [...resources];
  }
}

// --- status ---------------------------------------------------------------------

export interface AgentOverview extends SessionsOverview {
  watchRunning: boolean;
  policy: { mode: string; uncontrolled: string[] };
  approvals: ReturnType<typeof approvalViews>;
  recentPolicy: Array<{ at: string; verdict: string; enforced: boolean; actions: string[]; command: string; path: string; taskId?: string; approvalId?: string }>;
  external: Array<{ at: string; service: string; action: string; evidence: string; status: string; /** What was written, when the status now differs from it. */ recordedStatus?: string; because?: string; eventId: string; taskId?: string; adapter: string }>;
  desktopCommander?: DesktopCommanderActivity & { guard?: { installed: boolean; file: string; stale?: boolean } };
  /**
   * Tasks running beside the current one. STALE: no activity for the active
   * window and no run open — it blocks nobody; its agent resumes it with
   * `agent start --continue --task-id <id>` or finishes it.
   */
  parallelTasks: Array<{ taskId: string; task: string; worktree?: string; readOnly?: boolean; sharedTree?: boolean; lastSeenAt: string; status: string; stale: boolean }>;
  /** Deploy/database/infra targets held by a task (`dev-guard lease list`). */
  leases: Array<{ resource: string; status: LeaseStatus; taskId?: string; command: string; since: string; /** PENDING: what is not known, and the external records that would settle it. */ because?: string; requests?: string[] }>;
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

/**
 * One overview per project for the checks of a single `agent start` (the
 * active-session and same-tree checks read the same state back to back,
 * before anything is written). Opt-in: other callers always read afresh.
 */
const overviewReuse = new Map<string, { at: number; value: Promise<AgentOverview> }>();
const OVERVIEW_REUSE_MS = 3_000;

export function buildAgentOverviewReused(project: string): Promise<AgentOverview> {
  const found = overviewReuse.get(project);
  if (found && Date.now() - found.at < OVERVIEW_REUSE_MS) return found.value;
  const value = buildAgentOverview(project, { includeDesktopCommander: false });
  overviewReuse.set(project, { at: Date.now(), value });
  value.catch(() => overviewReuse.delete(project));
  return value;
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
    external: (agents?.external ?? []).slice(-10).reverse().map((entry) => ({ at: entry.observedAt, service: entry.service, action: entry.action, evidence: entry.evidence, ...shownState(entry), eventId: entry.eventId, adapter: entry.adapter, ...(entry.taskId ? { taskId: entry.taskId } : {}) })),
    ...(desktopCommander ? { desktopCommander } : {}),
    parallelTasks: (await listParallelTasks(project).catch(() => [])).map((lane) => {
      const session = overview.sessions.find((entry) => entry.taskId === lane.sessionId);
      const lastSeenAt = [lane.lastSeenAt, session?.lastActivityAt].filter((value): value is string => Boolean(value)).sort().at(-1) ?? lane.startedAt;
      const active = Boolean(session && ["RUNNING", "VALIDATING", "WAITING_APPROVAL"].includes(session.status));
      const stale = !active && now - Date.parse(lastSeenAt) > SESSION_ACTIVE_WINDOW_MS;
      return {
        taskId: lane.sessionId,
        task: lane.currentTask.text.slice(0, 160),
        ...(lane.currentTask.execution?.path ? { worktree: lane.currentTask.execution.path } : {}),
        ...(lane.readOnly ? { readOnly: true } : {}),
        ...(lane.sharedTree ? { sharedTree: true } : {}),
        lastSeenAt,
        status: stale ? "STALE" : active ? session!.status : "IDLE",
        stale
      };
    }),
    leases: (await listLeases(project).catch(() => [])).map((lease) => ({ resource: lease.resource, status: lease.status, ...(lease.taskId ? { taskId: lease.taskId } : {}), command: lease.command, since: lease.acquiredAt, ...pendingOf(lease) })),
    capabilityNotes: CAPABILITY_NOTES,
    thisShell: { ...thisShellAgent, capability: capabilityFor(thisShellAgent, inputs) }
  };
}

function pendingOf(lease: ResourceLease): { because?: string; requests?: string[] } {
  const pending = (lease.runs ?? []).filter((run) => run.state === "PENDING");
  const requests = pending.flatMap((run) => run.requests ?? []);
  return { ...(pending[0]?.because ? { because: pending[0].because } : {}), ...(requests.length ? { requests } : {}) };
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
  if (overview.parallelTasks.length) {
    lines.push("Parallel tasks (beside the current one):");
    for (const lane of overview.parallelTasks) lines.push(`  ${lane.status.padEnd(16)} ${lane.taskId}${lane.worktree ? ` in ${lane.worktree}` : ""}${lane.readOnly ? " (read-only)" : lane.sharedTree ? " (same tree)" : ""} — ${lane.task}${lane.stale ? `\n  ${"".padEnd(16)} no activity since ${lane.lastSeenAt}; blocks nobody — resume: dev-guard agent start --continue --task-id ${lane.taskId}, or finish it` : ""}`);
  }
  if (overview.leases.length) {
    lines.push("Resource leases:");
    for (const lease of overview.leases) lines.push(`  ${lease.status.padEnd(16)} ${lease.resource}${lease.taskId ? `  task ${lease.taskId}` : ""}  since ${lease.since}${lease.status === "ORPHANED" ? "\n    holder gone, effect unknown — check the target, then: dev-guard lease release " + lease.resource + " --effect succeeded|failed|unknown" : lease.status === "PENDING" ? `\n    not known to have finished (${lease.because ?? "no reason recorded"}) — check the service, then ${lease.requests?.length ? `dev-guard external record --settles ${lease.requests[0]} …, or ` : ""}dev-guard lease release ${lease.resource} --effect succeeded|failed|unknown` : ""}`);
  }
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
  await touchParallelTask(project, taskId).catch(() => undefined);
  process.stdout.write(`${JSON.stringify({ ok: true, taskId, recorded: result.recorded, lastActivityAt: result.lastAt })}\n`);
}

function valueOf(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index !== -1 && args[index + 1] && !args[index + 1].startsWith("--")) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}
