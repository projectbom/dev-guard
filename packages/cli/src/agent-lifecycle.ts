import { execFile, spawn } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { devguardPaths } from "./paths.js";
import { agentGitActivity, readGitObserverAssessment } from "./git-activity-status.js";
import type { UntaskedWorktreeWork } from "./git-attribution.js";
import { foldEvents, isContinueRequest, readProjectEvents, TASK_OUTCOME_STATUSES, type FoldedState } from "./project-state.js";
import {
  prepareTaskContext,
  processDoneEvent,
  readRuntimeState,
  recordQAExecutionResult,
  recordTaskOutcome,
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
import { ExecutionContextError, executionLabel, locateExecutionWorktree, resolveExecutionContext, sameExecution, type ExecutionContext, type ExecutionWorktree } from "./execution-worktree.js";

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
  const decision = await decideAgentStart(input.root, runtime, input);
  const result = await prepareTaskContext({
    root: input.root,
    task: decision.task,
    explicitInputs: decision.explicitInputs,
    continueCurrentTask: decision.continueCurrentTask,
    persistTask: true,
    caller: input.caller,
    observeCodexOwner: input.observeCodexOwner ?? false,
    ...(input.channel === "cli-adapter" ? { finishBy: "agent" as const } : {}),
    ...(input.execution ? { execution: input.execution } : {})
  });
  // The user explicitly asked to continue an open task from here: this agent
  // now carries it. An identifiable caller already became the owner
  // (prepareTaskContext); an unidentifiable one must not inherit an owner it
  // can never prove, or it could never finish the work it was asked to resume.
  if (decision.transition === "resumed-open" && !input.caller && input.channel === "cli-adapter") {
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
  const after = await readRuntimeState(input.root);
  return { result, payload, decision, taskId: after.sessionId };
}

/** How a start relates to the task already open (see StartTransition). Never compares text except for a retry before any record. */
export async function decideAgentStart(root: string, runtime: RuntimeState, input: Pick<StartAgentTaskInput, "task" | "explicitInputs" | "continueCurrentTask" | "caller" | "now" | "execution">): Promise<StartDecision> {
  const requested = input.task.trim();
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
    if (sub === "start") return await runAgentStart(root, rest);
    if (sub === "run") return await runAgentRun(root, rest);
    if (sub === "finish") return await runAgentFinish(root, rest);
    throw new AdapterError(`Unknown subcommand: ${sub ?? "(none)"}`, "Use `dev-guard agent start|run|finish` (see `dev-guard --help-advanced`).");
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
  const started = await startAgentTask({
    root: project,
    task,
    explicitInputs: flags.values.get("input"),
    continueCurrentTask: flags.booleans.has("continue"),
    caller,
    channel: "cli-adapter",
    ...(execution ? { execution } : {})
  });
  started.payload.adapter = {
    channel: "cli-adapter",
    projectRoot: project,
    ...(execution ? { executionRoot: execution.absPath, worktree: execution.path } : {}),
    taskId: started.taskId,
    caller: caller ? `${caller.provider} (observed)` : "unknown — no provider thread id in this shell",
    finish: `This task is closed only by \`dev-guard agent finish --task-id ${started.taskId}\` run from this working tree; an interrupted session leaves it open.`,
    validate: `Run each check here through \`dev-guard agent run --task-id ${started.taskId} --kind <TEST|BUILD|TYPECHECK|LINT> -- <command>\` so its real exit code is recorded (OBSERVED). Checks you did not run stay NOT_RECORDED.`
  };
  printJson(started.payload);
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
  const taskId = flags.values.get("task-id")?.at(-1)?.trim() || undefined;
  const caller = identityFromShellEnv(process.env);

  const startedAt = new Date();
  const outcome = await runChild(argv, cwd);
  const completedAt = new Date();
  const status = outcome.exitCode === 0 ? "PASS" : outcome.exitCode !== undefined ? "FAIL" : "UNKNOWN";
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
      ...(outcome.reason ? { reason: outcome.reason } : {}),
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

function runChild(argv: string[], cwd: string): Promise<{ exitCode?: number; reason?: string }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value: { exitCode?: number; reason?: string }) => {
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
    child.on("error", (error) => finish({ reason: `could not start: ${error.message}` }));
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
    ...(validations.length === 0 ? { validationNote: "No check was recorded for this task: its validation is NOT_RECORDED, and the outcome is the agent's word only." } : {}),
    changedFiles: (done.taskScopedChangedFiles ?? done.changedFiles).length,
    qualityVerdict: done.qualityVerdict,
    handoff: devguardPaths.projectHandoff,
    ...(thread?.userNotice ? { thread } : {})
  });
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

const BOOLEAN_FLAGS = new Set(["continue"]);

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
