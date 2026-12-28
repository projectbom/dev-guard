import { execFile, spawn } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { devguardPaths } from "./paths.js";
import { projectPrivacyOptions, redactSensitive } from "./privacy.js";
import { agentGitActivity, readGitObserverAssessment } from "./git-activity-status.js";
import type { UntaskedWorktreeWork } from "./git-attribution.js";
import { foldEvents, isContinueRequest, readProjectEvents, TASK_OUTCOME_STATUSES, type FoldedState } from "./project-state.js";
import {
  prepareTaskContext,
  processDoneEvent,
  readRuntimeState,
  recordQAExecutionResult,
  recordTaskOutcome,
  finishParallelTask,
  resolveCurrentTaskState,
  threadStateForAgent,
  toAgentContextPayload,
  writeRuntimeState,
  type ClosedTaskRef,
  type PreparedTaskContextResult,
  type RuntimeState,
  type ValidationEvidenceKind
} from "./runtime-state.js";
import { identityFromShellEnv, toOwner, type ObservedThreadIdentity } from "./thread-ownership.js";
import { listParallelTasks, readParallelTask, writeParallelTask, type ParallelTaskState } from "./parallel-tasks.js";
import { ExecutionContextError, executionLabel, locateExecutionWorktree, resolveExecutionContext, sameExecution, type ExecutionContext, type ExecutionWorktree } from "./execution-worktree.js";
import type { AgentAttribution } from "./agent-governance.js";
import { shellAttribution } from "./agent-sessions.js";
import { listLeases } from "./resource-leases.js";
import { finishLeasedRun, gateCommand, runAgentHeartbeat, runAgentStatus, serviceActionsOf, requestOnlyOf, recordManagedRunEnd, recordManagedRunStart, type GateResult, type RecordedService, type ServiceAction } from "./agent-gateway.js";

/**
 * One task lifecycle for every agent, whatever reaches DevGuard:
 *
 * - `mcp`: Codex / Claude Code call the stdio MCP tools.
 * - `cli-adapter`: an agent that can only run shell commands on this machine
 *   — e.g. a cloud-orchestrated ChatGPT / Codex "Local Work" session, whose
 *   agent loop runs in OpenAI's cloud and whose commands run here through
 *   `codex exec-server`. It sees no local MCP server and fires no local Stop
 *   hook, so it starts, verifies and finishes through `dev-guard agent`.
 *
 * Both channels go through `startAgentTask` → `prepareTaskContext` and the
 * same validation / outcome / done functions, so task identity, binding and
 * the ledger are one set of rules. The one channel difference is how a task
 * ends: a cli-adapter task has no hook, so it is closed only by its agent's
 * explicit `agent finish` (BeforeAgentTask.finishBy), never by watch idle.
 *
 * Worktrees (execution-worktree.ts): an agent in a linked Git worktree of a
 * DevGuard project works on that project's task ledger, but its task, its
 * changed files and its checks are bound to the worktree it runs in. A task
 * is continued, retried, validated and finished only from its own worktree.
 */
export type LifecycleChannel = "mcp" | "cli-adapter";

/**
 * new: no open task. continued: explicit continueCurrentTask of the open
 * task. continued-closed: explicit continueCurrentTask of a task that was
 * already closed — a NEW task linked to it (a closed task id is never
 * reopened, whatever outcome it closed with). retry: the same
 * request re-sent for the open task before anything was recorded for it.
 * resumed-open: a bare "continue" request while a task is still open (e.g. an
 * interrupted session). replaced-open: a different request while a task was
 * still open — that task is left unfinished (it never becomes TASK_DONE).
 */
export type StartTransition = "new" | "continued" | "continued-closed" | "retry" | "resumed-open" | "replaced-open";

export interface StartAgentTaskInput {
  root: string;
  task: string;
  explicitInputs?: readonly string[];
  continueCurrentTask?: boolean;
  caller?: ObservedThreadIdentity;
  channel: LifecycleChannel;
  observeCodexOwner?: boolean;
  /** The linked worktree the caller works in (undefined = the project's main working tree). */
  execution?: ExecutionWorktree;
  /** Who is starting the task and how that is known (agent-sessions.ts). */
  agent?: AgentAttribution;
  /** Remote MCP: no Stop hook — closed only by the agent's explicit finish. */
  finishByAgent?: boolean;
  /** Start (or continue, with laneId) a parallel task beside the current one (parallel-tasks.ts). */
  parallel?: { readOnly?: boolean; laneId?: string };
  /** Test seam. */
  now?: number;
}

export interface StartDecision {
  transition: StartTransition;
  task: string;
  explicitInputs?: readonly string[];
  continueCurrentTask: boolean;
  /** The open task this start replaced without a finish (replaced-open only). */
  unfinished?: { taskId: string; startedAt: string; task: string; worktree?: string };
  /** The closed task this new task continues (continued-closed only). */
  previous?: ClosedTaskRef;
}

/**
 * A start DevGuard will not make on its own: the request continues a task
 * whose code is in another working tree. Nothing was recorded.
 */
export class LifecycleRefusal extends Error {
  constructor(message: string, readonly next: string, readonly details: Record<string, unknown>) {
    super(message);
    this.name = "LifecycleRefusal";
  }
}

export interface StartAgentTaskResult {
  result: PreparedTaskContextResult;
  /** The agent payload — identical for both channels (the cli adapter adds only `adapter`). */
  payload: Record<string, unknown>;
  decision: StartDecision;
  taskId?: string;
}

/** A byte-identical re-send counts as a retry only this soon after the start. */
export const START_RETRY_WINDOW_MS = 10 * 60_000;

export async function startAgentTask(input: StartAgentTaskInput): Promise<StartAgentTaskResult> {
  const runtime = await readRuntimeState(input.root);
  // A parallel task does not relate to the current task at all: it is new,
  // or the continuation of its own lane.
  const decision: StartDecision = input.parallel
    ? { transition: input.parallel.laneId ? "continued" : "new", task: redactSensitive(input.task.trim(), projectPrivacyOptions(input.root)), explicitInputs: input.explicitInputs, continueCurrentTask: Boolean(input.parallel.laneId) }
    : await decideAgentStart(input.root, runtime, input);
  // An agent-finished task of another agent that is still active is not
  // abandoned when a different agent's start takes the current slot: it
  // moves beside it as a parallel task, keeping its id, baseline and checks.
  const parked = !input.parallel && decision.transition === "replaced-open" ? await parkDisplacedTask(input.root, runtime, input) : undefined;
  const result = await prepareTaskContext({
    root: input.root,
    task: decision.task,
    explicitInputs: decision.explicitInputs,
    continueCurrentTask: decision.continueCurrentTask,
    persistTask: true,
    caller: input.caller,
    observeCodexOwner: input.observeCodexOwner ?? false,
    ...(input.channel === "cli-adapter" || input.finishByAgent ? { finishBy: "agent" as const } : {}),
    ...(input.execution ? { execution: input.execution } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.parallel ? { parallel: input.parallel } : {})
  });
  // The user explicitly asked to continue an open task from here: this agent
  // now carries it. An identifiable caller already became the owner
  // (prepareTaskContext); an unidentifiable one must not inherit an owner it
  // can never prove, or it could never finish the work it was asked to resume.
  if (decision.transition === "resumed-open" && !input.caller && (input.channel === "cli-adapter" || input.finishByAgent)) {
    const resumed = await readRuntimeState(input.root);
    if (resumed.currentTask?.owner) {
      const { owner: _previousOwner, ...task } = resumed.currentTask;
      await writeRuntimeState(input.root, { ...resumed, currentTask: task });
    }
  }
  const payload = toAgentContextPayload(result);
  // Where the code is: the files to read and edit are under this worktree
  // (the read plan's paths are repository-relative, so they apply there).
  if (input.execution) {
    payload.execution = {
      worktree: input.execution.path,
      root: input.execution.absPath,
      ...(input.execution.branch ? { branch: input.execution.branch } : {}),
      ...(input.execution.head ? { head: input.execution.head.slice(0, 12) } : {}),
      detached: input.execution.detached,
      note: "Linked worktree: read, edit and run checks here. The task ledger is the main project's; this task's changed files and checks are this worktree's only."
    };
  }
  // External Git activity (only when Git work was recorded): an observation
  // beside the task, never linked to it.
  if (result.verifiedState?.gitActivity?.activityCount || result.verifiedState?.gitActivity?.uncommitted?.length) {
    const assessment = await readGitObserverAssessment(input.root).catch(() => undefined);
    const gitActivity = agentGitActivity(result.verifiedState.gitActivity, assessment);
    if (gitActivity) payload.gitActivity = gitActivity;
  }
  // Git work no DevGuard task accounts for (git-attribution.ts): said once,
  // compactly, so the agent inspects it instead of silently building on it.
  const untasked = result.verifiedState?.untaskedGitWork;
  if (untasked) {
    payload.untaskedGitWork = {
      note: untasked.note,
      since: untasked.since,
      worktrees: untasked.worktrees.map((entry) => untaskedLine(entry)),
      ...(untasked.more ? { more: untasked.more } : {}),
      ...(untasked.unknown ? { unknownActivity: untasked.unknown } : {})
    };
  }
  // Said only when it changes what the agent should assume about the task.
  if (decision.transition === "retry" || decision.transition === "resumed-open" || decision.transition === "replaced-open") {
    payload.lifecycle = {
      transition: decision.transition,
      note:
        decision.transition === "retry"
          ? "Same request re-sent before anything was recorded: the open task was kept, not started twice."
          : decision.transition === "resumed-open"
            ? "A task was still open (unfinished or interrupted): this continues that same task and its evidence."
            : "The previous task was still open and was left unfinished (not done); this is a new task.",
      ...(decision.unfinished ? { unfinishedTask: { taskId: decision.unfinished.taskId, startedAt: decision.unfinished.startedAt, task: truncate(decision.unfinished.task, 160), ...(decision.unfinished.worktree ? { worktree: decision.unfinished.worktree } : {}) } } : {})
    };
  }
  if (decision.transition === "continued-closed" && decision.previous) {
    const previous = decision.previous;
    payload.lifecycle = {
      transition: "continued-closed",
      note: `The task you continued was already closed${previous.outcome ? ` (${previous.outcome})` : ""}: this is a NEW task that continues it — use its new task id. The closed task keeps its own outcome and checks.`,
      previousTask: { taskId: previous.taskId, ...(previous.closedAt ? { closedAt: previous.closedAt } : {}), ...(previous.outcome ? { outcome: previous.outcome } : {}), ...(previous.worktreeKey ? { worktree: previous.worktreePath ?? previous.worktreeKey } : {}) }
    };
  }
  if (parked) {
    payload.lifecycle = {
      transition: "replaced-open",
      note: "Another agent's task was active in this project: it was moved beside this one as a parallel task (not left unfinished). Its agent keeps working on it by its task id.",
      parallelTask: parked
    };
  }
  if (input.parallel) return { result, payload, decision, taskId: result.taskId };
  const after = await readRuntimeState(input.root);
  return { result, payload, decision, taskId: after.sessionId };
}

/**
 * Moves the current task into a parallel lane before another agent's start
 * replaces it, instead of leaving it unfinished — when that task is still
 * active and provably another agent's: an agent-finished task
 * (`finishBy: "agent"`) of a different attributed agent, or a task whose
 * observed owner thread differs from the observed caller (two Codex
 * threads in one project). Its id, baseline and checks are kept; its agent
 * goes on by task id (a hook-finished one is closed by its own thread's
 * Stop hook). In the same working tree it is marked sharedTree.
 */
async function parkDisplacedTask(root: string, runtime: RuntimeState, input: StartAgentTaskInput): Promise<{ taskId: string; task: string; worktree?: string; sharedTree?: boolean } | undefined> {
  const task = runtime.currentTask;
  const taskId = runtime.sessionId;
  if (!task || !taskId) return undefined;
  if ((await resolveCurrentTaskState(root, runtime)).open === undefined) return undefined;
  const callerOwner = input.caller ? toOwner(input.caller) : undefined;
  const sameThread = Boolean(task.owner && callerOwner && task.owner.provider === callerOwner.provider && task.owner.threadIdHash === callerOwner.threadIdHash);
  if (sameThread) return undefined;
  const differentThread = Boolean(task.owner && callerOwner);
  if (task.finishBy !== "agent" && !differentThread) return undefined;
  const { buildAgentOverview } = await import("./agent-gateway.js");
  const overview = await buildAgentOverview(root, { includeDesktopCommander: false }).catch(() => undefined);
  const session = overview?.sessions.find((entry) => entry.taskId === taskId);
  if (!session || !["RUNNING", "VALIDATING", "WAITING_APPROVAL"].includes(session.status)) return undefined;
  if (!differentThread && input.agent) {
    if (sameAgent(session.agent, input.agent)) return undefined;
    // The agent last active on the task (its `agent run|exec|heartbeat`)
    // carries it, whatever channel started it: then it is this agent's own.
    const { readFolded } = await import("./governance.js");
    const last = ((await readFolded(root).catch(() => undefined))?.agents?.activity ?? []).filter((entry) => entry.taskId === taskId).at(-1);
    if (input.agent.transport !== "unknown" && last?.transport === input.agent.transport) return undefined;
  }
  const qaResults = Object.fromEntries(Object.entries(runtime.qaResults ?? {}).filter(([, entry]) => entry.sessionId === taskId));
  const sharedTree = sameExecution(task.execution, input.execution);
  const now = new Date().toISOString();
  await writeParallelTask(root, { version: 1, sessionId: taskId, currentTask: task, qaResults, ...(sharedTree ? { sharedTree: true } : {}), ...(session.agent ? { agent: session.agent } : {}), startedAt: task.createdAt, lastSeenAt: now });
  return { taskId, task: truncate(task.text, 160), ...(task.execution ? { worktree: task.execution.path } : {}), ...(sharedTree ? { sharedTree: true } : {}) };
}

/** How a start relates to the task already open (see StartTransition). Never compares text except for a retry before any record. */
export async function decideAgentStart(root: string, runtime: RuntimeState, input: Pick<StartAgentTaskInput, "task" | "explicitInputs" | "continueCurrentTask" | "caller" | "now" | "execution">): Promise<StartDecision> {
  // Masked exactly as prepareTaskContext stores it, so a re-send compares equal.
  const requested = redactSensitive(input.task.trim(), projectPrivacyOptions(root));
  // Open by the ledger, not by runtime.json alone: a task already closed
  // (TASK_CLOSED / its finalization) is never open, even if a runtime task
  // was left behind for it — so it is never continued in place, retried or
  // reported as left unfinished.
  const sessionState = await resolveCurrentTaskState(root, runtime);
  const open = sessionState.open;
  // Continuing is per working tree: an open task whose code is in another
  // worktree is never continued (or retried) from here — that would bind
  // this tree's files and checks to it.
  const otherTree = Boolean(open) && !sameExecution(open?.execution, input.execution);
  if (otherTree && open && runtime.sessionId && (input.continueCurrentTask || isContinueRequest(requested))) {
    const there = open.execution ? await locateExecutionWorktree(root, open.execution) : { ok: true as const, absPath: root, detached: false };
    throw new LifecycleRefusal(
      `The open task ${runtime.sessionId} works in ${executionLabel(open.execution)}, not in ${executionLabel(input.execution)}: it can only be continued from there. Nothing was recorded.`,
      there.ok
        ? `To continue it, run from ${there.absPath}. To start different work here, pass this request as a new task (not a continuation).`
        : `Its worktree is gone (${there.detail}); start the work here as a new task.`,
      { refused: "open_task_in_other_worktree", taskId: runtime.sessionId, openTaskWorktree: open.execution?.path ?? ".", ...(there.ok ? { openTaskRoot: there.absPath } : { openTaskWorktreeStatus: there.reason }) }
    );
  }
  // An explicit continue of a closed task: a new task linked to it
  // (prepareTaskContext mints the id), and only from the tree it worked in —
  // from anywhere else nothing is recorded.
  const closed = !open && input.continueCurrentTask ? sessionState.closed : undefined;
  if (closed && closed.worktreeKey !== (input.execution?.key ?? "")) {
    const admin = closed.worktreeKey.slice(closed.worktreeKey.indexOf("/") + 1);
    const there = closed.worktreeKey ? await locateExecutionWorktree(root, { key: closed.worktreeKey, admin }) : { ok: true as const, absPath: root, detached: false };
    const closedLabel = closed.worktreeKey ? `linked worktree ${closed.worktreePath ?? closed.worktreeKey}` : executionLabel(undefined);
    throw new LifecycleRefusal(
      `The task ${closed.taskId} you asked to continue was already closed${closed.outcome ? ` (${closed.outcome})` : ""} in ${closedLabel}, not in ${executionLabel(input.execution)}: it can only be continued from there. Nothing was recorded.`,
      there.ok
        ? `To continue it, run from ${there.absPath} (it starts a new task linked to it). To start different work here, pass this request as a new task (without --continue).`
        : `Its worktree is gone (${there.detail}); start the work here as a new task (without --continue).`,
      { refused: "closed_task_in_other_worktree", taskId: closed.taskId, ...(closed.outcome ? { closedTaskOutcome: closed.outcome } : {}), closedTaskWorktree: closed.worktreeKey ? closed.worktreePath ?? closed.worktreeKey : ".", ...(there.ok ? { closedTaskRoot: there.absPath } : { closedTaskWorktreeStatus: there.reason }) }
    );
  }
  if (closed) return { transition: "continued-closed", task: requested, explicitInputs: input.explicitInputs, continueCurrentTask: true, previous: closed };
  if (input.continueCurrentTask) return { transition: "continued", task: requested, explicitInputs: input.explicitInputs, continueCurrentTask: true };
  if (!open || !runtime.sessionId) return { transition: "new", task: requested, explicitInputs: input.explicitInputs, continueCurrentTask: false };
  if (otherTree) {
    // Different work in a different tree: a new task. The open one is left
    // unfinished (never done); its agent's later checks stay UNBOUND and its
    // finish is refused, so nothing of either task is credited to the other.
    return {
      transition: "replaced-open",
      task: requested,
      explicitInputs: input.explicitInputs,
      continueCurrentTask: false,
      unfinished: { taskId: runtime.sessionId, startedAt: open.createdAt, task: open.text, worktree: open.execution?.path ?? "." }
    };
  }
  const callerOwner = input.caller ? toOwner(input.caller) : undefined;
  const sameOwner = !open.owner || !callerOwner ? !open.owner && !callerOwner : open.owner.provider === callerOwner.provider && open.owner.threadIdHash === callerOwner.threadIdHash;
  const age = (input.now ?? Date.now()) - Date.parse(open.createdAt);
  if (
    sameOwner &&
    age >= 0 &&
    age <= START_RETRY_WINDOW_MS &&
    sameRequest(open.text, requested) &&
    sameInputs(open.explicitInputs, input.explicitInputs) &&
    !(await taskHasRecords(root, runtime))
  ) {
    return { transition: "retry", task: open.text, explicitInputs: open.explicitInputs, continueCurrentTask: true };
  }
  if (isContinueRequest(requested)) {
    return { transition: "resumed-open", task: open.text, explicitInputs: input.explicitInputs?.length ? input.explicitInputs : open.explicitInputs, continueCurrentTask: true };
  }
  return {
    transition: "replaced-open",
    task: requested,
    explicitInputs: input.explicitInputs,
    continueCurrentTask: false,
    unfinished: { taskId: runtime.sessionId, startedAt: open.createdAt, task: open.text }
  };
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The open task's text is the request itself, or the request expanded as a continuation of an earlier goal. */
function sameRequest(openText: string, requested: string): boolean {
  const open = normalizeText(openText);
  const request = normalizeText(requested);
  return open === request || open.startsWith(`${request.replace(/[.\s]+$/, "")} — continuing: `);
}

function sameInputs(open: readonly string[] | undefined, requested: readonly string[] | undefined): boolean {
  const a = [...new Set(open ?? [])].sort();
  const b = [...new Set(requested ?? [])].sort();
  if (b.length === 0) return true;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Anything already recorded for the open task: validation (runtime or ledger) or an outcome. */
async function taskHasRecords(root: string, runtime: RuntimeState): Promise<boolean> {
  const taskId = runtime.sessionId;
  if (!taskId) return false;
  if (Object.values(runtime.qaResults ?? {}).some((entry) => entry.sessionId === taskId && entry.taskBinding !== "UNBOUND")) return true;
  const folded = foldEvents(await readProjectEvents(root).catch(() => []));
  return Boolean(folded.tasks.find((task) => task.taskId === taskId)?.outcomes.length) || folded.validations.some((validation) => validation.taskId === taskId && validation.binding !== "UNBOUND");
}

function truncate(text: string, max: number): string {
  const value = normalizeText(text);
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// --- shell adapter: `dev-guard agent <start|run|finish>` ---------------------

const execFileAsync = promisify(execFile);

export class AdapterError extends Error {
  constructor(message: string, readonly next: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "AdapterError";
  }
}

/**
 * The DevGuard project and execution worktree a shell agent is working in
 * (execution-worktree.ts): the nearest DevGuard project in this working
 * tree, or — for a linked worktree of a DevGuard project, decided by Git's
 * common dir — that project, executing in the worktree. Fail-closed like
 * the MCP root check: the adapter never creates `.devguard`, and an
 * independent clone or an unrelated directory is never attached to a ledger.
 */
export async function resolveAdapterContext(start: string): Promise<ExecutionContext> {
  try {
    return await resolveExecutionContext(start);
  } catch (error) {
    if (!(error instanceof ExecutionContextError)) throw error;
    if (error.failure.kind === "MISSING_DIR") throw new AdapterError(error.message, "Run the command from the project directory.");
    throw new AdapterError(
      error.message,
      "Run the command inside a DevGuard project or one of its linked Git worktrees, or set DevGuard up there first (`dev-guard watch` or `dev-guard setup`).",
      { workingTree: error.failure.workingTree }
    );
  }
}

/** Back-compat: the project root only. */
export async function resolveAdapterProjectRoot(start: string): Promise<string> {
  return (await resolveAdapterContext(start)).projectRoot;
}

export async function runAgentCommand(root: string, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  try {
    if (sub && AGENT_FLAGS[sub]) assertAgentFlags(sub, rest);
    if (sub === "start") return await runAgentStart(root, rest);
    if (sub === "run") return await runAgentRun(root, rest);
    if (sub === "finish") return await runAgentFinish(root, rest);
    if (sub === "exec") return await runAgentExec(root, rest);
    if (sub === "status") return await runAgentStatus(root, rest);
    if (sub === "heartbeat") return await runAgentHeartbeat(root, rest);
    if (sub === "support") {
      const { runAgentSupport } = await import("./governance-doctor.js");
      return await runAgentSupport(root, rest);
    }
    throw new AdapterError(`Unknown subcommand: ${sub ?? "(none)"}`, "Use `dev-guard agent start|run|exec|finish|status|heartbeat|support` (see `dev-guard --help-advanced`).");
  } catch (error) {
    const adapterError = error instanceof AdapterError || error instanceof LifecycleRefusal ? error : undefined;
    printJson({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(adapterError ? { next: adapterError.next, ...adapterError.details } : {})
    });
    process.exitCode = 2;
  }
}

async function runAgentStart(root: string, args: string[]): Promise<void> {
  const flags = parseAgentFlags(args);
  const task = flags.values.get("task")?.at(-1)?.trim();
  if (!task) throw new AdapterError("--task \"<the user's concrete request>\" is required.", "Pass the user's request verbatim, and each file the user named with --input <repo-relative path>.");
  const { projectRoot: project, execution } = await resolveAdapterContext(flags.values.get("project")?.at(-1) ?? root);
  const caller = identityFromShellEnv(process.env);
  const agent = shellAttribution(process.env, { provider: flags.values.get("agent-provider")?.at(-1), client: flags.values.get("client")?.at(-1) });
  const readOnly = flags.booleans.has("read-only");
  const requestedTaskId = flags.values.get("task-id")?.at(-1)?.trim() || undefined;

  // Reconnect: `--continue --task-id <parallel task>` resumes that same task
  // (same id, same baseline, same checks) after a dropped connection or a
  // context reset — from its own working tree only.
  if (requestedTaskId && flags.booleans.has("continue")) {
    const lane = await readParallelTask(project, requestedTaskId);
    if (lane) {
      if (!sameExecution(lane.currentTask.execution, execution)) {
        throw new LifecycleRefusal(
          `The parallel task ${requestedTaskId} works in ${executionLabel(lane.currentTask.execution)}, not in ${executionLabel(execution)}. Nothing was recorded.`,
          "Continue it from its own working tree.",
          { refused: "open_task_in_other_worktree", taskId: requestedTaskId, openTaskWorktree: lane.currentTask.execution?.path ?? "." }
        );
      }
      const started = await startAgentTask({ root: project, task, explicitInputs: flags.values.get("input"), continueCurrentTask: true, caller, channel: "cli-adapter", agent, parallel: { laneId: requestedTaskId }, ...(execution ? { execution } : {}) });
      started.payload.parallel = parallelNote(lane.readOnly);
      started.payload.adapter = adapterInfo(project, execution, started.taskId!, caller, agent);
      printJson(started.payload);
      return;
    }
  }

  // Only a start that would REPLACE another agent's active task is a
  // conflict: a retry or an explicit continuation keeps that same task.
  const runtime = await readRuntimeState(project);
  const planned = await decideAgentStart(project, runtime, { task, explicitInputs: flags.values.get("input"), continueCurrentTask: flags.booleans.has("continue"), caller, ...(execution ? { execution } : {}) }).catch(() => undefined);
  const continuing = !planned || planned.transition !== "replaced-open";
  const conflict = await activeSessionConflict(project, agent, task);
  // Parallel when asked (--parallel / --read-only), or when the start would
  // otherwise replace another agent's active task: that task keeps running
  // untouched and this one runs beside it. Same-tree edits still conflict.
  const parallel = !flags.booleans.has("takeover") && (flags.booleans.has("parallel") || readOnly || (Boolean(conflict.other) && !continuing));
  if (parallel) {
    const collision = readOnly ? undefined : await sameTreeEditConflict(project, runtime, execution, agent);
    if (collision) {
      throw new LifecycleRefusal(
        `Another agent's active task edits the same working tree (${executionLabel(execution)}): ${collision.taskId} (${collision.who}, last activity ${collision.lastActivityAt}). Two tasks editing one tree cannot tell their files apart. Nothing was recorded.`,
        "Work in a linked Git worktree of this project (`git worktree add <path>`, then start there) for independent edits, or pass --read-only for an investigation that edits nothing. To continue that same task (a handoff), use --continue; to replace it, the user can ask for --takeover.",
        { refused: "active_session_conflict", reason: "same_tree", activeTask: collision }
      );
    }
    const started = await startAgentTask({ root: project, task, explicitInputs: flags.values.get("input"), continueCurrentTask: false, caller, channel: "cli-adapter", agent, parallel: { readOnly }, ...(execution ? { execution } : {}) });
    started.payload.parallel = { ...parallelNote(readOnly), ...(conflict.other ? { besideTask: conflict.other } : {}) };
    if (conflict.duplicateOf) {
      started.payload.duplicateWarning = { ...conflict.duplicateOf, note: "A recent task has almost the same request. Check that you are not repeating work another agent already did or is doing." };
    }
    started.payload.adapter = adapterInfo(project, execution, started.taskId!, caller, agent);
    printJson(started.payload);
    return;
  }
  const started = await startAgentTask({
    root: project,
    task,
    explicitInputs: flags.values.get("input"),
    continueCurrentTask: flags.booleans.has("continue"),
    caller,
    channel: "cli-adapter",
    agent,
    ...(execution ? { execution } : {})
  });
  if (conflict.other && flags.booleans.has("takeover") && !continuing) {
    started.payload.takeover = { previousTask: conflict.other, note: "Started with --takeover: the other agent's task was left open and unfinished; its later checks do not bind to this task." };
  }
  if (conflict.duplicateOf) {
    started.payload.duplicateWarning = { ...conflict.duplicateOf, note: "A recent task has almost the same request. Check that you are not repeating work another agent already did or is doing." };
  }
  started.payload.adapter = adapterInfo(project, execution, started.taskId!, caller, agent);
  printJson(started.payload);
}

function parallelNote(readOnly: boolean | undefined): Record<string, unknown> {
  return {
    mode: readOnly ? "read-only" : "edit",
    note: readOnly
      ? "Parallel read-only task: it runs beside the project's current task and claims no files. Pass --task-id on every agent run/exec/finish."
      : "Parallel task: it runs beside the project's current task, which is not changed. Pass --task-id on every agent run/exec/finish; finishing closes only this task."
  };
}

function adapterInfo(project: string, execution: ExecutionWorktree | undefined, taskId: string, caller: ObservedThreadIdentity | undefined, agent: AgentAttribution): Record<string, unknown> {
  return {
    channel: "cli-adapter",
    projectRoot: project,
    ...(execution ? { executionRoot: execution.absPath, worktree: execution.path } : {}),
    taskId,
    caller: caller ? `${caller.provider} (observed)` : "unknown — no provider thread id in this shell",
    agent: `${agent.provider} (${agent.providerSource.toLowerCase()})${agent.client ? `, client ${agent.client} (${(agent.clientSource ?? "UNKNOWN").toLowerCase()})` : ""}, transport ${agent.transport}`,
    exec: `Run deploys, migrations, pushes and other actions through \`dev-guard agent exec --task-id ${taskId} -- <command>\`: the project's execution policy is applied there and the result is recorded.`,
    finish: `This task is closed only by \`dev-guard agent finish --task-id ${taskId}\` run from this working tree; an interrupted session leaves it open (resume with \`dev-guard agent start --continue --task-id ${taskId} --task "<request>"\`).`,
    validate: `Run each check here through \`dev-guard agent run --task-id ${taskId} --kind <TEST|BUILD|TYPECHECK|LINT> -- <command>\` so its real exit code is recorded (OBSERVED). Checks you did not run stay NOT_RECORDED.`
  };
}

/**
 * An active task of ANOTHER agent that edits the same working tree as a new
 * task would (the current task or a parallel one; read-only tasks claim no
 * tree). Two editing tasks in one tree cannot tell their files apart.
 */
async function sameTreeEditConflict(project: string, runtime: RuntimeState, execution: ExecutionWorktree | undefined, agent: AgentAttribution): Promise<{ taskId: string; who: string; lastActivityAt: string; task: string } | undefined> {
  const { buildAgentOverviewReused } = await import("./agent-gateway.js");
  const overview = await buildAgentOverviewReused(project).catch(() => undefined);
  if (!overview) return undefined;
  const lanes = new Map((await listParallelTasks(project)).map((lane) => [lane.sessionId, lane]));
  const open = (await resolveCurrentTaskState(project, runtime)).open;
  for (const session of overview.sessions) {
    if (!["RUNNING", "VALIDATING", "WAITING_APPROVAL"].includes(session.status) || sameAgent(session.agent, agent)) continue;
    const lane = lanes.get(session.taskId);
    const tree = lane ? lane.currentTask.execution : session.taskId === runtime.sessionId && open ? open.execution : undefined;
    if (!lane && !(session.taskId === runtime.sessionId && open)) continue;
    if (lane?.readOnly) continue;
    if (sameExecution(tree, execution)) {
      return { taskId: session.taskId, who: `${session.agent.provider}${session.agent.providerSource === "OBSERVED" ? "" : ` (${session.agent.providerSource.toLowerCase()})`}`, lastActivityAt: session.lastActivityAt, task: truncate(session.task, 120) };
    }
  }
  return undefined;
}

const RUN_KINDS: ValidationEvidenceKind[] = ["BUILD", "TYPECHECK", "TEST", "LINT", "MANUAL_QA", "RUNTIME_SMOKE", "CUSTOM"];

/** A label, not evidence: what kind of check a command most plausibly is when --kind is omitted. */
export function inferCheckKind(command: string): ValidationEvidenceKind {
  if (/\b(typecheck|type-check|tsc)\b/.test(command)) return "TYPECHECK";
  if (/\b(lint|eslint|biome|ruff)\b/.test(command)) return "LINT";
  if (/\bbuild\b/.test(command)) return "BUILD";
  return "TEST";
}

async function runAgentRun(root: string, args: string[]): Promise<void> {
  const separator = args.indexOf("--");
  if (separator === -1 || separator === args.length - 1) {
    throw new AdapterError("No command given.", "Usage: dev-guard agent run [--task-id <id>] [--kind TEST] [--name <name>] -- <command> [args...]");
  }
  const flags = parseAgentFlags(args.slice(0, separator));
  const argv = args.slice(separator + 1);
  const cwd = await realpath(resolve(root)).catch(() => resolve(root));
  // Where the check runs decides whose code it checked: the cwd's working tree.
  const { projectRoot: project, execution } = await resolveAdapterContext(flags.values.get("project")?.at(-1) ?? cwd);
  const tree = execution?.absPath ?? project;
  if (!isInside(tree, cwd)) throw new AdapterError(`${cwd} is outside ${executionLabel(execution)} (${tree}).`, `Run the check from inside ${tree}.`);
  const display = argv.map(shellQuote).join(" ");
  const rawKind = flags.values.get("kind")?.at(-1)?.toUpperCase();
  const kind = rawKind ? RUN_KINDS.find((candidate) => candidate === rawKind) : inferCheckKind(display);
  if (!kind) throw new AdapterError(`--kind must be one of: ${RUN_KINDS.join(", ")}`, "Pick the kind of check this command is.");
  const name = flags.values.get("name")?.at(-1)?.trim() || truncate(display, 80);
  const taskId = flags.values.get("task-id")?.at(-1)?.trim() || (await parallelTaskOfTree(project, execution));
  const caller = identityFromShellEnv(process.env);

  const gate = await gateCommand({ project, execution, cwd, tree, argv, display, taskId, path: "agent-run", approvalId: flags.values.get("approval")?.at(-1) });
  if (!gate.proceed) return;
  const runId = await recordManagedRunStart(project, gate.taskId, "check", gate.command);
  const startedAt = new Date();
  const outcome = await runChild(argv, cwd);
  const completedAt = new Date();
  const services = await recordManagedRunEnd(project, gate.taskId, runId, outcome.exitCode, gate.leaseRunId ? leasedServices(gate, outcome) : [], gate.command, { onlyOpen: true });
  await endLeases(project, gate, services, outcome.exitCode);
  // A job that was only submitted has checked nothing yet.
  const requestOnly = outcome.exitCode === 0 ? requestOnlyOf(gate.evaluation) : undefined;
  const status = requestOnly ? "UNKNOWN" : outcome.exitCode === 0 ? "PASS" : outcome.exitCode !== undefined ? "FAIL" : "UNKNOWN";
  const recorded = await recordQAExecutionResult(
    project,
    {
      name,
      kind,
      status,
      command: display,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: completedAt.getTime() - startedAt.getTime(),
      source: "devguard-run",
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(requestOnly ? { reason: `request accepted, result not observed (${requestOnly})` } : outcome.reason ? { reason: outcome.reason } : {}),
      summary: outcome.exitCode !== undefined ? `exit ${outcome.exitCode} in ${Math.round((completedAt.getTime() - startedAt.getTime()) / 100) / 10}s (run by DevGuard)` : outcome.reason
    },
    caller,
    { ...(execution ? { execution } : {}), ...(taskId ? { taskId } : {}) }
  );
  // The check's own output went straight to the terminal; one line says what was recorded.
  const binding = recorded.taskBinding === "BOUND"
    ? recorded.bindingScope === "completed-task" ? "BOUND (task just closed)" : "BOUND"
    : recorded.bindingNote
      ? `UNBOUND — ${recorded.bindingNote}; it does not count for that task`
      : "UNBOUND (no open task — run `dev-guard agent start` first)";
  process.stderr.write(
    `dev-guard agent run: recorded ${kind} "${name}" ${recorded.status}${outcome.exitCode !== undefined ? ` (exit ${outcome.exitCode})` : ""} — ${recorded.provenance ?? "AGENT_REPORTED"}${execution ? ` in ${execution.path}` : ""}, task ${binding}\n`
  );
  process.exitCode = outcome.exitCode ?? 1;
}

/**
 * `dev-guard agent exec [--task-id <id>] [--approval <apr_id>] -- <command>`:
 * DevGuard's managed execution path for actions that are not checks
 * (pushes, deploys, migrations…). The execution policy decides first
 * (policy.ts); the command, its exit code and any external-service action
 * are recorded. Nothing here makes the command a validation.
 */
async function runAgentExec(root: string, args: string[]): Promise<void> {
  const separator = args.indexOf("--");
  if (separator === -1 || separator === args.length - 1) {
    throw new AdapterError("No command given.", "Usage: dev-guard agent exec [--task-id <id>] [--approval <apr_id>] -- <command> [args...]");
  }
  const flags = parseAgentFlags(args.slice(0, separator));
  const argv = args.slice(separator + 1);
  const cwd = await realpath(resolve(root)).catch(() => resolve(root));
  const { projectRoot: project, execution } = await resolveAdapterContext(flags.values.get("project")?.at(-1) ?? cwd);
  const tree = execution?.absPath ?? project;
  if (!isInside(tree, cwd)) throw new AdapterError(`${cwd} is outside ${executionLabel(execution)} (${tree}).`, `Run the command from inside ${tree}.`);
  const display = argv.map(shellQuote).join(" ");
  const taskId = flags.values.get("task-id")?.at(-1)?.trim() || (await parallelTaskOfTree(project, execution));
  const gate = await gateCommand({ project, execution, cwd, tree, argv, display, taskId, path: "agent-exec", approvalId: flags.values.get("approval")?.at(-1) });
  if (!gate.proceed) return;
  const runId = await recordManagedRunStart(project, gate.taskId, "action", gate.command);
  const outcome = await runChild(argv, cwd);
  const services = await recordManagedRunEnd(project, gate.taskId, runId, outcome.exitCode, leasedServices(gate, outcome), gate.command);
  const requestOnly = outcome.exitCode === 0 ? requestOnlyOf(gate.evaluation) : undefined;
  if (requestOnly) process.stderr.write(`dev-guard agent exec: the service accepted the request; whether it finished is not known (${requestOnly}). Recorded as REQUESTED.\n`);
  await endLeases(project, gate, services, outcome.exitCode);
  process.stderr.write(`dev-guard agent exec: ${outcome.exitCode !== undefined ? `exit ${outcome.exitCode}` : outcome.reason} — recorded${gate.taskId ? ` for task ${gate.taskId}` : " (no open task)"}${gate.approvalUsed ? `, approval ${gate.approvalUsed} used` : ""}\n`);
  process.exitCode = outcome.exitCode ?? 1;
}

type RunOutcome = Awaited<ReturnType<typeof runChild>>;

function leasedServices(gate: GateResult, outcome: RunOutcome): ServiceAction[] {
  const services = serviceActionsOf(gate.evaluation);
  return outcome.notStarted ? services.map((service) => ({ ...service, run: { ...service.run, notStarted: true } })) : services;
}

/** Gives the run's leases back, or says what stays protected and how that ends. */
async function endLeases(project: string, gate: GateResult, services: RecordedService[], exitCode: number | undefined): Promise<void> {
  const open = services.filter((service) => service.status !== "SUCCEEDED" && service.status !== "FAILED");
  const kept = gate.leaseRunId && gate.leases ? await finishLeasedRun(project, gate.leaseRunId, gate.leases, services, exitCode) : [];
  if (kept.length) process.stderr.write(`dev-guard: ${kept.join(", ")} stays protected: no other task may change it until it is known how this change ended.\n`);
  if (open.length) process.stderr.write(`dev-guard: check the service, then record how it ended: ${open.filter((service) => service.eventId).map((service) => `dev-guard external record --settles ${service.eventId} --service ${shellQuote(service.target ?? "unknown")} --action ${service.action} --status SUCCEEDED|FAILED`).join("; ")}\n`);
}

function runChild(argv: string[], cwd: string): Promise<{ exitCode?: number; reason?: string; notStarted?: boolean }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value: { exitCode?: number; reason?: string; notStarted?: boolean }) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolvePromise(value);
    };
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: "inherit", env: process.env });
    // An interrupt goes to the check; it is then recorded as what it was.
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.on("error", (error) => finish({ reason: `could not start: ${error.message}`, ...(child.pid === undefined ? { notStarted: true } : {}) }));
    child.on("exit", (code, signal) => finish(code !== null ? { exitCode: code } : { reason: `terminated by ${signal ?? "unknown signal"} before it finished` }));
  });
}

function refuse(value: Record<string, unknown>): void {
  printJson({ ok: false, finished: false, ...value });
  process.exitCode = 2;
}

async function runAgentFinish(root: string, args: string[]): Promise<void> {
  const flags = parseAgentFlags(args);
  const one = (key: string) => flags.values.get(key)?.at(-1);
  const status = TASK_OUTCOME_STATUSES.find((candidate) => candidate === one("status")?.toUpperCase());
  if (!status) throw new AdapterError(`--status is required and must be one of: ${TASK_OUTCOME_STATUSES.join(", ")}`, "PASS only when the objective is done; STOPPED/BLOCKED are not FAIL; UNKNOWN when it cannot be established.");
  const { projectRoot: project, execution } = await resolveAdapterContext(one("project") ?? root);
  const caller = identityFromShellEnv(process.env);
  const expectedTaskId = one("task-id")?.trim() || undefined;
  const list = (key: string) => one(key)?.split(",").map((value) => value.trim()).filter(Boolean);
  const outcomeInput = { root: project, status, reason: one("reason"), blockedOn: one("blocked-on"), nextIntent: one("next-intent"), supersedes: list("supersedes"), resolves: list("resolves") };
  const runtime = await readRuntimeState(project);
  const laneId = expectedTaskId ?? (await parallelTaskOfTree(project, execution));
  const lane = laneId && laneId !== runtime.sessionId ? await readParallelTask(project, laneId) : undefined;
  if (lane) {
    await finishParallelLane(project, lane, execution, caller, outcomeInput);
    return;
  }
  const taskId = runtime.sessionId;
  // A runtime task left for an already-closed task is not open (resolveCurrentTaskState).
  const open = (await resolveCurrentTaskState(project, runtime)).open;

  // The caller's task is not the latest one: another start replaced it (or
  // it never existed). Nothing is recorded onto someone else's task.
  if (expectedTaskId && expectedTaskId !== taskId) {
    const folded = foldEvents(await readProjectEvents(project).catch(() => []));
    const mine = folded.tasks.find((task) => task.taskId === expectedTaskId);
    const last = mine?.outcomes.at(-1);
    if (mine && last && last.status === status && (outcomeInput.reason === undefined || last.reason === outcomeInput.reason.replace(/\s+/g, " ").trim())) {
      printJson({ ok: true, finished: false, alreadyFinished: true, taskId: expectedTaskId, outcome: last.status, validations: taskValidations(folded, expectedTaskId) });
      return;
    }
    refuse({
      refused: mine ? "task_replaced" : "unknown_task",
      taskId: expectedTaskId,
      ...(taskId ? { currentTaskId: taskId } : {}),
      error: mine
        ? `Task ${expectedTaskId} is no longer the current DevGuard task (${open ? `task ${taskId} was started after it` : "a later task was started and closed"}). Nothing was recorded, so it is not marked done.`
        : `DevGuard has no task ${expectedTaskId} in this project. Nothing was recorded.`,
      next: "Tell the user this work was not recorded as finished; start it again with `dev-guard agent start` if it should be tracked."
    });
    return;
  }

  if (!open) {
    // Nothing open: a repeated finish (idempotent no-op), or the outcome of
    // the task that was just closed — never a second TASK_DONE.
    const folded = foldEvents(await readProjectEvents(project).catch(() => []));
    const closed = taskId ? folded.tasks.find((task) => task.taskId === taskId) : undefined;
    if (!closed) throw new AdapterError("No DevGuard task to finish.", "Start one with `dev-guard agent start --task \"<request>\"`.");
    const last = closed.outcomes.at(-1);
    if (last && last.status === status && (outcomeInput.reason === undefined || last.reason === outcomeInput.reason?.replace(/\s+/g, " ").trim())) {
      printJson({ ok: true, finished: false, alreadyFinished: true, taskId, outcome: last.status, validations: taskValidations(folded, taskId!) });
      return;
    }
    if ((closed.worktree ?? "") !== (execution?.key ?? "")) {
      refuse({ refused: "other_worktree_task", taskId, error: `The last task ${taskId} worked in another working tree, not in ${executionLabel(execution)}. Nothing was recorded.`, next: "Record its outcome from its own working tree." });
      return;
    }
    await recordTaskOutcome(outcomeInput);
    printJson({ ok: true, finished: false, outcomeRecordedForClosedTask: true, taskId, outcome: { status, provenance: "AGENT_REPORTED" }, validations: taskValidations(foldEvents(await readProjectEvents(project)), taskId!) });
    return;
  }

  // A task is finished only from its own working tree — unless that
  // worktree is gone: then it can be closed from anywhere in the project,
  // with its code state UNKNOWN (never the closing tree's).
  const openTree = open.execution ? await locateExecutionWorktree(project, open.execution) : undefined;
  const worktreeGone = openTree !== undefined && !openTree.ok;
  if (!sameExecution(open.execution, execution) && !worktreeGone) {
    refuse({
      refused: "other_worktree_task",
      taskId,
      error: `The open task ${taskId} works in ${executionLabel(open.execution)}, but this shell is in ${executionLabel(execution)}. It was left open and nothing was recorded.`,
      next: "Finish it from its own working tree (or let the agent working there finish it)."
    });
    return;
  }

  // Never close another agent's task: an observed owner must be the caller.
  const callerOwner = caller ? toOwner(caller) : undefined;
  if (open.owner && (!callerOwner || callerOwner.provider !== open.owner.provider || callerOwner.threadIdHash !== open.owner.threadIdHash)) {
    refuse({
      refused: "foreign_owner",
      taskId,
      error: `The open task was started by another agent thread (${open.owner.provider}); this shell ${callerOwner ? "belongs to a different thread" : "has no observable thread id"}. It was left open.`,
      next: "Let that thread finish it, or — only on the user's explicit request — close it manually with `dev-guard done`."
    });
    return;
  }

  await recordTaskOutcome(outcomeInput);
  const done = await processDoneEvent(project, { completionSource: "agent-finish" });
  const folded = foldEvents(await readProjectEvents(project));
  const thread = await threadStateForAgent(project, caller, { taskBoundary: true }).catch(() => undefined);
  const validations = taskValidations(folded, taskId!);
  printJson({
    ok: true,
    finished: true,
    taskId,
    ...(open.execution ? { worktree: open.execution.path } : {}),
    ...(openTree && !openTree.ok ? { worktreeStatus: openTree.reason, codeState: `UNKNOWN — ${openTree.detail}` } : {}),
    outcome: { status, provenance: "AGENT_REPORTED" },
    validations,
    ...(await unsettledLeases(project, taskId!)),
    ...(validations.length === 0 ? { validationNote: "No check was recorded for this task: its validation is NOT_RECORDED, and the outcome is the agent's word only." } : {}),
    changedFiles: (done.taskScopedChangedFiles ?? done.changedFiles).length,
    qualityVerdict: done.qualityVerdict,
    handoff: devguardPaths.projectHandoff,
    ...(thread?.userNotice ? { thread } : {})
  });
}

/** What a finished task leaves protected: it can no longer settle that itself, so the user is told. */
async function unsettledLeases(project: string, taskId: string): Promise<{ unsettledChanges?: { resources: string[]; note: string } }> {
  const resources = (await listLeases(project).catch(() => [])).filter((lease) => lease.taskId === taskId).map((lease) => `${lease.resource} (${lease.status})`);
  return resources.length ? { unsettledChanges: { resources, note: "It is not known whether these changes finished, so no other task may change them. Tell the user: check each target, then run in their own terminal: dev-guard lease release <resource> --effect succeeded|failed|unknown" } } : {};
}

/**
 * Closes one parallel task (parallel-tasks.ts): same refusals as a current
 * task — only from its own working tree (unless that tree is gone) and
 * never by another observed thread — and nothing else is touched.
 */
async function finishParallelLane(
  project: string,
  lane: ParallelTaskState,
  execution: ExecutionWorktree | undefined,
  caller: ObservedThreadIdentity | undefined,
  outcomeInput: Parameters<typeof recordTaskOutcome>[0]
): Promise<void> {
  const taskId = lane.sessionId;
  const tree = lane.currentTask.execution ? await locateExecutionWorktree(project, lane.currentTask.execution) : undefined;
  const gone = tree !== undefined && !tree.ok;
  if (!sameExecution(lane.currentTask.execution, execution) && !gone) {
    refuse({ refused: "other_worktree_task", taskId, error: `The parallel task ${taskId} works in ${executionLabel(lane.currentTask.execution)}, but this shell is in ${executionLabel(execution)}. It was left open and nothing was recorded.`, next: "Finish it from its own working tree." });
    return;
  }
  const owner = lane.currentTask.owner;
  const callerOwner = caller ? toOwner(caller) : undefined;
  if (owner && (!callerOwner || callerOwner.provider !== owner.provider || callerOwner.threadIdHash !== owner.threadIdHash)) {
    refuse({ refused: "foreign_owner", taskId, error: `The parallel task was started by another agent thread (${owner.provider}); this shell ${callerOwner ? "belongs to a different thread" : "has no observable thread id"}. It was left open.`, next: "Let that thread finish it." });
    return;
  }
  await recordTaskOutcome({ ...outcomeInput, taskId });
  const closed = await finishParallelTask(project, taskId);
  const validations = taskValidations(foldEvents(await readProjectEvents(project)), taskId);
  printJson({
    ok: true,
    finished: true,
    parallel: true,
    taskId,
    ...(lane.currentTask.execution ? { worktree: lane.currentTask.execution.path } : {}),
    ...(closed.codeState === "UNKNOWN" ? { codeState: `UNKNOWN — ${closed.note}` } : {}),
    outcome: { status: outcomeInput.status, provenance: "AGENT_REPORTED" },
    validations,
    ...(await unsettledLeases(project, taskId!)),
    ...(validations.length === 0 ? { validationNote: "No check was recorded for this task: its validation is NOT_RECORDED, and the outcome is the agent's word only." } : {}),
    changedFiles: closed.changedFiles.length,
    ...(closed.observedChanges ? { observedChangesDuringReadOnlyTask: closed.observedChanges } : {}),
    note: "Only this parallel task was closed; the project's current task and any other task were not touched."
  });
}

/**
 * The one open parallel task working in this shell's working tree, when the
 * current task does not work there: a check or finish from that tree is its
 * own, even without --task-id. Undefined when none or more than one.
 */
async function parallelTaskOfTree(project: string, execution: ExecutionWorktree | undefined): Promise<string | undefined> {
  const lanes = (await listParallelTasks(project)).filter((lane) => sameExecution(lane.currentTask.execution, execution));
  if (lanes.length !== 1) return undefined;
  const runtime = await readRuntimeState(project);
  const open = runtime.currentTask ? (await resolveCurrentTaskState(project, runtime)).open : undefined;
  if (open && sameExecution(open.execution, execution)) return undefined;
  return lanes[0].sessionId;
}

/** This task's current (not superseded) checks with their provenance. */
function taskValidations(folded: FoldedState, taskId: string): string[] {
  return folded.validations
    .filter((validation) => validation.taskId === taskId && !validation.supersededBy && validation.binding !== "UNBOUND")
    .map((validation) => `${validation.kind} ${validation.name}: ${validation.status} (${validation.provenance}${validation.binding === "COMPLETED_TASK" ? ", after close" : ""}${validation.execution ? `, in ${validation.execution.path}` : ""})`);
}

// --- helpers ----------------------------------------------------------------

interface AgentFlags {
  values: Map<string, string[]>;
  booleans: Set<string>;
}

const BOOLEAN_FLAGS = new Set(["continue", "takeover", "json", "no-desktop-commander", "parallel", "read-only"]);

/**
 * Flags each `dev-guard agent` subcommand accepts (before `--`). Anything
 * else — a misspelt flag, a stray word — is refused before anything is
 * recorded, instead of being silently ignored.
 */
const AGENT_FLAGS: Record<string, { values: string[]; booleans: string[] }> = {
  start: { values: ["task", "input", "project", "agent-provider", "client", "task-id"], booleans: ["continue", "takeover", "parallel", "read-only"] },
  run: { values: ["task-id", "kind", "name", "project", "approval"], booleans: [] },
  exec: { values: ["task-id", "project", "approval"], booleans: [] },
  finish: { values: ["task-id", "status", "reason", "blocked-on", "next-intent", "project", "resolves", "supersedes"], booleans: [] },
  heartbeat: { values: ["task-id", "project"], booleans: [] },
  status: { values: ["project"], booleans: ["json", "no-desktop-commander"] }
};

function assertAgentFlags(sub: string, args: string[]): void {
  const allowed = AGENT_FLAGS[sub]!;
  const separator = args.indexOf("--");
  const own = separator === -1 ? args : args.slice(0, separator);
  for (let index = 0; index < own.length; index += 1) {
    const arg = own[index]!;
    if (!arg.startsWith("--")) {
      throw new AdapterError(`Unexpected argument ${JSON.stringify(arg)} for \`dev-guard agent ${sub}\`. Nothing was recorded.`, agentUsage(sub));
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (allowed.booleans.includes(key)) continue;
    if (!allowed.values.includes(key)) {
      throw new AdapterError(`Unknown option --${key} for \`dev-guard agent ${sub}\`. Nothing was recorded.`, agentUsage(sub));
    }
    if (eq === -1) index += 1;
  }
}

function agentUsage(sub: string): string {
  const allowed = AGENT_FLAGS[sub]!;
  const flags = [...allowed.values.map((key) => `--${key} <value>`), ...allowed.booleans.map((key) => `--${key}`)].join(" ");
  return `Usage: dev-guard agent ${sub} ${flags}${sub === "run" || sub === "exec" ? " -- <command> [args...]" : ""}`;
}

function parseAgentFlags(args: string[]): AgentFlags {
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN_FLAGS.has(key)) {
      booleans.add(key);
      continue;
    }
    const value = eq !== -1 ? arg.slice(eq + 1) : args[index + 1];
    if (eq === -1) {
      if (value === undefined || value.startsWith("--")) throw new AdapterError(`--${key} needs a value.`, "See `dev-guard --help-advanced`.");
      index += 1;
    }
    values.set(key, [...(values.get(key) ?? []), value]);
  }
  return { values, booleans };
}

function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function gitOutput(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, timeout: 3000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** `path (branch): 2 commits, 1 branch switch, edits seen — 07:43Z → 07:47Z`. */
export function untaskedLine(entry: UntaskedWorktreeWork): string {
  const parts = [
    entry.commits ? `${entry.commits} commit${entry.commits === 1 ? "" : "s"}` : "",
    entry.branchSwitches ? `${entry.branchSwitches} branch switch${entry.branchSwitches === 1 ? "" : "es"}` : "",
    entry.edits ? "uncommitted edits seen" : ""
  ].filter(Boolean);
  const span = entry.firstAt === entry.lastAt ? entry.lastAt : `${entry.firstAt} → ${entry.lastAt}`;
  return `${entry.path}${entry.branch ? ` (${entry.branch})` : ""}: ${parts.join(", ")} — ${span}`;
}

/**
 * Another agent's task that is still active (by the ledger's activity window),
 * and a recent task with almost the same request. Read-only.
 */
async function activeSessionConflict(project: string, agent: AgentAttribution, request: string): Promise<{ other?: { taskId: string; who: string; transport: string; lastActivityAt: string; task: string }; duplicateOf?: { taskId: string; task: string; status: string } }> {
  const { buildAgentOverviewReused } = await import("./agent-gateway.js");
  const overview = await buildAgentOverviewReused(project).catch(() => undefined);
  if (!overview) return {};
  // The agent last active on a task (its `agent run|exec|heartbeat`) counts as
  // working on it, whatever channel started it: an MCP-prepared task this
  // shell has been running checks on is this agent's own.
  const { readFolded } = await import("./governance.js");
  const lastTransport = new Map(((await readFolded(project).catch(() => undefined))?.agents?.activity ?? []).map((entry) => [entry.taskId, entry.transport]));
  const active = overview.sessions.find((session) =>
    ["RUNNING", "VALIDATING", "WAITING_APPROVAL"].includes(session.status) &&
    !sameAgent(session.agent, agent) &&
    !(agent.transport !== "unknown" && lastTransport.get(session.taskId) === agent.transport)
  );
  const words = requestWords(request);
  const duplicate = words.size >= 3
    ? overview.sessions.slice(0, 8).find((session) => similarity(words, requestWords(session.task)) >= 0.8)
    : undefined;
  return {
    ...(active
      ? { other: { taskId: active.taskId, who: `${active.agent.provider}${active.agent.providerSource === "OBSERVED" ? "" : ` (${active.agent.providerSource.toLowerCase()})`}`, transport: active.agent.transport, lastActivityAt: active.lastActivityAt, task: truncate(active.task, 120) } }
      : {}),
    ...(duplicate ? { duplicateOf: { taskId: duplicate.taskId, task: truncate(duplicate.task, 120), status: duplicate.status } } : {})
  };
}

/** Same agent when transport and provider agree; an unknown side is never "the same". */
function sameAgent(a: AgentAttribution, b: AgentAttribution): boolean {
  if (a.transport === "unknown" || b.transport === "unknown") return false;
  return a.transport === b.transport && a.provider === b.provider;
}

function requestWords(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((word) => word.length > 1));
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.max(a.size, b.size);
}
