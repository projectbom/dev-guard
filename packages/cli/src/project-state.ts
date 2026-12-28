/**
 * Verified Project State.
 *
 *   small append-only structured events  (.devguard/events/task-events.jsonl)
 *              ↓  fold (pure) + freshness (current file fingerprints)
 *   deterministic current-state projection (.devguard/state/current.json)
 *              ↓
 *   prepare_task_context · handoff · quality report · dashboard
 *
 * The ledger records what happened; the projection says what is still true
 * and why it can be trusted. Every fact carries a provenance:
 *   OBSERVED        DevGuard saw it itself (transcript command + exit code,
 *                   file fingerprints, its own self-check).
 *   AGENT_REPORTED  an agent said so and DevGuard could not confirm it.
 *   USER_DECISION   an explicit user decision carried through the agent.
 *   DERIVED         computed deterministically from other evidence.
 *
 * `current.json` is a cache: `rebuildProjectState` recomputes it from the
 * ledger plus the current working tree at any time. Markdown reports are
 * views of the projection, never its source. Nothing here calls a model.
 */
import { createHash, randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { execFile } from "node:child_process";
import { readdir, readFile, rename, stat, statfs, unlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { promisify } from "node:util";
import { PROJECT_CHECKPOINT_TARGET_BYTES, PROJECT_EVENTS_RETENTION, ROTATED_SUFFIX, acquireRotateLock } from "./artifact-retention.js";
import { appendTextFile, fromRoot, writeTextFile } from "./fs.js";
import { applyGitActivity, compactGitForCheckpoint, projectGitActivity, type FoldedGitState, type GitActivityPayload, type GitActivityView } from "./git-activity.js";
import {
  applyAgentEvent,
  compactAgentsForCheckpoint,
  type AgentActivityPayload,
  type AgentAttribution,
  type ApprovalDeniedPayload,
  type ApprovalGrantedPayload,
  type ApprovalRequestedPayload,
  type ApprovalUsedPayload,
  type ExternalActivityPayload,
  type FoldedAgentState,
  type PolicyDecisionPayload
} from "./agent-governance.js";
import { untaskedGitWork, type UntaskedGitWork } from "./git-attribution.js";
import { perfMark } from "./perf-debug.js";
import { commandKey, normalizeCommand, type Verification } from "./observed-commands.js";
import { listLinkedWorktrees, worktreeCodeStateHash } from "./execution-worktree.js";
import { computeWorkingTreeContentHash } from "./git.js";
import { archiveGeneration, ledgerArchiveWarning, type ArchivedGeneration, type LedgerArchiveWarning } from "./ledger-archive.js";
import { devguardPaths } from "./paths.js";
import { projectPrivacyOptions, redactDeep } from "./privacy.js";
import {
  blockerIdFor,
  checkCoverage,
  classifyFile,
  coverageEffect,
  distinctiveWords,
  intersects,
  isCodeOrConfig,
  isHoldDecision,
  logicalCommand,
  logicalName,
  overlapCount,
  strongTokens,
  validationNature,
  type CheckCoverage,
  type WorkspacePackages
} from "./project-state-rules.js";

export { blockerIdFor };

const execFileAsync = promisify(execFile);

export const PROJECT_STATE_SCHEMA_VERSION = 1 as const;

export type Provenance = "OBSERVED" | "AGENT_REPORTED" | "USER_DECISION" | "DERIVED";
export type TaskOutcomeStatus = "PASS" | "FAIL" | "STOPPED" | "BLOCKED" | "UNKNOWN";
/**
 * CURRENT       the check's inputs are unchanged: trust it now.
 * STALE         an input changed, or the work moved on without rerunning it.
 * SUPERSEDED    a later result for the same logical check replaced it.
 * UNCERTAIN     a file changed whose relation to the check cannot be established: neither trusted nor refuted.
 * POINT_IN_TIME an observation of a live system at `completedAt`: a fact about that moment, never proof of the present.
 */
export type Lifecycle = "CURRENT" | "STALE" | "SUPERSEDED" | "UNCERTAIN" | "POINT_IN_TIME";
/**
 * IN_FORCE    nothing shows it resolved: it can stop work now.
 * PARKED      the user held this work: not the current action, not resolved.
 * RESOLVED    later work on the same line settled it.
 * SUPERSEDED  newer state on the same line replaced it (the event stays in the ledger).
 * UNKNOWN     no related task touched it for a long time: nothing says whether it still applies.
 */
export type BlockerLifecycle = "IN_FORCE" | "PARKED" | "RESOLVED" | "SUPERSEDED" | "UNKNOWN";
export type DecisionLifecycle = "CURRENT" | "SUPERSEDED" | "EXPIRED";
export type DecisionScope = "TASK" | "LINEAGE" | "PROJECT";
export type { Verification };

export const TASK_OUTCOME_STATUSES: readonly TaskOutcomeStatus[] = ["PASS", "FAIL", "STOPPED", "BLOCKED", "UNKNOWN"];
export const DECISION_SCOPES: readonly DecisionScope[] = ["TASK", "LINEAGE", "PROJECT"];

/** Field bounds: the ledger holds structured state, never reports. */
export const LIMITS = {
  taskText: 240,
  reason: 400,
  blockedOn: 240,
  nextIntent: 400,
  decision: 300,
  command: 200,
  summary: 200,
  supersedes: 8,
  scopeFiles: 400,
  ownedFilesListed: 40,
  observedCommandsPerTask: 10
} as const;

// --- events ---------------------------------------------------------------

export type ValidationScope =
  /** Per-file content fingerprints of the files that support the check. */
  | { mode: "SCOPED"; files: Record<string, string> }
  /**
   * No safe file scope: bound to the whole working-tree fingerprint (the
   * pre-0.12 rule). `worktree` (Git Observer key) = the check ran in that
   * linked worktree, so it is judged against THAT worktree's code state,
   * never the project's main working tree.
   */
  | { mode: "WORKTREE"; codeStateHash?: string; worktree?: string; worktreePath?: string }
  /** No git: valid only within the task that recorded it. */
  | { mode: "SESSION" };

export interface TaskStartedPayload {
  task: string;
  /** The task this one continues (same workstream, or a bare "continue" request). */
  continues?: string;
  /** DERIVED reason for `continues`. */
  continuesBy?: "workstream" | "continue-request";
  /** Owner hash of the thread that started the task (thread-ownership.ts). */
  ownerThread?: string;
  /** Validated user-named input paths (paths only, bounded) — inherited by a bare "continue" request. */
  explicitInputs?: string[];
  /** The linked worktree the task works in (absent = the project's main working tree). */
  execution?: ExecutionRecord;
  /** Who started the task and how DevGuard knows (agent-governance.ts). Absent on pre-0.14 events. */
  agent?: AgentAttribution;
  /** "agent": closed only by its agent's explicit finish (never by watch idle). */
  finishBy?: "agent";
  /** A parallel task (parallel-tasks.ts): it ran beside the current task without replacing it. Absent before 0.16. */
  parallel?: "edit" | "read-only";
}

/** A linked execution worktree as the ledger keeps it: identity and Git position, never an absolute path. */
export interface ExecutionRecord {
  /** Git Observer worktree key `<repo>/<admin>`. */
  worktree: string;
  path: string;
  head?: string;
  branch?: string;
  detached?: boolean;
}

export interface ValidationRecordedPayload {
  /** kind::name — the validation identity qaResults uses. */
  identity: string;
  kind: string;
  name: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  command?: string;
  commandKey?: string;
  reportedExitCode?: number;
  observedExitCode?: number;
  observedAt?: string;
  verification: Verification;
  note?: string;
  scope: ValidationScope;
  summary?: string;
  binding: "BOUND" | "UNBOUND" | "COMPLETED_TASK";
  /** Where the check ran when that was a linked worktree (its HEAD at that moment). */
  execution?: ExecutionRecord;
  /** Whose code it ran on and how that is known (run-place.ts); absent before 0.17.1. */
  attribution?: { tree: "MAIN" | "LINKED" | "INDEPENDENT" | "UNKNOWN"; basis: string; path?: string; note?: string };
  /** Imported from pre-0.12 runtime state: never stronger than AGENT_REPORTED/UNVERIFIED. */
  legacy?: boolean;
  /** Matches QAExecutionResult.completedAt, to join with runtime qaResults. */
  completedAt: string;
}

export interface TaskOutcomePayload {
  status: TaskOutcomeStatus;
  reason?: string;
  blockedOn?: string;
  nextIntent?: string;
  /** Task ids, blocker ids, validation identities, or event ids this outcome explicitly supersedes. */
  supersedes?: string[];
  /** Blocker ids (or their task ids) this task actually settled. */
  resolves?: string[];
}

export interface UserDecisionPayload {
  decisionId: string;
  decision: string;
  scope: DecisionScope;
  supersedes?: string[];
  /** Blocker ids the user put on hold. */
  parks?: string[];
  /** The text is the user's own words, not the agent's paraphrase. */
  verbatim?: boolean;
}

/**
 * An open task settled without `done` (0.15, `dev-guard ledger reconcile`):
 * it was replaced by later work (INTERRUPTED) or left idle past the
 * threshold (ABANDONED). Appended, never a deletion: the task, its checks and
 * outcomes stay; it stops counting as open. A later TASK_CLOSED (a late
 * `done`) still wins.
 */
export interface TaskReconciledPayload {
  state: "INTERRUPTED" | "ABANDONED";
  reason: string;
  lastActivityAt?: string;
  /** The later task that replaced it (INTERRUPTED). */
  replacedBy?: string;
}

export interface TaskClosedPayload {
  /** First LIMITS.ownedFilesListed task-owned changed files. */
  taskOwnedChanges: string[];
  taskOwnedCount: number;
  /** Fingerprints of task-owned files at close (bounded), to stale checks recorded before later edits. */
  ownedFingerprints?: Record<string, string>;
  carriedDirtyCount: number;
  carriedDirtyHash?: string;
  /**
   * Linked worktrees the task's own thread ran commands in (its transcript's
   * command working directories and `cd`/`git -C` targets) — OBSERVED, not
   * inferred from the task text. Absent when none, or when the transcript
   * could not be read. Git activity in these worktrees during the task is
   * the task's (see git-attribution.ts). `[]` = the transcript was read and
   * no linked worktree was used.
   */
  observedWorktrees?: ObservedWorktree[];
}

export interface ObservedWorktree {
  /** Git Observer worktree key `<repo>/<admin>`. */
  worktree: string;
  path: string;
  commands: number;
  lastAt: string;
}

export interface CommandObservedPayload {
  command: string;
  commandKey: string;
  exitCode?: number;
  observedAt: string;
}

export interface StateCheckpointPayload {
  folded: FoldedState;
  /**
   * The last ledger line (file order) folded into `folded`. Readers apply
   * the checkpoint, then every event after that line — including one another
   * process appended while the checkpoint was being written. Absent on
   * pre-0.13 checkpoints (then: every other event of the checkpoint's file).
   */
  covers?: { lastEventId: string; events: number };
  /** How the checkpoint was built (diagnostic; never read back as state). */
  retention?: CheckpointRetention;
}

export interface CheckpointRetention {
  /**
   * COMPACT = settled history retired; LOSSLESS = no live fact retired; FULL =
   * the fold as is; ARCHIVED = COMPACT, and the oldest passed checks of closed
   * tasks left the state too (their events are in the ledger archive).
   */
  mode: "COMPACT" | "LOSSLESS" | "FULL" | "ARCHIVED";
  /** What this checkpoint retired (cumulative totals live in FoldedState.retired). */
  retired: RetiredHistory;
}

/**
 * Settled history a checkpoint or prune no longer carries in detail, as
 * counts. Only facts whose answer can no longer change are retired: a
 * superseded check, a STALE / POINT_IN_TIME / UNBOUND check of finished
 * work, a closed task with nothing open. The projection adds these counts
 * back, so totals do not shift at a rotation.
 */
export interface RetiredHistory {
  /**
   * `uncertain`: settled UNCERTAIN checks (absent in checkpoints written before it existed).
   * `archived`: passed checks of closed tasks that were still CURRENT when they
   * left the state for size — no longer judged, so never offered as evidence.
   */
  validations: { stale: number; pointInTime: number; unbound: number; superseded: number; uncertain?: number; archived?: number };
  tasks: number;
  blockers: { resolved: number; superseded: number };
  decisions: { superseded: number };
}

export function emptyRetired(): RetiredHistory {
  return { validations: { stale: 0, pointInTime: 0, unbound: 0, superseded: 0 }, tasks: 0, blockers: { resolved: 0, superseded: 0 }, decisions: { superseded: 0 } };
}

function addRetired(into: RetiredHistory | undefined, add: RetiredHistory): RetiredHistory {
  const base = into ? structuredClone(into) : emptyRetired();
  base.validations.stale += add.validations.stale;
  base.validations.pointInTime += add.validations.pointInTime;
  base.validations.unbound += add.validations.unbound;
  base.validations.superseded += add.validations.superseded;
  if (add.validations.uncertain) base.validations.uncertain = (base.validations.uncertain ?? 0) + add.validations.uncertain;
  if (add.validations.archived) base.validations.archived = (base.validations.archived ?? 0) + add.validations.archived;
  base.tasks += add.tasks;
  base.blockers.resolved += add.blockers.resolved;
  base.blockers.superseded += add.blockers.superseded;
  base.decisions.superseded += add.decisions.superseded;
  return base;
}

function retiredTotal(retired: RetiredHistory): number {
  return retired.validations.stale + retired.validations.pointInTime + retired.validations.unbound + retired.validations.superseded + (retired.validations.uncertain ?? 0) + (retired.validations.archived ?? 0) + retired.tasks + retired.decisions.superseded;
}

interface EventEnvelope<T extends string, P> {
  schemaVersion: typeof PROJECT_STATE_SCHEMA_VERSION;
  eventId: string;
  timestamp: string;
  taskId?: string;
  lineageId?: string;
  type: T;
  provenance: Provenance;
  payload: P;
}

export type ProjectEvent =
  | EventEnvelope<"TASK_STARTED", TaskStartedPayload>
  | EventEnvelope<"VALIDATION_RECORDED", ValidationRecordedPayload>
  | EventEnvelope<"TASK_OUTCOME_RECORDED", TaskOutcomePayload>
  | EventEnvelope<"USER_DECISION_RECORDED", UserDecisionPayload>
  | EventEnvelope<"TASK_CLOSED", TaskClosedPayload>
  | EventEnvelope<"TASK_RECONCILED", TaskReconciledPayload>
  | EventEnvelope<"COMMAND_OBSERVED", CommandObservedPayload>
  /** Git activity (git-activity.ts): an independent fact stream — never a task, outcome or validation. */
  | EventEnvelope<"GIT_ACTIVITY_OBSERVED", GitActivityPayload>
  /** Agent governance (agent-governance.ts): sessions, policy, approvals, external services — never a task, outcome or validation. */
  | EventEnvelope<"AGENT_ACTIVITY", AgentActivityPayload>
  | EventEnvelope<"POLICY_DECISION", PolicyDecisionPayload>
  | EventEnvelope<"APPROVAL_REQUESTED", ApprovalRequestedPayload>
  | EventEnvelope<"APPROVAL_GRANTED", ApprovalGrantedPayload>
  | EventEnvelope<"APPROVAL_DENIED", ApprovalDeniedPayload>
  | EventEnvelope<"APPROVAL_USED", ApprovalUsedPayload>
  | EventEnvelope<"EXTERNAL_ACTIVITY", ExternalActivityPayload>
  | EventEnvelope<"STATE_CHECKPOINT", StateCheckpointPayload>
  /** Resource leases (resource-leases.ts): audit of who held a deploy/database/infra target — never a task, outcome or validation. */
  | EventEnvelope<"RESOURCE_LEASE", ResourceLeasePayload>;

export interface ResourceLeasePayload {
  /** PENDING: the command ended, its change is not known to have: the lease stays. */
  op: "ACQUIRED" | "PENDING" | "RELEASED";
  resource: string;
  actions: string[];
  command: string;
  path: string;
  holderPid: number;
  reason?: "RUN_ENDED" | "SETTLED" | "MANUAL";
  /** SETTLED: the external record's request (event id) that ended. */
  settledBy?: string;
  /** Other runs of the same task still protect the resource. */
  runsLeft?: number;
  runsReleased?: number;
  exitCode?: number;
  effect?: "SUCCEEDED" | "FAILED" | "UNKNOWN";
  note?: string;
  releasedByTask?: string;
  statusAtRelease?: "HELD" | "PENDING" | "ORPHANED";
}

export type ProjectEventType = ProjectEvent["type"];
type NewEvent = Omit<ProjectEvent, "schemaVersion" | "eventId" | "timestamp"> & { timestamp?: string; eventId?: string };

export function newEventId(): string {
  return `ev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function bound(text: string | undefined, max: number): string | undefined {
  const value = text?.replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// --- folded state (pure) --------------------------------------------------

export interface FoldedTask {
  taskId: string;
  lineageId: string;
  task: string;
  startedAt: string;
  continues?: string;
  /** Why it continues: recorded at start, or derived deterministically by linkTasks. */
  continuesBy?: "workstream" | "continue-request" | "same-thread" | "reference" | "next-intent";
  ownerThread?: string;
  explicitInputs?: string[];
  /** Linked execution worktree key (absent = main working tree). */
  worktree?: string;
  /** Who started it (agent-governance.ts). */
  agent?: AgentAttribution;
  finishBy?: "agent";
  /** Ran as a parallel task (parallel-tasks.ts). */
  parallel?: "edit" | "read-only";
  closedAt?: string;
  closed?: TaskClosedPayload;
  /** Settled by `dev-guard ledger reconcile` (closedAt is then the reconcile time; `closed` stays absent). */
  reconciled?: TaskReconciledPayload & { at: string; eventId: string };
  outcomes: FoldedOutcome[];
  /** Event id of the later outcome / explicit reference that superseded this task's outcome. */
  outcomeSupersededBy?: string;
  /** How this task's blocker was closed (sticky: survives checkpoints that drop the closing task). */
  blockerClosure?: { state: "RESOLVED" | "SUPERSEDED"; by: string; via: "explicit" | "lineage"; byTask: string };
  /** Later tasks retired as history: still counted when judging whether this blocker went dormant. */
  laterRetired?: number;
}

export interface FoldedOutcome extends TaskOutcomePayload {
  eventId: string;
  taskId: string;
  recordedAt: string;
  provenance: Provenance;
}

export interface FoldedValidation extends ValidationRecordedPayload {
  eventId: string;
  taskId?: string;
  recordedAt: string;
  provenance: Provenance;
  supersededBy?: string;
  /**
   * STALE for a reason that can never be undone (a later or the recording
   * task, both closed, changed what the check covers), fixed at a checkpoint
   * so the closed tasks themselves need not travel with it.
   */
  settledStale?: string;
}

export interface FoldedDecision extends UserDecisionPayload {
  eventId: string;
  taskId?: string;
  lineageId?: string;
  recordedAt: string;
  supersededBy?: string;
}

export interface FoldedCommand extends CommandObservedPayload {
  taskId?: string;
}

export interface FoldedState {
  tasks: FoldedTask[];
  validations: FoldedValidation[];
  decisions: FoldedDecision[];
  commands: FoldedCommand[];
  /** Git activity, kept apart from task state (absent until the first Git event). */
  git?: FoldedGitState;
  /** Agent governance facts (absent until the first such event). */
  agents?: FoldedAgentState;
  /** Settled history kept only as counts (absent until something was retired). */
  retired?: RetiredHistory;
  events: number;
  lastEventId?: string;
}

export function emptyFolded(): FoldedState {
  return { tasks: [], validations: [], decisions: [], commands: [], events: 0 };
}

/** Bounds on what a fold keeps (and therefore what a checkpoint carries). */
const FOLD_KEEP = { tasks: 200, validations: 400, decisions: 100, commands: 100 } as const;

/**
 * Deterministic fold of ledger events into structured state. Supersession
 * rules (conservative — a later task alone never supersedes anything):
 *  V1 a BOUND validation supersedes earlier-run ones with the same identity
 *     (kind::name) or the same normalized command;
 *  V2 an outcome's explicit `supersedes` names a validation identity/event;
 *  V3 the same logical check supersedes across per-run names (settleTasks);
 *  O1 within one task, the latest outcome is the task's outcome;
 *  O2 an outcome recorded by a task supersedes the outcome of every task it
 *     continues (its continuation chain, see linkTasks), and of tasks named
 *     in `supersedes` / `resolves`;
 *  D1 a decision's explicit `supersedes` retires the named decisions.
 */
export function foldEvents(events: readonly ProjectEvent[], start: FoldedState = emptyFolded()): FoldedState {
  const state: FoldedState = structuredClone(start);
  const taskById = new Map(state.tasks.map((task) => [task.taskId, task]));
  const ensureTask = (taskId: string, at: string, lineageId?: string): FoldedTask => {
    let task = taskById.get(taskId);
    if (!task) {
      task = { taskId, lineageId: lineageId ?? taskId, task: "", startedAt: at, outcomes: [] };
      taskById.set(taskId, task);
      state.tasks.push(task);
    }
    return task;
  };
  for (const event of events) {
    state.events += 1;
    state.lastEventId = event.eventId;
    switch (event.type) {
      case "STATE_CHECKPOINT": {
        const restored = structuredClone(event.payload.folded);
        state.tasks = restored.tasks;
        state.validations = restored.validations;
        state.decisions = restored.decisions;
        state.commands = restored.commands;
        if (restored.git) state.git = restored.git;
        else delete state.git;
        if (restored.agents) state.agents = restored.agents;
        else delete state.agents;
        if (restored.retired) state.retired = restored.retired;
        else delete state.retired;
        taskById.clear();
        for (const task of state.tasks) taskById.set(task.taskId, task);
        break;
      }
      case "TASK_STARTED": {
        if (!event.taskId) break;
        const task = ensureTask(event.taskId, event.timestamp, event.lineageId);
        task.task = event.payload.task;
        task.startedAt = event.timestamp;
        task.lineageId = event.lineageId ?? task.lineageId;
        if (event.payload.continues) {
          task.continues = event.payload.continues;
          if (event.payload.continuesBy) task.continuesBy = event.payload.continuesBy;
        }
        if (event.payload.ownerThread) task.ownerThread = event.payload.ownerThread;
        if (event.payload.explicitInputs?.length) task.explicitInputs = event.payload.explicitInputs;
        if (event.payload.execution?.worktree) task.worktree = event.payload.execution.worktree;
        if (event.payload.agent) task.agent = event.payload.agent;
        if (event.payload.finishBy) task.finishBy = event.payload.finishBy;
        if (event.payload.parallel) task.parallel = event.payload.parallel;
        break;
      }
      case "TASK_CLOSED": {
        if (!event.taskId) break;
        const task = ensureTask(event.taskId, event.timestamp, event.lineageId);
        task.closedAt = event.timestamp;
        task.closed = event.payload;
        delete task.reconciled; // a real close (late done) supersedes a reconciliation
        break;
      }
      case "TASK_RECONCILED": {
        if (!event.taskId) break;
        const task = taskById.get(event.taskId);
        // Only an open task is reconciled; a closed one keeps its real close.
        if (!task || task.closedAt) break;
        task.closedAt = event.timestamp;
        task.reconciled = { ...event.payload, at: event.timestamp, eventId: event.eventId };
        break;
      }
      case "VALIDATION_RECORDED": {
        const entry: FoldedValidation = { ...event.payload, eventId: event.eventId, taskId: event.taskId, recordedAt: event.timestamp, provenance: event.provenance };
        if (entry.binding !== "UNBOUND") {
          for (const previous of state.validations) {
            if (previous.supersededBy || previous.binding === "UNBOUND") continue;
            const sameIdentity = previous.identity === entry.identity;
            const sameCommand = Boolean(previous.commandKey && entry.commandKey && previous.commandKey === entry.commandKey);
            if (!sameIdentity && !sameCommand) continue;
            // A run in another working tree checked other code: it never replaces this one.
            if (validationWorktree(previous) !== validationWorktree(entry)) continue;
            // By when the run happened: a FAIL recorded after its fix never
            // replaces the PASS of the later run.
            if (ranAt(previous) <= ranAt(entry)) previous.supersededBy = entry.eventId;
            else entry.supersededBy = previous.eventId;
          }
        }
        state.validations.push(entry);
        break;
      }
      case "TASK_OUTCOME_RECORDED": {
        if (!event.taskId) break;
        const task = ensureTask(event.taskId, event.timestamp, event.lineageId);
        task.outcomes.push({ ...event.payload, eventId: event.eventId, taskId: event.taskId, recordedAt: event.timestamp, provenance: event.provenance });
        for (const reference of event.payload.supersedes ?? []) {
          for (const validation of state.validations) {
            if (!validation.supersededBy && (validation.identity === reference || validation.eventId === reference)) validation.supersededBy = event.eventId;
          }
        }
        break;
      }
      case "USER_DECISION_RECORDED": {
        for (const reference of event.payload.supersedes ?? []) {
          for (const decision of state.decisions) {
            if (!decision.supersededBy && decision.decisionId === reference) decision.supersededBy = event.payload.decisionId;
          }
        }
        state.decisions.push({ ...event.payload, eventId: event.eventId, taskId: event.taskId, lineageId: event.lineageId, recordedAt: event.timestamp });
        break;
      }
      case "COMMAND_OBSERVED": {
        state.commands = state.commands.filter((command) => !(command.taskId === event.taskId && command.commandKey === event.payload.commandKey));
        state.commands.push({ ...event.payload, taskId: event.taskId });
        break;
      }
      case "GIT_ACTIVITY_OBSERVED": {
        // Only `state.git`: no ensureTask, no outcome, no validation.
        state.git = applyGitActivity(state.git, event.payload, event.eventId);
        break;
      }
      case "AGENT_ACTIVITY":
      case "POLICY_DECISION":
      case "APPROVAL_REQUESTED":
      case "APPROVAL_GRANTED":
      case "APPROVAL_DENIED":
      case "APPROVAL_USED":
      case "EXTERNAL_ACTIVITY": {
        // Only `state.agents`: no ensureTask, no outcome, no validation.
        state.agents = applyAgentEvent(state.agents, event);
        break;
      }
    }
  }
  settleTasks(state);
  return pruneFolded(state);
}

function ranAt(validation: FoldedValidation): string {
  return validation.observedAt ?? validation.recordedAt;
}

/** A blocker's task can be named by blocker id or by task id. */
function taskByReference(tasks: readonly FoldedTask[]): Map<string, FoldedTask> {
  const index = new Map<string, FoldedTask>();
  for (const task of tasks) {
    index.set(task.taskId, task);
    index.set(blockerIdFor(task.taskId), task);
  }
  return index;
}

function ownIdentifiers(task: FoldedTask): Set<string> {
  const tokens = strongTokens(task.task);
  for (const input of task.explicitInputs ?? []) if (input.split("/").length >= 3) tokens.add(input.toLowerCase());
  return tokens;
}

function taskIdentifiers(task: FoldedTask, upTo?: string): Set<string> {
  const tokens = ownIdentifiers(task);
  for (const outcome of task.outcomes) {
    if (upTo && outcome.recordedAt > upTo) continue;
    for (const token of strongTokens(outcome.blockedOn)) tokens.add(token);
    for (const token of strongTokens(outcome.nextIntent)) tokens.add(token);
  }
  return tokens;
}

/**
 * L1 The new task names an identifier the earlier one carries (execution id,
 *    run tag, resource number, digest, a user-named file): it links to the
 *    most recent such task, however long ago.
 * L2 The same thread moved on and the words overlap at all.
 * L3 The task right before it stated a next step or blocker this task
 *    addresses: at least NEXT_INTENT_WORDS distinctive shared words.
 * Being next in time is never a link by itself.
 */
const NEXT_INTENT_WORDS = 3;
function linkTasks(ordered: readonly FoldedTask[]): void {
  const latestWith = new Map<string, FoldedTask>();
  const latestInThread = new Map<string, FoldedTask>();
  ordered.forEach((task, index) => {
    if (!task.continues && index > 0) {
      let linked: FoldedTask | undefined;
      for (const token of ownIdentifiers(task)) {
        const earlier = latestWith.get(token);
        if (earlier && (!linked || earlier.startedAt > linked.startedAt)) linked = earlier;
      }
      if (linked) {
        task.continues = linked.taskId;
        task.continuesBy = "reference";
      } else {
        const words = distinctiveWords(task.task);
        const inThread = task.ownerThread ? latestInThread.get(task.ownerThread) : undefined;
        const previous = ordered[index - 1];
        const stated = previous.outcomes.at(-1);
        if (inThread && overlapCount(words, distinctiveWords(inThread.task)) > 0) {
          task.continues = inThread.taskId;
          task.continuesBy = "same-thread";
        } else if (stated && overlapCount(words, distinctiveWords(`${stated.blockedOn ?? ""} ${stated.nextIntent ?? ""}`)) >= NEXT_INTENT_WORDS) {
          task.continues = previous.taskId;
          task.continuesBy = "next-intent";
        }
      }
    }
    for (const token of taskIdentifiers(task)) latestWith.set(token, task);
    if (task.ownerThread) latestInThread.set(task.ownerThread, task);
  });
}

/**
 * Everything derived from the tasks as a whole. Idempotent, and it runs over
 * restored checkpoints too, so a 0.12 ledger gets the same answers.
 */
function settleTasks(state: FoldedState): void {
  const ordered = [...state.tasks].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  linkTasks(ordered);
  const byReference = taskByReference(ordered);
  const taskById = new Map(ordered.map((task) => [task.taskId, task]));
  const outcomes = ordered.flatMap((task) => task.outcomes.map((outcome) => ({ task, outcome }))).sort((a, b) => a.outcome.recordedAt.localeCompare(b.outcome.recordedAt));
  for (const { task, outcome } of outcomes) {
    const seen = new Set<string>([task.taskId]);
    for (let ancestor = task.continues ? taskById.get(task.continues) : undefined; ancestor && !seen.has(ancestor.taskId); ancestor = ancestor.continues ? taskById.get(ancestor.continues) : undefined) {
      seen.add(ancestor.taskId);
      const own = ancestor.outcomes.at(-1);
      if (!own || own.recordedAt > outcome.recordedAt) continue;
      ancestor.outcomeSupersededBy ??= outcome.eventId;
      ancestor.blockerClosure ??= { state: outcome.status === "PASS" ? "RESOLVED" : "SUPERSEDED", by: outcome.eventId, via: "lineage", byTask: task.taskId };
    }
    for (const reference of outcome.supersedes ?? []) {
      const named = byReference.get(reference);
      if (!named || named.taskId === task.taskId) continue;
      named.outcomeSupersededBy ??= outcome.eventId;
      named.blockerClosure = { state: "SUPERSEDED", by: outcome.eventId, via: "explicit", byTask: task.taskId };
    }
    for (const reference of outcome.resolves ?? []) {
      const named = byReference.get(reference);
      if (!named || named.taskId === task.taskId) continue;
      named.outcomeSupersededBy ??= outcome.eventId;
      named.blockerClosure = { state: "RESOLVED", by: outcome.eventId, via: "explicit", byTask: task.taskId };
    }
  }
  supersedeLogicalChecks(state, taskById);
}

/**
 * V3: per-run names hide repeats of one check. The same command with its
 * per-run identifiers masked is the same check anywhere; the same name with
 * run markers removed only within one continuation chain. Word similarity
 * alone never merges two checks.
 */
function supersedeLogicalChecks(state: FoldedState, taskById: ReadonlyMap<string, FoldedTask>): void {
  const rootOf = (taskId: string | undefined): string | undefined => {
    const seen = new Set<string>();
    let cursor = taskId ? taskById.get(taskId) : undefined;
    while (cursor?.continues && !seen.has(cursor.taskId) && taskById.has(cursor.continues)) {
      seen.add(cursor.taskId);
      cursor = taskById.get(cursor.continues);
    }
    return cursor?.taskId;
  };
  const groups = new Map<string, FoldedValidation[]>();
  const add = (key: string, entry: FoldedValidation) => {
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  };
  for (const entry of state.validations) {
    if (entry.binding === "UNBOUND" || entry.supersededBy) continue;
    const command = logicalCommand(entry.command);
    if (command) add(`command\u0000${entry.kind}\u0000${command}`, entry);
    const root = rootOf(entry.taskId);
    const name = logicalName(entry.name);
    if (root && name) add(`name\u0000${entry.kind}\u0000${root}\u0000${name}`, entry);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const latest = group.reduce((newest, entry) => (ranAt(entry) >= ranAt(newest) ? entry : newest));
    for (const entry of group) if (entry !== latest) entry.supersededBy ??= latest.eventId;
  }
}

/** Blockers a live hold keeps parked: named in `parks`, or sharing an identifier with its text (only work that existed when the user said it). */
function heldBy(decision: FoldedDecision, tasks: readonly FoldedTask[]): FoldedTask[] {
  const blocker = (task: FoldedTask) => ["BLOCKED", "STOPPED"].includes(task.outcomes.at(-1)?.status ?? "");
  if (decision.parks?.length) {
    const byReference = taskByReference(tasks);
    return decision.parks.map((reference) => byReference.get(reference)).filter((task): task is FoldedTask => Boolean(task && blocker(task)));
  }
  if (!isHoldDecision(decision.decision)) return [];
  const tokens = strongTokens(decision.decision);
  if (tokens.size === 0) return [];
  return tasks.filter((task) => blocker(task) && (task.outcomes.at(-1)?.recordedAt ?? "") <= decision.recordedAt && intersects(tokens, taskIdentifiers(task, decision.recordedAt)));
}

/**
 * Keeps the fold bounded without losing anything current. Only settled
 * history goes, oldest first, and it is counted in `retired`: superseded
 * checks and decisions (never one a released hold still needs), and closed
 * tasks nothing current depends on (retireTasks). A live check, an open
 * task, a live blocker or an unsuperseded decision is never dropped here —
 * the fold is bounded because it starts from a bounded checkpoint plus at
 * most one ledger generation of events.
 */
function pruneFolded(state: FoldedState): FoldedState {
  const retired = emptyRetired();
  if (state.validations.length > FOLD_KEEP.validations) {
    retireSupersededValidations(state, Math.max(KEEP_SUPERSEDED_VALIDATIONS, FOLD_KEEP.validations - state.validations.filter((entry) => !entry.supersededBy).length), retired);
  }
  if (state.decisions.length > FOLD_KEEP.decisions) {
    retireSupersededDecisions(state, Math.max(KEEP_SUPERSEDED_DECISIONS, FOLD_KEEP.decisions - state.decisions.filter((entry) => !entry.supersededBy).length), retired);
  }
  if (state.tasks.length > FOLD_KEEP.tasks) retireTasks(state, { keepRecent: CHECKPOINT_RECENT_TASKS, limit: state.tasks.length - FOLD_KEEP.tasks }, retired);
  if (state.commands.length > FOLD_KEEP.commands) state.commands = keepCommands(state, FOLD_KEEP.commands);
  if (retiredTotal(retired) > 0 || retired.blockers.resolved + retired.blockers.superseded > 0) state.retired = addRetired(state.retired, retired);
  return state;
}

/** Superseded entries the projection lists (newest first), and the newest retired checkpoint keeps. */
const KEEP_SUPERSEDED_VALIDATIONS = 5;
const KEEP_SUPERSEDED_DECISIONS = 10;
/** Recent tasks always kept in full (closed-blocker list, dormancy, recent line). */
const CHECKPOINT_RECENT_TASKS = 30;

const byStart = (a: FoldedTask, b: FoldedTask) => a.startedAt.localeCompare(b.startedAt);
const isBlockerOutcome = (task: FoldedTask) => ["BLOCKED", "STOPPED"].includes(task.outcomes.at(-1)?.status ?? "");

/** Keeps every live check and the newest `keep` superseded ones (by when they were recorded). */
function retireSupersededValidations(state: FoldedState, keep: number, retired: RetiredHistory): void {
  const superseded = state.validations.filter((entry) => entry.supersededBy).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  const drop = new Set(superseded.slice(0, Math.max(0, superseded.length - keep)));
  if (drop.size === 0) return;
  retired.validations.superseded += drop.size;
  state.validations = state.validations.filter((entry) => !drop.has(entry));
}

/** Keeps every live decision, every superseded one whose release still matters to a kept blocker, and the newest `keep` others. */
function retireSupersededDecisions(state: FoldedState, keep: number, retired: RetiredHistory): void {
  const superseded = state.decisions.filter((entry) => entry.supersededBy && heldBy(entry, state.tasks).length === 0).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  const drop = new Set(superseded.slice(0, Math.max(0, superseded.length - keep)));
  if (drop.size === 0) return;
  retired.decisions.superseded += drop.size;
  state.decisions = state.decisions.filter((entry) => !drop.has(entry));
}

/** The latest task's commands (its current evidence) and the newest `keep` others. */
function keepCommands(state: FoldedState, keep: number): FoldedCommand[] {
  const latest = [...state.tasks].sort(byStart).at(-1)?.taskId;
  const newest = new Set(state.commands.slice(-keep));
  return state.commands.filter((command) => newest.has(command) || (latest !== undefined && command.taskId === latest));
}

/**
 * Tasks the projection needs whatever their age: every open task (no
 * TASK_CLOSED — with or without an outcome or evidence), the latest task and
 * its whole continuation chain, every live blocker (in force, parked or
 * dormant), and every task a kept check or decision belongs to.
 */
function requiredTasks(state: FoldedState): Set<FoldedTask> {
  const ordered = [...state.tasks].sort(byStart);
  const byId = new Map(ordered.map((task) => [task.taskId, task]));
  const required = new Set<FoldedTask>();
  for (const task of ordered) if (!task.closedAt) required.add(task);
  for (const task of protectedLine(ordered, byId)) required.add(task);
  for (const task of liveBlockerTasks(state)) required.add(task);
  // A hold, live or released, decides its blocker's lifecycle (a released
  // hold brings a lineage-closed blocker back): keep what any hold names.
  for (const decision of state.decisions) if (decision.supersededBy) for (const task of heldBy(decision, ordered)) required.add(task);
  // The closed blockers the projection lists (newest first).
  const closedBlockers = ordered.filter((task) => isBlockerOutcome(task) && task.blockerClosure).sort((a, b) => (b.outcomes.at(-1)?.recordedAt ?? "").localeCompare(a.outcomes.at(-1)?.recordedAt ?? ""));
  for (const task of closedBlockers.slice(0, LIST_CAPS.closedBlockers)) required.add(task);
  const named = new Set<string>();
  for (const validation of state.validations) if (validation.taskId && !validation.supersededBy) named.add(validation.taskId);
  for (const decision of state.decisions) if (decision.taskId) named.add(decision.taskId);
  for (const id of named) {
    const task = byId.get(id);
    if (task) required.add(task);
  }
  // A line carries its LINEAGE decisions over its recent tasks (RECENT_LINE_TASKS):
  // a task in between must stay, or work that resumes the line through it
  // would no longer reach them.
  const deciding = new Set(state.decisions.filter((decision) => !decision.supersededBy && decision.scope === "LINEAGE" && decision.taskId).map((decision) => decision.taskId as string));
  for (const task of ordered) {
    const path: FoldedTask[] = [];
    for (let cursor: FoldedTask | undefined = task; cursor && path.length < RECENT_LINE_TASKS && !path.includes(cursor); cursor = cursor.continues ? byId.get(cursor.continues) : undefined) {
      path.push(cursor);
      if (deciding.has(cursor.taskId)) {
        for (const entry of path) required.add(entry);
        break;
      }
    }
  }
  return required;
}

/** The latest task and its continuation chain (what the projection walks). */
function protectedLine(ordered: readonly FoldedTask[], byId: ReadonlyMap<string, FoldedTask>): FoldedTask[] {
  const line: FoldedTask[] = [];
  const seen = new Set<string>();
  for (let cursor = ordered.at(-1); cursor && !seen.has(cursor.taskId); cursor = cursor.continues ? byId.get(cursor.continues) : undefined) {
    seen.add(cursor.taskId);
    line.push(cursor);
  }
  return line;
}

/**
 * The oldest record time of a live, file-scoped check whose standing can
 * still change: a task closed after it may stale it (laterChanges), so such
 * tasks keep their changed-file lists.
 */
function laterChangesPin(state: FoldedState): string | undefined {
  let pin: string | undefined;
  for (const validation of state.validations) {
    if (validation.supersededBy || validation.binding === "UNBOUND" || validation.scope.mode !== "SCOPED" || validation.settledStale) continue;
    if (!pin || validation.recordedAt < pin) pin = validation.recordedAt;
  }
  return pin;
}

function changesCodeOrConfig(task: FoldedTask): boolean {
  if (!task.closed) return false;
  return [...Object.keys(task.closed.ownedFingerprints ?? {}), ...task.closed.taskOwnedChanges].some(isCodeOrConfig);
}

/**
 * Retires closed tasks nothing current depends on, oldest first: not
 * required (requiredTasks), not among the `keepRecent` newest, and unable to
 * stale a kept check (closed before laterChangesPin, or no code changes).
 * Blockers that stay count the retired later tasks (dormancy is unchanged).
 */
function retireTasks(state: FoldedState, options: { keepRecent: number; limit?: number }, retired: RetiredHistory): void {
  const ordered = [...state.tasks].sort(byStart);
  const required = requiredTasks(state);
  const recent = new Set(ordered.slice(-options.keepRecent));
  const pin = laterChangesPin(state);
  const drop = new Set<FoldedTask>();
  for (const task of ordered) {
    if (options.limit !== undefined && drop.size >= options.limit) break;
    if (required.has(task) || recent.has(task) || !task.closedAt) continue;
    if (pin !== undefined && task.closedAt > pin && changesCodeOrConfig(task)) continue;
    drop.add(task);
  }
  keepLinkNeighbours(ordered, drop);
  if (drop.size === 0) return;
  const blockers = ordered.filter((task) => !drop.has(task) && isBlockerOutcome(task));
  for (const task of drop) {
    for (const blocker of blockers) if (blocker.startedAt < task.startedAt) blocker.laterRetired = (blocker.laterRetired ?? 0) + 1;
    if (isBlockerOutcome(task)) {
      if (task.blockerClosure?.state === "RESOLVED") retired.blockers.resolved += 1;
      else if (task.blockerClosure?.state === "SUPERSEDED") retired.blockers.superseded += 1;
    }
  }
  retired.tasks += drop.size;
  state.tasks = state.tasks.filter((task) => !drop.has(task));
}

/**
 * linkTasks compares a task with the one right before it (and the one before
 * it in its thread). Dropping that neighbour would put another task in its
 * place, and the next fold could link — and so close a blocker — where
 * nothing was linked before. Such a neighbour stays.
 */
function keepLinkNeighbours(ordered: readonly FoldedTask[], drop: Set<FoldedTask>): void {
  while (drop.size > 0) {
    const kept = ordered.filter((task) => !drop.has(task));
    const relinked = kept.map((task) => ({ ...task }));
    linkTasks(relinked);
    const before = drop.size;
    kept.forEach((task, index) => {
      if (task.continues || !relinked[index].continues) return;
      const position = ordered.indexOf(task);
      if (position > 0) drop.delete(ordered[position - 1]);
      const inThread = task.ownerThread ? ordered.slice(0, position).filter((entry) => entry.ownerThread === task.ownerThread).at(-1) : undefined;
      if (inThread) drop.delete(inThread);
    });
    if (drop.size === before) return;
  }
}

/** Tasks whose blocker must survive pruning: still open, or parked by a live hold. */
function liveBlockerTasks(state: FoldedState): Set<FoldedTask> {
  const live = new Set(state.tasks.filter((task) => !task.outcomeSupersededBy && ["BLOCKED", "STOPPED"].includes(task.outcomes.at(-1)?.status ?? "")));
  for (const decision of state.decisions) {
    if (decision.supersededBy) continue;
    for (const task of heldBy(decision, state.tasks)) live.add(task);
  }
  return live;
}

// --- projection (pure, given current fingerprints) -------------------------

export interface ProjectedValidation {
  identity: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  provenance: Provenance;
  verification: Verification;
  lifecycle: Lifecycle;
  taskId?: string;
  recordedAt: string;
  completedAt: string;
  command?: string;
  scope: ValidationScope["mode"];
  /** The linked worktree it ran in (absent = the project's main working tree). */
  worktree?: string;
  /** Why STALE/SUPERSEDED/UNCERTAIN/POINT_IN_TIME (DERIVED). */
  because?: string;
  legacy?: boolean;
  observedExitCode?: number;
}

export interface ProjectedBlocker {
  /** Stable across tasks and rebuilds: pass it to `resolves` / `supersedes` / `parks`. */
  blockerId: string;
  lifecycle: BlockerLifecycle;
  /** The task that introduced it. */
  taskId: string;
  task: string;
  status: "BLOCKED" | "STOPPED";
  reason?: string;
  blockedOn?: string;
  recordedAt: string;
  /** Why it is not IN_FORCE (DERIVED). */
  because?: string;
}

export interface ProjectedDecision {
  decisionId: string;
  decision: string;
  scope: DecisionScope;
  lifecycle: DecisionLifecycle;
  taskId?: string;
  recordedAt: string;
  supersededBy?: string;
  /** Blockers this hold keeps parked; a TASK-scoped hold stays active while it holds one. */
  holds?: string[];
  /** The text is the user's own words; otherwise it is relayed by the agent. */
  verbatim?: boolean;
  /**
   * Why it applies to the task the view is for: said in it, in the work it
   * continues, in work it is linked to by an identifier or next step, about
   * held work it touches, or for the whole project.
   */
  appliesBy?: "task" | "lineage" | "linked-work" | "held-work" | "project";
}

export interface ProjectStateView {
  schemaVersion: typeof PROJECT_STATE_SCHEMA_VERSION;
  generatedAt: string;
  ledger: {
    events: number;
    lastEventId?: string;
    /** Settled history carried only as counts (already included in the totals below). */
    retired?: RetiredHistory;
    /** The archive of replaced generations grew past what is worth mentioning (ledger-archive.ts). Nothing is deleted. */
    archive?: LedgerArchiveWarning;
    /** The last ledger rotation that did not complete (blocked or failed): current state is intact, the live file keeps growing. */
    rotation?: LedgerRotationIssue;
  };
  task: { taskId: string; lineageId: string; task: string; startedAt: string; closedAt?: string; continues?: string } | null;
  /** The most recent outcome that is still in force (any task), AGENT_REPORTED. */
  outcome: { taskId: string; task: string; status: TaskOutcomeStatus; reason?: string; blockedOn?: string; recordedAt: string; provenance: Provenance; isCurrentTask: boolean } | null;
  /** IN_FORCE blockers, the current line of work first (capped; see blockerCounts for the totals). */
  activeBlockers: ProjectedBlocker[];
  blockerCounts: { inForce: number; parked: number; resolved: number; superseded: number; unknown: number };
  parkedBlockers: ProjectedBlocker[];
  unknownBlockers: ProjectedBlocker[];
  /** Most recently closed (RESOLVED/SUPERSEDED). */
  closedBlockers: ProjectedBlocker[];
  activeDecisions: ProjectedDecision[];
  decisions: { active: number; superseded: number; dormant: number; /** Of the dormant: holds on other work, still in force there. */ heldElsewhere?: number; recentlySuperseded: ProjectedDecision[] };
  validations: {
    current: ProjectedValidation[];
    stale: ProjectedValidation[];
    superseded: ProjectedValidation[];
    mismatched: ProjectedValidation[];
    uncertain: ProjectedValidation[];
    pointInTime: ProjectedValidation[];
    counts: { current: number; verified: number; stale: number; superseded: number; mismatched: number; unbound: number; /** Of the unbound: ran in an independent clone, or nobody knows where. */ unattributed?: number; uncertain: number; pointInTime: number; ambiguous: number; /** Left the state for size while still CURRENT: not judged any more, never evidence. */ archived?: number };
  };
  /** Validation-like commands the latest task ran (OBSERVED), newest first. */
  currentEvidence: Array<{ command: string; exitCode?: number; observedAt: string }>;
  nextIntent: { text: string; taskId?: string; provenance: Provenance } | null;
  /**
   * External Git activity (DERIVED from FoldedState.git): what Git shows
   * happened in the repository and its worktrees. Never a task, outcome or
   * validation; absent until the Git Observer recorded something.
   */
  gitActivity?: GitActivityView;
  /**
   * Git work since the previous task began that no DevGuard task accounts
   * for (git-attribution.ts). DERIVED from Git observations + the tasks'
   * observed worktrees; absent when there is none.
   */
  untaskedGitWork?: UntaskedGitWork;
}

export interface CurrentFileState {
  /** Fingerprint per repo-relative path ("-" = missing). Must cover every SCOPED file to judge. */
  fingerprints: Record<string, string>;
  codeStateHash?: string;
  /** The open task and every file it has touched so far (a file outside a check's scope was touched after it). */
  openTask?: { taskId: string; touched: readonly string[] };
  /** Workspace packages, so a package-level check knows its reach. */
  workspace?: WorkspacePackages;
  /** Code state of each linked worktree a live check ran in (undefined = could not be located). */
  worktreeCodeStates?: Record<string, string | undefined>;
  /** The task the decisions are for (default: the one started last). */
  focusTaskId?: string;
  /** Where the project's independent clones are (Git Observer), for checks recorded without their place. */
  clonePaths?: readonly string[];
}

/** Independent clones the Git Observer knows, project-relative. */
function clonePathsOf(folded: FoldedState): { clonePaths?: string[] } {
  const paths = (folded.git?.worktrees ?? []).filter((worktree) => worktree.kind === "CLONE" && worktree.path && worktree.path !== "." && !worktree.path.startsWith("<")).map((worktree) => worktree.path);
  return paths.length ? { clonePaths: paths } : {};
}

/** The clone a check's own command names, for one recorded as the main tree's before places were looked at (0.17.0 and older). */
function cloneNamedBy(validation: FoldedValidation, now: CurrentFileState): string | undefined {
  if (validation.attribution || !validation.command || validationWorktree(validation)) return undefined;
  const command = `${validation.command} `;
  return now.clonePaths?.find((path) => {
    const at = command.indexOf(path);
    return at !== -1 && (at === 0 || /[\s/="':]/.test(command[at - 1])) && /[\s/"':]/.test(command[at + path.length]);
  });
}

/** The linked worktree a check ran in ("" = the project's main working tree). */
export function validationWorktree(validation: { scope: ValidationScope }): string {
  return validation.scope.mode === "WORKTREE" ? validation.scope.worktree ?? "" : "";
}

/**
 * At most `limit` decisions: the task's own line first, with room kept for the
 * project's policies, so neither crowds out the other.
 */
const PROJECT_DECISION_SLOTS = 3;
export function selectDecisions(decisions: readonly ProjectedDecision[], limit: number): ProjectedDecision[] {
  const policies = decisions.filter((decision) => decision.appliesBy === "project");
  const line = decisions.filter((decision) => decision.appliesBy !== "project").slice(0, limit - Math.min(PROJECT_DECISION_SLOTS, policies.length));
  return [...line, ...policies.slice(0, limit - line.length)];
}

const LIST_CAPS = { current: 8, stale: 5, superseded: 5, mismatched: 5, uncertain: 3, pointInTime: 3, blockers: 5, unknownBlockers: 3, closedBlockers: 3, decisions: 8, evidence: 5 } as const;

/** A blocker outside the current line that this many later tasks never touched: nothing says it still applies. */
const DORMANT_AFTER_TASKS = 15;
/** How far back a derived line carries LINEAGE decisions. */
const RECENT_LINE_TASKS = 5;

/** Full lifecycle per check, per view: the capped lists cannot answer for every check. */
const lifecycleIndexes = new WeakMap<ProjectStateView, Map<string, Lifecycle>>();
/** Full lifecycle per blocker, per view (the lists are capped). */
const blockerIndexes = new WeakMap<ProjectStateView, Map<string, BlockerLifecycle>>();

/** Files whose fingerprints `projectFoldedState` needs (non-superseded SCOPED validations + closed tasks' owned files). */
export function filesNeededForProjection(folded: FoldedState): string[] {
  const files = new Set<string>();
  for (const validation of folded.validations) {
    if (validation.supersededBy || validation.binding === "UNBOUND" || validation.scope.mode !== "SCOPED") continue;
    for (const file of Object.keys(validation.scope.files)) files.add(file);
  }
  return [...files].sort();
}

export function needsWorktreeHash(folded: FoldedState): boolean {
  return folded.validations.some((validation) => !validation.supersededBy && validation.binding !== "UNBOUND" && validation.scope.mode === "WORKTREE" && !validation.scope.worktree);
}

/** Linked worktrees whose code state a live check needs. */
export function linkedWorktreesNeeded(folded: FoldedState): string[] {
  const keys = new Set<string>();
  for (const validation of folded.validations) {
    if (validation.supersededBy || validation.binding === "UNBOUND") continue;
    const key = validationWorktree(validation);
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

export function projectFoldedState(folded: FoldedState, now: CurrentFileState, generatedAt = new Date().toISOString()): ProjectStateView {
  const tasks = [...folded.tasks].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  const latest = tasks.at(-1);
  const taskView = latest ? { taskId: latest.taskId, lineageId: latest.lineageId, task: latest.task, startedAt: latest.startedAt, ...(latest.closedAt ? { closedAt: latest.closedAt } : {}), ...(latest.continues ? { continues: latest.continues } : {}) } : null;

  // Outcomes in force: each task's latest outcome, unless superseded.
  const inForce = tasks
    .filter((task) => task.outcomes.length > 0 && !task.outcomeSupersededBy)
    .map((task) => ({ task, outcome: task.outcomes[task.outcomes.length - 1] }))
    .sort((a, b) => b.outcome.recordedAt.localeCompare(a.outcome.recordedAt));
  const top = inForce[0];
  const outcome: ProjectStateView["outcome"] = top
    ? {
        taskId: top.task.taskId,
        task: top.task.task,
        status: top.outcome.status,
        ...(top.outcome.reason ? { reason: top.outcome.reason } : {}),
        ...(top.outcome.blockedOn ? { blockedOn: top.outcome.blockedOn } : {}),
        recordedAt: top.outcome.recordedAt,
        provenance: top.outcome.provenance,
        isCurrentTask: top.task.taskId === latest?.taskId
      }
    : null;
  // Decisions: CURRENT unless superseded; TASK-scoped ones expire once a
  // different, non-continuing task starts. Relevance follows the current
  // task's lineage (PROJECT scope is always relevant).
  const lineageOf = (taskId: string | undefined) => (taskId ? taskById.get(taskId)?.lineageId : undefined);
  const chain = new Set<string>();
  for (let cursor = latest; cursor && !chain.has(cursor.taskId); cursor = cursor.continues ? taskById.get(cursor.continues) : undefined) chain.add(cursor.taskId);
  // A TASK-scoped decision is about one task: only a recorded continuation
  // carries it, not a derived link to work that merely shares an identifier.
  // `focus`: with several tasks open, the one asking — not whichever started last.
  const focus = (now.focusTaskId ? taskById.get(now.focusTaskId) : undefined) ?? latest;
  const taskChain = new Set<string>();
  for (let cursor = focus; cursor && !taskChain.has(cursor.taskId); cursor = cursor.continues && (cursor.continuesBy === "workstream" || cursor.continuesBy === "continue-request" || !cursor.continuesBy) ? taskById.get(cursor.continues) : undefined) taskChain.add(cursor.taskId);

  // Holds: a live one parks what it names, whatever later work on the line
  // reported. Explicit `resolves`/`supersedes` ends a parked blocker; so does
  // releasing the hold (then the blocker is back unless later work closed it).
  const holdsOf = new Map<string, string[]>();
  const parkedBy = new Map<string, FoldedDecision>();
  for (const decision of folded.decisions) {
    if (decision.supersededBy) continue;
    const held = heldBy(decision, tasks).filter((task) => task.blockerClosure?.via !== "explicit");
    if (held.length === 0) continue;
    holdsOf.set(decision.decisionId, held.map((task) => blockerIdFor(task.taskId)));
    for (const task of held) parkedBy.set(task.taskId, decision);
  }
  const releasedHolds = new Map<string, string>();
  for (const decision of folded.decisions) {
    if (!decision.supersededBy) continue;
    for (const task of heldBy(decision, tasks)) releasedHolds.set(task.taskId, decision.taskId ?? "");
  }

  const positions = new Map(tasks.map((task, index) => [task.taskId, index]));
  const blockerViews: ProjectedBlocker[] = tasks.flatMap((task): ProjectedBlocker[] => {
    const entry = task.outcomes.at(-1);
    if (!entry || (entry.status !== "BLOCKED" && entry.status !== "STOPPED")) return [];
    const closure = task.blockerClosure;
    const hold = parkedBy.get(task.taskId);
    let lifecycle: BlockerLifecycle = "IN_FORCE";
    let because: string | undefined;
    if (hold) {
      lifecycle = "PARKED";
      because = `the user held this work (${hold.decisionId})`;
    } else if (closure && !(closure.via === "lineage" && releasedHolds.get(task.taskId) === closure.byTask)) {
      lifecycle = closure.state;
      because = closure.via === "explicit" ? `named by a later outcome (task ${closure.byTask})` : `later work on the same line (task ${closure.byTask})`;
    } else {
      const since = tasks.length - 1 - (positions.get(task.taskId) ?? 0) + (task.laterRetired ?? 0);
      if (!chain.has(task.taskId) && since > DORMANT_AFTER_TASKS) {
        lifecycle = "UNKNOWN";
        because = `no related task in the ${since} tasks since; nothing shows whether it still applies`;
      }
    }
    return [{
      blockerId: blockerIdFor(task.taskId),
      lifecycle,
      taskId: task.taskId,
      task: task.task,
      status: entry.status,
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.blockedOn ? { blockedOn: entry.blockedOn } : {}),
      recordedAt: entry.recordedAt,
      ...(because ? { because } : {})
    }];
  });
  const newestBlocker = (a: ProjectedBlocker, b: ProjectedBlocker) => b.recordedAt.localeCompare(a.recordedAt);
  const blockersIn = (lifecycle: BlockerLifecycle) => blockerViews.filter((blocker) => blocker.lifecycle === lifecycle).sort(newestBlocker);
  const inForceBlockers = blockersIn("IN_FORCE").sort((a, b) => Number(chain.has(b.taskId)) - Number(chain.has(a.taskId)) || newestBlocker(a, b));
  const parkedBlockers = blockersIn("PARKED");
  const unknownBlockers = blockersIn("UNKNOWN");
  const closedBlockers = [...blockersIn("RESOLVED"), ...blockersIn("SUPERSEDED")].sort(newestBlocker);

  const decisionViews = folded.decisions.map((decision): ProjectedDecision => {
    const holds = holdsOf.get(decision.decisionId);
    const expired = decision.scope === "TASK" && decision.taskId !== undefined && !taskChain.has(decision.taskId) && !holds;
    const lifecycle: DecisionLifecycle = decision.supersededBy ? "SUPERSEDED" : expired ? "EXPIRED" : "CURRENT";
    return { decisionId: decision.decisionId, decision: decision.decision, scope: decision.scope, lifecycle, ...(decision.taskId ? { taskId: decision.taskId } : {}), recordedAt: decision.recordedAt, ...(decision.supersededBy ? { supersededBy: decision.supersededBy } : {}), ...(holds ? { holds } : {}), ...(decision.verbatim ? { verbatim: true } : {}) };
  });
  // Long derived chains must not resurrect every old instruction: beyond the
  // recorded lineage, a line's decisions travel only over its recent tasks.
  const recentLine = new Set<string>();
  for (let cursor = focus; cursor && !recentLine.has(cursor.taskId) && recentLine.size < RECENT_LINE_TASKS; cursor = cursor.continues ? taskById.get(cursor.continues) : undefined) recentLine.add(cursor.taskId);
  // Why a decision applies to the current task, or undefined when it is about
  // other work. A hold is no exception: it stays in force for what it holds
  // (parkedBlockers), and is told to the task that picks that work up — not to
  // every later task (before 0.17.1 other work's holds came first and crowded
  // out the task's own decisions and the project's policies).
  const chainBlockers = new Set([...taskChain, ...recentLine].map(blockerIdFor));
  const identifiers = focus ? ownIdentifiers(focus) : new Set<string>();
  const appliesBy = (decision: ProjectedDecision, lineage: string | undefined): ProjectedDecision["appliesBy"] => {
    if (decision.taskId !== undefined && decision.taskId === focus?.taskId) return "task";
    if ((decision.taskId !== undefined && taskChain.has(decision.taskId)) || (lineage !== undefined && lineage === focus?.lineageId)) return "lineage";
    if (decision.taskId !== undefined && recentLine.has(decision.taskId)) return "linked-work";
    if (decision.holds && (decision.holds.some((blocker) => chainBlockers.has(blocker)) || intersects(strongTokens(decision.decision), identifiers))) return "held-work";
    return decision.scope === "PROJECT" ? "project" : undefined;
  };
  const current = decisionViews.filter((decision) => decision.lifecycle === "CURRENT");
  const lineageOfDecision = new Map(folded.decisions.map((entry) => [entry.decisionId, entry.lineageId ?? lineageOf(entry.taskId)]));
  const activeDecisions = current
    .flatMap((decision) => {
      const by = appliesBy(decision, lineageOfDecision.get(decision.decisionId));
      return by ? [{ ...decision, appliesBy: by }] : [];
    })
    .sort((a, b) => Number(a.appliesBy === "project") - Number(b.appliesBy === "project") || Number(Boolean(b.holds)) - Number(Boolean(a.holds)) || b.recordedAt.localeCompare(a.recordedAt));
  const heldElsewhere = current.filter((decision) => decision.holds && !activeDecisions.some((entry) => entry.decisionId === decision.decisionId)).length;
  const supersededDecisions = decisionViews.filter((decision) => decision.lifecycle === "SUPERSEDED").sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));

  // Validations.
  const laterChanges = laterChangesOf(tasks);
  const views: ProjectedValidation[] = [];
  let unbound = 0;
  let unattributed = 0;
  for (const validation of folded.validations) {
    if (validation.binding === "UNBOUND") {
      unbound += 1;
      if (validation.attribution?.tree === "INDEPENDENT" || validation.attribution?.tree === "UNKNOWN") unattributed += 1;
      continue;
    }
    const base: ProjectedValidation = {
      identity: validation.identity,
      status: validation.status,
      provenance: validation.provenance,
      verification: validation.verification,
      lifecycle: "CURRENT",
      ...(validation.taskId ? { taskId: validation.taskId } : {}),
      recordedAt: validation.recordedAt,
      completedAt: validation.completedAt,
      ...(validation.command ? { command: validation.command } : {}),
      scope: validation.scope.mode,
      ...(validation.scope.mode === "WORKTREE" && validation.scope.worktree ? { worktree: validation.scope.worktreePath ?? validation.scope.worktree } : {}),
      ...(validation.legacy ? { legacy: true } : {}),
      ...(validation.observedExitCode !== undefined ? { observedExitCode: validation.observedExitCode } : {})
    };
    if (validation.supersededBy) {
      views.push({ ...base, lifecycle: "SUPERSEDED", because: "a later result for the same check" });
      continue;
    }
    const judged = judgeFreshness(validation, now, validation.taskId ? taskById.get(validation.taskId) : undefined, latest, laterChanges);
    views.push(judged ? { ...base, lifecycle: judged.lifecycle, because: judged.because } : base);
  }
  const newestFirst = (a: ProjectedValidation, b: ProjectedValidation) => b.recordedAt.localeCompare(a.recordedAt);
  const currentValidations = views.filter((view) => view.lifecycle === "CURRENT" && view.verification !== "MISMATCH").sort(newestFirst);
  const mismatched = views.filter((view) => view.lifecycle !== "SUPERSEDED" && view.verification === "MISMATCH").sort(newestFirst);
  const stale = views.filter((view) => view.lifecycle === "STALE" && view.verification !== "MISMATCH").sort(newestFirst);
  const superseded = views.filter((view) => view.lifecycle === "SUPERSEDED").sort(newestFirst);
  const uncertain = views.filter((view) => view.lifecycle === "UNCERTAIN" && view.verification !== "MISMATCH").sort(newestFirst);
  const pointInTime = views.filter((view) => view.lifecycle === "POINT_IN_TIME" && view.verification !== "MISMATCH").sort(newestFirst);

  const currentEvidence = latest
    ? folded.commands
        .filter((command) => command.taskId === latest.taskId)
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
        .slice(0, LIST_CAPS.evidence)
        .map((command) => ({ command: command.command, ...(command.exitCode !== undefined ? { exitCode: command.exitCode } : {}), observedAt: command.observedAt }))
    : [];

  // Next intent: only from the outcome now in force — never from a
  // superseded STOP/FAIL, never invented. A blocker with a stated
  // dependency yields a DERIVED "resolve it" intent; otherwise null.
  let nextIntent: ProjectStateView["nextIntent"] = null;
  if (top?.outcome.nextIntent) {
    nextIntent = { text: top.outcome.nextIntent, taskId: top.task.taskId, provenance: top.outcome.provenance };
  } else if (top && top.outcome.status === "BLOCKED" && top.outcome.blockedOn) {
    nextIntent = { text: `Resolve the blocker first: ${top.outcome.blockedOn}`, taskId: top.task.taskId, provenance: "DERIVED" };
  }

  // Settled history a checkpoint carries only as counts: totals stay what they were.
  const retired = folded.retired;
  const view: ProjectStateView = {
    schemaVersion: PROJECT_STATE_SCHEMA_VERSION,
    generatedAt,
    ledger: { events: folded.events, ...(folded.lastEventId ? { lastEventId: folded.lastEventId } : {}), ...(retired ? { retired } : {}) },
    task: taskView,
    outcome,
    activeBlockers: inForceBlockers.slice(0, LIST_CAPS.blockers),
    blockerCounts: { inForce: inForceBlockers.length, parked: parkedBlockers.length, resolved: blockersIn("RESOLVED").length + (retired?.blockers.resolved ?? 0), superseded: blockersIn("SUPERSEDED").length + (retired?.blockers.superseded ?? 0), unknown: unknownBlockers.length },
    parkedBlockers: parkedBlockers.slice(0, LIST_CAPS.blockers),
    unknownBlockers: unknownBlockers.slice(0, LIST_CAPS.unknownBlockers),
    closedBlockers: closedBlockers.slice(0, LIST_CAPS.closedBlockers).map(({ reason: _reason, ...blocker }) => blocker),
    activeDecisions: selectDecisions(activeDecisions, LIST_CAPS.decisions),
    decisions: {
      active: activeDecisions.length,
      superseded: supersededDecisions.length + (retired?.decisions.superseded ?? 0),
      dormant: current.length - activeDecisions.length,
      ...(heldElsewhere ? { heldElsewhere } : {}),
      recentlySuperseded: supersededDecisions.slice(0, 3)
    },
    validations: {
      current: currentValidations.slice(0, LIST_CAPS.current),
      stale: stale.slice(0, LIST_CAPS.stale),
      superseded: superseded.slice(0, LIST_CAPS.superseded),
      mismatched: mismatched.slice(0, LIST_CAPS.mismatched),
      uncertain: uncertain.slice(0, LIST_CAPS.uncertain),
      pointInTime: pointInTime.slice(0, LIST_CAPS.pointInTime),
      counts: {
        current: currentValidations.length,
        verified: currentValidations.filter((view) => view.provenance === "OBSERVED").length,
        stale: stale.length + (retired?.validations.stale ?? 0),
        superseded: superseded.length + (retired?.validations.superseded ?? 0),
        mismatched: mismatched.length,
        unbound: unbound + (retired?.validations.unbound ?? 0),
        ...(unattributed ? { unattributed } : {}),
        uncertain: uncertain.length + (retired?.validations.uncertain ?? 0),
        pointInTime: pointInTime.length + (retired?.validations.pointInTime ?? 0),
        ambiguous: currentValidations.filter((entry) => entry.verification === "AMBIGUOUS").length,
        ...(retired?.validations.archived ? { archived: retired.validations.archived } : {})
      }
    },
    currentEvidence,
    nextIntent
  };
  const gitActivity = projectGitActivity(folded.git);
  if (gitActivity) view.gitActivity = gitActivity;
  const untasked = untaskedGitWork(folded.git, folded.tasks, untaskedSince(folded.tasks, generatedAt), Date.parse(generatedAt) || Date.now());
  if (untasked) view.untaskedGitWork = untasked;
  lifecycleIndexes.set(view, new Map(views.map((entry) => [`${entry.identity}@${entry.completedAt}`, entry.lifecycle])));
  blockerIndexes.set(view, new Map(blockerViews.map((entry) => [entry.blockerId, entry.lifecycle])));
  return view;
}

const UNTASKED_LOOKBACK_MS = 7 * 86_400_000;

/**
 * From when Git work is checked for "no task accounts for it": the start of
 * the task before the open one (so the gap before this task and the
 * previous task's own window are both covered), else the latest task's
 * start; never more than a week back.
 */
function untaskedSince(tasks: readonly FoldedTask[], generatedAt: string): string {
  const starts = tasks.map((task) => task.startedAt).sort();
  const latest = tasks.reduce<FoldedTask | undefined>((best, task) => (!best || task.startedAt > best.startedAt ? task : best), undefined);
  const anchor = latest && !latest.closedAt ? starts.at(-2) : starts.at(-1);
  const floor = new Date((Date.parse(generatedAt) || Date.now()) - UNTASKED_LOOKBACK_MS).toISOString();
  return anchor && anchor > floor ? anchor : floor;
}

type LaterChange = { taskId: string; closedAt: string; worktree: string; files: readonly string[] };

/** Code/config files each closed task changed, in task order (what can stale a later check). */
function laterChangesOf(sortedTasks: readonly FoldedTask[]): LaterChange[] {
  return sortedTasks
    .flatMap((task) => (task.closedAt && task.closed ? [{ taskId: task.taskId, closedAt: task.closedAt, worktree: task.worktree ?? "", files: [...new Set([...Object.keys(task.closed.ownedFingerprints ?? {}), ...task.closed.taskOwnedChanges])].filter(isCodeOrConfig) }] : []))
    .filter((task) => task.files.length > 0);
}

const listed = (files: readonly string[]) => `${files.slice(0, 3).join(", ")}${files.length > 3 ? ", …" : ""}`;

/**
 * A check's standing given what changed since it ran, undefined when it is
 * CURRENT. A changed file counts by its role for this check: an input stales
 * it, evidence and output never do, and a file whose relation cannot be
 * established leaves it UNCERTAIN — never CURRENT by default.
 */
function judgeFreshness(
  validation: FoldedValidation,
  now: CurrentFileState,
  task: FoldedTask | undefined,
  latest: FoldedTask | undefined,
  laterChanges: readonly LaterChange[]
): { lifecycle: Lifecycle; because: string; settled?: boolean } | undefined {
  // A failure from an attempt the work has since moved past: not a current
  // defect, and not proof of a fix either.
  if (validation.status !== "PASS") {
    const ended = task?.outcomes.at(-1)?.status === "PASS" || task?.outcomeSupersededBy;
    if (ended) return { lifecycle: "STALE", because: "an earlier attempt: the work moved on without rerunning this check" };
  }
  if (validationNature(validation) === "POINT_IN_TIME") return { lifecycle: "POINT_IN_TIME", because: `observed at ${validation.observedAt ?? validation.completedAt}; a live system can change after that` };
  const clone = cloneNamedBy(validation, now);
  if (clone) return { lifecycle: "UNCERTAIN", because: `its command names the independent clone ${clone}, but it was recorded as this tree's check: whose code it ran on is not known`, settled: true };
  const scope = validation.scope;
  if (scope.mode === "WORKTREE") {
    const nowHash = scope.worktree ? now.worktreeCodeStates?.[scope.worktree] : now.codeStateHash;
    if (!scope.codeStateHash || !nowHash) return { lifecycle: "STALE", because: scope.worktree ? `the code state of ${scope.worktreePath ?? "its linked worktree"} is not available now` : "working-tree state not comparable" };
    return scope.codeStateHash === nowHash ? undefined : { lifecycle: "STALE", because: scope.worktree ? `${scope.worktreePath ?? "its linked worktree"} changed since this check` : "the working tree changed since this check (no narrower scope was available)" };
  }
  if (scope.mode !== "SCOPED") return validation.taskId && validation.taskId === latest?.taskId ? undefined : { lifecycle: "STALE", because: "recorded by an earlier task (no git to scope it)" };

  const coverage: CheckCoverage = checkCoverage(validation, now.workspace);
  const inputs: string[] = [];
  const unsure: string[] = [];
  const sort = (file: string) => {
    const role = classifyFile(file, validation, coverage, now.workspace);
    if (role === "INPUT") inputs.push(file);
    else if (role === "UNKNOWN_DEPENDENCY") unsure.push(file);
  };
  for (const [file, fingerprint] of Object.entries(scope.files)) if ((now.fingerprints[file] ?? "?") !== fingerprint) sort(file);
  if (inputs.length > 0) return { lifecycle: "STALE", because: `${inputs.length} supporting file(s) changed: ${listed(inputs)}` };
  // Fixed at a checkpoint: closed tasks changed what it covers (cannot be undone).
  if (validation.settledStale) return { lifecycle: "STALE", because: validation.settledStale, settled: true };

  // The task kept editing after this check: files it owned that the check never saw.
  const fromOpenTask = Boolean(now.openTask && validation.taskId === now.openTask.taskId);
  const afterCheck = fromOpenTask && now.openTask
    ? now.openTask.touched
    : task?.closed && task.closedAt && task.closedAt > validation.recordedAt
      ? Object.keys(task.closed.ownedFingerprints ?? {})
      : [];
  for (const file of afterCheck) if (!(file in scope.files)) sort(file);
  if (inputs.length > 0) return { lifecycle: "STALE", because: `the task changed ${inputs.length} more file(s) after this check: ${listed(inputs)}`, ...(fromOpenTask ? {} : { settled: true }) };

  // Later tasks' changes inside what a package- or project-level check covers.
  const later: string[] = [];
  const laterUnsure: string[] = [];
  if (coverage.level === "PACKAGE" || coverage.level === "PROJECT" || coverage.level === "UNKNOWN") {
    for (const change of laterChanges) {
      // Another working tree's changes are not this check's code.
      if (change.taskId === validation.taskId || change.closedAt <= validation.recordedAt || change.worktree !== validationWorktree(validation)) continue;
      for (const file of change.files) {
        if (file in scope.files) continue;
        const effect = coverageEffect(file, validation, coverage, now.workspace);
        if (effect === "stale") later.push(file);
        else if (effect === "uncertain") laterUnsure.push(file);
      }
      if (later.length > 0) break;
    }
  }
  if (later.length > 0) return { lifecycle: "STALE", because: `a later task changed what this check covers: ${listed(later)}`, settled: true };
  const open = [...unsure, ...laterUnsure];
  // Only closed tasks' changes (history, cannot be undone) make it uncertain:
  // it can never be CURRENT again — settled. Its own files changing may revert.
  return open.length > 0 ? { lifecycle: "UNCERTAIN", because: `changed since this check, relation unknown: ${listed(open)}`, ...(unsure.length === 0 ? { settled: true } : {}) } : undefined;
}

// --- ledger I/O ------------------------------------------------------------

let appendQueue: Promise<unknown> = Promise.resolve();

/**
 * Appends events in order (one process-wide queue). Past the rotation size
 * the ledger rotates (rotateProjectLedger). A rotation that cannot keep
 * current state intact is blocked and recorded, never forced; the append
 * itself has already succeeded either way.
 */
export async function appendProjectEvents(root: string, events: NewEvent[]): Promise<ProjectEvent[]> {
  const stamped = events.map((event) => ({
    schemaVersion: PROJECT_STATE_SCHEMA_VERSION,
    eventId: event.eventId ?? newEventId(),
    timestamp: event.timestamp ?? new Date().toISOString(),
    ...event
  }) as ProjectEvent);
  // Privacy (privacy.ts): every new fact is masked before it reaches the
  // append-only file. A checkpoint is derived from lines already on disk and
  // stays byte-faithful to them (rotation and repair compare refolds).
  const privacy = projectPrivacyOptions(root);
  const persisted = stamped.map((event) => (event.type === "STATE_CHECKPOINT" ? event : ({ ...event, payload: redactDeep(event.payload, privacy) } as ProjectEvent)));
  const run = appendQueue.then(async () => {
    const path = fromRoot(root, devguardPaths.projectEvents);
    await appendTextFile(path, persisted.map((event) => `${JSON.stringify(event)}\n`).join(""));
    await rotateProjectLedger(root).catch(() => undefined);
  });
  appendQueue = run.catch(() => undefined);
  await run;
  return persisted;
}

/** Ledger JSONL → events (torn or foreign lines skipped). */
export function parseLedgerText(text: string): ProjectEvent[] {
  const events: ProjectEvent[] = [];
  for (const line of text.split("\n")) {
    const event = parseLedgerLine(line);
    if (event) events.push(event);
  }
  return events;
}

function parseLedgerLine(line: string): ProjectEvent | undefined {
  if (!line.trim()) return undefined;
  try {
    const event = JSON.parse(line) as ProjectEvent;
    return event && event.schemaVersion === PROJECT_STATE_SCHEMA_VERSION && typeof event.type === "string" ? event : undefined;
  } catch {
    return undefined; // torn line — skip
  }
}

/**
 * Lines of the ledger generations, oldest file first, parsed on demand: a
 * read touches the governing checkpoint and the lines after what it covers,
 * not every line of the rotated generation.
 */
const ENVELOPE_PREFIX = `{"schemaVersion":${PROJECT_STATE_SCHEMA_VERSION},"eventId":"`;
const CHECKPOINT_TYPE_KEY = '"type":"STATE_CHECKPOINT"';

class LedgerLines {
  private readonly lines: string[][];
  private readonly parsed: Array<Array<ProjectEvent | null | undefined>>;

  constructor(texts: readonly string[]) {
    this.lines = texts.map((text) => text.split("\n"));
    this.parsed = this.lines.map((lines) => new Array(lines.length));
  }

  /** `later` with an earlier generation in front, keeping what was already parsed (a seed checkpoint is parsed once). */
  static withEarlier(earlierText: string, later: LedgerLines): LedgerLines {
    const combined = new LedgerLines([earlierText]);
    combined.lines.push(...later.lines);
    combined.parsed.push(...later.parsed);
    return combined;
  }

  get files(): number {
    return this.lines.length;
  }

  length(file: number): number {
    return this.lines[file].length;
  }

  at(file: number, index: number): ProjectEvent | undefined {
    let value = this.parsed[file][index];
    if (value === undefined) {
      value = parseLedgerLine(this.lines[file][index]) ?? null;
      this.parsed[file][index] = value;
    }
    return value ?? undefined;
  }

  /** The event id without parsing the line when it has the envelope shape DevGuard writes (schemaVersion, eventId first). */
  idOf(file: number, index: number): string | undefined {
    const raw = this.lines[file][index];
    if (raw.startsWith(ENVELOPE_PREFIX)) {
      const end = raw.indexOf('"', ENVELOPE_PREFIX.length);
      if (end > ENVELOPE_PREFIX.length) return raw.slice(ENVELOPE_PREFIX.length, end);
    }
    return this.at(file, index)?.eventId;
  }

  /** A checkpoint line necessarily contains its type key; most lines can be skipped unparsed. */
  isCheckpoint(file: number, index: number): boolean {
    return this.lines[file][index].includes(CHECKPOINT_TYPE_KEY) && this.at(file, index)?.type === "STATE_CHECKPOINT";
  }

  /** The last parsable event (file order). */
  last(): { file: number; index: number; event: ProjectEvent } | undefined {
    for (let file = this.files - 1; file >= 0; file -= 1) {
      for (let index = this.length(file) - 1; index >= 0; index -= 1) {
        const event = this.at(file, index);
        if (event) return { file, index, event };
      }
    }
    return undefined;
  }
}

type Position = { file: number; index: number };

/**
 * The events to fold, given the ledger generations oldest first (normally
 * [rotated `.1`, live]): the last checkpoint, then every non-checkpoint event
 * after the line it covers. Without `covers` (a pre-0.13 checkpoint) that is
 * every other event of the checkpoint's own file and of the later files —
 * exactly the old rule. Returns undefined when `needEarlier` is set and the
 * answer depends on an earlier file than the ones given.
 */
function resolveLedger(lines: LedgerLines, needEarlier = false): ProjectEvent[] | undefined {
  let checkpoint: Position | undefined;
  for (let file = lines.files - 1; file >= 0 && !checkpoint; file -= 1) {
    for (let index = lines.length(file) - 1; index >= 0; index -= 1) {
      if (lines.isCheckpoint(file, index)) {
        checkpoint = { file, index };
        break;
      }
    }
  }
  if (!checkpoint) {
    if (needEarlier) return undefined;
    return collect(lines, { file: 0, index: 0 });
  }
  const event = lines.at(checkpoint.file, checkpoint.index) as Extract<ProjectEvent, { type: "STATE_CHECKPOINT" }>;
  let start: Position = { file: checkpoint.file, index: 0 };
  const covered = event.payload.covers?.lastEventId;
  if (covered) {
    let found: Position | undefined;
    for (let file = checkpoint.file; file >= 0 && !found; file -= 1) {
      for (let index = file === checkpoint.file ? checkpoint.index - 1 : lines.length(file) - 1; index >= 0; index -= 1) {
        if (lines.idOf(file, index) === covered) {
          found = { file, index: index + 1 };
          break;
        }
      }
      if (!found && needEarlier && file === 0) return undefined;
    }
    if (found) start = found;
  }
  return [event, ...collect(lines, start).filter((entry) => entry !== event)];
}

function collect(lines: LedgerLines, start: Position): ProjectEvent[] {
  const out: ProjectEvent[] = [];
  for (let file = start.file; file < lines.files; file += 1) {
    for (let index = file === start.file ? start.index : 0; index < lines.length(file); index += 1) {
      const event = lines.at(file, index);
      if (event && event.type !== "STATE_CHECKPOINT") out.push(event);
    }
  }
  return out;
}

/** The fold input for a rotated and a live ledger text (either may be empty). */
export function resolveLedgerTexts(rotatedText: string, liveText: string): ProjectEvent[] {
  return resolveLedger(new LedgerLines([rotatedText, liveText])) ?? [];
}

/**
 * Ledger events to fold: the governing checkpoint, then every event after
 * the line it covers — including events another process appended while the
 * checkpoint was written. The rotated generation is read only when the
 * answer reaches into it.
 */
export async function readProjectEvents(root: string): Promise<ProjectEvent[]> {
  const path = fromRoot(root, devguardPaths.projectEvents);
  const liveText = await readFile(path, "utf8").catch(() => "");
  const live = new LedgerLines([liveText]);
  const liveOnly = resolveLedger(live, true);
  if (liveOnly) return liveOnly;
  return resolveLedger(LedgerLines.withEarlier(await readFile(`${path}${ROTATED_SUFFIX}`, "utf8").catch(() => ""), live)) ?? [];
}

/** One generation's fold input (its last checkpoint first). */
export function fromLastCheckpoint(events: ProjectEvent[]): ProjectEvent[] {
  return resolveLedger(new LedgerLines([events.map((event) => JSON.stringify(event)).join("\n")])) ?? [];
}

/**
 * Everything the ledger still holds about current state — what a rotation
 * (which deletes the old `.1`) or a repair must carry forward. Same as the
 * read path, except that a pre-0.13 checkpoint at the head of the live file
 * (built by the old, lossy compaction from `.1`) is replaced by a refold of
 * `.1` itself: that refold holds everything the old checkpoint held and
 * what its compaction dropped, so deleting `.1` afterwards loses nothing.
 */
export function completeLedgerEvents(rotatedText: string, liveText: string): { events: ProjectEvent[]; source: "LEDGER" | "REFOLDED_ROTATED"; lastEventId?: string; lines: number } {
  const lines = new LedgerLines([rotatedText, liveText]);
  const last = lines.last();
  const count = countLines(rotatedText) + countLines(liveText);
  const live = new LedgerLines([liveText]);
  let governing: ProjectEvent | undefined;
  for (let index = live.length(0) - 1; index >= 0 && !governing; index -= 1) if (live.isCheckpoint(0, index)) governing = live.at(0, index);
  const legacyHead = governing?.type === "STATE_CHECKPOINT" && !governing.payload.covers;
  if (legacyHead && rotatedText.trim()) {
    const rotated = resolveLedger(new LedgerLines([rotatedText])) ?? [];
    const liveEvents = collect(live, { file: 0, index: 0 });
    return { events: [...rotated, ...liveEvents], source: "REFOLDED_ROTATED", ...(last ? { lastEventId: last.event.eventId } : {}), lines: count };
  }
  return { events: resolveLedger(lines) ?? [], source: "LEDGER", ...(last ? { lastEventId: last.event.eventId } : {}), lines: count };
}

function countLines(text: string): number {
  let count = 0;
  for (const line of text.split("\n")) if (line.trim()) count += 1;
  return count;
}

// --- checkpoints: settled history only -------------------------------------------

/** The newest live checks a checkpoint always keeps in full (detail for every surface), beyond what is required anyway. */
const CHECKPOINT_VALIDATION_WINDOW = 150;
const CHECKPOINT_KEEP_COMMANDS = 20;

export interface CheckpointPlan {
  folded: FoldedState;
  mode: CheckpointRetention["mode"];
  /** What this checkpoint retired (counts). */
  retired: RetiredHistory;
}

/**
 * A checkpoint of `folded` whose projection is the same as the fold's own:
 * every open task, blocker lifecycle, decision, check lifecycle, total and
 * the Git cursor. COMPACT retires settled history; if the result would
 * project differently, LOSSLESS retires only superseded entries; if even
 * that differs, the fold is carried as is (FULL). Nothing current is ever
 * traded for size — an oversized checkpoint blocks the rotation instead.
 * `now` (current file fingerprints) lets settled STALE checks retire; without
 * it only deterministic history does.
 */
export function planCheckpoint(folded: FoldedState, now?: CurrentFileState): CheckpointPlan {
  const reference: CurrentFileState = now ?? { fingerprints: {} };
  const before = stateDigest(folded, reference);
  for (const mode of ["COMPACT", "LOSSLESS"] as const) {
    const retired = emptyRetired();
    const candidate = compactState(folded, mode, now, retired);
    if (sameState(before, stateDigest(candidate, reference))) return { folded: candidate, mode, retired };
  }
  return { folded: structuredClone(folded), mode: "FULL", retired: emptyRetired() };
}

/**
 * The checkpoint a rotation writes: planCheckpoint, and — only while it is
 * larger than `targetBytes` — without the oldest passed checks of closed
 * tasks. Those are the one kind of live detail that grows with every working
 * day and that no later task needs to be right: without the check, the same
 * work is simply verified again. Never leaving, whatever the size: open
 * tasks, every user decision, blockers, unresolved failures, mismatches, the
 * latest line of work, the newest checks. Whether it fits or not, the
 * rotation goes on: the checkpoint is still smaller than what it replaces.
 */
export function planRotationCheckpoint(folded: FoldedState, now: CurrentFileState, targetBytes: number = PROJECT_CHECKPOINT_TARGET_BYTES): CheckpointPlan {
  // Judged by what a reader gets back from the checkpoint, not by the plan's
  // own state: folding it again links, settles and prunes once more.
  const before = stateDigest(folded, now);
  const readsBack = (candidate: CheckpointPlan) => sameWork(before, stateDigest(foldEvents([checkpointEvent(candidate, { events: 0 })]), now));
  const compact = planCheckpoint(folded, now);
  if (!readsBack(compact)) {
    const retired = emptyRetired();
    const lossless: CheckpointPlan = { folded: compactState(folded, "LOSSLESS", now, retired), mode: "LOSSLESS", retired };
    return readsBack(lossless) ? lossless : { folded: structuredClone(folded), mode: "FULL", retired: emptyRetired() };
  }
  const reduced = archiveOldChecks(compact, now, targetBytes);
  return reduced && readsBack(reduced) ? reduced : compact;
}

/** `plan` without the oldest passed checks of closed tasks, down to `targetBytes`; undefined when it fits or none can go. */
function archiveOldChecks(plan: CheckpointPlan, now: CurrentFileState, targetBytes: number): CheckpointPlan | undefined {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const over = size(plan.folded) - targetBytes;
  if (over <= 0) return undefined;
  // The counts written for what leaves take a little room themselves.
  let excess = over + 1024;

  const state = structuredClone(plan.folded);
  const ordered = [...state.tasks].sort(byStart);
  const byId = new Map(ordered.map((task) => [task.taskId, task]));
  const guarded = new Set<string>([...ordered.filter((task) => !task.closedAt), ...ordered.slice(-CHECKPOINT_RECENT_TASKS), ...protectedLine(ordered, byId), ...liveBlockerTasks(state)].map((task) => task.taskId));
  const laterChanges = laterChangesOf(ordered);
  const live = state.validations.filter((entry) => !entry.supersededBy);
  const newest = new Set(live.slice(-CHECKPOINT_VALIDATION_WINDOW));
  const retired = emptyRetired();
  const drop = new Set<FoldedValidation>();
  for (const entry of [...live].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))) {
    if (excess <= 0) break;
    if (newest.has(entry) || entry.status !== "PASS" || entry.verification === "MISMATCH" || entry.binding === "UNBOUND" || !entry.taskId || guarded.has(entry.taskId)) continue;
    const lifecycle = judgeFreshness(entry, now, byId.get(entry.taskId), ordered.at(-1), laterChanges)?.lifecycle;
    if (lifecycle === "STALE") retired.validations.stale += 1;
    else if (lifecycle === "POINT_IN_TIME") retired.validations.pointInTime += 1;
    else if (lifecycle === "UNCERTAIN") retired.validations.uncertain = (retired.validations.uncertain ?? 0) + 1;
    else retired.validations.archived = (retired.validations.archived ?? 0) + 1;
    drop.add(entry);
    excess -= size(entry) + 1;
  }
  if (drop.size === 0) return undefined;
  state.validations = state.validations.filter((entry) => !drop.has(entry));
  stripIrrelevantFileLists(state, now);
  retireTasks(state, { keepRecent: CHECKPOINT_RECENT_TASKS }, retired);
  state.retired = addRetired(state.retired, retired);
  // What is left is needed whatever its size: giving up valid checks would not bring it down.
  if (size(state) > targetBytes) return undefined;
  return { folded: state, mode: "ARCHIVED", retired: addRetired(plan.retired, retired) };
}

/** Everything but which passed checks are listed: task, outcome, blockers, decisions, open work, next step, Git cursor. */
function sameWork(before: StateDigest, after: StateDigest): boolean {
  const work = (digest: StateDigest) => {
    const { validations: _validations, ...rest } = JSON.parse(digest.view) as ProjectStateView;
    return JSON.stringify(rest);
  };
  if (work(before) !== work(after) || before.open !== after.open || before.git !== after.git) return false;
  for (const [id, lifecycle] of before.blockers) {
    const kept = after.blockers.get(id);
    if (kept === undefined ? !(lifecycle === "RESOLVED" || lifecycle === "SUPERSEDED") : kept !== lifecycle) return false;
  }
  return true;
}

/** What a checkpoint carries (planCheckpoint's state). */
export function compactForCheckpoint(folded: FoldedState, now?: CurrentFileState): FoldedState {
  return planCheckpoint(folded, now).folded;
}

function compactState(folded: FoldedState, mode: "COMPACT" | "LOSSLESS", now: CurrentFileState | undefined, retired: RetiredHistory): FoldedState {
  const state = structuredClone(folded);
  retireSupersededValidations(state, KEEP_SUPERSEDED_VALIDATIONS, retired);
  retireSupersededDecisions(state, KEEP_SUPERSEDED_DECISIONS, retired);
  if (mode === "COMPACT") {
    retireSettledValidations(state, now, retired);
    if (now) stripIrrelevantFileLists(state, now);
    retireTasks(state, { keepRecent: CHECKPOINT_RECENT_TASKS }, retired);
    if (!now) stripSettledFileLists(state);
    // Only a blocker's earlier outcomes can matter (a hold matches their words).
    state.tasks = state.tasks.map((task) => (isBlockerOutcome(task) ? task : { ...task, outcomes: task.outcomes.slice(-1) }));
    // Why an outcome that later work replaced was reported is shown nowhere —
    // unless a hold, live or released, keeps or can bring back its blocker.
    const shown = new Set([...liveBlockerTasks(state), ...state.decisions.flatMap((decision) => heldBy(decision, state.tasks))]);
    const recent = new Set([...state.tasks].sort(byStart).slice(-CHECKPOINT_RECENT_TASKS));
    state.tasks = state.tasks.map((task) => (recent.has(task) || shown.has(task) || !task.closedAt || !task.outcomeSupersededBy ? task : { ...task, outcomes: task.outcomes.map(({ reason: _reason, ...outcome }) => outcome) }));
  }
  state.commands = keepCommands(state, CHECKPOINT_KEEP_COMMANDS);
  if (state.git) state.git = compactGitForCheckpoint(state.git);
  if (state.agents) state.agents = compactAgentsForCheckpoint(state.agents);
  if (retiredTotal(retired) > 0 || retired.blockers.resolved + retired.blockers.superseded > 0) state.retired = addRetired(state.retired, retired);
  return state;
}

/**
 * Retires live checks whose answer can no longer change, outside the newest
 * window: STALE (a finished attempt's failure, a settled or measured file
 * change), POINT_IN_TIME, UNBOUND. Never retired: a check of an open task, of
 * the latest task or its line, of a live blocker; an unresolved failure; a
 * MISMATCH; the newest checks each list shows. Closed tasks' changes that
 * settle a kept check are fixed on it (settledStale).
 */
function retireSettledValidations(state: FoldedState, now: CurrentFileState | undefined, retired: RetiredHistory): void {
  const ordered = [...state.tasks].sort(byStart);
  const byId = new Map(ordered.map((task) => [task.taskId, task]));
  const latest = ordered.at(-1);
  const protectedTasks = new Set<string>([...ordered.filter((task) => !task.closedAt), ...protectedLine(ordered, byId), ...liveBlockerTasks(state)].map((task) => task.taskId));
  const laterChanges = laterChangesOf(ordered);
  const reference: CurrentFileState = now ?? { fingerprints: {} };
  const live = state.validations.filter((entry) => !entry.supersededBy);
  const lastSeenState = latestCodeStates(state.validations);
  const window = new Set(live.slice(-CHECKPOINT_VALIDATION_WINDOW));
  // The newest of each list stay whatever else is retired.
  const shown = new Set<FoldedValidation>();
  const lists = new Map<Lifecycle, FoldedValidation[]>();
  for (const entry of live) {
    if (entry.binding === "UNBOUND" || entry.verification === "MISMATCH") continue;
    const lifecycle = judgeFreshness(entry, reference, entry.taskId ? byId.get(entry.taskId) : undefined, latest, laterChanges)?.lifecycle ?? "CURRENT";
    const list = lists.get(lifecycle) ?? [];
    list.push(entry);
    lists.set(lifecycle, list);
  }
  const caps: Partial<Record<Lifecycle, number>> = { STALE: LIST_CAPS.stale, POINT_IN_TIME: LIST_CAPS.pointInTime, UNCERTAIN: LIST_CAPS.uncertain };
  for (const [lifecycle, list] of lists) {
    const cap = caps[lifecycle] ?? list.length;
    for (const entry of [...list].sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)).slice(0, cap)) shown.add(entry);
  }
  const drop = new Set<FoldedValidation>();
  for (const entry of live) {
    const task = entry.taskId ? byId.get(entry.taskId) : undefined;
    const guarded = entry.taskId !== undefined && protectedTasks.has(entry.taskId);
    if (now && !guarded && entry.binding !== "UNBOUND" && entry.scope.mode === "SCOPED" && !entry.settledStale) {
      const judged = judgeFreshness(entry, now, task, latest, laterChanges);
      if (judged?.settled && judged.lifecycle === "STALE") entry.settledStale = judged.because;
    }
    if (window.has(entry) || shown.has(entry) || guarded || entry.verification === "MISMATCH") continue;
    if (entry.binding === "UNBOUND") {
      drop.add(entry);
      retired.validations.unbound += 1;
      continue;
    }
    const lifecycle = retirableLifecycle(entry, now, task, latest, laterChanges, lastSeenState);
    if (!lifecycle) continue;
    drop.add(entry);
    if (lifecycle === "STALE") retired.validations.stale += 1;
    else if (lifecycle === "UNCERTAIN") retired.validations.uncertain = (retired.validations.uncertain ?? 0) + 1;
    else retired.validations.pointInTime += 1;
  }
  if (drop.size > 0) state.validations = state.validations.filter((entry) => !drop.has(entry));
}

/**
 * STALE / POINT_IN_TIME / UNCERTAIN for good, or undefined while the check
 * could still be (or become) current. UNCERTAIN only when settled: closed
 * tasks' changes (history) are what it cannot rule out, never its own files.
 */
function retirableLifecycle(validation: FoldedValidation, now: CurrentFileState | undefined, task: FoldedTask | undefined, latest: FoldedTask | undefined, laterChanges: readonly LaterChange[], lastSeenState: ReadonlyMap<string, string>): "STALE" | "POINT_IN_TIME" | "UNCERTAIN" | undefined {
  const ended = task?.outcomes.at(-1)?.status === "PASS" || Boolean(task?.outcomeSupersededBy);
  if (validation.status !== "PASS") return ended ? "STALE" : undefined; // an unresolved failure always stays
  if (validationNature(validation) === "POINT_IN_TIME") return "POINT_IN_TIME";
  if (validation.settledStale) return "STALE";
  if (validation.scope.mode === "SESSION") return validation.taskId && validation.taskId === latest?.taskId ? undefined : "STALE";
  if (!now) return undefined;
  if (validation.scope.mode === "WORKTREE") {
    // A rotation does not hash every worktree. A later check that saw the same
    // tree in another state proves this one's state is gone just as well.
    const nowHash = (validation.scope.worktree ? now.worktreeCodeStates?.[validation.scope.worktree] : now.codeStateHash) ?? lastSeenState.get(validation.scope.worktree ?? "");
    return validation.scope.codeStateHash && nowHash && validation.scope.codeStateHash !== nowHash ? "STALE" : undefined;
  }
  const judged = judgeFreshness(validation, now, task, latest, laterChanges);
  if (judged?.lifecycle === "STALE") return "STALE";
  return judged?.lifecycle === "UNCERTAIN" && judged.settled ? "UNCERTAIN" : undefined;
}

/** The code state each working tree was last seen in by a check ("" = the main tree). */
function latestCodeStates(validations: readonly FoldedValidation[]): Map<string, string> {
  const latest = new Map<string, { at: string; hash: string }>();
  for (const entry of validations) {
    if (entry.scope.mode !== "WORKTREE" || !entry.scope.codeStateHash || entry.binding === "UNBOUND") continue;
    const key = entry.scope.worktree ?? "";
    const seen = latest.get(key);
    if (!seen || seen.at <= entry.recordedAt) latest.set(key, { at: entry.recordedAt, hash: entry.scope.codeStateHash });
  }
  return new Map([...latest].map(([key, value]) => [key, value.hash]));
}

/**
 * Closed tasks' changed-file lists, reduced to the files that say something
 * about a check still kept (judgeFreshness reads them for nothing else). What
 * a closed task changed is history: a file without effect on any kept check
 * now has none later, and a later check only looks at later tasks. The
 * `CHECKPOINT_RECENT_TASKS` newest keep their whole list; counts always stay.
 */
function stripIrrelevantFileLists(state: FoldedState, now: CurrentFileState): void {
  const ordered = [...state.tasks].sort(byStart);
  const byId = new Map(ordered.map((task) => [task.taskId, task]));
  const recent = new Set(ordered.slice(-CHECKPOINT_RECENT_TASKS));
  const laterChanges = laterChangesOf(ordered);
  const relevant = new Map<string, Set<string>>();
  const keep = (taskId: string, file: string) => {
    const files = relevant.get(taskId) ?? new Set<string>();
    files.add(file);
    relevant.set(taskId, files);
  };
  for (const validation of state.validations) {
    if (validation.supersededBy || validation.binding === "UNBOUND" || validation.scope.mode !== "SCOPED" || validation.settledStale) continue;
    const { files } = validation.scope;
    const coverage = checkCoverage(validation, now.workspace);
    const own = validation.taskId ? byId.get(validation.taskId) : undefined;
    let decided = false;
    if (own?.closed && own.closedAt && own.closedAt > validation.recordedAt) {
      for (const file of Object.keys(own.closed.ownedFingerprints ?? {})) {
        if (file in files) continue;
        const role = classifyFile(file, validation, coverage, now.workspace);
        if (role === "INPUT" || role === "UNKNOWN_DEPENDENCY") keep(own.taskId, file);
        if (role === "INPUT") decided = true;
      }
    }
    // Same order and the same stop as judgeFreshness: past the change that
    // already makes it STALE, nothing is read.
    if (decided) continue;
    if (coverage.level !== "PACKAGE" && coverage.level !== "PROJECT" && coverage.level !== "UNKNOWN") continue;
    for (const change of laterChanges) {
      if (change.taskId === validation.taskId || change.closedAt <= validation.recordedAt || change.worktree !== validationWorktree(validation)) continue;
      for (const file of change.files) {
        if (file in files) continue;
        const effect = coverageEffect(file, validation, coverage, now.workspace);
        if (effect === "stale" || effect === "uncertain") keep(change.taskId, file);
        if (effect === "stale") decided = true;
      }
      if (decided) break;
    }
  }
  state.tasks = state.tasks.map((task) => {
    if (recent.has(task) || !task.closed) return task;
    const wanted = relevant.get(task.taskId);
    const { ownedFingerprints, ...closed } = task.closed;
    const kept = Object.entries(ownedFingerprints ?? {}).filter(([file]) => wanted?.has(file));
    return { ...task, closed: { ...closed, taskOwnedChanges: closed.taskOwnedChanges.filter((file) => wanted?.has(file)), ...(kept.length ? { ownedFingerprints: Object.fromEntries(kept) } : {}) } };
  });
}

/** Closed, older tasks' changed-file lists once no kept check can be staled by them (counts stay). */
function stripSettledFileLists(state: FoldedState): void {
  const pin = laterChangesPin(state);
  const recent = new Set([...state.tasks].sort(byStart).slice(-CHECKPOINT_RECENT_TASKS));
  state.tasks = state.tasks.map((task) => {
    if (recent.has(task) || !task.closed || !task.closedAt || (pin !== undefined && task.closedAt > pin)) return task;
    if (task.closed.taskOwnedChanges.length === 0 && !task.closed.ownedFingerprints) return task;
    const { ownedFingerprints: _owned, ...closed } = task.closed;
    return { ...task, closed: { ...closed, taskOwnedChanges: [] } };
  });
}

interface StateDigest {
  view: string;
  open: string;
  git: string;
  validations: Map<string, Lifecycle>;
  blockers: Map<string, BlockerLifecycle>;
}

/** What must not change across a checkpoint: the whole projection, every check and blocker lifecycle, open tasks and the Git cursor. */
function stateDigest(folded: FoldedState, now: CurrentFileState): StateDigest {
  const view = projectFoldedState(folded, now, "1970-01-01T00:00:00.000Z");
  const { generatedAt: _generatedAt, ledger: _ledger, ...rest } = view;
  const git = folded.git ? { worktrees: folded.git.worktrees, seenCommits: folded.git.seenCommits, counts: folded.git.counts, lastObservedAt: folded.git.lastObservedAt } : null;
  return {
    view: JSON.stringify(rest),
    open: JSON.stringify(folded.tasks.filter((task) => !task.closedAt).map((task) => `${task.taskId}\u0000${task.outcomes.at(-1)?.status ?? ""}\u0000${task.outcomeSupersededBy ?? ""}`).sort()),
    git: JSON.stringify(git),
    validations: lifecycleIndexes.get(view) ?? new Map(),
    blockers: blockerIndexes.get(view) ?? new Map()
  };
}

function sameState(before: StateDigest, after: StateDigest): boolean {
  if (before.view !== after.view || before.open !== after.open || before.git !== after.git) return false;
  // A check or blocker may be missing only when it was settled history.
  for (const [key, lifecycle] of before.validations) {
    const kept = after.validations.get(key);
    if (kept === undefined ? !(lifecycle === "STALE" || lifecycle === "POINT_IN_TIME" || lifecycle === "SUPERSEDED" || lifecycle === "UNCERTAIN") : kept !== lifecycle) return false;
  }
  for (const key of after.validations.keys()) if (!before.validations.has(key)) return false;
  for (const [id, lifecycle] of before.blockers) {
    const kept = after.blockers.get(id);
    if (kept === undefined ? !(lifecycle === "RESOLVED" || lifecycle === "SUPERSEDED") : kept !== lifecycle) return false;
  }
  for (const id of after.blockers.keys()) if (!before.blockers.has(id)) return false;
  return true;
}

/** Fingerprints and workspace for judging the fold's checks now (what computeProjectState uses, minus the open task). */
export async function currentFileStateFor(root: string, folded: FoldedState): Promise<CurrentFileState> {
  const fingerprints = await fingerprintFiles(root, filesNeededForProjection(folded));
  const workspace = await readWorkspacePackages(root).catch(() => undefined);
  return { fingerprints, ...clonePathsOf(folded), ...(workspace ? { workspace } : {}) };
}

/** A checkpoint event for `plan`, covering the ledger through `lastEventId`. */
export function checkpointEvent(plan: CheckpointPlan, covers: { lastEventId?: string; events: number }, timestamp = new Date().toISOString()): ProjectEvent {
  return {
    schemaVersion: PROJECT_STATE_SCHEMA_VERSION,
    eventId: newEventId(),
    timestamp,
    type: "STATE_CHECKPOINT",
    provenance: "DERIVED",
    payload: { folded: plan.folded, ...(covers.lastEventId ? { covers: { lastEventId: covers.lastEventId, events: covers.events } } : {}), retention: { mode: plan.mode, retired: plan.retired } }
  };
}

// --- rotation ------------------------------------------------------------------

export interface LedgerRotationIssue {
  status: "BLOCKED" | "FAILED";
  /** archive-failed | disk-space | append-failed | rename-failed (0.13–0.17.0 also: checkpoint-too-large) */
  reason: string;
  at: string;
  liveBytes: number;
  checkpointBytes?: number;
  code?: string;
}

export interface LedgerGenerationSpan {
  from?: string;
  to?: string;
  lines: number;
  bytes: number;
}

/** `.devguard/events/task-events.jsonl.rotation.json`: the last rotation attempt — what was deleted, when, and why one did not happen. */
export interface LedgerRotationRecord {
  status: "OK" | "BLOCKED" | "FAILED";
  at: string;
  liveBytes: number;
  reason?: string;
  code?: string;
  checkpointBytes?: number;
  mode?: CheckpointRetention["mode"];
  source?: "LEDGER" | "REFOLDED_ROTATED";
  /** Settled history this checkpoint retired (counts only). */
  retired?: RetiredHistory;
  /** The generation this rotation replaced: its state is in the checkpoint, its raw events in `archive` (before 0.17.1: deleted). */
  deleted?: LedgerGenerationSpan;
  /** The verified, compressed copy of that generation (ledger-archive.ts). */
  archive?: ArchivedGeneration;
  /** The checkpoint is larger than PROJECT_CHECKPOINT_TARGET_BYTES: what is left is all still needed. */
  oversized?: boolean;
  /** The generation kept as `.1` until the next rotation. */
  kept?: LedgerGenerationSpan;
  /** The covering checkpoint this attempt appended (a failed rename retries only for it). */
  checkpointId?: string;
  /** The copy of the checkpoint at the head of the new live file (see rotateLocked); FAILED leaves reads correct, only pre-0.13 builds lose their safe view. */
  seed?: "WRITTEN" | "FAILED";
}

export interface LedgerRotationOps {
  /** Keeps the generation about to be replaced (throws when it cannot be written and verified). */
  archive(path: string, content: Buffer, lastEventAt?: string): Promise<ArchivedGeneration>;
  appendFile(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Free bytes for the ledger's directory (undefined: unknown, no check). */
  freeBytes(dir: string): Promise<number | undefined>;
}

const defaultRotationOps: LedgerRotationOps = {
  archive: archiveGeneration,
  appendFile: appendTextFile,
  rename: (from, to) => rename(from, to),
  freeBytes: async (dir) => {
    try {
      const info = await statfs(dir);
      return info.bavail * info.bsize;
    } catch {
      return undefined;
    }
  }
};

export type LedgerRotationResult =
  | { status: "NOT_NEEDED" | "BUSY" | "DEFERRED" }
  | { status: "OK" | "BLOCKED" | "FAILED"; record: LedgerRotationRecord };

/** A blocked/failed rotation is retried only after the live file grew this much, or (failed) this long after. */
const ROTATION_RETRY_GROWTH = 256 * 1024;
const ROTATION_RETRY_AFTER_MS = 60_000;
/** Free space a rotation leaves untouched besides the checkpoint itself. */
const ROTATION_DISK_RESERVE = 8 * 1024 * 1024;

export const LEDGER_ROTATION_STATUS_SUFFIX = ".rotation.json";

export async function readLedgerRotationRecord(root: string): Promise<LedgerRotationRecord | undefined> {
  try {
    const parsed = JSON.parse(await readFile(`${fromRoot(root, devguardPaths.projectEvents)}${LEDGER_ROTATION_STATUS_SUFFIX}`, "utf8")) as LedgerRotationRecord;
    return parsed && typeof parsed.status === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** In-process memory of the last failure, for when even the status file could not be written (a full disk). */
const lastRotationFailure = new Map<string, LedgerRotationRecord>();

/**
 * Bytes of the live file that precede the events the rotation budget counts:
 * everything up to and including its last checkpoint line. Checkpoints are
 * carried state, not new history — a seed at the head (after a rotation) or
 * a repair checkpoint never shortens the next generation. Remembered per
 * file (inode) so an append past the raw size reads the file once, not
 * every time; a later checkpoint only makes the remembered base too small,
 * and rotateLocked re-checks from the text under the lock.
 */
const checkpointBase = new Map<string, { ino: number; base: number }>();

export function ledgerCheckpointBase(text: string): number {
  const lines = text.split("\n");
  let offset = Buffer.byteLength(text);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    offset -= Buffer.byteLength(line) + (index < lines.length - 1 ? 1 : 0);
    if (line.includes(CHECKPOINT_TYPE_KEY) && parseLedgerLine(line)?.type === "STATE_CHECKPOINT") return offset + Buffer.byteLength(line) + (index < lines.length - 1 ? 1 : 0);
  }
  return 0;
}

/** Event bytes the rotation budget counts: what follows the last checkpoint. */
function budgetBytes(size: number, base: number): number {
  return Math.max(0, size - base);
}

/**
 * Rotates the project ledger once the events after the live file's last
 * checkpoint pass rotateBytes:
 *  1. under the rotation lock, fold everything the ledger holds
 *     (completeLedgerEvents) and plan a checkpoint (planCheckpoint);
 *  2. refuse when it cannot be written safely (not enough disk) — recorded
 *     as BLOCKED, the live file keeps growing, state is intact. Size alone
 *     never refuses: see planRotationCheckpoint; keep the previous `.1` in
 *     the archive, verified (ledger-archive.ts) — if that fails, stop here;
 *  3. append the checkpoint to the LIVE file, covering its last line;
 *  4. rename live → `.1` (replacing the previous `.1`, whose state the
 *     checkpoint now carries and whose events the archive holds);
 *  5. seed the new live file with a copy of that checkpoint (covering the
 *     checkpoint in `.1`). Readers of this build get the same events either
 *     way; a pre-0.13 build — a long-running MCP server started before the
 *     upgrade — reads only the live file's last checkpoint plus the live
 *     events, so the seed is what keeps its view, and above all its own
 *     (old-style) rotation, from folding a generation without any
 *     checkpoint, i.e. from empty.
 * A failure at 3 leaves nothing renamed; at 4, the checkpoint waits in the
 * live file and the next attempt only renames; at 5, reads stay correct
 * (the checkpoint in `.1` governs). Events another process appends at any
 * point land after the covered line and are read after the checkpoint.
 * Never throws.
 */
export async function rotateProjectLedger(root: string, options: { ops?: Partial<LedgerRotationOps>; now?: CurrentFileState; force?: boolean } = {}): Promise<LedgerRotationResult> {
  const ops: LedgerRotationOps = { ...defaultRotationOps, ...options.ops };
  const path = fromRoot(root, devguardPaths.projectEvents);
  const statusPath = `${path}${LEDGER_ROTATION_STATUS_SUFFIX}`;
  try {
    const info = await stat(path).catch(() => undefined);
    if (!info || info.size <= PROJECT_EVENTS_RETENTION.rotateBytes) return { status: "NOT_NEEDED" };
    const previous = lastRotationFailure.get(path) ?? (await readLedgerRotationRecord(root));
    const renamePending = previous?.status === "FAILED" && previous.reason === "rename-failed";
    if (!renamePending) {
      let known = checkpointBase.get(path);
      if (!known || known.ino !== info.ino) {
        known = { ino: info.ino, base: ledgerCheckpointBase(await readFile(path, "utf8")) };
        checkpointBase.set(path, known);
      }
      if (budgetBytes(info.size, known.base) <= PROJECT_EVENTS_RETENTION.rotateBytes) return { status: "NOT_NEEDED" };
    }
    // 0.13–0.17.0 stopped for good at 4 MiB; that is no reason to wait any more.
    const obsoleteBlock = previous?.reason === "checkpoint-too-large";
    if (previous && previous.status !== "OK" && !options.force && !obsoleteBlock) {
      const grown = info.size - previous.liveBytes;
      const recent = Date.now() - Date.parse(previous.at) < ROTATION_RETRY_AFTER_MS;
      if (grown < ROTATION_RETRY_GROWTH && (previous.status === "BLOCKED" || recent)) return { status: "DEFERRED" };
    }
    if (!(await acquireRotateLock(`${path}.rotate.lock`))) return { status: "BUSY" };
    try {
      return await rotateLocked(root, path, statusPath, ops, options.now, renamePending ? previous?.checkpointId : undefined);
    } finally {
      await unlink(`${path}.rotate.lock`).catch(() => undefined);
    }
  } catch (error) {
    const record: LedgerRotationRecord = { status: "FAILED", at: new Date().toISOString(), liveBytes: 0, reason: "unexpected", ...(errorCode(error) ? { code: errorCode(error) } : {}) };
    lastRotationFailure.set(path, record);
    return { status: "FAILED", record };
  }
}

async function rotateLocked(root: string, path: string, statusPath: string, ops: LedgerRotationOps, now: CurrentFileState | undefined, pendingCheckpointId: string | undefined): Promise<LedgerRotationResult> {
  const current = await stat(path).catch(() => undefined);
  if (!current || current.size <= PROJECT_EVENTS_RETENTION.rotateBytes) return { status: "NOT_NEEDED" };
  const [rotatedRaw, liveText] = await Promise.all([readFile(`${path}${ROTATED_SUFFIX}`).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return Buffer.alloc(0); throw error; }), readFile(path, "utf8")]);
  const rotatedText = rotatedRaw.toString("utf8");
  const liveBase = ledgerCheckpointBase(liveText);
  checkpointBase.set(path, { ino: current.ino, base: liveBase });
  const at = new Date().toISOString();
  const deleted = generationSpan(rotatedText);
  const kept = generationSpan(liveText);
  const finish = async (record: LedgerRotationRecord): Promise<LedgerRotationResult> => {
    if (record.status === "OK") lastRotationFailure.delete(path);
    else lastRotationFailure.set(path, record);
    await writeTextFile(statusPath, `${JSON.stringify(record, null, 1)}\n`).catch(() => undefined);
    return { status: record.status, record };
  };

  // Only the rename is left when the last attempt appended this very
  // checkpoint and then failed to rename. Any other checkpoint in the live
  // file (a seed, a repair) is carried state: the budget already excludes
  // it, and the events after it decide.
  const liveLines = new LedgerLines([liveText]);
  let waiting: Extract<ProjectEvent, { type: "STATE_CHECKPOINT" }> | undefined;
  for (let index = liveLines.length(0) - 1; index >= 0 && !waiting; index -= 1) {
    if (liveLines.isCheckpoint(0, index)) waiting = liveLines.at(0, index) as Extract<ProjectEvent, { type: "STATE_CHECKPOINT" }>;
  }
  const renameOnly = Boolean(pendingCheckpointId && waiting?.eventId === pendingCheckpointId && waiting.payload.covers);
  // That checkpoint is gone (another process rotated meanwhile): nothing is pending any more.
  if (pendingCheckpointId && !renameOnly) lastRotationFailure.delete(path);
  if (!renameOnly && budgetBytes(Buffer.byteLength(liveText), liveBase) <= PROJECT_EVENTS_RETENTION.rotateBytes) return { status: "NOT_NEEDED" };
  let base: Omit<LedgerRotationRecord, "status" | "at">;
  let covering: Extract<ProjectEvent, { type: "STATE_CHECKPOINT" }>;
  if (renameOnly && waiting) {
    covering = waiting;
    base = { liveBytes: current.size, mode: waiting.payload.retention?.mode, source: "LEDGER", deleted, kept, checkpointId: waiting.eventId };
  } else {
    const complete = completeLedgerEvents(rotatedText, liveText);
    const folded = foldEvents(complete.events);
    const plan = planRotationCheckpoint(folded, now ?? (await currentFileStateFor(root, folded)));
    covering = checkpointEvent(plan, { lastEventId: complete.lastEventId, events: complete.lines }) as Extract<ProjectEvent, { type: "STATE_CHECKPOINT" }>;
    const line = `${JSON.stringify(covering)}\n`;
    const bytes = Buffer.byteLength(line);
    base = { liveBytes: current.size, checkpointBytes: bytes, mode: plan.mode, source: complete.source, retired: plan.retired, deleted, kept, checkpointId: covering.eventId, ...(bytes > PROJECT_CHECKPOINT_TARGET_BYTES ? { oversized: true } : {}) };
    // Room for the checkpoint, its seed copy, the archived generation and a reserve.
    const free = await ops.freeBytes(dirname(path)).catch(() => undefined);
    if (free !== undefined && free < bytes * 2 + rotatedRaw.length + ROTATION_DISK_RESERVE) return finish({ ...base, status: "BLOCKED", at, reason: "disk-space" });
  }
  // Nothing has changed on disk so far. The generation about to be replaced is kept first.
  if (rotatedRaw.length > 0) {
    try {
      base = { ...base, archive: await ops.archive(path, rotatedRaw, deleted.to) };
    } catch (error) {
      return finish({ ...base, status: "FAILED", at, reason: "archive-failed", ...(errorCode(error) ? { code: errorCode(error) } : {}) });
    }
  }
  // Planning a large ledger can outlast the lock's stale time: if another
  // process rotated meanwhile, this plan is about a file that is `.1` now.
  if ((await stat(path).catch(() => undefined))?.ino !== current.ino) return { status: "BUSY" };
  if (!renameOnly) {
    try {
      await ops.appendFile(path, `${JSON.stringify(covering)}\n`);
    } catch (error) {
      return finish({ ...base, status: "FAILED", at, reason: "append-failed", ...(errorCode(error) ? { code: errorCode(error) } : {}) });
    }
  }
  try {
    await ops.rename(path, `${path}${ROTATED_SUFFIX}`);
  } catch (error) {
    return finish({ ...base, status: "FAILED", at, reason: "rename-failed", ...(errorCode(error) ? { code: errorCode(error) } : {}) });
  }
  // The seed: the same state AND the same `covers` — the checkpoint's state
  // reaches only the line it covers, so events another process appended
  // while it was planned (before it in `.1`) are still read after the seed.
  const seed: ProjectEvent = { ...covering, eventId: newEventId(), timestamp: new Date().toISOString() };
  try {
    await ops.appendFile(path, `${JSON.stringify(seed)}\n`);
  } catch (error) {
    return finish({ ...base, status: "OK", at, seed: "FAILED", ...(errorCode(error) ? { code: errorCode(error) } : {}) });
  }
  return finish({ ...base, status: "OK", at, seed: "WRITTEN" });
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** First/last event time of a ledger text (from the envelope, without parsing a checkpoint line). */
function generationSpan(text: string): LedgerGenerationSpan {
  const stamp = (line: string | undefined) => (line ? /"timestamp":"([^"]+)"/.exec(line.slice(0, 400))?.[1] : undefined);
  const lines = text.split("\n").filter((line) => line.trim());
  const from = stamp(lines[0]);
  const to = stamp(lines.at(-1));
  return { ...(from ? { from } : {}), ...(to ? { to } : {}), lines: lines.length, bytes: Buffer.byteLength(text) };
}

export async function ledgerExists(root: string): Promise<boolean> {
  const path = fromRoot(root, devguardPaths.projectEvents);
  const [live, rotated] = await Promise.all([stat(path).catch(() => undefined), stat(`${path}${ROTATED_SUFFIX}`).catch(() => undefined)]);
  return Boolean((live && live.size > 0) || (rotated && rotated.size > 0));
}

// --- fingerprints & scope ----------------------------------------------------

const MISSING = "-";
const SKIP_DIR = /^(?:node_modules|\.git|dist|build|\.next|\.turbo|__pycache__|\.devguard|\.venv|venv|coverage)$/;

/** Content fingerprints (sha256 prefix) for repo-relative files; "-" when missing or not a file. */
export async function fingerprintFiles(root: string, files: readonly string[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  await Promise.all(files.map(async (file) => {
    try {
      const content = await readFile(join(root, file));
      result[file] = createHash("sha256").update(content).digest("hex").slice(0, 16);
    } catch {
      result[file] = MISSING;
    }
  }));
  return result;
}

async function filesUnder(root: string, dir: string, limit: number, match?: RegExp): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string) => {
    if (out.length >= limit) return;
    const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= limit) return;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIR.test(entry.name)) await walk(child);
      } else if (entry.isFile() && (!match || match.test(child))) {
        out.push(child);
      }
    }
  };
  await walk(dir);
  return out;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, "(?:.*/)?");
  return new RegExp(`^${escaped}$`);
}

/**
 * Repository files a validation command names directly: file and directory
 * arguments (`-s infra/x`, `tests/a.test.ts`) and simple globs
 * (`packages/cli/test/*.test.js`). Resolved against the repository root
 * (and `cd <dir> &&` prefixes). Bounded; never a whole-repository scan.
 */
export async function commandReferencedFiles(root: string, command: string | undefined, limit = 200, workspace?: WorkspacePackages): Promise<string[]> {
  if (!command?.trim()) return [];
  const bases = [""];
  // `pnpm --filter x exec vitest run tests/a.test.ts` runs inside the package.
  const filter = /(?:--filter|-F)[= ]\s*(\S+)/.exec(command)?.[1];
  const packageDir = filter && workspace ? coverageDirOf(filter, workspace) : undefined;
  if (packageDir) bases.push(packageDir);
  const cd = /(?:^|&&|;)\s*cd\s+([^\s;&|]+)/g;
  for (let match = cd.exec(command); match; match = cd.exec(command)) {
    const dir = match[1].replace(/["']/g, "").replace(/^\.\//, "");
    if (dir && !dir.startsWith("/") && !dir.startsWith("~")) bases.push(dir.replace(/\/+$/, ""));
    else if (dir.startsWith(root)) bases.push(dir.slice(root.length).replace(/^\/+|\/+$/g, ""));
  }
  const tokens = command.split(/[\s=]+/).map((token) => token.replace(/^["'(]+|["'),;]+$/g, "")).filter((token) => token && !token.startsWith("-") && (token.includes("/") || /\.[A-Za-z0-9]{1,6}$/.test(token)));
  const files = new Set<string>();
  for (const token of tokens) {
    if (files.size >= limit) break;
    const relative = token.startsWith(root + "/") ? token.slice(root.length + 1) : token.replace(/^\.\//, "");
    if (relative.startsWith("/") || relative.startsWith("~") || relative.includes("://") || relative.startsWith("..")) continue;
    for (const base of bases) {
      const candidate = posix.normalize(base ? `${base}/${relative}` : relative);
      if (candidate.startsWith("..")) continue;
      if (candidate.includes("*")) {
        const fixed = candidate.slice(0, candidate.indexOf("*"));
        const dir = fixed.includes("/") ? fixed.slice(0, fixed.lastIndexOf("/")) : "";
        for (const file of await filesUnder(root, dir, limit - files.size, globToRegExp(candidate))) files.add(file);
        continue;
      }
      const info = await stat(join(root, candidate)).catch(() => undefined);
      if (info?.isFile()) {
        files.add(candidate);
        break;
      }
      if (info?.isDirectory() && candidate !== "." && candidate !== "") {
        for (const file of await filesUnder(root, candidate, limit - files.size)) files.add(file);
        break;
      }
    }
  }
  return [...files].filter((file) => !file.startsWith(".devguard/")).slice(0, limit);
}

/**
 * The files that materially support a validation: what the task itself
 * changed, plus what the command names. Falls back to the whole-working-tree
 * fingerprint when no safe narrow scope exists (nothing identifiable, or too
 * many files to fingerprint) — conservative, never a false CURRENT.
 */
export async function computeValidationScope(root: string, input: { command?: string; taskOwnedFiles: readonly string[]; codeStateHash?: string; gitAvailable: boolean }): Promise<ValidationScope> {
  if (!input.gitAvailable) return { mode: "SESSION" };
  const workspace = await readWorkspacePackages(root);
  const referenced = await commandReferencedFiles(root, input.command, 200, workspace);
  const named = [...new Set([...input.taskOwnedFiles, ...referenced])].filter((file) => !file.startsWith(".devguard/"));
  // Configuration extends a scope; on its own it is no scope: a check with
  // nothing narrower must keep watching the whole tree.
  const files = named.length > 0 ? [...new Set([...named, ...(await checkConfigFiles(root, input.command, workspace))])].sort() : [];
  if (files.length === 0 || files.length > LIMITS.scopeFiles) return { mode: "WORKTREE", ...(input.codeStateHash ? { codeStateHash: input.codeStateHash } : {}) };
  return { mode: "SCOPED", files: await fingerprintFiles(root, files) };
}

const RUNNER_CONFIGS = ["package.json", "tsconfig.json", "vitest.config.ts", "vitest.config.mts", "vitest.config.js", "jest.config.ts", "jest.config.js", "eslint.config.js", "eslint.config.mjs"];

/** The runner configuration a command's result depends on (its package's and the root's). */
async function checkConfigFiles(root: string, command: string | undefined, workspace: WorkspacePackages): Promise<string[]> {
  if (!command || !VALIDATION_COMMAND.test(command)) return [];
  const filter = /(?:--filter|-F)[= ]\s*(\S+)/.exec(command)?.[1];
  const packageDir = filter ? coverageDirOf(filter, workspace) : undefined;
  const candidates = [...RUNNER_CONFIGS, ...(packageDir ? RUNNER_CONFIGS.map((file) => `${packageDir}/${file}`) : [])];
  const found = await Promise.all(candidates.map(async (file) => ((await stat(join(root, file)).catch(() => undefined))?.isFile() ? file : undefined)));
  return found.filter((file): file is string => Boolean(file));
}

function coverageDirOf(filter: string, workspace: WorkspacePackages): string | undefined {
  const coverage = checkCoverage({ kind: "TEST", command: `--filter ${filter}` }, workspace);
  return coverage.level === "PACKAGE" ? coverage.dirs[0] : undefined;
}

/**
 * Workspace packages (`apps/*`, `packages/*` patterns from pnpm-workspace.yaml
 * or package.json) with their workspace dependencies. Only literal `dir/*`
 * and `dir` patterns; anything else simply leaves a check's reach UNKNOWN.
 */
export async function readWorkspacePackages(root: string): Promise<WorkspacePackages> {
  const patterns: string[] = [];
  const yaml = await readFile(join(root, "pnpm-workspace.yaml"), "utf8").catch(() => "");
  for (const match of yaml.matchAll(/^\s*-\s*["']?([^"'\s#]+)["']?\s*$/gm)) patterns.push(match[1]);
  if (patterns.length === 0) {
    try {
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { workspaces?: string[] | { packages?: string[] } };
      const declared = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
      if (Array.isArray(declared)) patterns.push(...declared.filter((entry) => typeof entry === "string"));
    } catch {
      // no root manifest: no workspace
    }
  }
  const dirs: string[] = [];
  for (const pattern of patterns.filter((entry) => !entry.startsWith("!"))) {
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      for (const entry of await readdir(join(root, parent), { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) dirs.push(`${parent}/${entry.name}`);
    } else if (!pattern.includes("*")) {
      dirs.push(pattern.replace(/\/+$/, ""));
    }
  }
  const manifests = await Promise.all(dirs.map(async (dir) => {
    try {
      const manifest = JSON.parse(await readFile(join(root, dir, "package.json"), "utf8")) as { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      return manifest.name ? { name: manifest.name, dir, deps: Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }) } : undefined;
    } catch {
      return undefined;
    }
  }));
  const present = manifests.filter((entry): entry is { name: string; dir: string; deps: string[] } => Boolean(entry));
  const names = new Set(present.map((entry) => entry.name));
  return Object.fromEntries(present.map((entry) => [entry.name, { dir: entry.dir, deps: entry.deps.filter((dep) => names.has(dep)) }]));
}

export function listHash(values: readonly string[]): string {
  return createHash("sha256").update([...values].sort().join("\n")).digest("hex").slice(0, 12);
}

// --- projection entry points ---------------------------------------------------

export interface ComputeProjectStateOptions {
  /** Already-computed working-tree fingerprint (saves a second pass). */
  codeStateHash?: string;
  /** Compute the working-tree fingerprint when a WORKTREE-scoped check needs it. */
  resolveCodeStateHash?: () => Promise<string | undefined>;
  /** Write `.devguard/state/current.json` (default true). */
  write?: boolean;
  /** The open task; `touched` is called only when that task has scoped checks to judge. */
  openTask?: { taskId: string; touched: () => Promise<string[]> };
  /** The task the view's decisions are for (default: the one started last). */
  focusTaskId?: string;
  /** Already-computed code states of linked worktrees (the rest needed are resolved here). */
  worktreeCodeStates?: Record<string, string | undefined>;
}

/** Linked worktrees hashed at once by the projection (each is one `git add -A` pass in its own temp index). */
const WORKTREE_HASH_CONCURRENCY = Math.max(2, Math.min(8, availableParallelism() - 2));

export async function computeProjectState(root: string, options: ComputeProjectStateOptions = {}): Promise<ProjectStateView> {
  const folded = foldEvents(await readProjectEvents(root));
  perfMark("projection:folded");
  const fingerprints = await fingerprintFiles(root, filesNeededForProjection(folded));
  perfMark("projection:fingerprints");
  const codeStateHash = options.codeStateHash ?? (needsWorktreeHash(folded) && options.resolveCodeStateHash ? await options.resolveCodeStateHash().catch(() => undefined) : undefined);
  const openTask = options.openTask;
  const judgeOpenTask = openTask && folded.validations.some((entry) => entry.taskId === openTask.taskId && !entry.supersededBy && entry.scope.mode === "SCOPED");
  const touched = judgeOpenTask ? await openTask.touched().catch(() => undefined) : undefined;
  const workspace = await readWorkspacePackages(root).catch(() => undefined);
  const worktreeCodeStates: Record<string, string | undefined> = {};
  // Validations name the worktrees they ran in; most of those worktrees are
  // long gone. Git's worktree records are read once (not one `rev-parse` per
  // key), and only the worktrees that still exist are hashed, a few at a time.
  const needed = linkedWorktreesNeeded(folded);
  const toHash: string[] = [];
  for (const key of needed) {
    if (options.worktreeCodeStates && key in options.worktreeCodeStates) worktreeCodeStates[key] = options.worktreeCodeStates[key];
    else toHash.push(key);
  }
  if (toHash.length) {
    const linked = await listLinkedWorktrees(root).catch(() => undefined);
    const byKey = new Map((linked ?? []).map((entry) => [entry.key, entry.absPath]));
    const admins = new Set((linked ?? []).map((entry) => entry.admin));
    let next = 0;
    const worker = async () => {
      while (next < toHash.length) {
        const key = toHash[next++];
        const absPath = byKey.get(key);
        const admin = key.slice(key.indexOf("/") + 1);
        worktreeCodeStates[key] = absPath
          ? await computeWorkingTreeContentHash(absPath).catch(() => undefined)
          // Not found by key: gone — unless Git still has that admin entry under another key spelling, then ask the precise way.
          : !linked || admins.has(admin) ? await worktreeCodeStateHash(root, key).catch(() => undefined) : undefined;
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKTREE_HASH_CONCURRENCY, toHash.length) }, worker));
    perfMark(`projection:worktree-hashes(${toHash.length} needed, ${toHash.filter((key) => byKey.has(key)).length} exist)`);
  }
  perfMark("projection:inputs-ready");
  const view = projectFoldedState(folded, { fingerprints, codeStateHash, worktreeCodeStates, ...clonePathsOf(folded), ...(options.focusTaskId ?? openTask?.taskId ? { focusTaskId: options.focusTaskId ?? openTask?.taskId } : {}), ...(workspace ? { workspace } : {}), ...(openTask && touched ? { openTask: { taskId: openTask.taskId, touched } } : {}) });
  const rotation = await readLedgerRotationRecord(root);
  if (rotation && rotation.status !== "OK") {
    view.ledger.rotation = { status: rotation.status, reason: rotation.reason ?? "unknown", at: rotation.at, liveBytes: rotation.liveBytes, ...(rotation.checkpointBytes !== undefined ? { checkpointBytes: rotation.checkpointBytes } : {}), ...(rotation.code ? { code: rotation.code } : {}) };
  }
  const archive = await ledgerArchiveWarning(fromRoot(root, devguardPaths.projectEvents)).catch(() => undefined);
  if (archive) view.ledger.archive = archive;
  if (options.write !== false) await writeProjectStateCache(root, view).catch(() => undefined);
  return view;
}

/** Full rebuild from the ledger — `current.json` is never the only source of truth. */
export async function rebuildProjectState(root: string, options: Omit<ComputeProjectStateOptions, "write"> = {}): Promise<ProjectStateView> {
  return computeProjectState(root, { ...options, write: true });
}

export async function writeProjectStateCache(root: string, view: ProjectStateView): Promise<void> {
  // Older ledger lines may hold unmasked text: the projection written for
  // other readers never carries it further.
  await writeTextFile(fromRoot(root, devguardPaths.projectStateCurrent), `${JSON.stringify(redactDeep(view, projectPrivacyOptions(root)), null, 1)}\n`);
}

export async function readProjectStateCache(root: string): Promise<ProjectStateView | undefined> {
  try {
    const parsed = JSON.parse(await readFile(fromRoot(root, devguardPaths.projectStateCurrent), "utf8")) as ProjectStateView;
    return parsed?.schemaVersion === PROJECT_STATE_SCHEMA_VERSION ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Lifecycle per runtime qaResults entry (`kind::name@completedAt`), so legacy tables read the same freshness. */
export function validationLifecycleIndex(view: ProjectStateView | undefined): Map<string, Lifecycle> | undefined {
  if (!view) return undefined;
  const full = lifecycleIndexes.get(view);
  if (full) return full;
  const index = new Map<string, Lifecycle>();
  for (const entry of [...view.validations.superseded, ...view.validations.stale, ...view.validations.mismatched, ...(view.validations.uncertain ?? []), ...(view.validations.pointInTime ?? []), ...view.validations.current]) {
    index.set(`${entry.identity}@${entry.completedAt}`, entry.lifecycle);
  }
  return index;
}

// --- recording helpers (used by runtime-state) ----------------------------------

/** A bare "continue the current work" request (no other content) — continues the previous task. */
export function isContinueRequest(text: string): boolean {
  const value = text.trim().toLowerCase().replace(/[.!。]+$/, "");
  // One optional leading token names the project ("MyApp 다음 작업 이어서 진행해줘").
  return value.length <= 60 && /^(?:please\s+)?(?:continue|resume|keep going|carry on|proceed)(?:\s+(?:the|with the|with)?\s*(?:current|previous|last|next)?\s*(?:work|task|step)?)?$|^(?:[a-z][\w.-]*\s+)?(?:현재\s*|다음\s*)?(?:작업\s*)?(?:계속|이어서|재개)/.test(value);
}

export function validationIdentity(kind: string, name: string): string {
  return `${kind}::${name}`;
}

export function normalizeForLedger(command: string | undefined): { command?: string; commandKey?: string } {
  if (!command?.trim()) return {};
  const normalized = normalizeCommand(command);
  return normalized ? { command: bound(normalized, LIMITS.command), commandKey: commandKey(command) } : {};
}

/** True when `git status` works in root. */
export async function gitAvailable(root: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Validation-like commands (test/build/lint/typecheck runners) — what COMMAND_OBSERVED keeps at done. */
export const VALIDATION_COMMAND = /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+|--filter\s+\S+\s+|-r\s+|-w\s+|exec\s+)*(?:test|lint|typecheck|type-check|build|check|verify|vitest|jest)\b|\bnode\s+--test\b|\b(?:tsc|vitest|jest|pytest|eslint|playwright|cargo\s+test|go\s+test)\b|\bpython3?\s+(?:-\w+\s+)*-m\s+(?:unittest|pytest)\b/;
