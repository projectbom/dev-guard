import type { AgentAttribution } from "./agent-governance.js";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  analyzeDiff,
  defaultConfig,
  estimateTokens,
  extractNegatedTerms,
  filterDiffTextForFiles,
  filterDevGuardContextFiles,
  formatInferredDiffIntentClusters,
  generateUpdateSuggestions,
  inferDiffIntentClusters,
  isDevGuardArtifactPath,
  isGeneratedArtifactPath,
  OpenAIProvider,
  type ChangeFile,
  type CodeGraphEntry,
  type DevGuardConfig
} from "@dev-guard/core";
import { appendTextFile, fromRoot, readJsonFile, readTailLines, readTextFile, writeFileIfMissing, writeTextFile } from "./fs.js";
import { appendBoundedJsonl, CHANGE_LOG_RETENTION, HISTORY_RETENTION, readBoundedJsonlTail } from "./artifact-retention.js";
import { enumerateProjectFiles, groupByRoots, spreadAcross, type ProjectFileList } from "./project-files.js";
import { computeWorkingTreeContentHash, getDiffForChangeFiles, getFileContentAtRef, getGitChanges, getGitIdentity, hashWorkingFiles, type GitChanges } from "./git.js";
import { migrateLegacyDevguardDir } from "./migration.js";
import { devguardPaths } from "./paths.js";
import { parallelTaskOwnedBy, readParallelTask, removeParallelTask, writeParallelTask, type ParallelTaskState } from "./parallel-tasks.js";
import { discoverWorkspaceSourceRoots, ensureProjectKnowledge, readProjectKnowledge, type ProjectKnowledge } from "./knowledge.js";
import { resolveDevGuardLocale, type DevGuardLocale } from "./locale.js";
import { loadConfig, resolveAIAssistOptIn } from "./config.js";
import { computeRolloverAssessment, measureResumeBundleCost, type RolloverAssessment, type ResumeBundleCost } from "./rollover.js";
import { readTaskTelemetry, recordTaskTelemetry } from "./task-telemetry.js";
import { jsonSections, markdownSections, scriptSections, type DocumentSection } from "./document-ranges.js";
import { estimateRangeTokens, estimateTextTokens, isStructuredDocument, planReferences, resolveExplicitInputs, SCRIPT_RANGE_FILE, WHOLE_FILE_SCRIPT_TOKENS, wholeFileEligible, type ContextFileSource } from "./rehydration-plan.js";
import { collectExecutionLineage, planExecutionLineage, type ExecutionLineage, type LineageSources } from "./execution-lineage.js";
import { hashThreadId, identityFromShellEnv, observeThreadPressure, resolveCodexTaskOwner, taskBoundaryHeadroom, threadUserNotice, toOwner, type BoundaryHeadroom, type ObservedThreadIdentity, type ProviderName, type ProviderThreadOwner, type ThreadPressure } from "./thread-ownership.js";
import { perfFlush, perfMark, perfReport, perfSpan } from "./perf-debug.js";
import { compileWatchExclude, matchWatchExclude } from "./watch-scope.js";
import { ownTaskQaResults, reconcileQualityReport } from "./quality-reconcile.js";
import { assessKnowledgeFreshness, knowledgeFreshnessWarning } from "./knowledge-freshness.js";
import { projectPrivacyOptions, redactDeep, redactSensitive } from "./privacy.js";
import { CODE_INDEX_LIMITS, codeIndexTier, enforceCodeIndexPolicy, resolveCodeIndexMaxFiles, selectInitialCodeIndexFiles } from "./code-index-policy.js";
import { rankShallowCandidates } from "./shallow-index.js";
import { detectLegacyGlobalInstructions, legacyInstructionWarnings } from "./instruction-authority.js";
import { isPersistentWriteError, noteWriteFailure, noteWriteSuccess } from "./write-health.js";
import { resolveRunPlace, type RunPlace, type ValidationAttribution } from "./run-place.js";
import { commandKey, matchReportedValidation, observeCommands, type ObservedCommand, type ValidationMatch, type Verification } from "./observed-commands.js";
import {
  appendProjectEvents,
  blockerIdFor,
  bound,
  computeProjectState,
  computeValidationScope,
  DECISION_SCOPES,
  fingerprintFiles,
  foldEvents,
  gitAvailable,
  isContinueRequest,
  ledgerExists,
  LIMITS as STATE_LIMITS,
  listHash,
  newEventId,
  normalizeForLedger,
  readProjectEvents,
  TASK_OUTCOME_STATUSES,
  VALIDATION_COMMAND,
  validationIdentity,
  validationLifecycleIndex,
  type DecisionScope,
  type ExecutionRecord,
  type FoldedState,
  type Lifecycle,
  type ObservedWorktree,
  type ProjectStateView,
  type TaskOutcomeStatus
} from "./project-state.js";
import { isCodeOrConfig } from "./project-state-rules.js";
import { executionLabel, linkedWorktreeOf, listLinkedWorktrees, locateExecutionWorktree, sameExecution, type ExecutionWorktree } from "./execution-worktree.js";
import { compactVerifiedState, verifiedStateMarkdown, withVerifiedStateSection } from "./verified-state-view.js";

const execFileAsync = promisify(execFile);

export interface RuntimeState {
  pendingChangedFiles: string[];
  currentTask?: BeforeAgentTask;
  firstChangedAt?: string;
  lastChangedAt?: string;
  lastChangedFile?: string;
  lastActivityAt?: string;
  lastStableAt?: string;
  watchStartedAt?: string;
  watchHeartbeatAt?: string;
  lastDiffHash?: string;
  lastStatus?: "idle" | "active" | "ready_for_done" | "finalizing" | "processed";
  changeCountSinceIdle?: number;
  idleDeadlineAt?: string;
  idleSinceAt?: string;
  buildActive?: boolean;
  hookActive?: boolean;
  revision?: number;
  updatedAt?: string;
  locale?: DevGuardLocale;
  setupStatus?: SetupStatus;
  qaResults?: Record<string, QAExecutionResult>;
  /**
   * Identifies the current work session/task lineage. Created lazily on the
   * first `prepare_task_context` call or validation-evidence record, and
   * preserved across the done-triggered partial runtime reset so that goal
   * and evidence freshness can be judged against "are we still in the same
   * session" rather than persisting indefinitely. Cleared only by an
   * explicit `dev-guard reset`.
   */
  sessionId?: string;
}

export interface BeforeAgentTask {
  text: string;
  source: "explicit-before-agent-input";
  createdAt: string;
  /** Validated repo-relative paths the user named for this task (see PrepareTaskContextInput.explicitInputs). */
  explicitInputs?: string[];
  /** The workstream gate passed against the previous closed task at prepare (see workstreamPriorFiles). */
  workstreamContinued?: boolean;
  /**
   * "agent": started through the shell lifecycle adapter (`dev-guard agent
   * start`) by an agent that has no Stop hook — e.g. a cloud-orchestrated
   * ChatGPT/Codex session whose commands run on this machine. Only that
   * agent's explicit finish (or a manual `dev-guard done`, or a hook proven
   * to come from the owner thread) closes it; watch idle-finalization and
   * unverified hooks leave it OPEN, so an interrupted session stays
   * interrupted instead of becoming TASK_DONE. Sticky across continuation.
   */
  finishBy?: "agent";
  /**
   * The linked Git worktree this task works in (absent = the project's main
   * working tree). The ledger stays the project's; changed files, the code
   * state and validation freshness are this worktree's, never main's.
   */
  execution?: ExecutionWorktree;
  /**
   * Task Boundary baseline: the set of files already dirty (changed-but-
   * uncommitted) at the moment THIS task/session lineage began — i.e.
   * "what was already here before this task touched anything." Captured
   * once on the `prepare_task_context` call that starts a NEW lineage
   * (continueCurrentTask falsy) and carried over unchanged by
   * `continueCurrentTask: true` calls, so the baseline always describes
   * the start of the lineage, not the start of the most recent call.
   *
   * Used by `processDoneEvent` to split the current full changed-file set
   * into "attributable to this task" vs "carried over from before it
   * started" — see taskScopedChangedFiles/carriedOverChangedFiles on
   * DoneProcessingResult. This is additive/observational only: it never
   * removes files from the full changedFiles view Quality Report/Handoff
   * already render, because silently hiding a real change is worse than
   * noting it was pre-existing (see this file's broader fail-closed
   * philosophy — a missed regression is worse than an unflattering note).
   */
  changedFilesAtCreation?: string[];
  /**
   * Content hash (git blob id) of each changedFilesAtCreation entry at the
   * same moment. Lets processDoneEvent tell a carried-over file this task
   * actually edited again (hash changed -> task-scoped) from one it never
   * touched (hash unchanged -> carried over). Absent on older tasks, in
   * which case every baseline file is treated as carried over (old behavior).
   */
  changedFileHashesAtCreation?: Record<string, string>;
  /** codeStateHash at the moment this lineage began — see computeWorkingTreeContentHash. */
  codeStateHashAtCreation?: string;
  /**
   * The provider thread that started this task (hashed id only) — see
   * thread-ownership.ts. Absent when no thread identity was observable, in
   * which case hook completions are not ownership-checked (fail-open).
   */
  owner?: ProviderThreadOwner;
}

export type ValidationEvidenceKind = "BUILD" | "TYPECHECK" | "TEST" | "LINT" | "MANUAL_QA" | "RUNTIME_SMOKE" | "CUSTOM";
// "external" is kept only as a legacy/generic fallback for old records and callers
// that don't specify a more precise source; new callers should use "cli" or "mcp-agent".
// "devguard-run": DevGuard itself executed the command and saw its exit code
// (`dev-guard agent run`) — OBSERVED like self-check, whoever asked for it.
export type ValidationEvidenceSource = "self-check" | "external" | "cli" | "mcp-agent" | "devguard-run";

export interface QAExecutionResult {
  name: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  command: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  summary?: string;
  reason?: string;
  kind?: ValidationEvidenceKind;
  source?: ValidationEvidenceSource;
  /** Process exit code, when the reporter actually observed one. Not inferred. */
  exitCode?: number;
  /**
   * Short git HEAD SHA at the moment this evidence was recorded (empty/absent
   * for non-git projects or repos with no commits yet). On its own this only
   * detects commit-boundary changes — see `codeStateHash` for a signal that
   * also covers uncommitted edits.
   */
  gitHead?: string;
  /**
   * Content-addressed fingerprint of the effective working tree (HEAD +
   * staged + unstaged + untracked, excluding ignored/generated noise) at the
   * moment this evidence was recorded — see `computeWorkingTreeContentHash`
   * in git.ts. This is the strongest freshness signal: it changes when
   * source content actually changes, even if HEAD does not (an uncommitted
   * edit), and stays the same across a commit that introduces no content
   * change (committing exactly what was already validated). Deliberately
   * independent of `gitHead`, which only tracks commit/history identity.
   */
  codeStateHash?: string;
  /** Session lineage id at record time; see RuntimeState.sessionId. */
  sessionId?: string;
  /**
   * Whether an explicit DevGuard task (`runtime.currentTask`, set by
   * `prepare_task_context`) was active at the moment this evidence was
   * recorded. `sessionId` alone is not enough to answer "does this evidence
   * belong to a real, declared task" — a session id persists across a
   * `done` cycle even after its task is cleared, so evidence recorded into
   * that lingering session (with no task ever (re-)declared for it) must
   * not be silently treated as verification for whatever task happens to
   * be displayed later. "BOUND" evidence was recorded while a task was
   * explicitly active; "UNBOUND" evidence was not — it is real, retained,
   * and diagnosably visible, but it must never be presented as current-task
   * PASS/FAIL evidence (see partitionQaResultsByFreshness). Absent on
   * evidence recorded before this field existed; treated as legacy/UNBOUND
   * for safety (a false PASS is worse than an honest "not attributable").
   */
  taskBinding?: "BOUND" | "UNBOUND";
  /**
   * "completed-task": BOUND as a follow-up of the task that was just
   * closed (no task active, but recorded in that task's lineage shortly
   * after its `done`, from its own thread when observable) — so an agent
   * never has to re-open the task with prepare_task_context just to attach
   * a late check.
   */
  bindingScope?: "completed-task";
  /** Why a check recorded while a task was open is UNBOUND (another working tree, or another task). */
  bindingNote?: string;
  /** Whose code the check ran on, and how that is known (run-place.ts). */
  attribution?: ValidationAttribution;
  /** The linked worktree the check ran in (Git Observer key); absent = main working tree. */
  worktree?: string;
  /**
   * Verified Project State provenance: OBSERVED only when DevGuard saw the
   * command and its exit code in the agent's own transcript (or ran it
   * itself, self-check); otherwise AGENT_REPORTED. Absent on pre-0.12
   * evidence, which is never treated as OBSERVED.
   */
  provenance?: "OBSERVED" | "AGENT_REPORTED";
  /** MATCHED / MISMATCH (transcript disagrees) / UNVERIFIED — see observed-commands.ts. */
  verification?: Verification;
  /** Exit code DevGuard observed in the transcript for the matched command. */
  observedExitCode?: number;
}

export interface RecordValidationEvidenceInput {
  root: string;
  kind: ValidationEvidenceKind;
  status: "PASS" | "FAIL" | "UNKNOWN";
  name?: string;
  command?: string;
  summary?: string;
  reason?: string;
  source?: ValidationEvidenceSource;
  exitCode?: number;
  /** Observed calling thread (MCP only) — used to keep follow-up evidence on the thread that closed the task. */
  caller?: ObservedThreadIdentity;
  /** The linked worktree the check ran in (see ValidationRecordContext). */
  execution?: ExecutionWorktree;
  taskId?: string;
  workingDirectory?: string;
  executionDeclared?: boolean;
}

export interface SetupStatus {
  active: boolean;
  startedAt?: string;
  completedAt?: string;
  steps: SetupStatusStep[];
}

export interface SetupStatusStep {
  key: "config" | "code_index" | "knowledge" | "agent_instructions" | "hooks" | "mcp" | "dashboard";
  label: string;
  status: "pending" | "running" | "done" | "warning" | "skipped";
  detail?: string;
}

export interface ProjectState {
  lastProcessedAt?: string;
  lastSummary?: string;
  lastDocumentationSummary?: DocumentationSummary;
  lastDrift?: "low" | "medium" | "high";
  lastQualityVerdict?: QualityVerdict;
  lastQualityNextAction?: string;
  lastChangedFiles?: string[];
  lastReportPath?: string;
  lastPromptPath?: string;
  lastHandoffPath?: string;
  lastTaskGoal?: string;
  lastTaskGoalSource?: "explicit-task" | "diff-inferred";
  /** Session lineage the recorded lastTaskGoal belongs to; see RuntimeState.sessionId. */
  lastTaskGoalSessionId?: string;
  /**
   * codeStateHash at the moment lastTaskGoal was recorded — i.e. what
   * change the goal actually describes. Compared against the current code
   * state (see resolveSessionTaskGoal) so a same-session goal carryover can
   * be recognized as stale relative to the ACTUAL current diff, instead of
   * being presented next to unrelated fresh changes/evidence as if it still
   * describes them.
   */
  lastTaskGoalCodeStateHash?: string;
  /**
   * Idempotent Finalization Boundary marker: the (sessionId, codeStateHash)
   * pair that the MOST RECENT successful (non-duplicate) `processDoneEvent`
   * run actually finalized. A later call observing the SAME pair is a
   * duplicate completion request for already-finalized work — a Claude/
   * Codex Stop hook firing on every agent turn even when no file changed,
   * two completion actors racing, or a hook delivered more than once — and
   * must be a no-op (see processDoneEvent). Reuses the two identity
   * concepts this file already has (RuntimeState.sessionId,
   * computeWorkingTreeContentHash) instead of a new identity subsystem.
   */
  lastFinalizedSessionId?: string;
  lastFinalizedCodeStateHash?: string;
  /** Hashed provider thread that owned the last finalized task — the hybrid rollover policy's "same thread reused" signal. */
  lastTaskOwnerThreadHash?: string;
  /**
   * Goal of the last finalization that actually closed a TASK. Unlike
   * lastTaskGoal (deliberately cleared when later edits move the code past
   * it, so documents never show a stale goal), a taskless follow-up
   * finalization leaves this alone — it is the workstream-continuity anchor.
   */
  lastClosedTaskGoal?: string;
  /**
   * What the working tree looked like at the last finalization of a task
   * lineage (TASK_DONE or a follow-up of it). A later finalization in the
   * same lineage with no task open compares against THIS instead of
   * reporting the whole dirty tree as its change set. Bounded: content
   * hashes of the dirty files only (MISSING_FILE_HASH for a dirty path that
   * no longer exists), capped at POST_COMPLETION_BASELINE_LIMIT files.
   */
  postCompletionBaseline?: PostCompletionBaseline;
}

export interface PostCompletionBaseline {
  sessionId: string;
  completedAt: string;
  codeStateHash?: string;
  /** Hashed owner thread of the completed task, when one was observed. */
  ownerThreadHash?: string;
  fileHashes: Record<string, string>;
  /** The completed task's own files (task-scoped, plus its follow-ups'), capped. */
  taskFiles: string[];
  /**
   * False once untasked work (files outside taskFiles) was finalized after
   * the task closed: later evidence can no longer be the task's follow-up.
   */
  followUpOpen?: boolean;
  /** The completed task's linked worktree: its follow-ups are judged there, and only for callers in it. */
  execution?: Pick<ExecutionWorktree, "key" | "admin" | "path">;
  /** The completed task was a shell-adapter task (`dev-guard agent`): an MCP call never inherits its tree. */
  finishBy?: "agent";
  /**
   * Dirty files at completion beyond POST_COMPLETION_BASELINE_LIMIT (not in
   * fileHashes). An unrecorded file is then "changed since completion" only
   * if it was modified after completion (mtime), never merely for being
   * unrecorded — a large project's 16K-file dirty tree made every later
   * finalization report ~11K "changed" files.
   */
  unrecorded?: number;
}

const POST_COMPLETION_BASELINE_LIMIT = 5000;
const MISSING_FILE_HASH = "-";
/** How long after a task closes a validation recorded in its lineage still counts as that task's follow-up evidence. */
const FOLLOW_UP_VALIDATION_WINDOW_MS = 60 * 60 * 1000;

export interface DoneProcessingResult {
  /**
   * True when this call was a duplicate completion request for already-
   * finalized work (same session + same code state as the last successful
   * finalization) and was therefore a NO-OP: no history append, no
   * TASK_DONE telemetry, no handoff/quality regeneration, no
   * lastProcessedAt mutation. The other fields below echo the LAST real
   * finalization's results so existing callers (CLI output, watch) that
   * read `changedFiles.length`/`qualityVerdict`/etc. keep working, but
   * callers that care about "did a new completion actually just happen"
   * must check this flag rather than assuming every call did one.
   */
  alreadyProcessed: boolean;
  /**
   * Set when a hook completion came from a provider thread that does not
   * own the current task (e.g. the previous thread's late Stop after a
   * fresh-thread rollover). Nothing was finalized, cleared or regenerated.
   */
  ignored?:
    | { reason: "foreign_thread"; ownerThreadHash: string; sourceThreadHash: string }
    /** An agent-finished task (BeforeAgentTask.finishBy) stays OPEN for its agent's explicit finish. */
    | { reason: "awaiting_agent_finish"; completionSource: CompletionSource }
    /** The hook's thread owned a parallel task (parallel-tasks.ts): only that task was closed. */
    | { reason: "parallel_task_closed"; taskId: string };
  changedFiles: string[];
  /**
   * Task Boundary split of `changedFiles` against the active task's
   * `changedFilesAtCreation` baseline (see BeforeAgentTask). Undefined
   * when no task was active this round — there is then no baseline to
   * split against, and `changedFiles` already describes everything
   * current, same as before this field existed.
   */
  taskScopedChangedFiles?: string[];
  /** The complement of taskScopedChangedFiles — see its doc comment. */
  carriedOverChangedFiles?: string[];
  areas: string[];
  judgments: string[];
  reportPath: string;
  promptPath: string;
  historySummaryPath: string;
  decisionCandidatesPath: string;
  qualityReportPath: string;
  projectHandoffPath: string;
  readMapPath: string;
  codeMapPath: string;
  workingContextPath: string;
  agentBriefPath: string;
  agentContextPath: string;
  nextClaudePromptPath: string;
  projectKnowledgePath: string;
  qualityVerdict: QualityVerdict;
  summary: string;
  drift: "low" | "medium" | "high";
}

export interface BeforeAgentPreparationResult {
  task: string;
  source: BeforeAgentTask["source"];
  readMapPath: string;
  codeMapPath: string;
  workingContextPath: string;
  agentBriefPath: string;
  agentContextPath: string;
  nextClaudePromptPath: string;
}

export interface PrepareTaskContextInput {
  root: string;
  task: string;
  /**
   * Files the user explicitly told the agent to read/use (repo-relative).
   * Strong authority: validated (exists, inside the repo, not generated)
   * and planned as TARGETs ahead of any ranked suggestion. Only the
   * normalized paths are kept — never the prompt they came from.
   */
  explicitInputs?: readonly string[];
  persistTask?: boolean;
  /**
   * Task identity contract: a bare `prepare_task_context` call always starts
   * a new task/session lineage — this is the one explicit signal DevGuard
   * has for "a task is starting," so it never depends on comparing task
   * text (two calls with identical text are two distinct tasks unless this
   * flag says otherwise; two calls with different text can still be the
   * same task if this flag is set). Pass `continueCurrentTask: true` only
   * when explicitly re-fetching context for work already in progress (e.g.
   * resuming after an interruption) — not as a routine default.
   */
  continueCurrentTask?: boolean;
  /** Observed identity of the calling agent thread (MCP only) — see identityFromMcpContext. */
  caller?: ObservedThreadIdentity;
  /**
   * MCP calls only: when `caller` is unknown, look the owning Codex thread up
   * from Codex's own rollout records (Codex gives MCP servers no thread id).
   */
  observeCodexOwner?: boolean;
  /** Shell lifecycle adapter: the task is closed only by its agent's explicit finish (see BeforeAgentTask.finishBy). */
  finishBy?: "agent";
  /** Who is starting the task and how DevGuard knows it (agent-governance.ts); recorded on TASK_STARTED. */
  agent?: AgentAttribution;
  /** The linked worktree the caller works in (see BeforeAgentTask.execution); absent = main working tree. */
  execution?: ExecutionWorktree;
  /**
   * Start (or, with continueCurrentTask, continue) a PARALLEL task
   * (parallel-tasks.ts): it runs beside the project's current task, which
   * stays exactly as it is. `laneId` names the lane to continue.
   */
  parallel?: { readOnly?: boolean; laneId?: string };
}

export interface PreparedTaskContextResult extends BeforeAgentPreparationResult {
  taskSource: "explicit";
  /** The task this call started or continued (the current task's id, or a parallel task's). */
  taskId?: string;
  projectRoot: string;
  indexFreshness: ContextFreshness;
  coverage: ContextCoverage;
  coverageGaps: string[];
  files: PreparedTaskContextFile[];
  constraints: string[];
  warnings: string[];
  /**
   * Current validation evidence, partitioned by the same freshness rule
   * Quality Report/Handoff use (see isEvidenceFresh/partitionQaResultsByFreshness) —
   * so an agent can see "does passing evidence already exist for this code
   * state" without opening Quality Report. `fresh` is capped to the 10 most
   * recent entries; `freshCount`/`staleCount`/`unboundCount` cover all of them.
   */
  validation: PreparedTaskValidationSummary;
  contextFiles: {
    agentBrief: string;
    readMap: string;
    codeMap: string;
    workingContext: string;
    agentContext: string;
    nextClaudePrompt: string;
  };
  /**
   * Approximate size of the "before-agent" markdown bundle this call just
   * (re)generated — the cost an agent pays if it falls back to reading those
   * files instead of relying on `files`/`constraints` above. Always an
   * estimate (see context-cost.ts); never a provider-billed token count.
   */
  resumeCost: ResumeBundleCost;
  /**
   * DevGuard-owned Context Rollover signal (see rollover.ts) — NOT a reading
   * of the AI provider's actual context window usage, which DevGuard has no
   * access to. A recommendation for a human to consider starting a new AI
   * session and calling `prepare_task_context` again there, not an
   * automatic action DevGuard takes on its own.
   */
  rollover: RolloverAssessment;
  /** One concrete next step, from the routed files and unresolved evidence. */
  nextAction: string;
  /** Carried-over dirty work at task start — a count and warning, never a file list. */
  scope: { carriedOverDirtyFiles: number; warning?: string };
  /** Up to 3 unresolved (FAIL/UNKNOWN) results the previous task left behind. */
  openValidation: string[];
  /** The canonical read order for a fresh thread — see rehydration-plan.ts. */
  readPlan: PreparedReadPlan;
  /** A new task in an already-used thread: does it likely fit (see taskBoundaryHeadroom)? */
  boundary?: BoundaryHeadroom;
  /** The current-state projection (project-state.ts) this call computed — the same one Handoff/Quality/dashboard read. */
  verifiedState?: ProjectStateView;
}

export interface PreparedReadPlan {
  /** TARGETs: explicit user inputs first, then routed targets. */
  required: { files: number; estimatedTokens: number };
  /** CANDIDATEs (first range each): open only for a gap the TARGETs leave. */
  ifNeeded: { files: number; estimatedTokens: number };
  explicitInputs: { captured: number; rejected: number };
  /** One-hop references DevGuard added from structured TARGETs. */
  references: number;
}

/**
 * The compact payload the MCP tool actually sends to the agent: the
 * PreparedTaskContextResult minus duplicated artifact paths, per-artifact
 * cost rows and boilerplate range reasons, serialized without indentation.
 * Everything an agent needs to start is here; the markdown fallbacks are
 * named once, for the MCP-failure case only.
 */
export function toAgentContextPayload(result: PreparedTaskContextResult): Record<string, unknown> {
  return {
    task: result.task,
    nextAction: result.nextAction,
    files: result.files.map((file) => ({
      path: file.path,
      role: file.role ?? (file.relevance === "Reference" ? "REFERENCE" : "CANDIDATE"),
      reason: truncateLine(file.reason, file.role === "TARGET" ? 160 : 100),
      ...(file.source ? { source: file.source } : {}),
      // Targets carry their ranges; candidates/references only the first one,
      // so nothing invites batch-reading every suggestion up front.
      ranges: file.ranges.slice(0, file.role === "TARGET" ? 3 : 1).map((range) => ({ lines: `${range.startLine}-${range.endLine}`, label: range.label, ...(range.kind ? { kind: range.kind } : {}) }))
    })),
    readPlan: {
      ...result.readPlan,
      estimateBasis: "characters of the planned files/ranges / 4 — not a provider token count",
      order: "1) every TARGET (user-named inputs first) with its ranges — WHOLE_FILE means read it once, whole; 2) a CANDIDATE only for a gap the TARGETs leave; 3) search only if both leave a gap."
    },
    constraints: result.constraints,
    scope: result.scope,
    validation: {
      freshForThisTask: result.validation.fresh.map((entry) => `${entry.kind} ${entry.name}: ${entry.status}`),
      // The projection's counts when it exists: one number per surface.
      staleCount: result.verifiedState?.validations.counts.stale ?? result.validation.staleCount,
      unboundCount: result.verifiedState?.validations.counts.unbound ?? result.validation.unboundCount
    },
    openValidation: result.openValidation,
    ...(compactVerifiedState(result.verifiedState) ? { state: compactVerifiedState(result.verifiedState) } : {}),
    indexFreshness: result.indexFreshness,
    coverage: result.coverage,
    warnings: result.warnings,
    rollover: {
      status: result.rollover.status,
      thread: { status: result.rollover.thread.status, reason: result.rollover.thread.reason },
      advice: result.rollover.advice,
      // Only when this new task likely does not fit the thread it started in.
      ...(result.boundary && (result.boundary.status === "SOON" || result.boundary.status === "NEW_THREAD") ? { boundary: { status: result.boundary.status, reason: result.boundary.reason } } : {})
    },
    // Size of DevGuard's resume packet for a NEW thread — not thread pressure.
    resumeCostTokens: result.resumeCost.totalEstimatedTokens,
    workflow: "Read TARGET ranges first. Open a CANDIDATE only when the targets leave a concrete gap — do not batch-read every file listed. Search the repository only for a gap neither covers. Do not read .devguard markdown unless this result is insufficient.",
    fallbackOnly: [result.contextFiles.agentBrief, result.contextFiles.readMap, result.contextFiles.codeMap]
  };
}

export const ROLLOVER_ADVICE =
  "DevGuard cannot see the provider's context window. A small follow-up of the same work can continue in this thread; start a separate or large task in a fresh agent thread with prepare_task_context, and if this thread already handled another task or was compacted, move to a fresh thread instead of waiting for compaction.";

export interface PreparedTaskContextFile {
  path: string;
  relevance: ContextRelevance;
  /**
   * TARGET = high confidence, read first; CANDIDATE = possibly relevant, open
   * only when the targets are not enough; REFERENCE = comparison/background
   * (e.g. a scope the task explicitly excludes). Protected scope is carried
   * by `constraints`, not by files.
   */
  role?: "TARGET" | "CANDIDATE" | "REFERENCE";
  reason: string;
  ranges: PreparedTaskContextRange[];
  /** Why it is in the plan when not by ranking: named by the user, by path in the task, or by a structured TARGET. */
  source?: ContextFileSource;
}

export interface PreparedTaskContextRange {
  startLine: number;
  endLine: number;
  label: string;
  confidence: ContextConfidence;
  reason: string;
  /** WHOLE_FILE: read this file once, whole — not "a file without ranges". */
  kind?: "WHOLE_FILE";
}

export interface PreparedTaskValidationEntry {
  name: string;
  kind?: ValidationEvidenceKind;
  status: "PASS" | "FAIL" | "UNKNOWN";
  summary?: string;
}

export interface PreparedTaskValidationSummary {
  /** Bound evidence, code state matches now, AND recorded under the current task/session lineage. */
  freshCount: number;
  /** Bound evidence whose code state no longer matches (the code changed since it was recorded), regardless of which task recorded it. */
  staleCount: number;
  /**
   * Bound evidence, code state matches now, but recorded under a
   * DIFFERENT task/session lineage (see DG-02) — kept distinct from
   * `staleCount` on purpose: the code is fine, but this evidence does not
   * verify the CURRENT task.
   */
  otherTaskCount: number;
  /** Evidence recorded with no active DevGuard task. */
  unboundCount: number;
  /** Most recent fresh (current-task) entries first, capped to 10. */
  fresh: PreparedTaskValidationEntry[];
}

export type QualityVerdict = "PASS" | "NEEDS_REVIEW" | "BLOCKED";

export interface QualityCheckItem {
  label: string;
  status: "PASS" | "WARN" | "BLOCKED";
  detail: string;
  affectsVerdict?: boolean;
}

export interface QualityReport {
  verdict: QualityVerdict;
  /** The change-set heuristics' own verdict, before reconciliation with the task outcome and checks (quality-reconcile.ts). */
  changeSetVerdict?: QualityVerdict;
  /** The task this report closes (absent for untasked rounds and pre-0.15 reports). */
  taskId?: string;
  /** The task changed code files (a check is then expected before PASS). */
  codeChanged?: boolean;
  /** Which checks the QA Summary counts as this task's, and how many earlier-task checks it set aside. */
  evidenceScope?: { taskId?: string; earlierTaskChecks: number };
  summary: string[];
  why: string[];
  relatedFiles: string[];
  requiredVerification: string[];
  checklist: QualityCheckItem[];
  reviewItems: QualityReviewItem[];
  beforeCommit: string[];
  nextRecommendedAction: string;
  documentationSummary?: DocumentationSummary;
  qaResults?: Record<string, QAExecutionResult>;
  aiSummary?: {
    status: "generated" | "fallback";
    reason: string;
    source: "openai" | "rule-based";
  };
  /**
   * State Integrity Rule: computed once in processDoneEvent, before the
   * verdict-based rendering paths, and read by BOTH Quality Report and
   * Handoff (Handoff reads it from this same object via the
   * quality-report-state.json sidecar — see generateProjectHandoff) so they
   * agree on whether it is even safe to render a normal report. Absent /
   * "CONSISTENT" means the same-session task goal (if any) describes the
   * same code state currently being processed. "TASK_CHANGE_MISMATCH" means
   * a same-session goal was carried over but its recorded code state no
   * longer matches the current one — i.e. the goal describes different,
   * older work than what actually changed — so task identity and change
   * state cannot be safely merged into one Quality Report/Handoff. Per the
   * fail-closed policy, this must produce an explicit integrity failure
   * instead of a best-effort blended report.
   */
  stateIntegrity?: "CONSISTENT" | "TASK_CHANGE_MISMATCH";
  /**
   * The actual previous goal text that triggered TASK_CHANGE_MISMATCH (read
   * directly from ProjectState.lastTaskGoal before this round's processing).
   * Only meaningful when stateIntegrity is "TASK_CHANGE_MISMATCH" — the
   * fail-closed renderers must quote THIS, not `documentationSummary.goal`:
   * once a mismatch clears the carried-over goal, documentationSummary.goal
   * already holds whatever generic fallback the current (unrelated) files
   * degrade to, which would misreport what the stale goal actually was.
   */
  staleGoal?: string;
  /**
   * Count of qaResults entries recorded with no active DevGuard task (see
   * QAExecutionResult.taskBinding). Real evidence, never silently attached
   * to the current task's PASS/FAIL facts, but surfaced so a user/agent
   * knows unattributed verification exists and can re-attribute it with
   * prepare_task_context.
   */
  unboundEvidenceCount?: number;
}

export interface QualityReviewItem {
  title: string;
  body: string[];
  files: string[];
  checks: string[];
}

export interface DocumentationSummary {
  goal: string;
  overview: string[];
  changeTypes: ChangeType[];
  impact: {
    affected: string[];
    unaffected: string[];
    risk: "None" | "Low" | "Medium" | "High";
    riskReason: string;
  };
  fileChanges: DocumentationFileChange[];
  qaChecks: string[];
  remainingWork: string[];
  structure: string[];
  excludedAreas: string[];
  /**
   * Task constraints extracted from the current task text (e.g. "no
   * DevGuard CLI", "no full repo build/test", "no commit/push"). This is
   * the ONE authoritative source of current-task constraints — Quality
   * Report, Handoff, Next Prompt, and Working/Agent Context all read this
   * field rather than re-deriving constraints independently. Optional/
   * absent on documentation summaries loaded from older `.devguard/state.json`
   * that predate this field (backward compatible; treated as no constraints).
   */
  constraints?: TaskConstraint[];
}

/**
 * Structured task constraint. `CUSTOM` preserves a constraint phrase that
 * was explicit in the task text but did not match a recognized kind — it is
 * kept for display (Handoff/Next Prompt) but is not used for command
 * filtering, per the "don't over-build a parser" instruction: only
 * constraints DevGuard can act on get a dedicated kind.
 */
export type TaskConstraint =
  | { kind: "NO_DEVGUARD_CLI"; text: string }
  | { kind: "NO_FULL_REPO_BUILD"; text: string }
  | { kind: "NO_FULL_REPO_TEST"; text: string }
  | { kind: "NO_COMMIT"; text: string }
  | { kind: "NO_PUSH"; text: string }
  | { kind: "CUSTOM"; text: string };

export interface DocumentationFileChange {
  file: string;
  type: ChangeType[];
  purpose: string;
  changes: string[];
  userImpact: string[];
  qa: string[];
}

export type ChangeType = "UI" | "Refactor" | "Logic" | "Data" | "Config" | "Build" | "Release" | "Docs" | "QA" | "i18n";

interface ParsedQuality {
  verdict: string;
  why: string[];
  requiredVerification: string[];
  reviewItems: string[];
  blockedItems: string[];
}

export interface HistoryRecord {
  id: string;
  timestamp: string;
  changedFiles: string[];
  areas: string[];
  diffStat: string;
  inferredSummary: string;
  driftCandidates: string[];
  docUpdateCandidates: string[];
  testCandidates: string[];
  generatedPromptPath: string;
  reportPath: string;
  qualityVerdict?: string;
  /** See DoneProcessingResult.taskScopedChangedFiles. */
  taskScopedChangedFiles?: string[];
  /** See DoneProcessingResult.carriedOverChangedFiles. Pre-0.12 rows only — see carriedDirtyCount. */
  carriedOverChangedFiles?: string[];
  /** Carried-over dirty files: a count and a hash, never the list (history diet). */
  carriedDirtyCount?: number;
  carriedDirtyHash?: string;
  /** Present when `changedFiles` was capped: the full count and a hash of the full list. */
  changedFileCount?: number;
  changedFilesHash?: string;
  /** Present when `taskScopedChangedFiles` was capped. */
  taskScopedCount?: number;
  /** A follow-up finalization of the task closed just before it (edits made after `done`), not a task of its own. */
  followUp?: boolean;
  /** Work finalized with no task open that is not the closed task's own files — never anyone's task. */
  untasked?: boolean;
  /** What the task ran, read and built (paths only, bounded) — carried into the next same-workstream plan. */
  executionLineage?: ExecutionLineage;
  /** The task passed the workstream gate against the task before it — lets a later task reach one execution-bearing task further back. */
  continuesWorkstream?: boolean;
}

interface PackageJson {
  name?: string;
  packageManager?: string;
  scripts?: Record<string, string>;
}

interface ProjectContextSummary {
  projectPurpose: string;
  currentGoal: string;
  notDoing: string;
  techStack: string;
  structure: string;
  decisions: string[];
}

interface RiskDetail {
  content: string;
  relatedFiles: string[];
  reason: string;
  checkMethod: string;
  decisionRule: string;
}

interface NextTaskPlan {
  title: string;
  goal: string;
  scope: string[];
  likelyFiles: string[];
  doNotEdit: string[];
  success: string[];
}

interface CodeIndex {
  schemaVersion: 1;
  generatedAt: string;
  files: Record<string, CodeIndexFile>;
}

interface CodeIndexFile {
  path: string;
  hash: string;
  role: string;
  summary: string;
  userImpact?: string[];
  developerImpact?: string[];
  tokens?: string[];
  imports: string[];
  exports: string[];
  symbols: CodeIndexSymbol[];
  blocks: CodeIndexSymbol[];
  updatedAt: string;
}

interface CodeIndexSymbol {
  name: string;
  kind: "function" | "component" | "class" | "interface" | "type" | "const" | "block";
  startLine: number;
  endLine: number;
  summary: string;
  role?: string;
  editPoint?: string;
  qa?: string;
  priority?: number;
}

type ContextPriority = "Required" | "Recommended" | "Optional";
type ContextFreshness = "Fresh" | "Stale" | "Unknown";
type ContextRelevance = "Targeted" | "Candidate" | "Reference" | "Unknown";
type ContextConfidence = "High" | "Medium" | "Low";
type ContextCoverage = "Focused" | "Partial" | "Unknown";

interface ContextTrust {
  priority: ContextPriority;
  freshness: ContextFreshness;
  relevance: ContextRelevance;
  confidence: ContextConfidence;
  coverage: ContextCoverage;
  source: string;
  reason: string;
}

interface ChangeLogEntry {
  timestamp: string;
  changedFiles: string[];
  /** Present when `changedFiles` was capped (history diet). */
  changedFileCount?: number;
  diffSummary: string[];
  relatedFiles: string[];
  qualityVerdict?: string;
}

const runtimePath = devguardPaths.runtime;
const statePath = devguardPaths.state;
const historyPath = devguardPaths.history;
const reportPath = devguardPaths.lastRunReport;
const promptPath = devguardPaths.nextCodexPrompt;
const historySummaryPath = devguardPaths.historySummary;
const decisionCandidatesPath = devguardPaths.decisionCandidates;
const qualityReportPath = devguardPaths.qualityReport;
const projectHandoffPath = devguardPaths.projectHandoff;
const readMapPath = devguardPaths.readMap;
const codeMapPath = devguardPaths.codeMap;
const workingContextPath = devguardPaths.workingContext;
const codeIndexPath = devguardPaths.codeIndex;
const changeLogPath = devguardPaths.changeLog;
const hookStatusPath = devguardPaths.hookStatus;

const defaultRuntime: RuntimeState = {
  pendingChangedFiles: [],
  lastStatus: "idle",
  changeCountSinceIdle: 0
};

type RuntimeFileRead = { kind: "ok"; state: RuntimeState } | { kind: "missing" } | { kind: "unreadable"; error: string };

/**
 * runtime.json as it is on disk, telling "absent" apart from "could not be
 * read right now". A transient read failure (fd exhaustion under heavy
 * parallel I/O, a busy file) used to read as "defaults", and the next write
 * then replaced the real file with them — losing the session lineage and
 * every recorded validation at once (a real PartnerFlow incident: the late
 * Stop hook then finalized the whole 1,022-file dirty tree under a brand-new
 * session). Retries briefly before giving up.
 */
async function loadRuntimeFile(root: string): Promise<RuntimeFileRead> {
  const path = fromRoot(root, runtimePath);
  let lastError = "";
  for (let attempt = 1; attempt <= RUNTIME_READ_ATTEMPTS; attempt += 1) {
    try {
      const text = await readTextFile(path, MISSING_RUNTIME_MARKER);
      if (text === MISSING_RUNTIME_MARKER) return { kind: "missing" };
      if (!text.trim()) return { kind: "missing" };
      return { kind: "ok", state: JSON.parse(text) as RuntimeState };
    } catch (error) {
      lastError = errorMessage(error);
      if (attempt < RUNTIME_READ_ATTEMPTS) await sleep(20 * attempt);
    }
  }
  return { kind: "unreadable", error: lastError };
}

const RUNTIME_READ_ATTEMPTS = 3;
const MISSING_RUNTIME_MARKER = "\u0000missing-runtime\u0000";

export async function readRuntimeState(root: string): Promise<RuntimeState> {
  await ensureDevguardWorkspace(root);
  const loaded = await loadRuntimeFile(root);
  if (loaded.kind !== "ok") return defaultRuntime;
  return { ...loaded.state, qaResults: normalizeQaResults(loaded.state.qaResults) };
}

export async function writeRuntimeState(root: string, state: RuntimeState, options: { replacePending?: boolean } = {}): Promise<void> {
  await ensureDevguardWorkspace(root);
  try {
    let current: RuntimeState | undefined;
    if (!options.replacePending) {
      const loaded = await loadRuntimeFile(root);
      // Never merge onto (or replace) a runtime file we could not read: the
      // caller's view of it may be defaults, and writing would erase it.
      if (loaded.kind === "unreadable") {
        await logRuntimeWriteWarning(root, `runtime_write=skipped reason=unreadable_runtime error=${quoteLogValue(loaded.error)}`);
        return;
      }
      current = loaded.kind === "ok" ? loaded.state : undefined;
    }
    const next = current ? mergeRuntimeStateForWrite(current, state) : state;
    await writeAtomicTextFile(fromRoot(root, runtimePath), `${JSON.stringify(normalizeRuntimeState(next), null, 2)}\n`);
  } catch (error) {
    // writeAtomicTextFile already logged (rate-limited) and recorded Write
    // Health; logging again here doubled every ENOSPC line.
    if (!(error instanceof Error && reportedWriteErrors.has(error))) {
      await logRuntimeWriteWarning(root, `runtime_write=failed path=${runtimePath} error=${quoteLogValue(errorMessage(error))}`);
    }
  }
}

function generateSessionId(): string {
  return `sess_${randomUUID()}`;
}

async function currentGitHead(root: string): Promise<string> {
  try {
    const { gitHead } = await getGitIdentity(root);
    return gitHead;
  } catch {
    return "";
  }
}

interface CurrentChangeState {
  gitHead: string;
  changeFiles: ChangeFile[];
  changedFiles: string[];
  diffText: string;
  gitChanges: GitChanges;
  rawChangedFiles: string[];
}

/**
 * Gathers the same "what changed right now" inputs that `processDoneEvent`
 * already computes (git HEAD, filtered change files, the merged
 * watch+git changed-file list, and diff text), so both the done pipeline and
 * evidence recording derive their code-state fingerprint from one shared
 * definition instead of two divergent ones.
 */
async function gatherCurrentChangeState(root: string, runtime: RuntimeState): Promise<CurrentChangeState> {
  const gitHead = await currentGitHead(root);
  const gitChanges = await loadChangesWithFallback(root, runtime);
  perfMark("changes:git-changes");
  const changeFiles = filterDevGuardContextFiles(gitChanges.changeFiles, false);
  const rawChangedFiles = [...new Set(gitChanges.changeFiles.map((file) => file.path))].sort();
  const runtimeChangedFiles = runtime.pendingChangedFiles.filter((file) => !isIgnoredWatchPath(file) && !isDevguardManagedDocPath(file));
  // A watcher-reported directory (a new untracked folder) is not a change of
  // its own; its files are. Keeping it made the next round see it "vanish".
  const changedFiles = (await withoutDirectories(root, [
    ...new Set(
      [...runtimeChangedFiles, ...changeFiles.map((file) => file.path)].filter(
        (file) => !isIgnoredWatchPath(file) && !isDevguardManagedDocPath(file)
      )
    )
  ])).sort();
  perfMark("changes:without-directories");
  const diffText = changeFiles.length > 0 ? await getDiffForChangeFiles(root, changeFiles).catch(() => gitChanges.diffText) : gitChanges.diffText;
  perfMark("changes:diff-text");
  return { gitHead, changeFiles, changedFiles, diffText, gitChanges, rawChangedFiles };
}

/**
 * Fingerprints the current working tree state (HEAD + staged + unstaged +
 * relevant untracked source files), reusing DevGuard's existing change
 * detection and noise filtering (`filterDevGuardContextFiles`,
 * `isIgnoredWatchPath`, `isDevguardManagedDocPath`) rather than a new,
 * separate git abstraction. Deliberately bounded to the already-filtered
 * relevant change set — never a full-repository scan — so a `.tsbuildinfo`
 * or `.turbo/` change never invalidates it, and cost stays proportional to
 * the size of the current diff, not the size of the repository.
 *
 * `diffText` only carries a placeholder line for untracked files (not their
 * content — see `getDiffForChangeFiles`), so untracked files are hashed by
 * content directly; this is safe because it is limited to the same bounded
 * changed-file set.
 */
/**
 * `gitHead` and `codeStateHash` answer different questions and must not be
 * conflated: `gitHead` is repository/history provenance (which commit),
 * while `codeStateHash` is the identity of the actually-validated source
 * content, independent of commit history — see computeWorkingTreeContentHash
 * in git.ts. Validating dirty state X at HEAD A and then committing exactly
 * X (HEAD becomes B, tree clean) yields the SAME codeStateHash even though
 * gitHead differs, because the underlying content never changed; editing
 * the source without committing yields a DIFFERENT codeStateHash even
 * though gitHead stays the same.
 */
async function resolveCurrentCodeState(root: string): Promise<{ gitHead: string; codeStateHash?: string }> {
  const [gitHead, codeStateHash] = await Promise.all([currentGitHead(root), computeWorkingTreeContentHash(root)]);
  return { gitHead, codeStateHash };
}

/**
 * Where code lives for `execution`: the project root (main working tree), or
 * that linked worktree re-located by Git (it may have moved). `codeRoot` is
 * undefined when the worktree can no longer be found — its code state is
 * then UNKNOWN, never silently the main tree's.
 */
export async function resolveCodeRoot(root: string, execution: Pick<ExecutionWorktree, "key" | "admin"> | undefined): Promise<{ codeRoot?: string; unavailable?: string }> {
  if (!execution) return { codeRoot: root };
  const located = await locateExecutionWorktree(root, execution);
  return located.ok ? { codeRoot: located.absPath } : { unavailable: `${located.reason}: ${located.detail}` };
}

/** Code state at a code root; an unavailable root is UNKNOWN (no hash, no HEAD). */
async function codeStateAt(codeRoot: string | undefined): Promise<{ gitHead: string; codeStateHash?: string }> {
  return codeRoot ? resolveCurrentCodeState(codeRoot) : { gitHead: "", codeStateHash: undefined };
}

/**
 * "What changed right now" for the task's working tree. A linked worktree
 * reports its own Git changes only: the watch's pending list is the main
 * tree's and never joins it. An unavailable worktree changed nothing knowable.
 */
async function gatherTaskChangeState(root: string, runtime: RuntimeState, code: { codeRoot?: string }): Promise<CurrentChangeState> {
  if (code.codeRoot === root) return gatherCurrentChangeState(root, runtime);
  if (!code.codeRoot) return { gitHead: "", changeFiles: [], changedFiles: [], diffText: "", gitChanges: { changedFiles: [], changeFiles: [], diffText: "", workingTreeDiffText: "", stagedDiffText: "" }, rawChangedFiles: [] };
  return gatherCurrentChangeState(code.codeRoot, { ...runtime, pendingChangedFiles: [] });
}

/** The ledger form of an execution worktree (no absolute path). */
function executionRecord(execution: Pick<ExecutionWorktree, "key" | "path" | "head" | "branch" | "detached">, head?: { gitHead?: string }): ExecutionRecord {
  return {
    worktree: execution.key,
    path: execution.path,
    ...(head?.gitHead || execution.head ? { head: head?.gitHead || execution.head } : {}),
    ...(execution.branch ? { branch: execution.branch } : {}),
    detached: execution.detached
  };
}

/**
 * Follow-up evidence for the task closed last: no task is open, but the
 * session is still that task's lineage (no new prepare_task_context since),
 * the task closed within FOLLOW_UP_VALIDATION_WINDOW_MS, and — when both
 * threads are observable — the caller is the thread that owned it. An
 * agent that skipped prepare_task_context for a NEW task records from a
 * fresh thread or long after, and stays UNBOUND.
 */
async function isCompletedTaskFollowUp(root: string, runtime: RuntimeState, caller: ObservedThreadIdentity | undefined, execution?: ExecutionWorktree): Promise<boolean> {
  const baseline = (await readProjectState(root)).postCompletionBaseline;
  if (!baseline || baseline.followUpOpen === false || !runtime.sessionId || baseline.sessionId !== runtime.sessionId) return false;
  const age = Date.now() - Date.parse(baseline.completedAt);
  if (!(age >= 0 && age <= FOLLOW_UP_VALIDATION_WINDOW_MS)) return false;
  if (caller && baseline.ownerThreadHash && toOwner(caller).threadIdHash !== baseline.ownerThreadHash) return false;
  // A check from another working tree checked other code: never this task's follow-up.
  if (!sameExecution(baseline.execution, execution)) return false;
  const codeRoot = execution?.absPath ?? root;
  // Work on anything outside the closed task's own files since its `done`
  // is different work started without prepare_task_context: its evidence
  // must not be credited to the closed task.
  const { changedFiles } = await gatherTaskChangeState(root, runtime, { codeRoot });
  const { changed, reverted } = await changedSinceCompletion(codeRoot, changedFiles, baseline);
  return [...changed, ...reverted].every((file) => ownedByTask(baseline.taskFiles ?? [], file));
}

/**
 * Where a check ran, for binding. `execution` undefined = the project's main
 * working tree (every pre-worktree caller). `taskId`: the task the caller
 * believes it is working on (from its start), when it said so.
 */
export interface ValidationRecordContext {
  execution?: ExecutionWorktree;
  taskId?: string;
  /** The directory the caller says the check ran in: any directory, an independent clone included. */
  workingDirectory?: string;
  /** The caller named `execution` itself (it was not inherited from the task). */
  executionDeclared?: boolean;
}

/**
 * `runtime.qaResults` is a cache of the latest result per check identity; the
 * ledger keeps every VALIDATION_RECORDED event. Before 0.15 it was never
 * pruned (4,000+ entries, 3 MB of runtime.json rewritten on every update).
 * Kept: every entry of the current task, then the newest by completion.
 */
export const QA_RESULTS_KEEP = 400;

export function boundQaResults(qaResults: Record<string, QAExecutionResult>, currentSessionId: string | undefined, keep: number = QA_RESULTS_KEEP): Record<string, QAExecutionResult> {
  const entries = Object.entries(qaResults);
  if (entries.length <= keep) return qaResults;
  const ranked = entries
    .map(([key, entry], order) => ({ key, entry, order, mine: Boolean(currentSessionId && entry.sessionId === currentSessionId) }))
    .sort((a, b) => (a.mine === b.mine ? (Date.parse(b.entry.completedAt) || 0) - (Date.parse(a.entry.completedAt) || 0) || a.order - b.order : a.mine ? -1 : 1));
  const kept = new Set(ranked.slice(0, Math.max(keep, ranked.filter((item) => item.mine).length)).map((item) => item.key));
  return Object.fromEntries(entries.filter(([key]) => kept.has(key)));
}

export async function recordQAExecutionResult(root: string, result: QAExecutionResult, caller?: ObservedThreadIdentity, context: ValidationRecordContext = {}): Promise<QAExecutionResult> {
  const onDisk = await readRuntimeState(root);
  // A parallel task's check binds to that task (named by id, or owned by
  // the calling thread), exactly as a current-task check binds to the
  // current task — and never touches the current task's results.
  const lane = await parallelTaskForRecord(root, onDisk, context.taskId, caller);
  const current: RuntimeState = lane ? { ...onDisk, currentTask: lane.currentTask, sessionId: lane.sessionId, qaResults: lane.qaResults ?? {}, pendingChangedFiles: [] } : onDisk;
  const sessionId = current.sessionId ?? generateSessionId();
  // Task Binding Contract: evidence is only "BOUND" — eligible to ever be
  // shown as current-task PASS/FAIL — when an explicit task was active
  // (`prepare_task_context`) at record time. `sessionId` alone cannot answer
  // this: it survives the done-triggered partial reset even after the task
  // that created it is cleared, so an agent that skips prepare_task_context
  // and calls record_validation_result into that lingering session must not
  // have its evidence silently attributed to whatever task/goal is later
  // displayed. See partitionQaResultsByFreshness for how BOUND/UNBOUND is
  // consumed.
  const hasActiveTask = Boolean(current.currentTask?.text?.trim());
  // Worktree-aware binding: a check is the open task's only when it ran in
  // the task's own working tree (and, when the caller named its task, for
  // that task). Otherwise it checked other code — or another agent's task
  // replaced the caller's — and it stays UNBOUND: it never stands in for
  // the open task's result.
  // DevGuard ran its own checks itself; any other report is placed by what the agent's transcript shows.
  const observedRun = result.source === "self-check" || result.source === "devguard-run";
  const observed = observedRun ? undefined : await observedForRecord(root, current, caller);
  const place = observedRun ? undefined : await resolveRunPlace({
    root,
    command: result.command,
    observed,
    ...(context.execution ? { execution: context.execution } : {}),
    ...(context.workingDirectory?.trim() ? { declaredDir: context.workingDirectory.trim() } : {}),
    declared: Boolean(context.executionDeclared && context.execution),
    ...lastRecordOf(current, result.command)
  });
  /** Not a tree of this project, or not known which: recorded, and counted for none. */
  const outside = place && (place.attribution.tree === "INDEPENDENT" || place.attribution.tree === "UNKNOWN") ? place : undefined;
  /**
   * A PASS whose place was only assumed proves nothing about this tree: it is
   * recorded and never counted, and never replaces a result that was. A
   * reported failure still counts — taking it for real is the safe reading.
   */
  const assumedPass = Boolean(place && !outside && place.attribution.basis === "ASSUMED" && result.status === "PASS");
  const execution = place ? place.execution : context.execution;
  const otherTree = hasActiveTask && !outside && !sameExecution(current.currentTask?.execution, execution);
  const otherTask = hasActiveTask && context.taskId !== undefined && context.taskId !== current.sessionId;
  // An observed caller thread that is not the open task's observed owner
  // ran this check for other work (e.g. a second Codex thread in the same
  // project): it never counts for that task.
  const callerOwner = caller ? toOwner(caller) : undefined;
  const taskOwner = current.currentTask?.owner;
  const foreignThread = hasActiveTask && !otherTask && Boolean(callerOwner && taskOwner && (callerOwner.provider !== taskOwner.provider || callerOwner.threadIdHash !== taskOwner.threadIdHash));
  const crossBound = Boolean(outside) || otherTree || otherTask || foreignThread;
  const followUpOfCompletedTask = !outside && !assumedPass && !hasActiveTask && !result.taskBinding && (context.taskId === undefined || context.taskId === current.sessionId) && (await isCompletedTaskFollowUp(root, current, caller, execution));
  const { gitHead, codeStateHash } = outside && !outside.independent ? { gitHead: "", codeStateHash: undefined } : await resolveCurrentCodeState(outside?.independent?.absPath ?? execution?.absPath ?? root);
  // Verified Project State: provenance from the agent's own transcript and
  // the files that support this check (see recordValidationFacts).
  await ensureProjectLedger(root, current).catch(() => undefined);
  const facts = await recordValidationFacts(root, current, result, caller, codeStateHash, followUpOfCompletedTask, observed, execution, outside).catch(() => undefined);
  const privacy = projectPrivacyOptions(root);
  const stamped: QAExecutionResult = {
    ...result,
    ...(result.summary ? { summary: redactSensitive(result.summary, privacy) } : {}),
    ...(result.reason ? { reason: redactSensitive(result.reason, privacy) } : {}),
    ...(result.command ? { command: redactSensitive(result.command, privacy) } : {}),
    sessionId: result.sessionId ?? sessionId,
    ...(place ? { attribution: place.attribution } : {}),
    taskBinding: outside || assumedPass ? "UNBOUND" : result.taskBinding ?? ((hasActiveTask && !crossBound) || followUpOfCompletedTask ? "BOUND" : "UNBOUND"),
    ...(outside
      ? { bindingNote: outside.independent ? `ran in the independent clone ${outside.independent.path}: it says nothing about this project's working trees` : `where it ran is not known — ${outside.attribution.note}` }
      : otherTree
      ? { bindingNote: `ran in ${executionLabel(execution)}, but the open task works in ${executionLabel(current.currentTask?.execution)}` }
      : otherTask
        ? { bindingNote: `recorded for task ${context.taskId}, but the open task is ${current.sessionId}` }
        : foreignThread
          ? { bindingNote: `recorded by another agent thread than the one that owns the open task ${current.sessionId}` }
          : assumedPass
            ? { bindingNote: "not confirmed: this check was not seen running, so which code it ran on is an assumption. Pass workingDirectory (the directory it ran in) and the exact command, and record it again" }
            : {}),
    ...(execution ? { worktree: execution.key } : outside?.independent ? { worktree: outside.independent.key } : {}),
    ...(followUpOfCompletedTask ? { bindingScope: "completed-task" as const } : {}),
    gitHead: result.gitHead ?? (gitHead || undefined),
    codeStateHash: result.codeStateHash ?? codeStateHash,
    provenance: facts?.match.provenance ?? "AGENT_REPORTED",
    verification: facts?.match.verification ?? "UNVERIFIED",
    ...(facts?.match.observed?.exitCode !== undefined ? { observedExitCode: facts.match.observed.exitCode } : {})
  };
  // Storage key MUST match the read-side identity (kind + name) — see
  // validationIdentityKey. Recording a second result under the same identity
  // replaces the first, and that replacement must be timestamp-driven, not
  // insertion-order-driven — otherwise a delayed/out-of-order report (e.g.
  // two agents reporting concurrently) could let an older result clobber a
  // newer one. Only replace when the incoming result is not older than
  // what's already stored for this identity.
  // A linked worktree's run is stored apart: it never replaces the main
  // tree's (or another worktree's) result for the same check.
  const key = `${validationIdentityKey(resolveValidationKind(stamped), stamped.name)}${assumedPass ? "@assumed" : execution ? `@${execution.key}` : outside ? `@${outside.independent?.key ?? "unattributed"}` : ""}`;
  const existing = current.qaResults?.[key];
  const shouldReplace = !existing || Date.parse(stamped.completedAt) >= Date.parse(existing.completedAt);
  const qaResults = boundQaResults(shouldReplace ? { ...(current.qaResults ?? {}), [key]: stamped } : current.qaResults ?? {}, stamped.sessionId);
  if (lane) {
    const latest = (await readParallelTask(root, lane.sessionId)) ?? lane;
    await writeParallelTask(root, { ...latest, qaResults, lastSeenAt: new Date().toISOString() });
  } else {
    await writeRuntimeState(root, { ...current, qaResults, sessionId });
  }
  if (shouldReplace) {
    await recordTaskTelemetry(root, {
      event: "VALIDATION_RECORDED",
      sessionId: stamped.sessionId,
      validationKind: resolveValidationKind(stamped),
      validationStatus: stamped.status
    });
  }
  if (facts) {
    const kind = resolveValidationKind(stamped);
    await appendProjectEvents(root, [{
      type: "VALIDATION_RECORDED",
      taskId: stamped.sessionId,
      provenance: facts.match.provenance,
      // Ordered by completion, like qaResults' out-of-order rule.
      timestamp: stamped.completedAt,
      payload: {
        identity: validationIdentity(kind, stamped.name),
        kind,
        name: stamped.name,
        status: stamped.status,
        ...normalizeForLedger(stamped.command),
        ...(stamped.exitCode !== undefined ? { reportedExitCode: stamped.exitCode } : {}),
        ...(facts.match.observed?.exitCode !== undefined ? { observedExitCode: facts.match.observed.exitCode } : {}),
        ...(facts.match.observed ? { observedAt: facts.match.observed.at } : {}),
        verification: facts.match.verification,
        ...(facts.match.note ? { note: facts.match.note } : {}),
        scope: facts.scope,
        ...(bound(stamped.summary, STATE_LIMITS.summary) ? { summary: bound(stamped.summary, STATE_LIMITS.summary) } : {}),
        binding: stamped.taskBinding === "UNBOUND" ? "UNBOUND" : stamped.bindingScope === "completed-task" ? "COMPLETED_TASK" : "BOUND",
        ...(execution ? { execution: executionRecord(execution, { gitHead }) } : outside?.independent ? { execution: executionRecord(outside.independent, { gitHead }) } : {}),
        ...(place ? { attribution: place.attribution } : {}),
        completedAt: stamped.completedAt
      }
    }]).catch(() => undefined);
    await computeProjectState(root, outside
      ? { resolveCodeStateHash: () => computeWorkingTreeContentHash(root), openTask: openTaskForProjection(root, onDisk) }
      : execution
      ? { resolveCodeStateHash: () => computeWorkingTreeContentHash(root), worktreeCodeStates: { [execution.key]: codeStateHash }, openTask: openTaskForProjection(root, onDisk) }
      : { codeStateHash, openTask: openTaskForProjection(root, onDisk) }).catch(() => undefined);
  }
  return qaResults[key];
}

/**
 * The parallel task a check is for: the one named by task id, else — when
 * the calling thread is observable and does not own the current task — the
 * one lane that thread owns. Undefined = the current-task rules apply.
 */
async function parallelTaskForRecord(root: string, runtime: RuntimeState, taskId: string | undefined, caller: ObservedThreadIdentity | undefined): Promise<ParallelTaskState | undefined> {
  if (taskId) return taskId === runtime.sessionId ? undefined : readParallelTask(root, taskId);
  const owner = caller ? toOwner(caller) : undefined;
  if (!owner) return undefined;
  const current = runtime.currentTask?.owner;
  if (current && current.provider === owner.provider && current.threadIdHash === owner.threadIdHash) return undefined;
  return parallelTaskOwnedBy(root, owner);
}

/**
 * Provenance + scope for one reported validation. Self-check results are
 * DevGuard's own runs (OBSERVED). Everything else is matched against the
 * commands the task's own thread executed since the task began; with no
 * transcript evidence it stays AGENT_REPORTED — nothing is ever invented.
 */
async function recordValidationFacts(
  root: string,
  runtime: RuntimeState,
  result: QAExecutionResult,
  caller: ObservedThreadIdentity | undefined,
  codeStateHash: string | undefined,
  followUpOfCompletedTask: boolean,
  observed: ObservedCommand[] | undefined,
  execution?: ExecutionWorktree,
  outside?: RunPlace
): Promise<{ match: ValidationMatch; scope: Awaited<ReturnType<typeof computeValidationScope>> }> {
  const baseline = runtime.currentTask ? undefined : (await readProjectState(root)).postCompletionBaseline;
  let match: ValidationMatch;
  if (result.source === "self-check" || (result.source === "devguard-run" && result.exitCode !== undefined)) {
    // DevGuard ran it itself (`agent run`): the exit code is observed, not reported.
    match = result.source === "devguard-run"
      ? { provenance: "OBSERVED", verification: "MATCHED", observed: { key: commandKey(result.command), exitCode: result.exitCode, at: result.completedAt } }
      : { provenance: "OBSERVED", verification: "MATCHED" };
  } else {
    match = matchReportedValidation({ command: result.command, status: result.status, exitCode: result.exitCode }, observed);
  }
  // Another repository's code, or nobody knows whose: never this project's files.
  if (outside) return { match, scope: { mode: "WORKTREE", ...(outside.independent ? { ...(codeStateHash ? { codeStateHash } : {}), worktree: outside.independent.key, worktreePath: outside.independent.path } : {}) } };
  // A check run in a linked worktree is bound to that worktree's whole code
  // state: its files are not the project root's, so no file-level scope.
  if (execution) return { match, scope: { mode: "WORKTREE", ...(codeStateHash ? { codeStateHash } : {}), worktree: execution.key, worktreePath: execution.path } };
  const taskOwnedFiles = await taskOwnedFilesNow(root, runtime, followUpOfCompletedTask ? baseline : undefined);
  const scope = await computeValidationScope(root, { command: result.command, taskOwnedFiles, codeStateHash, gitAvailable: await gitAvailable(root) });
  return { match, scope };
}

/** What the reporting thread ran since the task began (undefined: no transcript to read). */
async function observedForRecord(root: string, runtime: RuntimeState, caller: ObservedThreadIdentity | undefined): Promise<ObservedCommand[] | undefined> {
  const baseline = runtime.currentTask ? undefined : (await readProjectState(root)).postCompletionBaseline;
  const since = runtime.currentTask?.createdAt ?? (await taskStartedAt(root, runtime.sessionId)) ?? new Date(Date.now() - 6 * 3_600_000).toISOString();
  return observeCommands({
    root,
    sinceIso: since,
    caller,
    ownerThreadHash: runtime.currentTask?.owner?.threadIdHash ?? baseline?.ownerThreadHash,
    ownerProvider: runtime.currentTask?.owner?.provider
  }).catch(() => undefined);
}

/** When this task last recorded the same command: runs up to then have their record. */
function lastRecordOf(runtime: RuntimeState, command: string): { recordedUntil?: string } {
  if (!command) return {};
  const at = Object.values(runtime.qaResults ?? {}).filter((entry) => entry.sessionId === runtime.sessionId && entry.command === command).map((entry) => entry.completedAt).sort().at(-1);
  return at ? { recordedUntil: at } : {};
}

/** The open task for the projection's "touched after the check" rule (undefined when no task is open). */
function openTaskForProjection(root: string, runtime: RuntimeState): { taskId: string; touched: () => Promise<string[]> } | undefined {
  if (!runtime.currentTask || !runtime.sessionId) return undefined;
  return { taskId: runtime.sessionId, touched: () => taskOwnedFilesNow(root, runtime, undefined) };
}

async function taskStartedAt(root: string, taskId: string | undefined): Promise<string | undefined> {
  if (!taskId) return undefined;
  const folded = foldEvents(await readProjectEvents(root));
  return folded.tasks.find((task) => task.taskId === taskId)?.startedAt;
}

/** Dirty files (porcelain, untracked expanded), without DevGuard/ignored noise. Cheap: no diff. */
async function listDirtyFiles(root: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    const parts = stdout.split("\0");
    const files: string[] = [];
    for (let index = 0; index < parts.length; index += 1) {
      const entry = parts[index];
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      files.push(entry.slice(3));
      if (status.startsWith("R") || status.startsWith("C")) index += 1;
    }
    return [...new Set(files)].filter((file) => !isIgnoredWatchPath(file) && !isDevguardManagedDocPath(file) && !file.startsWith(".devguard/")).sort();
  } catch {
    return [];
  }
}

/**
 * Files this task owns right now: dirty files that were not dirty when it
 * began, plus baseline files it edited since (content changed). Only
 * baseline files modified after the task began are hashed, so a 4,000-file
 * carried-over tree costs a stat pass, not a hash pass. A completed-task
 * follow-up owns the closed task's files.
 */
async function taskOwnedFilesNow(root: string, runtime: RuntimeState, followUpBaseline: PostCompletionBaseline | undefined): Promise<string[]> {
  const dirty = await listDirtyFiles(root);
  const task = runtime.currentTask;
  if (task?.changedFilesAtCreation) return taskTouchedFiles(root, task, dirty);
  if (followUpBaseline) {
    const { changed } = await changedSinceCompletion(root, dirty, followUpBaseline);
    const dirtySet = new Set(dirty);
    return [...new Set([...(followUpBaseline.taskFiles ?? []).filter((file) => dirtySet.has(file)), ...changed])];
  }
  return dirty;
}

/**
 * Of `files`, those this task actually touched: not dirty when it began, or
 * a baseline file whose content changed since (only baseline files modified
 * after the task began are hashed — a stat pass, not a hash pass, over a
 * large carried-over tree).
 */
async function taskTouchedFiles(root: string, task: BeforeAgentTask, files: string[]): Promise<string[]> {
  const baseline = new Set(task.changedFilesAtCreation ?? []);
  const own = files.filter((file) => !baseline.has(file));
  const before = task.changedFileHashesAtCreation ?? {};
  const sinceMs = Date.parse(task.createdAt) - 2000;
  const touched = (await Promise.all(files.filter((file) => baseline.has(file)).map(async (file) => {
    const info = await stat(join(root, file)).catch(() => undefined);
    return info && info.mtimeMs >= sinceMs ? file : undefined;
  }))).filter((file): file is string => Boolean(file));
  const now = touched.length > 0 ? await hashWorkingFiles(root, touched) : {};
  return [...own, ...touched.filter((file) => before[file] !== undefined && before[file] !== now[file])];
}

/**
 * New ledger on an existing project: import the most recent pre-0.12
 * validations once, marked legacy — AGENT_REPORTED/UNVERIFIED (DevGuard's
 * own self-check stays OBSERVED), bound to the whole-tree fingerprint they
 * were recorded with. Old files are never rewritten.
 */
const LEGACY_IMPORT_LIMIT = 40;
async function ensureProjectLedger(root: string, runtime: RuntimeState): Promise<void> {
  if (await ledgerExists(root)) return;
  const entries = Object.values(runtime.qaResults ?? {})
    .filter((entry) => entry.taskBinding === "BOUND" && entry.completedAt)
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))
    .slice(-LEGACY_IMPORT_LIMIT);
  const events = entries.map((entry) => {
    const kind = resolveValidationKind(entry);
    const selfCheck = entry.source === "self-check";
    return {
      type: "VALIDATION_RECORDED" as const,
      taskId: entry.sessionId,
      provenance: selfCheck ? ("OBSERVED" as const) : ("AGENT_REPORTED" as const),
      timestamp: entry.completedAt,
      payload: {
        identity: validationIdentity(kind, entry.name),
        kind,
        name: entry.name,
        status: entry.status,
        ...normalizeForLedger(entry.command),
        ...(entry.exitCode !== undefined ? { reportedExitCode: entry.exitCode } : {}),
        verification: (selfCheck ? "MATCHED" : "UNVERIFIED") as Verification,
        note: "legacy-import",
        scope: entry.codeStateHash ? { mode: "WORKTREE" as const, codeStateHash: entry.codeStateHash } : { mode: "SESSION" as const },
        binding: entry.bindingScope === "completed-task" ? ("COMPLETED_TASK" as const) : ("BOUND" as const),
        legacy: true,
        completedAt: entry.completedAt
      }
    };
  });
  // An empty checkpoint marks the ledger as started even with nothing to import.
  await appendProjectEvents(root, events.length > 0 ? events : [{ type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: foldEvents([]) } }]);
}

/** History rows list at most this many paths (counts + hashes beyond it). */
const HISTORY_FILE_LIMIT = 200;
const HISTORY_DIFFSTAT_CHARS = 2000;

async function readFinalizedFiles(root: string): Promise<string[] | undefined> {
  const parsed = await readJsonFile<{ files?: unknown } | null>(fromRoot(root, devguardPaths.finalizedFiles), null);
  return Array.isArray(parsed?.files) ? parsed.files.filter((file): file is string => typeof file === "string") : undefined;
}

/**
 * TASK_CLOSED (task-owned changes + fingerprints, carried dirty work as a
 * count/hash) and COMMAND_OBSERVED for validation-like commands the task's
 * thread ran but never reported — e.g. a failing test it did not mention.
 */
async function recordTaskClosed(root: string, task: BeforeAgentTask, taskId: string, owned: string[], carried: string[], codeRoot: string = root): Promise<void> {
  const folded = foldEvents(await readProjectEvents(root));
  const reported = new Set(folded.validations.filter((entry) => entry.taskId === taskId && entry.commandKey).map((entry) => entry.commandKey));
  const lineageId = folded.tasks.find((entry) => entry.taskId === taskId)?.lineageId ?? taskId;
  // The shell's own session counts only when it IS the task's owner (a
  // watch started from some other Claude session must not lend its commands).
  const shell = identityFromShellEnv(process.env);
  const caller = shell && task.owner && toOwner(shell).threadIdHash === task.owner.threadIdHash ? shell : undefined;
  const observed = await observeCommands({ root, sinceIso: task.createdAt, caller, ownerThreadHash: task.owner?.threadIdHash, ownerProvider: task.owner?.provider }).catch(() => undefined);
  const latestByKey = new Map<string, ObservedCommand>();
  for (const command of observed ?? []) {
    if (!VALIDATION_COMMAND.test(command.command) || reported.has(command.key)) continue;
    const previous = latestByKey.get(command.key);
    if (!previous || previous.at <= command.at) latestByKey.set(command.key, command);
  }
  const commands = [...latestByKey.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, STATE_LIMITS.observedCommandsPerTask);
  const touched = await taskTouchedFiles(codeRoot, task, owned);
  const observedWorktrees = observed?.length ? await worktreesTouchedByCommands(root, observed).catch(() => []) : [];
  await appendProjectEvents(root, [
    {
      type: "TASK_CLOSED",
      taskId,
      lineageId,
      provenance: "OBSERVED",
      payload: {
        taskOwnedChanges: owned.slice(0, STATE_LIMITS.ownedFilesListed),
        taskOwnedCount: owned.length,
        // Fingerprints only for what the task actually touched (done's
        // task scope also keeps never-finalized pre-task work).
        ...(touched.length > 0 && touched.length <= STATE_LIMITS.scopeFiles ? { ownedFingerprints: await fingerprintFiles(codeRoot, touched) } : {}),
        carriedDirtyCount: carried.length,
        ...(carried.length > 0 ? { carriedDirtyHash: listHash(carried) } : {}),
        // [] = the transcript was read and no linked worktree was used;
        // absent = the task's commands could not be observed.
        ...(observed !== undefined ? { observedWorktrees } : {})
      }
    },
    ...commands.map((command) => ({
      type: "COMMAND_OBSERVED" as const,
      taskId,
      lineageId,
      provenance: "OBSERVED" as const,
      payload: { command: command.command, commandKey: command.key, ...(command.exitCode !== undefined && !command.filtered ? { exitCode: command.exitCode } : {}), observedAt: command.at }
    }))
  ]);
}

const OBSERVED_WORKTREES_LIMIT = 8;

/**
 * Linked worktrees of this repository that the task's commands ran in or
 * named (`cd X`, `git -C X`) — by Git's own worktree records, wherever they
 * live. Commands in the main tree are not listed: it is every task's default.
 */
export async function worktreesTouchedByCommands(root: string, commands: readonly ObservedCommand[]): Promise<ObservedWorktree[]> {
  const linked = await listLinkedWorktrees(root);
  if (linked.length === 0) return [];
  const byKey = new Map<string, ObservedWorktree>();
  for (const command of commands) {
    const places = new Set<string>();
    for (const dir of [command.cwd, ...(command.dirs ?? [])]) {
      const worktree = dir ? linkedWorktreeOf(linked, dir) : undefined;
      if (worktree) places.add(worktree.key);
      if (worktree && !byKey.has(worktree.key)) byKey.set(worktree.key, { worktree: worktree.key, path: worktree.path, commands: 0, lastAt: command.at });
    }
    for (const key of places) {
      const entry = byKey.get(key)!;
      entry.commands += 1;
      if (command.at > entry.lastAt) entry.lastAt = command.at;
    }
  }
  return [...byKey.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, OBSERVED_WORKTREES_LIMIT);
}

export interface RecordTaskOutcomeInput {
  root: string;
  status: TaskOutcomeStatus;
  reason?: string;
  blockedOn?: string;
  nextIntent?: string;
  supersedes?: string[];
  /** Blocker ids (`blk_…`, from the prepare `state`) this task settled. */
  resolves?: string[];
  /** A parallel task's id (parallel-tasks.ts); absent = the current task. */
  taskId?: string;
  /** Observed calling thread: one that owns a parallel task records onto it. */
  caller?: ObservedThreadIdentity;
}

export interface RecordedStateChange {
  taskId: string;
  eventId: string;
  provenance: "AGENT_REPORTED" | "USER_DECISION";
  state?: ReturnType<typeof compactVerifiedState>;
}

/**
 * The task's structured outcome — AGENT_REPORTED. Binds to the active task,
 * or (after `done`, before the next prepare) to the task just closed. Not a
 * report: bounded fields only.
 */
export async function recordTaskOutcome(input: RecordTaskOutcomeInput): Promise<RecordedStateChange & { status: TaskOutcomeStatus; unknownReferences?: string[] }> {
  if (!TASK_OUTCOME_STATUSES.includes(input.status)) throw new Error(`status must be one of: ${TASK_OUTCOME_STATUSES.join(", ")}`);
  const runtime = await readRuntimeState(input.root);
  const lane = input.taskId
    ? input.taskId !== runtime.sessionId ? await readParallelTask(input.root, input.taskId) : undefined
    : await parallelTaskForRecord(input.root, runtime, undefined, input.caller);
  if (input.taskId && input.taskId !== runtime.sessionId && !lane) throw new Error(`No open DevGuard task ${input.taskId} to attach an outcome to.`);
  const taskId = lane?.sessionId ?? runtime.sessionId;
  if (!taskId) throw new Error("No DevGuard task to attach an outcome to: call prepare_task_context first.");
  await ensureProjectLedger(input.root, runtime);
  const folded = foldEvents(await readProjectEvents(input.root));
  const supersedes = [...new Set((input.supersedes ?? []).map((value) => value.trim()).filter(Boolean))].slice(0, STATE_LIMITS.supersedes);
  const resolves = [...new Set((input.resolves ?? []).map((value) => value.trim()).filter(Boolean))].slice(0, STATE_LIMITS.supersedes);
  const unknownReferences = unknownBlockerReferences(folded, [...supersedes, ...resolves]);
  const reason = bound(input.reason, STATE_LIMITS.reason);
  const blockedOn = bound(input.blockedOn, STATE_LIMITS.blockedOn);
  const nextIntent = bound(input.nextIntent, STATE_LIMITS.nextIntent);
  const [event] = await appendProjectEvents(input.root, [{
    type: "TASK_OUTCOME_RECORDED",
    taskId,
    lineageId: folded.tasks.find((task) => task.taskId === taskId)?.lineageId ?? taskId,
    provenance: "AGENT_REPORTED",
    payload: { status: input.status, ...(reason ? { reason } : {}), ...(blockedOn ? { blockedOn } : {}), ...(nextIntent ? { nextIntent } : {}), ...(supersedes.length ? { supersedes } : {}), ...(resolves.length ? { resolves } : {}) }
  }]);
  const view = await refreshVerifiedState(input.root, runtime, taskId);
  return { taskId, eventId: event.eventId, status: input.status, provenance: "AGENT_REPORTED", state: compactVerifiedState(view), ...(unknownReferences.length ? { unknownReferences } : {}) };
}

export interface ParallelFinishResult {
  taskId: string;
  alreadyClosed: boolean;
  changedFiles: string[];
  carriedOverCount: number;
  /** Files that changed in the tree while a read-only task ran: observed, never claimed by it. */
  observedChanges?: string[];
  codeState: "KNOWN" | "UNKNOWN";
  note?: string;
}

/**
 * Closes a parallel task (parallel-tasks.ts) — and nothing else: the
 * project's current task, its runtime state, reports and handoff are not
 * touched. Its changes are what moved in its own working tree since its
 * baseline (a gone worktree is UNKNOWN, never another tree's state). The
 * close is the same TASK_CLOSED a `done` records, so the ledger, the
 * verified state and later tasks see it like any other task.
 */
export async function finishParallelTask(root: string, taskId: string): Promise<ParallelFinishResult> {
  const lane = await readParallelTask(root, taskId);
  if (!lane) {
    const closed = foldEvents(await readProjectEvents(root).catch(() => [])).tasks.find((task) => task.taskId === taskId && task.closedAt);
    if (closed) return { taskId, alreadyClosed: true, changedFiles: closed.closed?.taskOwnedChanges ?? [], carriedOverCount: closed.closed?.carriedDirtyCount ?? 0, codeState: "KNOWN" };
    throw new Error(`No open parallel task ${taskId} in this project.`);
  }
  const task = lane.currentTask;
  const code = await resolveCodeRoot(root, task.execution);
  const runtime: RuntimeState = { ...(await readRuntimeState(root)), currentTask: task, sessionId: taskId, qaResults: lane.qaResults ?? {}, pendingChangedFiles: [] };
  const { changedFiles } = code.codeRoot ? await gatherTaskChangeState(root, runtime, code) : { changedFiles: [] as string[] };
  const baseline = new Set(task.changedFilesAtCreation ?? []);
  const edited = code.codeRoot ? await baselineFilesEditedSince(code.codeRoot, task, changedFiles) : new Set<string>();
  const own = changedFiles.filter((file) => !baseline.has(file) || edited.has(file));
  const carried = changedFiles.filter((file) => baseline.has(file) && !edited.has(file));
  // A read-only task claims nothing, and neither does one that shared its
  // tree with another editing task: what moved meanwhile is reported, not owned.
  const owned = lane.readOnly || lane.sharedTree ? [] : own;
  await ensureProjectLedger(root, runtime).catch(() => undefined);
  await recordTaskClosed(root, task, taskId, owned, carried, code.codeRoot ?? root).catch(() => undefined);
  await recordTaskTelemetry(root, { event: "TASK_DONE", sessionId: taskId, completionSource: "agent-finish", parallel: true, changedFileDeltaCount: owned.length, carriedOverFileCount: carried.length, taskPreparedAt: task.createdAt });
  await removeParallelTask(root, taskId);
  return {
    taskId,
    alreadyClosed: false,
    changedFiles: owned,
    carriedOverCount: carried.length,
    ...((lane.readOnly || lane.sharedTree) && own.length > 0 ? { observedChanges: own.slice(0, 50) } : {}),
    codeState: code.codeRoot ? "KNOWN" : "UNKNOWN",
    ...(code.codeRoot ? {} : { note: `Its worktree ${task.execution?.path ?? ""} could not be found (${code.unavailable}): its changed files are UNKNOWN.` })
  };
}

export interface RecordUserDecisionInput {
  root: string;
  decision: string;
  scope?: DecisionScope;
  supersedes?: string[];
  /** Blocker ids (`blk_…`) the user put on hold: parked, not resolved. */
  parks?: string[];
  /** True only when `decision` is the user's exact words. */
  verbatim?: boolean;
  /** The task it was said in; absent = the calling thread's own task. */
  taskId?: string;
  /** Observed calling thread: a decision belongs to the task of the thread it was said in. */
  caller?: ObservedThreadIdentity;
}

/** `blk_…` references that name no known blocker (other kinds of reference are checked where they apply). */
function unknownBlockerReferences(folded: FoldedState, references: readonly string[]): string[] {
  const known = new Set(folded.tasks.map((task) => blockerIdFor(task.taskId)));
  return references.filter((reference) => reference.startsWith("blk_") && !known.has(reference));
}

/**
 * An explicit user decision that materially affects continuation (e.g. "do
 * not deploy production"). Carried, never enforced. Only for what the user
 * actually said — never inferred from casual wording.
 */
export async function recordUserDecision(input: RecordUserDecisionInput): Promise<RecordedStateChange & { decisionId: string; scope: DecisionScope; unknownReferences?: string[] }> {
  const decision = bound(input.decision, STATE_LIMITS.decision);
  if (!decision) throw new Error("decision must be a non-empty sentence the user actually stated.");
  const scope = input.scope ?? "LINEAGE";
  if (!DECISION_SCOPES.includes(scope)) throw new Error(`scope must be one of: ${DECISION_SCOPES.join(", ")}`);
  const runtime = await readRuntimeState(input.root);
  const lane = input.taskId
    ? input.taskId !== runtime.sessionId ? await readParallelTask(input.root, input.taskId) : undefined
    : await parallelTaskForRecord(input.root, runtime, undefined, input.caller);
  if (input.taskId && input.taskId !== runtime.sessionId && !lane) throw new Error(`No open DevGuard task ${input.taskId} to attach a decision to.`);
  const taskId = lane?.sessionId ?? runtime.sessionId;
  if (!taskId) throw new Error("No DevGuard task to attach a decision to: call prepare_task_context first.");
  // What the user said in one thread is never written down as another thread's task's decision.
  const caller = input.caller ? toOwner(input.caller) : undefined;
  const owner = lane || input.taskId ? undefined : runtime.currentTask?.owner;
  if (scope !== "PROJECT" && caller && owner && (caller.provider !== owner.provider || caller.threadIdHash !== owner.threadIdHash)) {
    throw new Error(`The open task ${taskId} belongs to another agent thread, so this decision was not recorded for it. Call prepare_task_context for this thread's own work first (or record it with scope PROJECT if it holds for the whole project).`);
  }
  await ensureProjectLedger(input.root, runtime);
  const folded = foldEvents(await readProjectEvents(input.root));
  const decisionId = `dec_${newEventId().slice(3, 13)}`;
  const supersedes = [...new Set((input.supersedes ?? []).map((value) => value.trim()).filter(Boolean))].slice(0, STATE_LIMITS.supersedes);
  const parks = [...new Set((input.parks ?? []).map((value) => value.trim()).filter(Boolean))].slice(0, STATE_LIMITS.supersedes);
  const unknownReferences = unknownBlockerReferences(folded, parks);
  const [event] = await appendProjectEvents(input.root, [{
    type: "USER_DECISION_RECORDED",
    taskId,
    lineageId: folded.tasks.find((task) => task.taskId === taskId)?.lineageId ?? taskId,
    provenance: "USER_DECISION",
    payload: { decisionId, decision, scope, ...(supersedes.length ? { supersedes } : {}), ...(parks.length ? { parks } : {}), ...(input.verbatim ? { verbatim: true } : {}) }
  }]);
  const view = await refreshVerifiedState(input.root, runtime, taskId);
  return { taskId, eventId: event.eventId, decisionId, scope, provenance: "USER_DECISION", state: compactVerifiedState(view), ...(unknownReferences.length ? { unknownReferences } : {}) };
}

/**
 * Recompute the projection and, when no task is open (the reports describe
 * the task just closed), re-render the Quality Report and Handoff from the
 * SAME view so all surfaces agree immediately. With a task open, its `done`
 * regenerates them.
 */
async function refreshVerifiedState(root: string, runtime: RuntimeState, focusTaskId?: string): Promise<ProjectStateView | undefined> {
  const view = await computeProjectState(root, { ...(focusTaskId ? { focusTaskId } : {}), resolveCodeStateHash: () => computeWorkingTreeContentHash(root), openTask: openTaskForProjection(root, runtime) }).catch(() => undefined);
  if (!view || runtime.currentTask) return view;
  const report = await readJsonFile<QualityReport | null>(fromRoot(root, devguardPaths.qualityReportState), null);
  if (report) {
    const locale = await refreshRuntimeLocale(root);
    // A later outcome / check / decision re-reconciles the verdict (quality-reconcile.ts),
    // and Handoff reads the same reconciled report.
    const reconciled = reconcileQualityReport(report, view);
    await writeTextFile(fromRoot(root, devguardPaths.qualityReportState), JSON.stringify(reconciled, null, 2)).catch(() => undefined);
    await writeTextFile(fromRoot(root, qualityReportPath), withVerifiedStateSection(renderQualityReport(reconciled, locale), verifiedStateMarkdown(view, locale))).catch(() => undefined);
    await generateProjectHandoff(root, { verifiedState: view }).catch(() => undefined);
  }
  return view;
}

function defaultNameForValidationKind(kind: ValidationEvidenceKind): string {
  switch (kind) {
    case "BUILD":
      return "build";
    case "TYPECHECK":
      return "typecheck";
    case "TEST":
      return "test";
    case "LINT":
      return "lint";
    case "MANUAL_QA":
      return "manual-qa";
    case "RUNTIME_SMOKE":
      return "runtime-smoke";
    default:
      return "custom";
  }
}

export async function recordValidationEvidence(input: RecordValidationEvidenceInput): Promise<QAExecutionResult> {
  const now = new Date().toISOString();
  const name = input.name?.trim() || defaultNameForValidationKind(input.kind);
  const result: QAExecutionResult = {
    name,
    kind: input.kind,
    status: input.status,
    command: input.command?.trim() ?? "",
    startedAt: now,
    completedAt: now,
    durationMs: 0,
    summary: input.summary?.trim() || undefined,
    reason: input.reason?.trim() || undefined,
    source: input.source ?? "external",
    exitCode: input.exitCode
  };
  return recordQAExecutionResult(input.root, result, input.caller, { execution: input.execution, taskId: input.taskId, workingDirectory: input.workingDirectory, executionDeclared: input.executionDeclared });
}

function resolveValidationKind(result: QAExecutionResult): ValidationEvidenceKind {
  if (result.kind) return result.kind;
  if (result.name === "build") return "BUILD";
  return "CUSTOM";
}

/**
 * Validation identity = kind + name (e.g. BUILD/"ci" and TEST/"ci" are
 * different scopes; the self-check pipeline's BUILD/"build" and its own
 * CUSTOM/"self-check" summary are different scopes even though the reader
 * used to look both up by the bare name "build"/"self-check"). Storage keys
 * MUST use this same composite identity — a bare `name` key previously let
 * two different kinds sharing a name silently overwrite each other.
 */
function validationIdentityKey(kind: ValidationEvidenceKind, name: string): string {
  return `${kind}::${name}`;
}

function findQAEntry(qaResults: Record<string, QAExecutionResult> | undefined, kind: ValidationEvidenceKind, name: string): QAExecutionResult | undefined {
  return qaResults?.[validationIdentityKey(kind, name)];
}

/**
 * Migration: older DevGuard versions stored `qaResults` keyed by bare
 * `name` only, so two entries of different kinds sharing a name could
 * collide. This normalizes any such legacy map to the current kind+name
 * keying without dropping data — if two legacy entries do collide onto the
 * same normalized identity (the original bug), the chronologically later
 * one wins, consistent with the out-of-order write rule used everywhere
 * else. Malformed/corrupt entries are skipped defensively rather than
 * crashing the read path.
 */
function normalizeQaResults(qaResults: Record<string, QAExecutionResult> | undefined): Record<string, QAExecutionResult> | undefined {
  if (!qaResults) return qaResults;
  const normalized: Record<string, QAExecutionResult> = {};
  for (const [legacyKey, entry] of Object.entries(qaResults)) {
    if (!entry || typeof entry !== "object" || typeof entry.completedAt !== "string") continue;
    const name = typeof entry.name === "string" && entry.name ? entry.name : legacyKey;
    // A result from another tree is stored beside the project's own (`…@<tree>`): keep it apart.
    const identity = validationIdentityKey(resolveValidationKind(entry), name);
    const key = legacyKey.startsWith(`${identity}@`) ? legacyKey : identity;
    const existing = normalized[key];
    if (!existing || Date.parse(entry.completedAt) >= Date.parse(existing.completedAt)) {
      normalized[key] = { ...entry, name };
    }
  }
  return normalized;
}

/**
 * Evidence provenance/freshness precedence — stronger signals always decide
 * ahead of weaker ones; a weaker signal never overrides a stronger one that
 * disagrees with it:
 *
 * 1. `codeStateHash` on both sides — the strongest signal, since it captures
 *    HEAD plus staged/unstaged/relevant-untracked content. If it differs,
 *    the evidence is stale even when `gitHead` still matches (an
 *    uncommitted edit after the evidence was recorded).
 * 2. `gitHead` on both sides (no comparable codeStateHash) — a precise,
 *    non-heuristic commit-boundary signal.
 * 3. `sessionId` on both sides (no git provenance at all) — non-git
 *    projects, or repos with no commits yet.
 * 4. No comparable signal at all on both sides — this includes legacy
 *    evidence recorded before provenance existed. DevGuard is a
 *    verification tool: a false PASS is worse than an honest
 *    "not recorded", so such evidence is treated as stale rather than
 *    assumed current. It is never deleted from the stored history — only
 *    excluded from being read as current.
 */
function isEvidenceFresh(entry: QAExecutionResult, current: { gitHead: string; codeStateHash?: string; sessionId?: string }): boolean {
  if (entry.codeStateHash && current.codeStateHash) {
    return entry.codeStateHash === current.codeStateHash;
  }
  if (entry.gitHead && current.gitHead) {
    return entry.gitHead === current.gitHead;
  }
  if (entry.sessionId && current.sessionId) {
    return entry.sessionId === current.sessionId;
  }
  return false;
}

/**
 * Internal availability model — kept distinct from the 4-state visible
 * model (PASS/FAIL/UNKNOWN/NOT_RECORDED). "Stale" evidence is real,
 * recorded evidence that simply no longer matches the current code state;
 * it is never deleted (see partitionQaResultsByFreshness), only excluded
 * from being read as current. "Unbound" evidence is real, recorded evidence
 * that was never attached to an explicit task (see QAExecutionResult.
 * taskBinding) — also never deleted, but never eligible to be read as
 * current-task verification regardless of how well its code state matches,
 * per the fail-closed contract (implicit binding-by-code-match is exactly
 * the kind of heuristic this must not do). Two dimensions, checked in
 * order — task binding first, then code-state freshness — matching:
 *   Task match? no -> unbound | yes -> Code state fresh? no -> stale | yes -> fresh
 * None of these are shown as extra visible statuses — they still render as
 * NOT_RECORDED in the main table — but the distinction is preserved
 * internally so remaining-work/diagnostic text can explain WHY something
 * isn't recorded, instead of conflating "never ran", "ran for an old code
 * state", and "ran with no active task to attribute it to".
 */
function partitionQaResultsByFreshness(
  qaResults: Record<string, QAExecutionResult> | undefined,
  current: { gitHead: string; codeStateHash?: string; sessionId?: string },
  /**
   * Verified Project State lifecycle per `kind::name@completedAt` (see
   * validationLifecycleIndex). When an entry has one, it decides freshness
   * — the projection's task/evidence-scoped rule — so every surface reads
   * the same answer; pre-0.12 entries without one keep the whole-tree rule.
   */
  lifecycle?: Map<string, Lifecycle>
): { fresh: Record<string, QAExecutionResult>; stale: Record<string, QAExecutionResult>; unbound: Record<string, QAExecutionResult> } {
  const fresh: Record<string, QAExecutionResult> = {};
  const stale: Record<string, QAExecutionResult> = {};
  const unbound: Record<string, QAExecutionResult> = {};
  for (const [key, entry] of Object.entries(qaResults ?? {})) {
    // Legacy evidence recorded before taskBinding existed has no signal
    // either way; treated as UNBOUND (never assumed current) rather than
    // crashing or silently defaulting to BOUND.
    const projected = lifecycle?.get(`${validationIdentityKey(resolveValidationKind(entry), entry.name)}@${entry.completedAt}`);
    if (entry.taskBinding === "UNBOUND" || !entry.taskBinding) {
      unbound[key] = entry;
    } else if (entry.verification === "MISMATCH") {
      // The transcript contradicts the report: never current verification.
      stale[key] = entry;
    } else if (projected ? projected === "CURRENT" || projected === "POINT_IN_TIME" : isEvidenceFresh(entry, current)) {
      fresh[key] = entry;
    } else {
      stale[key] = entry;
    }
  }
  return { fresh, stale, unbound };
}

function qaEntriesByKind(qaResults: Record<string, QAExecutionResult> | undefined, kind: ValidationEvidenceKind): QAExecutionResult[] {
  if (!qaResults) return [];
  return Object.values(qaResults).filter((result) => resolveValidationKind(result) === kind);
}

type AggregatedValidationStatus = "PASS" | "FAIL" | "UNKNOWN" | "NOT_RECORDED";

/**
 * Deterministic representative-evidence rule: among entries for the same
 * validation scope, the most recently recorded one (by completedAt) wins.
 * This applies within a single kind/name; entries under a different kind,
 * or under a different name (e.g. distinct RUNTIME_SMOKE sub-checks), are
 * never combined into one result.
 */
function latestValidationEntry(entries: QAExecutionResult[]): QAExecutionResult | undefined {
  if (entries.length === 0) return undefined;
  return entries.reduce((latest, entry) => (Date.parse(entry.completedAt) >= Date.parse(latest.completedAt) ? entry : latest));
}

function hasAnyRecordedValidationEvidence(qaResults: Record<string, QAExecutionResult> | undefined): boolean {
  return Boolean(qaResults && Object.keys(qaResults).length > 0);
}

interface ResolvedSessionTaskGoal {
  goal?: string;
  source?: "explicit-task";
  sessionId?: string;
  /**
   * True when the session lineage matches (so the goal would otherwise be
   * carried over) but the code state recorded alongside that goal no longer
   * matches the current code state — i.e. real, different work has
   * happened since this goal was captured, so it describes a DIFFERENT
   * change than whatever is being processed now. Callers must not use
   * `goal` when this is true (it is intentionally left undefined) and
   * should surface this as a state-integrity condition instead of silently
   * blending a stale task label with fresh changes/evidence.
   */
  codeStateMismatch?: boolean;
}

/**
 * Task Goal Lifetime Rule: `runtime.currentTask` is cleared by the
 * done-triggered partial reset, so on any round after the one where
 * `prepare_task_context` was called, there is no direct signal left in
 * runtime state for "we're still working on the same task". We use session
 * lineage (RuntimeState.sessionId, preserved across that reset but cleared
 * by an explicit `dev-guard reset`) as the boundary: a previously recorded
 * goal is only reused while its recorded session id still matches the
 * current one. This is the single source of truth used both when writing
 * ProjectState.lastTaskGoal (processDoneEvent) and when rendering Handoff
 * (generateProjectHandoff), so both agree on the same goal at all times.
 */
function resolveSessionTaskGoal(input: {
  currentTaskText?: string;
  runtimeSessionId?: string;
  previousGoal?: string;
  previousGoalSessionId?: string;
  /** codeStateHash recorded alongside previousGoal, if any (see
   *  ProjectState.lastTaskGoalCodeStateHash). */
  previousGoalCodeStateHash?: string;
  /** The FRESH code state at resolution time. Only passed by callers that
   *  can cheaply/correctly sample it "right now" (processDoneEvent, which
   *  always computes it anyway; resolveBeforeAgentContext's batch
   *  generators). Omitted entirely elsewhere (e.g. standalone Handoff
   *  regeneration, whose job is to redisplay the last recorded state, not
   *  to react to intervening edits) — in which case this check is a no-op
   *  and behavior is unchanged from before this field existed. */
  currentCodeStateHash?: string;
}): ResolvedSessionTaskGoal {
  const explicit = input.currentTaskText?.trim();
  if (explicit) {
    return { goal: explicit, source: "explicit-task", sessionId: input.runtimeSessionId };
  }
  const previousGoal = input.previousGoal?.trim();
  const sameSession = Boolean(
    previousGoal &&
    input.runtimeSessionId &&
    input.previousGoalSessionId &&
    input.previousGoalSessionId === input.runtimeSessionId
  );
  if (!sameSession) return {};
  const hasComparableCodeState = Boolean(input.previousGoalCodeStateHash && input.currentCodeStateHash);
  if (hasComparableCodeState && input.previousGoalCodeStateHash !== input.currentCodeStateHash) {
    return { sessionId: input.runtimeSessionId, codeStateMismatch: true };
  }
  return { goal: previousGoal, source: "explicit-task", sessionId: input.runtimeSessionId };
}

export async function refreshRuntimeLocale(root: string): Promise<DevGuardLocale> {
  const locale = await resolveDevGuardLocale(root);
  const current = await readRuntimeState(root);
  if (current.locale !== locale) {
    await writeRuntimeState(root, { ...current, locale });
  }
  return locale;
}

export async function resetRuntimeState(root: string, options: { preserveQaResults?: boolean } = {}): Promise<void> {
  let current: RuntimeState | undefined;
  if (options.preserveQaResults) {
    const loaded = await loadRuntimeFile(root);
    // The done-time partial reset keeps the session lineage and evidence; if
    // the file cannot be read it must not be replaced by an empty runtime.
    if (loaded.kind === "unreadable") {
      await logRuntimeWriteWarning(root, `runtime_write=skipped reason=unreadable_runtime_on_reset error=${quoteLogValue(loaded.error)}`);
      return;
    }
    current = loaded.kind === "ok" ? loaded.state : undefined;
  }
  await writeRuntimeState(root, {
    ...defaultRuntime,
    idleSinceAt: new Date().toISOString(),
    ...(options.preserveQaResults && current?.qaResults ? { qaResults: current.qaResults } : {}),
    // Session lineage survives the done-triggered partial reset (so goal/evidence
    // freshness can still recognize "still the same session" on the next round),
    // but is intentionally dropped on a full `dev-guard reset`, which is the
    // explicit signal that a new session/task lineage is starting.
    ...(options.preserveQaResults && current?.sessionId ? { sessionId: current.sessionId } : {})
  }, { replacePending: true });
}

export async function readProjectState(root: string): Promise<ProjectState> {
  await ensureDevguardWorkspace(root);
  return readJsonFile<ProjectState>(fromRoot(root, statePath), {});
}

export async function writeProjectState(root: string, state: ProjectState): Promise<void> {
  await ensureDevguardWorkspace(root);
  await writeAtomicTextFile(fromRoot(root, statePath), `${JSON.stringify(state, null, 2)}\n`);
}

// history.jsonl is an append-only log that grows for the lifetime of a
// project under continuous `dev-guard watch` use — one line per `done`
// cycle, forever. Reading it in full (as this used to do) to return only
// the last few records is an unbounded-memory hazard on a long-lived
// project: a multi-hundred-MB history.jsonl would be read, string-split,
// and JSON.parsed in its entirety just to discard all but `limit` records.
// Bounding the read to the tail keeps memory use proportional to `limit`,
// not to the file's total lifetime size.
const HISTORY_TAIL_READ_BYTES = 4 * 1024 * 1024;

export async function readHistoryRecords(root: string, limit = 20): Promise<HistoryRecord[]> {
  await ensureDevguardWorkspace(root);
  // Live tail first, then the rotated `.1` generation when the live file
  // is short (just after a rotation) — see artifact-retention.ts.
  return readBoundedJsonlTail<HistoryRecord>(fromRoot(root, historyPath), HISTORY_TAIL_READ_BYTES, limit);
}

/**
 * Records one change, or a batch of them with ONE read and ONE write of
 * runtime.json (the watch batches a burst such as a copied source tree: per
 * event, a multi-megabyte runtime.json was re-read and rewritten each time).
 */
export async function recordRuntimeChange(root: string, path: string | string[], options: { idleAfterMs?: number } = {}): Promise<RuntimeState> {
  const normalizedPaths = (Array.isArray(path) ? path : [path])
    .map((entry) => normalizeEventPath(root, entry))
    .filter((entry) => entry.length > 0 && !isIgnoredWatchPath(entry));
  if (normalizedPaths.length === 0) {
    return readRuntimeState(root);
  }
  const now = new Date().toISOString();
  const current = await readRuntimeState(root);
  const pendingChangedFiles = [...new Set([...current.pendingChangedFiles, ...normalizedPaths])].sort();
  const wasIdle = !current.lastStatus || current.lastStatus === "idle" || current.lastStatus === "processed";
  const next: RuntimeState = {
    ...current,
    pendingChangedFiles,
    firstChangedAt: current.firstChangedAt ?? now,
    lastChangedAt: now,
    lastChangedFile: normalizedPaths[normalizedPaths.length - 1],
    lastActivityAt: now,
    changeCountSinceIdle: wasIdle ? normalizedPaths.length : (current.changeCountSinceIdle ?? 0) + normalizedPaths.length,
    idleDeadlineAt: options.idleAfterMs ? new Date(Date.now() + options.idleAfterMs).toISOString() : current.idleDeadlineAt,
    idleSinceAt: undefined,
    lastStatus: "active"
  };
  await writeRuntimeState(root, next);
  return next;
}

export async function markRuntimeStable(root: string, diffHash: string): Promise<RuntimeState> {
  const current = await readRuntimeState(root);
  const project = await readProjectState(root);
  if (isRuntimeOlderThanProcessed(current, project.lastProcessedAt)) {
    await logRuntimeWriteWarning(root, "runtime_write=skipped reason=stale_stable_after_done");
    await writeRuntimeState(root, defaultRuntime, { replacePending: true });
    return defaultRuntime;
  }
  const next: RuntimeState = {
    ...current,
    lastStableAt: new Date().toISOString(),
    lastDiffHash: diffHash,
    idleDeadlineAt: undefined,
    idleSinceAt: current.pendingChangedFiles.length > 0 ? current.idleSinceAt : new Date().toISOString(),
    changeCountSinceIdle: current.pendingChangedFiles.length > 0 ? current.changeCountSinceIdle : 0,
    lastStatus: current.pendingChangedFiles.length > 0 ? "ready_for_done" : "idle"
  };
  await writeRuntimeState(root, next);
  return next;
}

/**
 * Delegates generated-output and DevGuard-artifact classification to the
 * shared, segment-based policy in @dev-guard/core (isGeneratedArtifactPath /
 * isDevGuardArtifactPath) so this never drifts from Project Knowledge, Code
 * Index, or changed-files filtering again — see those functions' docs for
 * why segment matching (not a `path.startsWith(".next/")`-style prefix
 * check) is required to catch a nested occurrence like
 * "apps/admin/.next/server/...".
 */
export function isIgnoredWatchPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    isDevGuardArtifactPath(normalized) ||
    isGeneratedArtifactPath(normalized) ||
    normalized.endsWith(".tsbuildinfo") ||
    /\.(png|jpe?g|gif|webp|avif|ico|svg|ttf|otf|woff2?|mp4|mov|mp3|wav|pdf|zip|gz)$/i.test(normalized)
  );
}

export interface AtomicWriteOptions {
  /** Injectable for tests (fault injection); defaults to node:fs/promises. */
  ops?: {
    writeFile: (path: string, content: string, encoding: "utf8") => Promise<unknown>;
    stat: (path: string) => Promise<unknown>;
    rename: (from: string, to: string) => Promise<unknown>;
    unlink: (path: string) => Promise<unknown>;
  };
  /** Injectable for tests so backoff never sleeps for real. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Errors already logged (or deliberately suppressed) by writeAtomicTextFile. */
const reportedWriteErrors = new WeakSet<object>();

/**
 * Bounded retry: transient errors get 3 attempts (25ms, 50ms backoff);
 * errors a short retry cannot fix (disk full, permission, read-only FS) get
 * 2 attempts with one 250ms pause — never a busy loop, never unbounded.
 */
export function atomicWriteRetryPlan(error: unknown): { attempts: number; delayMs: (attempt: number) => number } {
  return isPersistentWriteError(error)
    ? { attempts: 2, delayMs: () => 250 }
    : { attempts: 3, delayMs: (attempt) => Math.min(25 * 2 ** (attempt - 1), 1000) };
}

/**
 * create temp → write → stat → rename. The target is only ever replaced by
 * rename, so a failed write can never corrupt it. On any failure the temp
 * file THIS attempt created is unlinked (unique pid/time/random name, so it
 * can never be another writer's temp or the target); a cleanup failure never
 * masks the original error. Repeated identical failures are logged at most
 * once per WRITE_FAILURE_LOG_INTERVAL_MS, and Write Health records the
 * failing streak until the next successful write clears it.
 */
export async function writeAtomicTextFile(path: string, content: string, options: AtomicWriteOptions = {}): Promise<void> {
  const ops = options.ops ?? { writeFile, stat, rename, unlink };
  const pause = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  perfMark(`atomicWrite:${path}:mkdir-start`);
  await mkdir(dirname(path), { recursive: true });
  perfMark(`atomicWrite:${path}:mkdir-done`);
  let lastError: unknown;
  let operation = "write";
  for (let attempt = 1; ; attempt += 1) {
    const tempPath = `${path}.${process.pid}.${Date.now()}.${randomSuffix()}.tmp`;
    try {
      operation = "write";
      await ops.writeFile(tempPath, content, "utf8");
      perfMark(`atomicWrite:${path}:writeFile-done:attempt${attempt}`);
      operation = "stat";
      await ops.stat(tempPath);
      perfMark(`atomicWrite:${path}:stat-done:attempt${attempt}`);
      operation = "rename";
      await ops.rename(tempPath, path);
      perfMark(`atomicWrite:${path}:rename-done:attempt${attempt}`);
      const recovered = noteWriteSuccess(path, now());
      if (recovered) await logAtomicWriteWarning(path, recovered);
      return;
    } catch (error) {
      lastError = error;
      await ops.unlink(tempPath).catch(() => undefined);
      const plan = atomicWriteRetryPlan(error);
      if (attempt >= plan.attempts) break;
      await pause(plan.delayMs(attempt));
    }
  }
  const line = noteWriteFailure(path, operation, lastError, now());
  if (line) await logAtomicWriteWarning(path, line);
  const thrown = lastError instanceof Error ? lastError : new Error(String(lastError));
  reportedWriteErrors.add(thrown);
  throw thrown;
}

/**
 * Completion Provenance: which real trigger actually produced this
 * completion event, so Handoff can say what really happened instead of
 * unconditionally claiming the `dev-guard done` CLI command ran. Callers:
 * `index.ts` runDone -> "cli-done" (the literal CLI command, and what an
 * installed agent Stop Hook shells out to — see hooks.ts); `watch.ts`'s
 * idle-based auto-finalization -> "watch-auto-finalize" (processDoneEvent
 * called directly, no `done` command); `dashboard.ts`'s review-complete
 * endpoint -> "dashboard-review-complete". Defaults to "cli-done" for
 * backward compatibility with any existing caller (including this file's
 * own tests) that does not pass one — the previously-unconditional
 * "dev-guard done: pass" wording was already only correct for that case.
 */
/**
 * "cli-done" originally meant only "the `dev-guard done` CLI command ran,"
 * covering both a human typing it directly and a Claude/Codex Stop hook
 * shelling out to it — those two are different provenance (one a person
 * explicitly ran a command, the other an agent's session end triggered it
 * automatically) and audits could not tell them apart from completionSource
 * alone (see hook-wiring in hooks.ts: DEV_GUARD_COMPLETION_SOURCE). The
 * hook-* variants are still "the CLI command really ran" — Handoff's
 * `dev-guard done`: pass claim is still accurate for them — just attributed
 * to the real trigger instead of collapsing to "cli-done".
 */
export type CompletionSource =
  | "cli-done"
  | "hook-claude-stop"
  | "hook-codex-stop"
  | "hook-codex-notify"
  | "watch-auto-finalize"
  | "dashboard-review-complete"
  /** `dev-guard agent finish` — the agent's own explicit end of its task. */
  | "agent-finish";

/**
 * A crashed/killed process can leave the finalize lock behind forever.
 * Real finalization (diff analysis, AI enhancement, writing ~10 files)
 * takes at most a few seconds in practice; this is a generous multiple of
 * that, not a tuned budget — its only job is distinguishing "a process is
 * genuinely still finalizing" from "a process died mid-finalization."
 */
const FINALIZE_LOCK_STALE_MS = 2 * 60 * 1000;

interface FinalizeLockPayload {
  pid: number;
  startedAt: string;
}

/**
 * Filesystem-based mutex for the Idempotent Finalization Boundary (see
 * ProjectState.lastFinalizedCodeStateHash). `writeFileIfMissing` already
 * uses the OS-atomic exclusive-create flag ("wx") — the same primitive
 * `git`, `flock`-free tools, and most lock-file implementations use — so
 * two processes racing to create this file can never both "win": exactly
 * one gets "created", the other gets "exists". No daemon, no DB, no new
 * identity concept.
 */
async function acquireFinalizeLock(root: string): Promise<boolean> {
  const lockPath = fromRoot(root, devguardPaths.finalizeLock);
  const payload: FinalizeLockPayload = { pid: process.pid, startedAt: new Date().toISOString() };
  const content = JSON.stringify(payload);
  const result = await writeFileIfMissing(lockPath, content);
  if (result === "created") return true;
  // Someone else holds the lock — but if it's old enough to be abandoned
  // (the holder crashed instead of reaching the `finally` that releases
  // it), reclaim it rather than wedging finalization forever.
  const existing = await readJsonFile<FinalizeLockPayload | null>(lockPath, null);
  const ageMs = existing?.startedAt ? Date.now() - Date.parse(existing.startedAt) : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(ageMs) || ageMs <= FINALIZE_LOCK_STALE_MS) {
    return false;
  }
  await unlink(lockPath).catch(() => undefined);
  const retry = await writeFileIfMissing(lockPath, content);
  return retry === "created";
}

async function releaseFinalizeLock(root: string): Promise<void> {
  await unlink(fromRoot(root, devguardPaths.finalizeLock)).catch(() => undefined);
}

/**
 * True when `sessionId`/`codeStateHash` exactly match the last successful
 * finalization recorded in ProjectState — i.e. this completion request
 * describes nothing new. Deliberately requires BOTH identities to match
 * (not codeStateHash alone): a brand new task/session reaching the exact
 * same code state by coincidence is a real, separate completion (see
 * Scenario H in task-boundary-and-telemetry.test.js — Task A and Task B
 * must never be merged into one). Deliberately requires `codeStateHash` to
 * be a real (non-undefined) value on both sides — a non-git project, where
 * computeWorkingTreeContentHash always returns undefined, must never treat
 * `undefined === undefined` as "unchanged": there is no comparable
 * fingerprint there, so every call proceeds, same as before this existed.
 */
function isDuplicateFinalization(codeStateHash: string | undefined, sessionId: string | undefined, previous: ProjectState): boolean {
  return Boolean(
    codeStateHash &&
    sessionId &&
    previous.lastFinalizedCodeStateHash === codeStateHash &&
    previous.lastFinalizedSessionId === sessionId
  );
}

/**
 * Result for a duplicate/no-op completion request — echoes the LAST real
 * finalization's facts (so existing callers reading `changedFiles.length`/
 * `qualityVerdict`/etc. keep working unchanged) but performs none of the
 * mutating side effects a real finalization does (see
 * DoneProcessingResult.alreadyProcessed).
 */
function buildAlreadyProcessedResult(previous: ProjectState): DoneProcessingResult {
  const changedFiles = previous.lastChangedFiles ?? [];
  return {
    alreadyProcessed: true,
    changedFiles,
    taskScopedChangedFiles: undefined,
    carriedOverChangedFiles: undefined,
    areas: classifyAreas(changedFiles),
    judgments: ["No new changes since the last finalization for this task/session — duplicate completion request skipped."],
    reportPath,
    promptPath,
    historySummaryPath,
    decisionCandidatesPath,
    qualityReportPath,
    projectHandoffPath,
    readMapPath,
    codeMapPath,
    workingContextPath,
    agentBriefPath: devguardPaths.agentBrief,
    agentContextPath: devguardPaths.agentContext,
    nextClaudePromptPath: devguardPaths.nextClaudePrompt,
    projectKnowledgePath: devguardPaths.projectKnowledge,
    qualityVerdict: previous.lastQualityVerdict ?? "NEEDS_REVIEW",
    summary: previous.lastSummary ?? "",
    drift: previous.lastDrift ?? "low"
  };
}

export type CompletionOwnership = "owner" | "unverified" | "not-applicable";

function hookProvider(source: CompletionSource): ProviderName | undefined {
  if (source === "hook-codex-stop" || source === "hook-codex-notify") return "codex";
  if (source === "hook-claude-stop") return "claude";
  return undefined;
}

/**
 * Completion ownership guard. Only hook-triggered completions are checked —
 * a human or agent running `dev-guard done` is an explicit request. A hook
 * from a thread that provably does not own the current task is "foreign";
 * when ownership cannot be established either way it is "unverified" and
 * the completion proceeds (fail-open): failing closed would leave every
 * task whose owner is unobservable (CLI-prepared tasks, old hook scripts,
 * providers without thread ids) un-finalized forever, while the
 * Idempotent Finalization Boundary already bounds the damage of a wrong
 * proceed to one extra finalization.
 */
async function checkCompletionOwnership(root: string, runtime: RuntimeState, completionSource: CompletionSource, sourceThreadId: string | undefined, sessionsDir?: string): Promise<
  { verdict: "foreign"; ownerThreadHash: string; sourceThreadHash: string } | { verdict: CompletionOwnership }
> {
  const provider = hookProvider(completionSource);
  const task = runtime.currentTask;
  if (!provider || !task) return { verdict: "not-applicable" };
  if (!sourceThreadId) return { verdict: "unverified" };
  const sourceThreadHash = hashThreadId(provider, sourceThreadId.toLowerCase());
  let owner = task.owner;
  if (!owner && provider === "codex") {
    const resolution = await resolveCodexTaskOwner(root, task.createdAt, { sessionsDir }).catch(() => ({ status: "none" as const }));
    if (resolution.status === "found") {
      owner = { provider: "codex", threadIdHash: hashThreadId("codex", resolution.threadId), source: "codex-rollout" };
      await persistTaskOwner(root, task.createdAt, owner);
    }
  }
  if (!owner) return { verdict: "unverified" };
  if (owner.provider === provider && owner.threadIdHash === sourceThreadHash) return { verdict: "owner" };
  return { verdict: "foreign", ownerThreadHash: owner.threadIdHash, sourceThreadHash };
}

export async function processDoneEvent(root: string, options: { completionSource?: CompletionSource; sourceThreadId?: string; codexSessionsDir?: string } = {}): Promise<DoneProcessingResult> {
  perfMark("done:start");
  const completionSource: CompletionSource = options.completionSource ?? "cli-done";
  await ensureDevguardWorkspace(root);
  const locale = await refreshRuntimeLocale(root);
  let runtime = await readRuntimeState(root);
  // A Stop hook of a thread whose task runs as a parallel task (another
  // thread holds the current task) closes THAT task only — the current
  // task is left exactly as it is.
  const laneOfSource = await parallelTaskOfHookThread(root, runtime, completionSource, options.sourceThreadId);
  if (laneOfSource && laneOfSource.currentTask.finishBy !== "agent") {
    const closed = await finishParallelTask(root, laneOfSource.sessionId).catch(() => undefined);
    perfFlush();
    return {
      ...buildAlreadyProcessedResult(await readProjectState(root)),
      ignored: { reason: "parallel_task_closed", taskId: laneOfSource.sessionId },
      judgments: [`Closed the parallel task ${laneOfSource.sessionId} of this thread${closed ? ` (${closed.changedFiles.length} changed file(s))` : ""}; the project's current task was not touched.`]
    };
  }
  // Ownership first, before ANY mutation (session id, telemetry signal,
  // history, handoff, validation binding): a foreign thread's hook must
  // leave the current task exactly as it found it.
  const ownership = await checkCompletionOwnership(root, runtime, completionSource, options.sourceThreadId, options.codexSessionsDir);
  if (ownership.verdict === "foreign") {
    await recordTaskTelemetry(root, {
      event: "COMPLETION_IGNORED",
      sessionId: runtime.sessionId,
      completionSource,
      reason: "foreign_thread",
      ownerThreadHash: ownership.ownerThreadHash,
      sourceThreadHash: ownership.sourceThreadHash
    });
    perfFlush();
    return {
      ...buildAlreadyProcessedResult(await readProjectState(root)),
      ignored: { reason: "foreign_thread", ownerThreadHash: ownership.ownerThreadHash, sourceThreadHash: ownership.sourceThreadHash },
      judgments: ["Completion ignored: the hook came from a different agent thread than the one that started the current task. The task stays open for its own thread."]
    };
  }
  // An agent-finished task (see BeforeAgentTask.finishBy) has no Stop hook of
  // its own: an idle watch timer or a hook not proven to come from its owner
  // thread is not its end. It stays OPEN — interrupted, never auto-done.
  if (runtime.currentTask?.finishBy === "agent" && (completionSource === "watch-auto-finalize" || (hookProvider(completionSource) && ownership.verdict !== "owner"))) {
    await recordTaskTelemetry(root, { event: "COMPLETION_IGNORED", sessionId: runtime.sessionId, completionSource, reason: "awaiting_agent_finish" });
    perfFlush();
    return {
      ...buildAlreadyProcessedResult(await readProjectState(root)),
      ignored: { reason: "awaiting_agent_finish", completionSource },
      judgments: ["Completion ignored: the current task was started through `dev-guard agent start` and is closed only by its agent's `dev-guard agent finish` (or a manual `dev-guard done`). It stays open."]
    };
  }
  runtime = await readRuntimeState(root);
  if (!runtime.sessionId) {
    // A completion with no session but no open task either is, if anything,
    // a late signal for the task finalized last: keep THAT lineage (so it is
    // compared against its completion baseline) instead of minting a new
    // session that would see the whole dirty tree as its own work.
    const lineage = runtime.currentTask ? undefined : (await readProjectState(root)).postCompletionBaseline?.sessionId;
    runtime = { ...runtime, sessionId: lineage ?? generateSessionId() };
    await writeRuntimeState(root, runtime);
  }
  // Worktree-aware: the task's code is its execution worktree's (a linked
  // worktree that is gone is UNKNOWN — never the main tree's state).
  // With no task open, a late completion of a task closed in a linked
  // worktree (typically the agent's Stop hook right after its own `done`)
  // is judged in THAT worktree: the main tree's dirty files are not its
  // lineage. Before 0.16 it fell through to the main tree and finalized
  // every main-tree dirty file as the task's "follow-up" — minutes of CPU on
  // a 16K-file tree, and a wrong change set.
  const closedLinked = !runtime.currentTask ? await closedLinkedLineage(root, runtime.sessionId) : undefined;
  const taskExecution: (Pick<ExecutionWorktree, "key" | "admin" | "path"> & Partial<Pick<ExecutionWorktree, "detached" | "branch">>) | undefined = runtime.currentTask?.execution ?? closedLinked?.execution;
  const code = await resolveCodeRoot(root, taskExecution);
  const codeRoot = code.codeRoot ?? root;
  if (closedLinked && !code.codeRoot) {
    // Its worktree is gone: nothing of that lineage is left to finalize.
    await recordTaskTelemetry(root, { event: "COMPLETION_SIGNAL_RECEIVED", sessionId: runtime.sessionId, completionSource, alreadyProcessed: true, ...(ownership.verdict === "not-applicable" ? {} : { ownership: ownership.verdict }) });
    perfFlush();
    return buildAlreadyProcessedResult(await readProjectState(root));
  }
  const [currentChangeState, codeStateHash] = await Promise.all([
    gatherTaskChangeState(root, runtime, code),
    code.codeRoot ? computeWorkingTreeContentHash(code.codeRoot) : Promise.resolve(undefined)
  ]);
  perfMark("done:git+hash-complete");
  const { gitHead, changeFiles, changedFiles, diffText, gitChanges, rawChangedFiles } = currentChangeState;
  const currentGitState = { gitHead, codeStateHash, sessionId: runtime.sessionId };
  // Raw signal, recorded on every request with its outcome — this is how a
  // soak/regression test (or a real audit) tells "the Stop hook fired 12
  // times this session" apart from "12 effective finalizations happened".
  const ownershipField = ownership.verdict === "not-applicable" ? {} : { ownership: ownership.verdict };
  const recordSignal = (alreadyProcessed: boolean) =>
    recordTaskTelemetry(root, { event: "COMPLETION_SIGNAL_RECEIVED", sessionId: runtime.sessionId, completionSource, alreadyProcessed, ...ownershipField });
  // Idempotent Finalization Boundary (cheap path): a completion actor —
  // most commonly a Claude/Codex Stop hook firing on every agent turn even
  // when no file changed — can call this many times for the exact same
  // underlying work. Before paying for any of the diff/AI pipeline below,
  // check whether the (session, code state) this call would finalize was
  // already finalized by the last successful run. See
  // isDuplicateFinalization for why both identities must match.
  const preLockProjectState = await readProjectState(root);
  if (isDuplicateFinalization(codeStateHash, runtime.sessionId, preLockProjectState)) {
    await recordSignal(true);
    return buildAlreadyProcessedResult(preLockProjectState);
  }
  // Compare-and-set boundary: two completion actors (a Stop hook and a
  // concurrent manual `dev-guard done`, or a duplicate hook delivery) can
  // both reach this point having both seen "not yet finalized" above. The
  // lock makes the actual decide-and-write critical section exclusive —
  // only the winner proceeds; the loser treats this exactly like the cheap
  // duplicate case above, re-reading ProjectState (which the winner may
  // have just updated) rather than assuming it's a duplicate.
  let previousFinalizedSessionId: string | undefined;
  let followUpDelta: { changed: string[]; reverted: string[]; foreign: string[]; ownerThreadHash?: string; taskFiles?: string[] } | undefined;
  if (!(await acquireFinalizeLock(root))) {
    await recordSignal(true);
    return buildAlreadyProcessedResult(await readProjectState(root));
  }
  try {
    const postLockProjectState = await readProjectState(root);
    if (isDuplicateFinalization(codeStateHash, runtime.sessionId, postLockProjectState)) {
      await recordSignal(true);
      return buildAlreadyProcessedResult(postLockProjectState);
    }
    // Follow-up of a closed task (no task open, same lineage): its change set
    // is what moved since that task's own finalization — never the whole
    // dirty tree. Nothing moved (e.g. the code state hash changed only
    // through files outside the dirty set) is a no-op, not a follow-up.
    const completed = postLockProjectState.postCompletionBaseline;
    // A closed linked-worktree task's follow-ups happen in that worktree (codeRoot is it then, see closedLinkedLineage).
    if (!runtime.currentTask && completed && completed.sessionId === runtime.sessionId && (completed.execution ? completed.execution.key === closedLinked?.execution.key : true)) {
      const delta = await changedSinceCompletion(codeRoot, changedFiles, completed);
      followUpDelta = { ...delta, foreign: [...delta.changed, ...delta.reverted].filter((file) => !ownedByTask(completed.taskFiles ?? [], file)), ownerThreadHash: completed.ownerThreadHash, taskFiles: completed.taskFiles };
      if (followUpDelta.changed.length === 0 && followUpDelta.reverted.length === 0) {
        await recordSignal(true);
        await writeProjectState(root, { ...postLockProjectState, lastFinalizedCodeStateHash: codeStateHash });
        return buildAlreadyProcessedResult(postLockProjectState);
      }
    }
    await recordSignal(false);
    perfMark("done:lock-acquired,finalizeOnce-start");
    previousFinalizedSessionId = postLockProjectState.lastFinalizedSessionId;
    const result = await finalizeOnce();
    perfMark("done:finalizeOnce-complete");
    return result;
  } finally {
    await releaseFinalizeLock(root);
    perfFlush();
  }

  // The real finalization pipeline — unchanged from before except for the
  // lastFinalized*/alreadyProcessed bookkeeping at its edges. Kept as an
  // inner closure (rather than inlined) so the lock/duplicate-check
  // scaffolding above reads as the actual entry-point logic, not buried
  // ahead of a 300-line function body.
  async function finalizeOnce(): Promise<DoneProcessingResult> {
  // Task Boundary split: files already dirty before the active task's
  // lineage began (see BeforeAgentTask.changedFilesAtCreation) are kept
  // VISIBLE in `changedFiles` everywhere below — nothing is hidden from
  // Quality Report/Handoff — but are also called out separately so a task
  // started in an already-dirty tree does not silently read as if it
  // produced files it never touched. Undefined (not computed) when no task
  // was active this round: there is then no baseline to split against.
  const taskBaseline = runtime.currentTask?.changedFilesAtCreation;
  // A baseline file whose content changed since the task began was edited by
  // THIS task (it is task-scoped work, not leftover).
  const editedBaselineFiles = await baselineFilesEditedSince(codeRoot, runtime.currentTask, changedFiles);
  // "Carried over" means EARLIER work: a baseline file an earlier `done`
  // already reported (it is in the previous history record) and this task
  // has not edited since. A file that was dirty at prepare time but never
  // finalized is this task's own pre-prepare work and stays in scope.
  // (The list is the main tree's: a linked worktree's files are never judged by it.)
  const previouslyFinalized = new Set(taskExecution ? [] : (await readFinalizedFiles(root)) ?? (await readHistoryRecords(root, 1)).at(-1)?.changedFiles ?? []);
  const taskBaselineSet = new Set(taskBaseline ?? []);
  const isCarriedOver = (file: string) => taskBaselineSet.has(file) && previouslyFinalized.has(file) && !editedBaselineFiles.has(file);
  // A follow-up of a closed task is scoped by what changed since that
  // task's finalization (see changedSinceCompletion), not by a task baseline.
  const followUpScope = followUpDelta ? new Set(followUpDelta.changed) : undefined;
  const taskScopedChangedFiles = followUpScope ? changedFiles.filter((file) => followUpScope.has(file)) : taskBaseline ? changedFiles.filter((file) => !isCarriedOver(file)) : undefined;
  const carriedOverChangedFiles = followUpScope ? changedFiles.filter((file) => !followUpScope.has(file)) : taskBaseline ? changedFiles.filter(isCarriedOver) : undefined;
  // Task-scoped documents: Quality Report / Handoff / Next Prompt / history
  // intent describe THIS task's files only. Carried-over dirty work is kept
  // as a count + warning (judgments below) and in history, never presented
  // as the current task's change set. Without an active task there is no
  // baseline, so the full changed set is used exactly as before.
  const documentFiles = taskScopedChangedFiles ?? changedFiles;
  const documentFileSet = new Set(documentFiles);
  const documentChangeFiles = taskScopedChangedFiles ? changeFiles.filter((file) => documentFileSet.has(file.path)) : changeFiles;
  // filterDiffTextForFiles returns the WHOLE diff for an empty file list, so a
  // task with no scoped changes must get an explicitly empty diff.
  const documentDiffText = !taskScopedChangedFiles ? diffText : documentFiles.length === 0 ? "" : filterDiffTextForFiles(diffText, documentFiles);
  // Verified Project State: the closing task's owned changes enter the
  // ledger, then this round's ONE projection drives Quality Report,
  // Handoff and validation freshness alike.
  await ensureProjectLedger(root, runtime).catch(() => undefined);
  if (runtime.currentTask && runtime.sessionId) {
    await recordTaskClosed(root, runtime.currentTask, runtime.sessionId, taskScopedChangedFiles ?? [], carriedOverChangedFiles ?? [], codeRoot).catch(() => undefined);
  }
  const verifiedState = await computeProjectState(root, taskExecution
    ? { focusTaskId: runtime.sessionId, resolveCodeStateHash: () => computeWorkingTreeContentHash(root), worktreeCodeStates: { [taskExecution.key]: codeStateHash } }
    : { focusTaskId: runtime.sessionId, codeStateHash }).catch(() => undefined);
  perfMark("done:verifiedState-computed");
  const { fresh: freshQaResults, stale: staleQaResults, unbound: unboundQaResults } = partitionQaResultsByFreshness(runtime.qaResults, currentGitState, validationLifecycleIndex(verifiedState));
  const diffStat = code.codeRoot ? await getGitDiffStat(code.codeRoot).catch(() => "git diff stat unavailable") : "git diff stat unavailable";
  const [projectMarkdown, architectureMarkdown, decisionsMarkdown, tasksMarkdown, config, codeGraph] = await Promise.all([
    readTextFile(fromRoot(root, devguardPaths.project)),
    readTextFile(fromRoot(root, devguardPaths.architecture)),
    readTextFile(fromRoot(root, devguardPaths.decisions)),
    readTextFile(fromRoot(root, devguardPaths.tasks)),
    readJsonFile<DevGuardConfig>(fromRoot(root, ".devguard/config.json"), defaultConfig),
    readJsonFile<CodeGraphEntry[]>(fromRoot(root, ".devguard/code-graph.json"), [])
  ]);
  perfMark("done:diffStat+markdown-reads-complete");
  const clusters = inferDiffIntentClusters({ changedFiles: intentInputFiles(documentFiles), changeFiles: documentChangeFiles.filter((file) => !isAgentConfigPath(file.path)), diffText: documentDiffText, codeGraph });
  const checkReport = analyzeDiff({
    changedFiles: documentFiles,
    changeFiles: documentChangeFiles,
    diffText: documentDiffText,
    taskText: [tasksMarkdown, projectMarkdown, architectureMarkdown].join("\n\n"),
    rulesText: decisionsMarkdown,
    config,
    includeContextFiles: false
  });
  const updateSuggestions = generateUpdateSuggestions({
    changedFiles: documentFiles,
    changeFiles: documentChangeFiles,
    diffText: documentDiffText,
    taskMarkdown: tasksMarkdown || projectMarkdown || "No active task document.",
    rulesMarkdown: decisionsMarkdown,
    mistakesMarkdown: architectureMarkdown,
    includeContextFiles: false
  });
  const areas = classifyAreas(documentFiles);
  const judgments = buildJudgments({ areas, clusters, checkFindings: checkReport.findings.map((finding) => finding.message), architectureMarkdown, decisionsMarkdown });
  if (taskExecution) {
    judgments.unshift(
      code.codeRoot
        ? `This task worked in linked worktree ${taskExecution.path}${taskExecution.detached ? " (detached HEAD)" : taskExecution.branch ? ` (${taskExecution.branch})` : ""}: its changed files and code state are that worktree's; the main working tree's changes are not part of it.`
        : `This task's linked worktree ${taskExecution.path} could not be found (${code.unavailable}): its changed files and code state are UNKNOWN, and the main working tree's changes were not substituted.`
    );
  }
  if (followUpDelta && followUpDelta.foreign.length > 0) {
    judgments.push(
      `No task was open: ${followUpDelta.changed.length} file(s) changed since the last \`done\`, ${followUpDelta.foreign.length} of them outside the closed task's files — finalized as untasked work, not as that task's follow-up. Call prepare_task_context before starting new work. The other ${carriedOverChangedFiles?.length ?? 0} dirty file(s) were already finalized and are excluded.`
    );
  } else if (followUpDelta) {
    judgments.push(
      `Follow-up of the task closed just before: only the ${followUpDelta.changed.length} file(s) changed since its \`done\` are this round's changes${followUpDelta.reverted.length > 0 ? `; ${followUpDelta.reverted.length} file(s) returned to their committed state` : ""}. The other ${carriedOverChangedFiles?.length ?? 0} dirty file(s) were already finalized and are excluded.`
    );
  } else if (carriedOverChangedFiles && carriedOverChangedFiles.length > 0) {
    judgments.push(
      `${carriedOverChangedFiles.length} file(s) were already dirty before this task started and were not edited by it; they are carried-over work from earlier tasks and are excluded from this task's report.`
    );
  }
  const drift = clusters.mixedRisk;
  // History intent leads with the explicit task (when one is active); the
  // diff-based classification only describes this task's own files.
  const diffIntentSummary = formatInferredDiffIntentClusters(clusters);
  const summary = runtime.currentTask?.text?.trim()
    ? `TASK: ${truncateLine(runtime.currentTask.text.trim(), 120)}; ${documentFiles.length === 0 ? "no task-scoped file changes" : diffIntentSummary}`
    : diffIntentSummary;
  const previousProjectState = await readProjectState(root);
  const canonicalTaskGoal = runtime.currentTask?.text?.trim() || undefined;
  const resolvedGoal = resolveSessionTaskGoal({
    currentTaskText: canonicalTaskGoal,
    runtimeSessionId: runtime.sessionId,
    previousGoal: previousProjectState.lastTaskGoal,
    previousGoalSessionId: previousProjectState.lastTaskGoalSessionId,
    previousGoalCodeStateHash: previousProjectState.lastTaskGoalCodeStateHash,
    currentCodeStateHash: codeStateHash
  });
  // Fail-closed contract: a same-session goal whose recorded code state no
  // longer matches the current one describes DIFFERENT, older work than
  // what is actually changed right now — resolvedGoal.goal is intentionally
  // undefined in that case, so it can never be blended into this
  // documentationSummary (which is otherwise always built from the CURRENT
  // actual diff) as if it still described these changes. See
  // stateIntegrity below for how Quality Report/Handoff surface this.
  const documentationSummary = buildDocumentationSummary({
    changedFiles: documentFiles,
    diffText: documentDiffText,
    diffStat,
    taskText: [runtime.currentTask?.text ?? "", tasksMarkdown, projectMarkdown].join("\n\n"),
    canonicalGoal: resolvedGoal.goal,
    // Constraints are extracted from the resolved current-task text (the
    // explicit task, or the same session's carried-over task), never from
    // tasks.md/project.md, so an unrelated document can't be misread as a
    // constraint on the current task.
    currentTaskText: resolvedGoal.goal,
    qaResults: freshQaResults,
    staleQaResults,
    unboundQaResults
  });
  const sessionTaskGoal = resolvedGoal.goal;
  const sessionTaskGoalSource = resolvedGoal.source;
  const sessionTaskGoalSessionId = resolvedGoal.sessionId;
  // A code-state mismatch on its own only means "this done cycle followed
  // an earlier one without an explicit task re-declaration" — harmless and
  // common (see the Task Boundary Contract's documented no-boundary
  // limitation); resolvedGoal.goal is already cleared above so a stale
  // label is never shown, and buildDocumentationSummary falls back to its
  // normal file-based goal inference. It only escalates to a full
  // fail-closed report when there is ALSO real, code-state-fresh evidence
  // that was recorded with no active task (taskBinding "UNBOUND") — i.e.
  // real verification work happened that could otherwise be silently
  // misattributed to whatever task/goal ends up displayed. That specific
  // combination is exactly the reported failure mode (unrelated evidence
  // blended into a stale task's report), not "done was called twice".
  const hasFreshUnboundEvidence = Object.values(unboundQaResults).some((entry) => entry.attribution?.basis !== "ASSUMED" && isEvidenceFresh(entry, currentGitState));
  const stateIntegrity: "CONSISTENT" | "TASK_CHANGE_MISMATCH" =
    resolvedGoal.codeStateMismatch && hasFreshUnboundEvidence ? "TASK_CHANGE_MISMATCH" : "CONSISTENT";
  const unboundEvidenceCount = Object.keys(unboundQaResults).length;
  perfMark("done:documentationSummary+diffIntent-complete");
  const codeIndex = await updateCodeIndex(root, changedFiles, documentationSummary);
  perfMark("done:codeIndex-update-complete");
  const timestamp = new Date().toISOString();
  const majorChanges = inferMajorChanges({ summary, changedFiles: documentFiles, areas, diffText: documentDiffText });
  const testCandidates = await inferTestCandidates(root, { areas, changedFiles: documentFiles });
  const projectContext = summarizeProjectContext({ projectMarkdown, architectureMarkdown, decisionsMarkdown });
  const docUpdateCandidates = [updateSuggestions.summary];
  // Execution lineage of the task closing now (not of a follow-up/untasked
  // round): what its own thread ran and read during the task, plus what it built.
  const executionLineage = runtime.currentTask
    ? await collectExecutionLineage(root, {
        sinceIso: runtime.currentTask.createdAt,
        produced: taskScopedChangedFiles ?? [],
        ownerThreadHash: runtime.currentTask.owner?.threadIdHash
      }).catch(() => undefined)
    : undefined;
  perfMark("done:executionLineage-collected");
  const historyRecord: HistoryRecord = {
    id: `run_${timestamp.replace(/[-:.]/g, "").slice(0, 15)}_${hashRuntimeFiles(changedFiles).slice(0, 6)}`,
    timestamp,
    // History diet: a row never repeats thousands of carried dirty paths —
    // counts + a hash stand in for them (the full finalized set lives once,
    // overwritten, in .devguard/state/finalized-files.json).
    changedFiles: changedFiles.length <= HISTORY_FILE_LIMIT ? changedFiles : documentFiles.slice(0, HISTORY_FILE_LIMIT),
    ...(changedFiles.length > HISTORY_FILE_LIMIT ? { changedFileCount: changedFiles.length, changedFilesHash: listHash(changedFiles) } : {}),
    areas,
    diffStat: diffStat.length > HISTORY_DIFFSTAT_CHARS ? `${diffStat.slice(0, HISTORY_DIFFSTAT_CHARS)}\n… (${changedFiles.length} files; truncated)` : diffStat,
    inferredSummary: summary,
    driftCandidates: judgments,
    docUpdateCandidates,
    testCandidates,
    generatedPromptPath: promptPath,
    reportPath,
    ...(taskScopedChangedFiles ? { taskScopedChangedFiles: taskScopedChangedFiles.slice(0, HISTORY_FILE_LIMIT) } : {}),
    ...(taskScopedChangedFiles && taskScopedChangedFiles.length > HISTORY_FILE_LIMIT ? { taskScopedCount: taskScopedChangedFiles.length } : {}),
    ...(carriedOverChangedFiles ? { carriedDirtyCount: carriedOverChangedFiles.length, ...(carriedOverChangedFiles.length > 0 ? { carriedDirtyHash: listHash(carriedOverChangedFiles) } : {}) } : {}),
    ...(followUpDelta ? (followUpDelta.foreign.length > 0 ? { untasked: true } : { followUp: true }) : {}),
    ...(executionLineage ? { executionLineage } : {}),
    ...(runtime.currentTask?.workstreamContinued ? { continuesWorkstream: true } : {})
  };
  const previousHistory = await readHistoryRecords(root, 20);
  const nextHistory = [...previousHistory, historyRecord];
  const decisionCandidates = inferDecisionCandidates({ areas, changedFiles: documentFiles, judgments, summary });
  const riskDetails = buildRiskDetails({ judgments, changedFiles: documentFiles, areas });
  const nextTask = chooseNextTask({ drift, judgments, areas, changedFiles: documentFiles, testCandidates });
  let qualityReport = await assessCompletionQuality(root, {
    changedFiles: documentFiles,
    rawChangedFiles,
    areas,
    judgments,
    testCandidates,
    nextTaskTitle: nextTask.title,
    documentationSummary,
    qaResults: freshQaResults,
    stateIntegrity,
    // The actual stale goal being overridden — read directly from
    // ProjectState, not from documentationSummary (which, once the
    // mismatch clears canonicalGoal, already holds an unrelated
    // file-based fallback describing the CURRENT files instead).
    staleGoal: stateIntegrity === "TASK_CHANGE_MISMATCH" ? previousProjectState.lastTaskGoal : undefined,
    unboundEvidenceCount
  });
  perfMark("done:assessCompletionQuality-complete");
  // A state-integrity failure must render exactly the deterministic mismatch
  // explanation — never AI-polished prose that could paper over it with
  // plausible-sounding text describing facts that don't actually cohere.
  if (stateIntegrity === "CONSISTENT") {
    qualityReport = await enhanceQualityReportWithAI(root, {
      locale,
      report: qualityReport,
      changedFiles: documentFiles,
      areas,
      judgments,
      summary,
      nextTaskTitle: nextTask.title,
      projectContext,
      previousHistory,
      documentationSummary
    });
  }
  // One verdict: the change-set review reconciled with this task's outcome and checks (quality-reconcile.ts).
  qualityReport = reconcileQualityReport(
    { ...qualityReport, ...(runtime.currentTask && runtime.sessionId ? { taskId: runtime.sessionId } : {}), codeChanged: documentFiles.some((file) => /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|swift|sql|sh)$/i.test(file)) },
    verifiedState
  );
  historyRecord.qualityVerdict = qualityReport.verdict;
  await appendChangeLog(root, {
    timestamp,
    changedFiles: changedFiles.length <= HISTORY_FILE_LIMIT ? changedFiles : documentFiles.slice(0, HISTORY_FILE_LIMIT),
    ...(changedFiles.length > HISTORY_FILE_LIMIT ? { changedFileCount: changedFiles.length } : {}),
    diffSummary: documentationSummary.overview,
    relatedFiles: relatedFilesFromCodeIndex(changedFiles, codeIndex).slice(0, HISTORY_FILE_LIMIT),
    qualityVerdict: qualityReport.verdict
  });
  const reportMarkdown = renderLastRunReport({
    timestamp,
    changedFiles,
    areas,
    judgments,
    summary,
    drift,
    updateSummary: updateSuggestions.summary,
    diffStat,
    majorChanges,
    testCandidates
  });
  const historySummaryMarkdown = renderHistorySummary(nextHistory);
  const decisionCandidatesMarkdown = renderDecisionCandidates({
    timestamp,
    summary,
    candidates: decisionCandidates,
    changedFiles
  });
  const qualityReportMarkdown = withVerifiedStateSection(renderQualityReport(qualityReport, locale), verifiedStateMarkdown(verifiedState, locale));
  const promptMarkdown = renderNextPrompt({
    verifiedStatus: verifiedCompletionStatus(verifiedState),
    projectContext,
    summary,
    changedFiles: documentFiles,
    areas,
    judgments,
    drift,
    testCommands: testCandidates,
    recentHistory: nextHistory.slice(-5),
    decisionCandidates,
    riskDetails,
    nextTask,
    qualityReport
  });
  // Completion baseline for a later follow-up in this lineage (see
  // ProjectState.postCompletionBaseline). Only a task lineage has one.
  const postCompletionBaseline = runtime.currentTask || followUpDelta
    ? await buildPostCompletionBaseline(codeRoot, changedFiles, {
        ...(taskExecution ? { execution: { key: taskExecution.key, admin: taskExecution.admin, path: taskExecution.path } } : {}),
        ...(runtime.currentTask?.finishBy ? { finishBy: runtime.currentTask.finishBy } : {}),
        sessionId: runtime.sessionId ?? "",
        codeStateHash,
        ownerThreadHash: runtime.currentTask?.owner?.threadIdHash ?? followUpDelta?.ownerThreadHash,
        // Untasked work never joins the closed task's own files.
        taskFiles: followUpDelta && followUpDelta.foreign.length > 0 ? followUpDelta.taskFiles ?? [] : [...(followUpDelta?.taskFiles ?? []), ...(taskScopedChangedFiles ?? [])],
        followUpOpen: !(followUpDelta && followUpDelta.foreign.length > 0)
      })
    : undefined;
  await Promise.all([
    perfSpan("done:write:history", () => appendBoundedJsonl(fromRoot(root, historyPath), `${JSON.stringify(redactDeep(historyRecord, projectPrivacyOptions(root)))}\n`, HISTORY_RETENTION)),
    // The main tree's "already finalized" list: a linked worktree's files are not main's.
    taskExecution ? Promise.resolve() : perfSpan("done:write:finalizedFiles", () => writeTextFile(fromRoot(root, devguardPaths.finalizedFiles), JSON.stringify({ updatedAt: timestamp, files: changedFiles }))),
    perfSpan("done:write:lastRunReport", () => writeTextFile(fromRoot(root, reportPath), reportMarkdown)),
    perfSpan("done:write:historySummary", () => writeTextFile(fromRoot(root, historySummaryPath), historySummaryMarkdown)),
    perfSpan("done:write:decisionCandidates", () => writeTextFile(fromRoot(root, decisionCandidatesPath), decisionCandidatesMarkdown)),
    perfSpan("done:write:qualityReportMd", () => writeTextFile(fromRoot(root, qualityReportPath), qualityReportMarkdown)),
    // Structured sidecar for the same QualityReport object rendered above —
    // see devguardPaths.qualityReportState. Handoff reads this instead of
    // re-parsing qualityReportMarkdown, so the two documents cannot drift
    // apart from a lossy text round-trip.
    perfSpan("done:write:qualityReportState", () => writeTextFile(fromRoot(root, devguardPaths.qualityReportState), JSON.stringify(qualityReport, null, 2))),
    perfSpan("done:write:promptMd", () => writeTextFile(fromRoot(root, promptPath), promptMarkdown)),
    perfSpan("done:write:projectState", async () => writeProjectState(root, {
      ...(await readProjectState(root)),
      lastProcessedAt: new Date().toISOString(),
      lastSummary: summary,
      lastDocumentationSummary: documentationSummary,
      lastDrift: drift,
      lastQualityVerdict: qualityReport.verdict,
      lastQualityNextAction: qualityReport.nextRecommendedAction,
      lastChangedFiles: documentFiles,
      lastTaskGoal: sessionTaskGoal,
      lastTaskGoalSource: sessionTaskGoalSource,
      lastTaskGoalSessionId: sessionTaskGoalSessionId,
      // What code state sessionTaskGoal actually describes, so a future
      // same-session carryover can detect when real work has moved on past
      // it (see resolveSessionTaskGoal). Stamped even when the goal itself
      // was cleared by a mismatch, so the cleared state is itself a clean,
      // consistent baseline for the next round.
      lastTaskGoalCodeStateHash: codeStateHash,
      lastReportPath: reportPath,
      lastPromptPath: promptPath,
      lastHandoffPath: projectHandoffPath,
      // Idempotent Finalization Boundary marker — see
      // isDuplicateFinalization. Stamped as part of the SAME ProjectState
      // write as everything else above, so a concurrent reader (another
      // process racing for the finalize lock) never observes a state where
      // history/handoff/quality already reflect this run but this marker
      // does not yet (or vice versa).
      lastFinalizedSessionId: runtime.sessionId,
      lastFinalizedCodeStateHash: codeStateHash,
      ...(runtime.currentTask ? { lastTaskOwnerThreadHash: runtime.currentTask.owner?.threadIdHash, lastClosedTaskGoal: runtime.currentTask.text } : {}),
      // A taskless finalization outside any task lineage ends the follow-up window.
      postCompletionBaseline
    })),
    perfSpan("done:write:resetRuntimeState", () => resetRuntimeState(root, { preserveQaResults: true }))
  ]);
  perfMark("done:history+reports+projectState-write-complete");
  const ensuredProjectKnowledge = await ensureProjectKnowledge(root);
  perfMark("done:ensureProjectKnowledge-complete");
  if (ensuredProjectKnowledge.warning) {
    judgments.push(`Project Knowledge refresh skipped: ${ensuredProjectKnowledge.warning}`);
  }
  // Single Resolution Path (mirrors prepareTaskContext above): load the
  // shared raw inputs and resolve the task/file context ONCE here, instead
  // of letting readMap/codeMap/workingContext/agentBrief each independently
  // reload state.json/runtime.json/history/code-index and re-run
  // resolveBeforeAgentContext's full Code Index ranking. Read AFTER the
  // history/projectState/runtime writes above (not before), so this still
  // observes the same post-reset runtime/state these generators have always
  // read — only the redundant re-computation is removed, not the ordering.
  const resumeRaw = await loadResumeRawInputs(root);
  const resumeContext = resolveResumeContext(resumeRaw);
  perfMark("done:resumeContext-resolved");
  await Promise.all([
    // This IS the completion event — Handoff reports which real trigger
    // produced it (see handoffVerificationLines / CompletionSource).
    generateProjectHandoff(root, { completionSource, verifiedState }),
    generateReadMap(root, resumeRaw, resumeContext),
    generateCodeMap(root, resumeRaw, resumeContext),
    generateWorkingContext(root, resumeRaw, resumeContext),
    generateAgentBrief(root, resumeRaw, resumeContext),
    generateAgentContext(root, resumeRaw, resumeContext),
    generateNextClaudePrompt(root)
  ]);
  perfMark("done:artifact-generation-complete");
  // TASK_DONE marks the ONE finalization that closes a task. A later
  // finalization in the same lineage with no task open (edits made after
  // `dev-guard done`, caught by the next Stop hook) is real work and is
  // still finalized, but it is a follow-up, not a second completion.
  const isFollowUp = !runtime.currentTask && Boolean(runtime.sessionId) && previousFinalizedSessionId === runtime.sessionId;
  const isUntasked = Boolean(followUpDelta && followUpDelta.foreign.length > 0);
  // Thread usage when the task closes, for task-growth history (boundary headroom).
  const pressureAtDone = runtime.currentTask?.owner ? await observeThreadPressure({ owner: runtime.currentTask.owner }).catch(() => undefined) : undefined;
  await recordTaskTelemetry(root, {
    ...(pressureAtDone?.observedInputTokens && pressureAtDone.contextWindow ? { observedInputTokens: pressureAtDone.observedInputTokens, contextWindow: pressureAtDone.contextWindow } : {}),
    event: isUntasked ? "UNTASKED_FINALIZED" : isFollowUp ? "TASK_FOLLOWUP_FINALIZED" : "TASK_DONE",
    sessionId: runtime.sessionId,
    completionSource,
    changedFileDeltaCount: taskScopedChangedFiles?.length,
    carriedOverFileCount: carriedOverChangedFiles?.length,
    taskPreparedAt: runtime.currentTask?.createdAt,
    firstChangeObservedAt: runtime.firstChangedAt
  });
  if (!isFollowUp && (completionSource === "hook-claude-stop" || completionSource === "hook-codex-stop" || completionSource === "hook-codex-notify")) {
    await recordTaskTelemetry(root, { event: "HOOK_DONE_TRIGGERED", sessionId: runtime.sessionId, completionSource });
  }
  return {
    alreadyProcessed: false,
    changedFiles,
    taskScopedChangedFiles,
    carriedOverChangedFiles,
    areas,
    judgments,
    reportPath,
    promptPath,
    historySummaryPath,
    decisionCandidatesPath,
    qualityReportPath,
    projectHandoffPath,
    readMapPath,
    codeMapPath,
    workingContextPath,
    agentBriefPath: devguardPaths.agentBrief,
    agentContextPath: devguardPaths.agentContext,
    nextClaudePromptPath: devguardPaths.nextClaudePrompt,
    projectKnowledgePath: devguardPaths.projectKnowledge,
    qualityVerdict: qualityReport.verdict,
    summary,
    drift
  };
  } // end finalizeOnce
}

/** The parallel task owned by the hook's source thread, when that thread does not own the current task. */
async function parallelTaskOfHookThread(root: string, runtime: RuntimeState, completionSource: CompletionSource, sourceThreadId: string | undefined): Promise<ParallelTaskState | undefined> {
  const provider = hookProvider(completionSource);
  if (!provider || !sourceThreadId) return undefined;
  const threadIdHash = hashThreadId(provider, sourceThreadId.toLowerCase());
  const owner = runtime.currentTask?.owner;
  if (owner && owner.provider === provider && owner.threadIdHash === threadIdHash) return undefined;
  return parallelTaskOwnedBy(root, { provider, threadIdHash });
}

/**
 * The closed task of this session lineage, when it worked in a linked
 * worktree and no task is open: its late completions belong to that tree.
 */
async function closedLinkedLineage(root: string, sessionId: string | undefined): Promise<{ execution: NonNullable<PostCompletionBaseline["execution"]> } | undefined> {
  if (!sessionId) return undefined;
  const completed = (await readProjectState(root)).postCompletionBaseline;
  return completed?.execution && completed.sessionId === sessionId ? { execution: completed.execution } : undefined;
}

async function buildPostCompletionBaseline(root: string, changedFiles: string[], identity: { sessionId: string; codeStateHash?: string; ownerThreadHash?: string; taskFiles: string[]; followUpOpen: boolean; execution?: PostCompletionBaseline["execution"]; finishBy?: "agent" }): Promise<PostCompletionBaseline> {
  // Files only: a directory has no content hash, and a watcher-reported
  // directory entry that later disappears is not a change.
  const all = await withoutDirectories(root, changedFiles);
  const files = all.slice(0, POST_COMPLETION_BASELINE_LIMIT);
  const hashes = await hashWorkingFiles(root, files);
  return {
    sessionId: identity.sessionId,
    completedAt: new Date().toISOString(),
    ...(identity.codeStateHash ? { codeStateHash: identity.codeStateHash } : {}),
    ...(identity.ownerThreadHash ? { ownerThreadHash: identity.ownerThreadHash } : {}),
    fileHashes: Object.fromEntries(files.map((file) => [file, hashes[file] ?? MISSING_FILE_HASH])),
    taskFiles: [...new Set(identity.taskFiles)].slice(0, POST_COMPLETION_BASELINE_LIMIT),
    ...(identity.followUpOpen ? {} : { followUpOpen: false }),
    ...(identity.execution ? { execution: identity.execution } : {}),
    ...(identity.finishBy ? { finishBy: identity.finishBy } : {}),
    ...(all.length > files.length ? { unrecorded: all.length - files.length } : {})
  };
}

/**
 * What moved since a task's finalization: dirty files that are new or whose
 * content (or existence) differs from the completion baseline, and baseline
 * files that are no longer dirty (returned to their committed state).
 */
async function changedSinceCompletion(root: string, changedFiles: string[], baseline: PostCompletionBaseline): Promise<{ changed: string[]; reverted: string[] }> {
  const recorded = baseline.fileHashes;
  const files = await withoutDirectories(root, changedFiles);
  const known = files.filter((file) => recorded[file] !== undefined);
  const now = await hashWorkingFiles(root, known);
  const current = new Set(files);
  // Past the baseline's cap a file may simply be unrecorded: changed only if modified after completion.
  const unrecordedButOld = baseline.unrecorded ? await notModifiedSince(root, files.filter((file) => recorded[file] === undefined), baseline.completedAt) : new Set<string>();
  // Baselines written before directories were excluded can hold a directory
  // entry, and older ones an ephemeral generated file (`__pycache__/*.pyc`)
  // a run created and later deleted; neither "returned to its committed state".
  const reverted = await withoutDirectories(root, Object.keys(recorded).filter((file) => !current.has(file) && !isIgnoredWatchPath(file)));
  return {
    changed: files.filter((file) => (recorded[file] === undefined ? !unrecordedButOld.has(file) : recorded[file] !== (now[file] ?? MISSING_FILE_HASH))),
    reverted
  };
}

/** Files (relative to root) whose mtime is not after `sinceIso`: they were already there, unchanged since then. */
async function notModifiedSince(root: string, files: string[], sinceIso: string): Promise<Set<string>> {
  const since = Date.parse(sinceIso);
  const old = new Set<string>();
  if (!Number.isFinite(since)) return old;
  const BATCH = 256;
  for (let index = 0; index < files.length; index += BATCH) {
    const batch = files.slice(index, index + BATCH);
    const stats = await Promise.all(batch.map((file) => stat(join(root, file)).catch(() => undefined)));
    batch.forEach((file, position) => {
      const info = stats[position];
      if (info && info.mtimeMs <= since) old.add(file);
    });
  }
  return old;
}

/**
 * Whether a file changed after `done` belongs to the closed task: one of its
 * own files, a new file beside them (same directory, not the repository
 * root — e.g. a validation artifact written next to the task's output), or
 * at the root a file sharing a task file's stem (`f-validation.json` ↔
 * `f.js`). Anything else is different work.
 */
function ownedByTask(taskFiles: string[], file: string): boolean {
  if (taskFiles.includes(file)) return true;
  const dir = posixDirname(file);
  if (dir !== "." && taskFiles.some((own) => posixDirname(own) === dir)) return true;
  const stem = (path: string) => path.split("/").pop()!.split(/[-._]/)[0].toLowerCase();
  return dir === "." && stem(file).length > 0 && taskFiles.some((own) => posixDirname(own) === "." && stem(own) === stem(file));
}

function posixDirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "." : path.slice(0, index);
}

/** Drops paths that are directories on disk (deleted paths stay: a deletion is a change). */
async function withoutDirectories(root: string, paths: string[]): Promise<string[]> {
  const isDirectory = await Promise.all(paths.map((path) => stat(fromRoot(root, path)).then((info) => info.isDirectory(), () => false)));
  return paths.filter((_, index) => !isDirectory[index]);
}

async function baselineFilesEditedSince(root: string, task: BeforeAgentTask | undefined, changedFiles: string[]): Promise<Set<string>> {
  const before = task?.changedFileHashesAtCreation;
  const baselineFiles = task?.changedFilesAtCreation;
  if (!before || !baselineFiles?.length) return new Set();
  const baselineSet = new Set(baselineFiles);
  const candidates = changedFiles.filter((file) => baselineSet.has(file));
  if (candidates.length === 0) return new Set();
  const now = await hashWorkingFiles(root, candidates);
  // A file with a recorded hash whose content now differs (or that is now
  // gone) was edited by this task. Files with no recorded hash (directories,
  // or a hashing failure) stay carried over — the conservative default.
  return new Set(candidates.filter((file) => before[file] !== undefined && before[file] !== now[file]));
}

// Agent/tool configuration files (.claude/, .codex/, .mcp.json, AGENTS.md,
// CLAUDE.md, .devguard/) describe the tooling, not the project's work; they
// must not drive the history intent classification.
function isAgentConfigPath(file: string): boolean {
  return /^(?:\.claude\/|\.codex\/|\.devguard\/|\.mcp\.json$|AGENTS\.md$|CLAUDE\.md$)/.test(file);
}

function intentInputFiles(files: string[]): string[] {
  return files.filter((file) => !isAgentConfigPath(file));
}

// History lines shown to agents carry the diff intent only; the "TASK: …"
// prefix is a past session's goal and must never read as current work.
function historyIntentOnly(summary: string): string {
  return summary.replace(/^TASK: .*?; (?=INTENT:|no task-scoped)/, "");
}

function truncateLine(value: string, max: number): string {
  const single = value.replace(/\s+/g, " ");
  return single.length > max ? `${single.slice(0, max - 3)}...` : single;
}

export async function prepareBeforeAgentContext(root: string, task: string, continueCurrentTask = false): Promise<BeforeAgentPreparationResult> {
  const result = await prepareTaskContext({ root, task, persistTask: true, continueCurrentTask });
  return {
    task: result.task,
    source: result.source,
    readMapPath: result.readMapPath,
    codeMapPath: result.codeMapPath,
    workingContextPath: result.workingContextPath,
    agentBriefPath: result.agentBriefPath,
    agentContextPath: result.agentContextPath,
    nextClaudePromptPath: result.nextClaudePromptPath
  };
}

// Stamps the workstream link onto the task that passed the gate — never onto
// a newer task that replaced it in the meantime.
async function persistTaskWorkstream(root: string, taskCreatedAt: string): Promise<void> {
  const onDisk = await readRuntimeState(root);
  if (!onDisk.currentTask || onDisk.currentTask.createdAt !== taskCreatedAt || onDisk.currentTask.workstreamContinued) return;
  await writeRuntimeState(root, { ...onDisk, currentTask: { ...onDisk.currentTask, workstreamContinued: true } });
}

// Stamps a lazily resolved owner onto the task it was resolved for — never
// onto a newer task that replaced it in the meantime.
async function persistTaskOwner(root: string, taskCreatedAt: string, owner: ProviderThreadOwner): Promise<void> {
  const onDisk = await readRuntimeState(root);
  if (!onDisk.currentTask || onDisk.currentTask.createdAt !== taskCreatedAt || onDisk.currentTask.owner) return;
  await writeRuntimeState(root, { ...onDisk, currentTask: { ...onDisk.currentTask, owner } });
}

/**
 * Thread Pressure for a validation response: the thread observable in
 * this process (Claude Code session env), else the current task's owner.
 */
export async function currentThreadPressure(root: string, caller?: ObservedThreadIdentity): Promise<ThreadPressure> {
  const runtime = await readRuntimeState(root);
  return observeThreadPressure({ identity: caller, owner: runtime.currentTask?.owner });
}

export interface ThreadStateForAgent {
  status: ThreadPressure["status"];
  reason: string;
  /** At a task boundary only: does a typical next task still fit (see taskBoundaryHeadroom)? */
  boundary?: Pick<BoundaryHeadroom, "status" | "reason">;
  /**
   * Present only for SOON / NEW_THREAD observed on the CALLING thread
   * itself, freshly at this call: the sentence to end the task's final
   * user reply with. Never derived from another thread or an older read.
   */
  userNotice?: string;
}

/**
 * Fresh thread state for the agent making this call. The notice is only
 * attached when the observation is of the caller's own thread (provider-
 * reported identity); a fallback to the task owner's thread (caller
 * unknown) reports status only, since it may be a different thread.
 */
export async function threadStateForAgent(root: string, caller?: ObservedThreadIdentity, options: { taskBoundary?: boolean } = {}): Promise<ThreadStateForAgent> {
  const pressure = await currentThreadPressure(root, caller);
  const locale = await resolveDevGuardLocale(root).catch(() => "en-US" as DevGuardLocale);
  // At the task boundary (the agent's own `dev-guard done`), a thread under
  // the in-task SOON line can still be too full for a typical next task.
  // The next task is unknown here, so the boundary is a headroom risk, not a
  // forecast: it can raise LOW to SOON ("start the next large task in a fresh
  // thread") but never to NEW_THREAD — that stays with observed usage
  // (≥75%) and with the task-aware check at the next prepare_task_context.
  const boundary = options.taskBoundary && pressure.status !== "UNKNOWN"
    ? taskBoundaryHeadroom({ ratio: pressureRatio(pressure), recentGrowth: await recentTaskGrowth(root) })
    : undefined;
  const escalate = boundary && (boundary.status === "SOON" || boundary.status === "NEW_THREAD") && pressure.status === "LOW";
  const status: ThreadPressure["status"] = escalate ? "SOON" : pressure.status;
  const userNotice = caller ? threadUserNotice(status, locale) : undefined;
  return {
    status,
    reason: escalate ? `${pressure.reason} Task boundary: ${boundary.reason}` : pressure.reason,
    ...(boundary ? { boundary: { status: boundary.status, reason: boundary.reason } } : {}),
    ...(userNotice ? { userNotice } : {})
  };
}

function pressureRatio(pressure: ThreadPressure): number | undefined {
  return pressure.observedInputTokens && pressure.contextWindow ? pressure.observedInputTokens / pressure.contextWindow : undefined;
}

/**
 * Observed per-task growth (share of the window) of the most recent completed
 * tasks, from DevGuard's own telemetry. One sample per task: the start
 * (TASK_PREPARED/REPLACED, or a TASK_CONTINUED that re-opens a lineage after
 * its TASK_DONE) paired with that task's own TASK_DONE, which consumes it. A
 * TASK_CONTINUED inside an open task (resume after an interruption) keeps
 * the original start. A later task in the same lineage is therefore never
 * measured from an earlier task's start. A start or end without an observed
 * reading yields no sample — never a guess.
 */
export async function recentTaskGrowth(root: string, limit = 8): Promise<number[]> {
  const events = await readTaskTelemetry(root, 2000).catch(() => []);
  const open = new Map<string, { tokens?: number; window?: number }>();
  const growth: number[] = [];
  for (const event of events) {
    if (!event.sessionId) continue;
    const reading = { tokens: event.observedInputTokens, window: event.contextWindow };
    if (event.event === "TASK_PREPARED" || event.event === "TASK_REPLACED" || (event.event === "TASK_CONTINUED" && !open.has(event.sessionId))) {
      open.set(event.sessionId, reading);
    } else if (event.event === "TASK_DONE") {
      const start = open.get(event.sessionId);
      open.delete(event.sessionId);
      if (start?.tokens && start.window && event.observedInputTokens && event.observedInputTokens > start.tokens) growth.push((event.observedInputTokens - start.tokens) / start.window);
    }
  }
  return growth.slice(-limit);
}

export async function prepareTaskContext(input: PrepareTaskContextInput): Promise<PreparedTaskContextResult> {
  perfMark("prepare:start");
  const { root, task, persistTask = true, continueCurrentTask = false, caller, observeCodexOwner = false, parallel } = input;
  await ensureDevguardWorkspace(root);
  perfMark("prepare:ensureWorkspace-done");
  // Privacy (privacy.ts): the task text is masked once, here, before it is
  // stored anywhere (runtime, ledger, history, prompts) or compared.
  const requestedText = redactSensitive(task.trim(), projectPrivacyOptions(root));
  if (!requestedText) throw new Error("--task requires a non-empty task description.");
  const onDisk = await readRuntimeState(root);
  // A parallel task sees the project as if no task were current: its own
  // lane (when continued) stands where the current task would.
  const lane = parallel?.laneId ? await readParallelTask(root, parallel.laneId) : undefined;
  if (parallel?.laneId && !lane) throw new Error(`No open parallel task ${parallel.laneId} in this project.`);
  const current: RuntimeState = parallel ? { ...onDisk, currentTask: lane?.currentTask, sessionId: lane?.sessionId, qaResults: lane?.qaResults ?? {} } : onDisk;
  // Closed-task invariant (resolveCurrentTaskState): a continue of a task
  // that was already closed never reopens its id — it starts a NEW task
  // linked to it (continues / continue-request). Checked whenever the
  // runtime still names a task or a continue was asked for.
  const sessionState = current.sessionId && (continueCurrentTask || current.currentTask) ? await resolveCurrentTaskState(root, current) : {};
  const continuesClosed = continueCurrentTask ? sessionState.closed : undefined;
  // A bare "continue the current work" names nothing to route by. It is
  // expanded (DERIVED, deterministic) with the goal of the task it
  // continues, so routing, the workstream gate and the ledger lineage all
  // follow that task instead of starting from nothing.
  const previousGoal = (!continueCurrentTask || continuesClosed) && current.sessionId && isContinueRequest(requestedText)
    ? current.currentTask?.text ?? (await readProjectState(root)).lastClosedTaskGoal
    : undefined;
  const continuedGoal = previousGoal?.includes(" — continuing: ") ? previousGoal.slice(previousGoal.lastIndexOf(" — continuing: ") + 15) : previousGoal;
  const text = continuedGoal ? `${requestedText.replace(/[.\s]+$/, "")} — continuing: ${truncateLine(continuedGoal, 400)}` : requestedText;
  // Shallow tier input (every project path, no content), enumerated
  // concurrently with the git baseline below.
  const enumerationPromise = enumerateProjectFiles(root).catch(() => undefined);
  perfMark("prepare:readRuntimeState-done");
  // Task boundary contract: `prepare_task_context` is the one explicit signal
  // DevGuard has for "a task is starting." A bare call ALWAYS starts a new
  // task/session lineage, regardless of what the task text says — two calls
  // with identical text are two distinct tasks unless the caller explicitly
  // asks to continue. This deliberately does not compare task text: text
  // equality is neither necessary (the same task's wording can legitimately
  // change between calls) nor sufficient (two unrelated tasks can share
  // wording, e.g. "Run milestone verification") to prove task identity.
  const isContinuing = continueCurrentTask && Boolean(current.sessionId) && !continuesClosed;
  // Explicit user inputs: validated paths only (never the prompt). A
  // continuing call without new ones keeps the lineage's own.
  // A bare continuation (or one of a closed task) inherits the continued task's user-named inputs.
  const inheritedInputs = (continuedGoal || continuesClosed) && !input.explicitInputs?.length ? await taskExplicitInputs(root, current.sessionId) : [];
  const explicitResolution = await resolveExplicitInputs(root, input.explicitInputs?.length ? input.explicitInputs : inheritedInputs, isExcludedContextPath);
  const explicitInputs = explicitResolution.accepted.length > 0 || input.explicitInputs?.length
    ? explicitResolution.accepted
    : isContinuing ? current.currentTask?.explicitInputs ?? [] : [];
  // Task Boundary Baseline: snapshot "what was already dirty before this
  // task touched anything," so a LATER task started in the same dirty
  // working tree doesn't silently inherit files left over from earlier,
  // already-finished work as if they belonged to it too (see
  // DoneProcessingResult.carriedOverChangedFiles). A continuing call keeps
  // the lineage's ORIGINAL baseline — recapturing it on every continue
  // would make the baseline creep forward and hide the task's own earlier
  // files as "carried over" from itself.
  // Call-scope single resolution: the working-tree content hash (a full
  // `git add -A` pass) is needed by both the task baseline and the
  // validation summary. Nothing this call writes is part of it (.devguard is
  // excluded), so it is resolved at most once per call — never cached across
  // calls.
  // Worktree-aware: a task in a linked worktree takes its baseline and code
  // state from that worktree (the caller resolved it just now); main's
  // dirty files and the watch's pending list are not its work.
  const execution = input.execution ?? (isContinuing ? current.currentTask?.execution : undefined);
  const code = input.execution ? { codeRoot: input.execution.absPath } : await resolveCodeRoot(root, execution);
  let codeStatePromise: Promise<{ gitHead: string; codeStateHash?: string }> | undefined;
  const codeStateOnce = () => (codeStatePromise ??= codeStateAt(code.codeRoot));
  const baseline = isContinuing && current.currentTask
    ? {
        changedFilesAtCreation: current.currentTask.changedFilesAtCreation,
        codeStateHashAtCreation: current.currentTask.codeStateHashAtCreation,
        changedFileHashesAtCreation: current.currentTask.changedFileHashesAtCreation
      }
    : await (async () => {
        const [{ changedFiles: baselineChangedFiles }, { codeStateHash: baselineCodeStateHash }] = await Promise.all([
          gatherTaskChangeState(root, current, code).finally(() => perfMark("prepare:baseline-changes")),
          codeStateOnce().finally(() => perfMark("prepare:baseline-code-state"))
        ]);
        const baselineHashes = code.codeRoot ? await hashWorkingFiles(code.codeRoot, baselineChangedFiles) : {};
        perfMark("prepare:baseline-file-hashes");
        return { changedFilesAtCreation: baselineChangedFiles, codeStateHashAtCreation: baselineCodeStateHash, changedFileHashesAtCreation: baselineHashes };
      })();
  const currentTask: BeforeAgentTask = {
    text,
    source: "explicit-before-agent-input",
    createdAt: new Date().toISOString(),
    changedFilesAtCreation: baseline.changedFilesAtCreation,
    codeStateHashAtCreation: baseline.codeStateHashAtCreation,
    changedFileHashesAtCreation: baseline.changedFileHashesAtCreation,
    ...(explicitInputs.length > 0 ? { explicitInputs } : {}),
    ...(isContinuing && current.currentTask?.workstreamContinued ? { workstreamContinued: true } : {}),
    ...(input.finishBy === "agent" || (isContinuing && current.currentTask?.finishBy === "agent") ? { finishBy: "agent" as const } : {}),
    ...(execution ? { execution } : {}),
    ...(caller ? { owner: toOwner(caller) } : isContinuing && current.currentTask?.owner ? { owner: current.currentTask.owner } : {})
  };
  perfMark("prepare:baseline-computed");
  const taskTransition: "new" | "continued" | "replaced" = isContinuing ? "continued" : current.currentTask && !sessionState.closed ? "replaced" : "new";
  const sessionId = isContinuing && current.sessionId ? current.sessionId : generateSessionId();
  const runtimeWithTask = { ...current, currentTask, sessionId };
  if (parallel) {
    const now = new Date().toISOString();
    await writeParallelTask(root, {
      version: 1,
      sessionId,
      currentTask,
      qaResults: isContinuing ? lane?.qaResults : undefined,
      ...(parallel.readOnly || lane?.readOnly ? { readOnly: true } : {}),
      ...(input.agent ? { agent: input.agent } : lane?.agent ? { agent: lane.agent } : {}),
      startedAt: isContinuing && lane ? lane.startedAt : currentTask.createdAt,
      lastSeenAt: now
    });
  } else {
    await writeRuntimeState(root, runtimeWithTask);
  }
  perfMark("prepare:writeRuntimeState-done");
  // Codex never tells an MCP server which thread is calling; its own
  // rollout record of this very call is the observable owner. Resolved
  // concurrently with context building and awaited only at the end.
  const ownerPromise: Promise<ProviderThreadOwner | undefined> = currentTask.owner || !observeCodexOwner || !persistTask
    ? Promise.resolve(currentTask.owner)
    : resolveCodexTaskOwner(root, currentTask.createdAt)
        .then((resolution) => (resolution.status === "found" ? { provider: "codex" as const, threadIdHash: hashThreadId("codex", resolution.threadId), source: "codex-rollout" as const } : undefined))
        .catch(() => undefined);
  try {
    const hydratedIndex = await hydrateCodeIndex(root);
    perfMark("prepare:hydrateCodeIndex-done");
    // Single Resolution Path: load the shared raw inputs and resolve the
    // task/file context ONCE for this call, instead of each of the four
    // before-agent renderers (and this function, again, afterward)
    // independently re-reading state.json/runtime.json/history/code-index
    // and re-running resolveBeforeAgentContext. generateAgentContext and
    // generateNextClaudePrompt keep their own extra reads (quality report,
    // decisions, project.md) — those aren't part of this shared bag.
    const loaded = await loadResumeRawInputs(root, runtimeWithTask, hydratedIndex);
    perfMark("prepare:loadResumeRawInputs-done");
    const raw = { ...loaded, codeIndex: await withShallowCandidates(root, loaded.codeIndex, text, await enumerationPromise) };
    perfMark("prepare:shallowCandidates-done");
    const context = resolveResumeContext(raw);
    perfMark("prepare:resolveResumeContext-done");
    const codeIndex = raw.codeIndex;
    // DG-01 explicit path hint: a real, existing file the task text names
    // directly must survive even if the Code Index does not know it yet —
    // placed first so it is never pushed out by the slice(0, 8) cutoff.
    // Resolved here (before the artifact Promise.all) since it has no
    // dependency on that step's output — only on text/root, already
    // available — so it can run concurrently with artifact generation
    // instead of serially after it.
    const pathHintsPromise = resolveExplicitTaskPathHints(text, root);
    // Call-scope memo (see indexedReadCandidates) shared by generateCodeMap
    // and the structuredFiles step below: both independently rank the same
    // overlapping files' read ranges from the same (context.summary,
    // per-file content) — this avoids redoing that ranking twice per file.
    const readCandidatesCache = new Map<string, CodeIndexSymbol[]>();
    // The fallback documents describe the project's CURRENT task: a
    // parallel task never rewrites them (its plan is in its own payload).
    const [readMapPath, codeMapPath, workingContextPath, agentBriefPath, agentContextPath, nextClaudePromptPath, pathHints] = await Promise.all(parallel
      ? [devguardPaths.readMap, devguardPaths.codeMap, devguardPaths.workingContext, devguardPaths.agentBrief, devguardPaths.agentContext, devguardPaths.nextClaudePrompt, pathHintsPromise] as const
      : [
          generateReadMap(root, raw, context),
          generateCodeMap(root, raw, context, readCandidatesCache),
          generateWorkingContext(root, raw, context),
          generateAgentBrief(root, raw, context),
          generateAgentContext(root, raw, context),
          generateNextClaudePrompt(root),
          pathHintsPromise
        ] as const);
    perfMark("prepare:fallbackArtifacts-generated");
    perfMark("prepare:pathHints-resolved");
    // Tier A: what the user named — explicit inputs, then paths in the task text.
    const explicitSet = new Set(explicitInputs);
    const taskPathHints = pathHints.filter((file) => !explicitSet.has(file));
    const tierA = [...explicitInputs, ...taskPathHints];
    const rankedFiles = readableContextFiles(context.files, context.summary, codeIndex, context.filesResolved).filter((file) => !tierA.includes(file));
    perfMark("prepare:readableContextFiles-ranked");
    const contents = new Map<string, string>();
    const contentOf = async (file: string) => {
      if (!contents.has(file)) contents.set(file, await readTextFile(fromRoot(root, file)).catch(() => ""));
      return contents.get(file) ?? "";
    };
    const build = async (file: string) => preparedTaskContextFile(file, context.summary, codeIndex, await contentOf(file), tierA.includes(file), readCandidatesCache);
    const ranked = capReferenceOnlyFiles(rankedFiles, context.summary, []).slice(0, SUGGESTED_FILE_LIMIT);
    const firstPass = await Promise.all([...tierA, ...ranked].map(build));
    assignFileRoles(firstPass, context.summary, codeIndex, tierA, context.workstreamPrior ?? []);
    perfMark("prepare:roles-assigned");
    // Tier B: one hop of references out of the structured documents the
    // agent will read anyway (user inputs and routed TARGETs).
    const referenceSources = await Promise.all(
      firstPass.filter((file) => file.role === "TARGET" && isStructuredDocument(file.path)).map(async (file) => ({ path: file.path, content: await contentOf(file.path) }))
    );
    const references = await planReferences(root, referenceSources, {
      planned: new Set(firstPass.map((file) => file.path)),
      taskText: text,
      isExcluded: isExcludedContextPath
    });
    const referenceFiles = await Promise.all(references.map(async (reference) => {
      const file = await build(reference.path);
      file.role = reference.namedByTask ? "TARGET" : "CANDIDATE";
      file.source = "reference";
      file.reason = `Referenced by ${reference.sources[0]}${reference.sources.length > 1 ? ` (+${reference.sources.length - 1} more)` : ""} at \`${reference.at}\`.`;
      return file;
    }));
    perfMark("prepare:references-planned");
    // Tier C: the previous same-workstream task's execution lineage.
    const sameWorkstream = Boolean(context.summary && workstreamGateBySummary.get(context.summary));
    if (sameWorkstream && persistTask && !currentTask.workstreamContinued) {
      currentTask.workstreamContinued = true;
      await persistTaskWorkstream(root, currentTask.createdAt);
    }
    const lineagePlan = await planExecutionLineage(root, previousExecutionLineage(raw.records), {
      planned: new Set([...firstPass, ...referenceFiles].map((file) => file.path)),
      anchors: [...tierA, ...firstPass.filter((file) => file.role === "TARGET").map((file) => file.path)],
      taskText: text,
      sameWorkstream,
      isExcluded: isExcludedContextPath
    });
    const lineageFiles = await Promise.all(lineagePlan.map(async (entry) => {
      const file = await build(entry.path);
      file.role = entry.target ? "TARGET" : "CANDIDATE";
      file.source = "execution-lineage";
      file.reason = `${entry.kind === "executed" ? "Executed" : entry.kind === "produced" ? "Written" : "Read"} by ${entry.older ? "an earlier execution step" : "the previous task"} in this workstream.`;
      return file;
    }));
    perfMark("prepare:lineage-planned");
    const structuredFiles = selectPlannedFiles({ firstPass, referenceFiles, lineageFiles, explicitInputs, taskPathHints, prior: context.workstreamPrior });
    for (const file of structuredFiles) applyWholeFilePlan(file, contents.get(file.path) ?? "");
    perfMark("prepare:structuredFiles-built");
    const trusts = structuredFiles.map((file) => contextTrustForFile(file.path, codeIndex.files[file.path], undefined, "en-US"));
    const coverageGaps = preparedTaskCoverageGaps(structuredFiles, context.summary);
    // Instruction Authority first: an obsolete user-level "read DevGuard
    // markdown first" block is why agents pass stale handoff files as inputs.
    const instructionWarnings = legacyInstructionWarnings(await detectLegacyGlobalInstructions().catch(() => []));
    const knowledgeWarning = knowledgeFreshnessWarning(await assessKnowledgeFreshness(root, { checkFingerprint: false }).catch(() => ({ exists: false, fingerprintStale: false, staleInputs: [] })));
    const warnings = [...instructionWarnings, ...explicitResolution.warnings, ...preparedTaskWarnings(structuredFiles, codeIndex), ...(knowledgeWarning ? [knowledgeWarning] : [])];
    const resumeCost = await measureResumeBundleCost(root);
    perfMark("prepare:measureResumeBundleCost-done");
    const owner = await ownerPromise;
    if (owner && !currentTask.owner) {
      currentTask.owner = owner;
      await persistTaskOwner(root, currentTask.createdAt, owner);
    }
    const threadPressure = await observeThreadPressure({ identity: caller, owner });
    perfMark("prepare:threadPressure-observed");
    const boundary = !isContinuing && threadPressure.observedInputTokens && threadPressure.contextWindow
      ? taskBoundaryHeadroom({ ratio: threadPressure.observedInputTokens / threadPressure.contextWindow, recentGrowth: await recentTaskGrowth(root), nextTaskText: text })
      : undefined;
    const rollover = computeRolloverAssessment({
      changedFileCount: runtimeWithTask.pendingChangedFiles.length,
      qaResultCount: currentSessionQaCount(runtimeWithTask),
      taskCreatedAt: runtimeWithTask.currentTask?.createdAt,
      threadPressure,
      reusedThreadForNewWorkstream: Boolean(
        !isContinuing && owner && raw.state.lastTaskOwnerThreadHash === owner.threadIdHash && (context.workstreamPrior ?? []).length === 0
      )
    });
    // Verified Project State: a new task enters the ledger, then the ONE
    // projection every surface shares is computed for this call.
    if (persistTask) {
      await ensureProjectLedger(root, current).catch(() => undefined);
      if (!isContinuing) {
        const continuesBy = current.sessionId ? (continuedGoal || continuesClosed ? "continue-request" as const : sameWorkstream ? "workstream" as const : undefined) : undefined;
        await recordTaskStarted(root, { taskId: sessionId, text, previousTaskId: continuesBy ? current.sessionId : undefined, continuesBy, at: currentTask.createdAt, explicitInputs, ownerThread: owner?.threadIdHash, ...(execution ? { execution: executionRecord(execution) } : {}), ...(input.agent ? { agent: input.agent } : {}), ...(currentTask.finishBy ? { finishBy: currentTask.finishBy } : {}), ...(parallel ? { parallel: parallel.readOnly ? "read-only" as const : "edit" as const } : {}) }).catch(() => undefined);
      }
    }
    // A parallel task's projection is computed for its own payload only: the
    // stored projection stays the current task's.
    const writeProjection = persistTask && !parallel;
    const verifiedState = await computeProjectState(root, execution
      ? { write: writeProjection, resolveCodeStateHash: () => computeWorkingTreeContentHash(root), worktreeCodeStates: { [execution.key]: (await codeStateOnce()).codeStateHash }, openTask: openTaskForProjection(root, runtimeWithTask) }
      : { write: writeProjection, resolveCodeStateHash: async () => (await codeStateOnce()).codeStateHash, openTask: openTaskForProjection(root, runtimeWithTask) }).catch(() => undefined);
    perfMark("prepare:verifiedState-done");
    const lifecycle = validationLifecycleIndex(verifiedState);
    const validation = await buildPreparedTaskValidationSummary(root, runtimeWithTask, codeStateOnce(), lifecycle);
    perfMark("prepare:validationSummary-done");
    const openValidation = previousTaskOpenValidation(runtimeWithTask, lifecycle);
    const carriedOverDirtyFiles = currentTask.changedFilesAtCreation?.length ?? 0;
    const nextAction = preparedNextAction(structuredFiles, openValidation, verifiedState);
    const result: PreparedTaskContextResult = {
      task: text,
      source: currentTask.source,
      taskSource: "explicit",
      projectRoot: root,
      indexFreshness: aggregateFreshness(trusts),
      coverage: aggregateCoverage(trusts),
      coverageGaps,
      taskId: sessionId,
      files: structuredFiles,
      constraints: await preparedTaskConstraints(root, context.summary),
      warnings: [...warnings, ...coverageGaps],
      validation,
      contextFiles: {
        agentBrief: devguardPaths.agentBrief,
        readMap: readMapPath,
        codeMap: codeMapPath,
        workingContext: workingContextPath,
        agentContext: devguardPaths.agentContext,
        nextClaudePrompt: nextClaudePromptPath
      },
      resumeCost,
      rollover,
      nextAction,
      scope: {
        carriedOverDirtyFiles,
        ...(carriedOverDirtyFiles > 0
          ? { warning: `${carriedOverDirtyFiles} file(s) were already dirty before this task (earlier work). Do not edit or revert them unless this task requires it; they are excluded from this task's report.` }
          : {})
      },
      openValidation,
      readPlan: buildReadPlan(structuredFiles, contents, explicitResolution, input.explicitInputs?.length ?? 0),
      ...(boundary ? { boundary } : {}),
      ...(verifiedState ? { verifiedState } : {}),
      readMapPath,
      codeMapPath,
      workingContextPath,
      agentBriefPath,
      agentContextPath,
      nextClaudePromptPath
    };
    const payload = toAgentContextPayload(result);
    await recordTaskTelemetry(root, {
      event: taskTransition === "continued" ? "TASK_CONTINUED" : taskTransition === "replaced" && !parallel ? "TASK_REPLACED" : "TASK_PREPARED",
      sessionId,
      ...(parallel ? { parallel: true } : {}),
      candidateFileCount: structuredFiles.length,
      estimatedResumeTokens: resumeCost.totalEstimatedTokens,
      rolloverStatus: rollover.status,
      threadPressure: threadPressure.status,
      ...(threadPressure.observedInputTokens && threadPressure.contextWindow ? { observedInputTokens: threadPressure.observedInputTokens, contextWindow: threadPressure.contextWindow } : {}),
      ownerSource: currentTask.owner?.source,
      providedFiles: structuredFiles.map((file) => file.path).slice(0, 16),
      explicitInputCount: explicitInputs.length,
      referenceFileCount: referenceFiles.filter((file) => structuredFiles.includes(file)).length,
      plannedInitialTokens: result.readPlan.required.estimatedTokens,
      providedTargets: structuredFiles.filter((file) => file.role === "TARGET").map((file) => file.path),
      providedRangeCount: structuredFiles.reduce((sum, file) => sum + file.ranges.length, 0),
      mcpPayloadTokens: estimateTokens(JSON.stringify(payload))
    });
    // Canonical task state for the dashboard's Task card — the same payload
    // the agent received, so the dashboard never re-derives it independently.
    if (persistTask && !parallel) {
      await writeTextFile(fromRoot(root, devguardPaths.taskContextState), JSON.stringify({ sessionId, preparedAt: currentTask.createdAt, ...payload })).catch(() => undefined);
    }
    return result;
  } finally {
    // persistTask:false revert bug (found via a real PartnerFlow smoke
    // check, not a synthetic test): writeRuntimeState's default write path
    // merges onto whatever is CURRENTLY on disk via `{...onDisk, ...state}`
    // (see mergeRuntimeStateForWrite) — plain object spread only overwrites
    // a key when the incoming object actually HAS that key, even with an
    // undefined value. `current` here was read back when it may have had
    // no `currentTask`/`sessionId` property at all (a brand new project, or
    // simply no task active yet), so spreading it as-is left the on-disk
    // `currentTask`/`sessionId` this call just wrote completely unmerged
    // and therefore un-reverted — the "non-persisting" call persisted
    // anyway. Spelling both out as explicit own keys (even when undefined)
    // forces the merge to actually clear them back to the pre-call state.
    if (!persistTask && !parallel) await writeRuntimeState(root, { ...current, currentTask: current.currentTask, sessionId: current.sessionId });
    perfFlush();
  }
}

/** Out-of-index files read lazily per call when their path matches the task. */
const SHALLOW_CANDIDATE_LIMIT = 6;

/**
 * Two-tier routing for repositories larger than the deep Code Index: the
 * best path-level matches OUTSIDE the deep index (see rankShallowCandidates)
 * are read now and added to THIS call's in-memory index as ordinary entries,
 * so the normal ranking, role assignment and range planning decide whether
 * they matter. Nothing is written back — the on-disk deep index keeps its
 * representative budget. When every match is already deep-indexed (any repo
 * the deep index fully covers), the index is returned unchanged.
 */
async function withShallowCandidates(root: string, index: CodeIndex, task: string, enumeration: ProjectFileList | undefined): Promise<CodeIndex> {
  if (!enumeration || enumeration.files.length === 0) return index;
  const taskTokens = new Set([...meaningfulRankingTokens(task), ...[...explicitCodeTokens(task)].map((token) => normalizeCodeToken(token))]);
  const candidates = rankShallowCandidates(enumeration.files, taskTokens, {
    limit: SHALLOW_CANDIDATE_LIMIT,
    skip: (path) => Boolean(index.files[path]) || !isIndexableSourceFile(path) || isExcludedContextPath(path) || isBuildOutputPath(path)
  });
  if (candidates.length === 0) return index;
  const contents = await Promise.all(candidates.map((candidate) => readIndexableFileContent(root, candidate.path).catch(() => undefined)));
  const added: Record<string, CodeIndexFile> = {};
  candidates.forEach((candidate, position) => {
    const content = contents[position];
    if (content?.trim()) added[candidate.path] = buildCodeIndexFile(candidate.path, content);
  });
  return Object.keys(added).length > 0 ? { ...index, files: { ...index.files, ...added } } : index;
}

/** Ranked (non-explicit) suggestions per call — the long-standing 8-file budget. */
const SUGGESTED_FILE_LIMIT = 8;
/** Routed (Code Index) code CANDIDATEs kept per plan; routed documents are never CANDIDATEs. */
const ROUTED_CANDIDATE_LIMIT = 3;
/** From this many explicit inputs on, the user's list is the reading list: ranked files become CANDIDATEs. */
const EXPLICIT_READING_LIST = 3;

function isExcludedContextPath(path: string): boolean {
  return isIgnoredWatchPath(path) || isDevguardManagedDocPath(path) || /^\.devguard\//.test(path);
}

/**
 * One canonical plan, by authority tier: explicit user inputs and task-
 * named paths (all kept), then — within the suggestion budget — the
 * previous step's own artifacts, one-hop references, routed TARGETs and
 * routed CANDIDATEs. Generic suggestions never take a slot ahead of a
 * stronger tier.
 */
function selectPlannedFiles(input: { firstPass: PreparedTaskContextFile[]; referenceFiles: PreparedTaskContextFile[]; lineageFiles?: PreparedTaskContextFile[]; explicitInputs: string[]; taskPathHints: string[]; prior?: string[] }): PreparedTaskContextFile[] {
  const explicit = new Set(input.explicitInputs);
  const taskPaths = new Set(input.taskPathHints);
  const tierA = input.firstPass.filter((file) => explicit.has(file.path) || taskPaths.has(file.path));
  for (const file of tierA) {
    file.role = "TARGET";
    file.source = explicit.has(file.path) ? "explicit-user-input" : "task-path";
    if (explicit.has(file.path)) file.reason = `Named by the user as a required input. ${file.reason}`.trim();
  }
  tierA.sort((a, b) => Number(!explicit.has(a.path)) - Number(!explicit.has(b.path)));
  const readingList = input.explicitInputs.length >= EXPLICIT_READING_LIST;
  const ranked = input.firstPass.filter((file) => !tierA.includes(file));
  if (readingList) for (const file of ranked) if (file.role === "TARGET") file.role = "CANDIDATE";
  const prior = new Set(input.prior ?? []);
  const namedReferences = input.referenceFiles.filter((file) => file.role === "TARGET");
  const otherReferences = input.referenceFiles.filter((file) => file.role !== "TARGET");
  const order = readingList
    ? [...namedReferences, ...ranked.filter((file) => prior.has(file.path)), ...otherReferences, ...ranked.filter((file) => !prior.has(file.path))]
    : [...namedReferences, ...ranked.filter((file) => file.role === "TARGET"), ...otherReferences, ...ranked.filter((file) => file.role !== "TARGET")];
  const slots = readingList ? Math.max(3, SUGGESTED_FILE_LIMIT - input.explicitInputs.length) : Math.max(0, SUGGESTED_FILE_LIMIT - tierA.length);
  // Routed (Code Index) CANDIDATEs are the weakest tier. On a large
  // project, 2026-11-24→12-06: 397 routed code candidates were read 4 times, 318
  // routed document candidates never. Keep a few code ones; a document only
  // when it is a TARGET (those were read: 24 of 120).
  let routedCandidates = 0;
  const kept = order.filter((file) => {
    if (file.role !== "CANDIDATE" || file.source) return true;
    if (!isCodeOrConfig(file.path)) return false;
    routedCandidates += 1;
    return routedCandidates <= ROUTED_CANDIDATE_LIMIT;
  });
  order.splice(0, order.length, ...kept);
  // Execution lineage (tier C) has its own bounded slots: it never pushes
  // out user inputs, direct previous artifacts or references, and generic
  // suggestions never push it out.
  const lineage = (input.lineageFiles ?? []).filter((file) => !tierA.some((planned) => planned.path === file.path));
  const planned = [...tierA, ...lineage, ...order.filter((file) => !lineage.some((entry) => entry.path === file.path)).slice(0, slots)];
  return planned.sort((a, b) => roleRank(a.role) - roleRank(b.role));
}

/** A small TARGET document is planned as one WHOLE_FILE read instead of sections it would be re-read for anyway. */
function applyWholeFilePlan(file: PreparedTaskContextFile, content: string): void {
  const lineCount = content.replace(/\n+$/, "").split(/\r?\n/).length;
  const coversWhole = file.ranges.length === 1 && file.ranges[0].startLine === 1 && file.ranges[0].endLine >= lineCount;
  if (coversWhole) {
    file.ranges[0].kind = "WHOLE_FILE";
    return;
  }
  const plannedScript = SCRIPT_RANGE_FILE.test(file.path) && (file.source === "execution-lineage" || file.source === "reference");
  if ((file.role !== "TARGET" && !plannedScript) || !wholeFileEligible(file.path, content)) return;
  file.ranges = [{
    startLine: 1,
    endLine: lineCount,
    label: `WHOLE_FILE (${lineCount} lines, ~${estimateRangeTokens(content, [{ startLine: 1, endLine: lineCount }])} est. tokens)`,
    confidence: "High",
    reason: "Small document: read it once, whole.",
    kind: "WHOLE_FILE"
  }];
}

/** Planned initial reading: TARGET ranges as delivered (up to 3 each), CANDIDATEs' first range. Characters / 4, not provider tokens. */
function buildReadPlan(files: PreparedTaskContextFile[], contents: Map<string, string>, explicit: { accepted: string[]; warnings: string[] }, requested: number): PreparedReadPlan {
  const estimate = (file: PreparedTaskContextFile, count: number) => {
    const content = contents.get(file.path) ?? "";
    const ranges = file.ranges.slice(0, count);
    return ranges.length > 0 ? estimateRangeTokens(content, ranges) : estimateRangeTokens(content, [{ startLine: 1, endLine: Number.MAX_SAFE_INTEGER }]);
  };
  const targets = files.filter((file) => file.role === "TARGET");
  const candidates = files.filter((file) => file.role === "CANDIDATE");
  return {
    required: { files: targets.length, estimatedTokens: targets.reduce((sum, file) => sum + estimate(file, 3), 0) },
    ifNeeded: { files: candidates.length, estimatedTokens: candidates.reduce((sum, file) => sum + estimate(file, 1), 0) },
    explicitInputs: { captured: explicit.accepted.length, rejected: Math.max(0, requested - explicit.accepted.length) },
    references: files.filter((file) => file.source === "reference").length
  };
}

// Constraints for the MCP result, each tagged with its source ([task] from
// the task text, [project config] from .devguard/config.json protectedPaths).
// Never a fixed default list.
async function preparedTaskConstraints(root: string, summary: DocumentationSummary | undefined): Promise<string[]> {
  const config = await readJsonFile<DevGuardConfig>(fromRoot(root, ".devguard/config.json"), defaultConfig);
  const fromTask = summary?.excludedAreas ?? [];
  const fromConfig = (config.protectedPaths ?? []).slice(0, 4).map((path) => `protected path: ${path} — change only if the task requires it [project config]`);
  const lines = [...fromTask, ...fromConfig];
  return lines.length > 0 ? lines : ["No task-specific exclusions were stated."];
}

// Rollover counts only THIS task's recorded validations. Counting every
// result ever stored made the signal permanently ROLL_OVER_RECOMMENDED once
// a project had accumulated 13+ results, regardless of the current session.
export function currentSessionQaCount(runtime: RuntimeState): number {
  if (!runtime.sessionId) return 0;
  return Object.values(runtime.qaResults ?? {}).filter((entry) => entry.sessionId === runtime.sessionId).length;
}

function previousTaskOpenValidation(runtime: RuntimeState, lifecycle?: Map<string, Lifecycle>): string[] {
  // A result the projection marks SUPERSEDED is settled, never "open". (A
  // STALE failure may still be unresolved, so it stays.)
  const settled = (entry: QAExecutionResult) => lifecycle?.get(`${validationIdentityKey(resolveValidationKind(entry), entry.name)}@${entry.completedAt}`) === "SUPERSEDED";
  const others = Object.values(runtime.qaResults ?? {}).filter((entry) => entry.sessionId && entry.sessionId !== runtime.sessionId && !settled(entry));
  if (others.length === 0) return [];
  const latest = others.reduce((a, b) => (Date.parse(b.completedAt) > Date.parse(a.completedAt) ? b : a));
  const sameSession = Object.fromEntries(
    others.filter((entry) => entry.sessionId === latest.sessionId && entry.status !== "PASS").map((entry) => [`${entry.kind}::${entry.name}`, entry])
  );
  return canonicalValidationLines(sameSession, 3).map((line) => line.replace(/^- /, ""));
}

function preparedNextAction(files: PreparedTaskContextFile[], openValidation: string[], view?: ProjectStateView): string {
  const targets = files.filter((file) => file.role === "TARGET");
  const first = targets[0];
  const listed = targets.slice(0, 4).map((file) => `${file.path}${file.ranges[0] ? `:${file.ranges[0].startLine}-${file.ranges[0].endLine}` : ""}`).join(", ");
  const start = first
    ? `Read the TARGET ranges first (${listed}${targets.length > 4 ? `, +${targets.length - 4} more TARGETs` : ""}), then implement; open CANDIDATE files only if needed.`
    : files.some((file) => file.role === "CANDIDATE")
      ? "No high-confidence target: open only the CANDIDATE that best matches the task, or search one specific area."
      : "No routed file — read the task's explicitly named files, then search only for the concrete gap.";
  // A previous task's STOP/BLOCK still in force is stated as what it is: a
  // stop, not an unresolved failure — and not a promise that nothing is wrong
  // behind it. A parked one is not this task's action at all.
  const previous = view?.outcome && !view.outcome.isCurrentTask ? view.outcome : undefined;
  if (previous && (previous.status === "STOPPED" || previous.status === "BLOCKED") && view?.activeBlockers.some((blocker) => blocker.taskId === previous.taskId)) {
    const detail = previous.blockedOn ? ` on ${previous.blockedOn}` : previous.reason ? `: ${previous.reason}` : "";
    return `Previous task ${previous.status}${truncateLine(detail, 160)} (a recorded stop; see state). ${start}`;
  }
  return openValidation.length > 0 ? `Previous task left unresolved: ${openValidation[0].replace(/[.\s]+$/, "")}. Check whether it affects this task. ${start}` : start;
}

/** TASK_STARTED: a new task joins its predecessor's lineage only when it continues it (workstream gate or a bare "continue" request). */
/** The task the runtime's session last held, once it was closed (see resolveCurrentTaskState). */
export interface ClosedTaskRef {
  taskId: string;
  closedAt?: string;
  /** Its latest outcome status, when one was recorded. */
  outcome?: TaskOutcomeStatus;
  /** Execution worktree key ("" = the project's main working tree), as the ledger keeps it. */
  worktreeKey: string;
  /** Project-relative worktree path, for messages. */
  worktreePath?: string;
  explicitInputs?: string[];
}

/**
 * Closed-task invariant: whether the runtime's task is really open. A task
 * the ledger closed (TASK_CLOSED), or the session the last finalization
 * closed (ProjectState.lastFinalizedSessionId), is closed for good — a
 * `runtime.currentTask` still left for it is not an open task, so it is
 * never continued in place, retried, reported unfinished or finished again.
 * Whatever outcome it closed with (PASS, FAIL, STOPPED, BLOCKED, UNKNOWN).
 */
export async function resolveCurrentTaskState(root: string, runtime: RuntimeState): Promise<{ open?: BeforeAgentTask; closed?: ClosedTaskRef }> {
  const taskId = runtime.sessionId;
  const current = runtime.currentTask?.text?.trim() ? runtime.currentTask : undefined;
  if (!taskId) return {};
  const [folded, project] = await Promise.all([
    readProjectEvents(root).then((events) => foldEvents(events)).catch(() => undefined),
    readProjectState(root).catch(() => undefined)
  ]);
  const task = folded?.tasks.find((entry) => entry.taskId === taskId);
  const baseline = project?.postCompletionBaseline?.sessionId === taskId ? project.postCompletionBaseline : undefined;
  const closed = Boolean(task?.closedAt) || project?.lastFinalizedSessionId === taskId;
  if (!closed) return current ? { open: current } : {};
  // The ledger's own record of where the task worked; the completion
  // baseline or the left-over runtime task only when the ledger lacks it.
  const worktreeKey = task ? task.worktree ?? "" : baseline ? baseline.execution?.key ?? "" : current?.execution?.key ?? "";
  const worktreePath = [baseline?.execution, current?.execution].find((execution) => execution && execution.key === worktreeKey)?.path;
  return {
    closed: {
      taskId,
      ...(task?.closedAt ? { closedAt: task.closedAt } : baseline ? { closedAt: baseline.completedAt } : {}),
      ...(task?.outcomes.at(-1) ? { outcome: task.outcomes.at(-1)!.status } : {}),
      worktreeKey,
      ...(worktreePath ? { worktreePath } : {}),
      ...(task?.explicitInputs?.length ? { explicitInputs: task.explicitInputs } : {})
    }
  };
}

async function taskExplicitInputs(root: string, taskId: string | undefined): Promise<string[]> {
  if (!taskId) return [];
  return foldEvents(await readProjectEvents(root)).tasks.find((task) => task.taskId === taskId)?.explicitInputs ?? [];
}

async function recordTaskStarted(root: string, input: { taskId: string; text: string; previousTaskId?: string; continuesBy?: "workstream" | "continue-request"; at: string; explicitInputs?: readonly string[]; ownerThread?: string; execution?: ExecutionRecord; agent?: AgentAttribution; finishBy?: "agent"; parallel?: "edit" | "read-only" }): Promise<void> {
  const folded = input.previousTaskId ? foldEvents(await readProjectEvents(root)) : undefined;
  const lineageId = input.previousTaskId ? folded?.tasks.find((task) => task.taskId === input.previousTaskId)?.lineageId ?? input.previousTaskId : input.taskId;
  await appendProjectEvents(root, [{
    type: "TASK_STARTED",
    taskId: input.taskId,
    lineageId,
    provenance: "OBSERVED",
    timestamp: input.at,
    payload: {
      task: bound(input.text, STATE_LIMITS.taskText) ?? "",
      ...(input.previousTaskId ? { continues: input.previousTaskId, continuesBy: input.continuesBy } : {}),
      ...(input.ownerThread ? { ownerThread: input.ownerThread } : {}),
      ...(input.explicitInputs?.length ? { explicitInputs: input.explicitInputs.slice(0, 30) } : {}),
      ...(input.execution ? { execution: input.execution } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.finishBy ? { finishBy: input.finishBy } : {}),
      ...(input.parallel ? { parallel: input.parallel } : {})
    }
  }]);
}

// --- TARGET vs CANDIDATE --------------------------------------------------

const workstreamPriorBySummary = new WeakMap<DocumentationSummary, Set<string>>();
/** The workstream gate passed (same workstream as the previous task), whether or not prior files survived filtering. */
const workstreamGateBySummary = new WeakMap<DocumentationSummary, boolean>();
/** Previous-task artifacts the new task referenced directly by identifier — ranked above plain continuity. */
const workstreamDirectBySummary = new WeakMap<DocumentationSummary, Set<string>>();
const TARGET_LIMIT = 3;
const TARGET_SCORE_RATIO = 0.6;
const RARE_TOKEN_WEIGHT = 0.55;

/**
 * A file type that only weakly signals relevance for this task: docs for a
 * non-docs task, tests for a task that never mentions tests, UI files for a
 * non-UI task. Not excluded — only unable to become TARGET without a strong
 * signal (see hasStrongTargetSignal).
 */
function isLowSignalForTask(file: string, summary: DocumentationSummary): boolean {
  const taskText = taskRoutingText(summary);
  if (/(^|\/)README(?:\.[\w-]+)?\.md$|\.mdx?$|(^|\/)docs\//i.test(file)) return !summary.changeTypes.includes("Docs") && !/\b(?:readme|docs?|documentation|design|plan|report)\b|문서|설계/i.test(taskText);
  if (/\.(?:test|spec)\.[\w]+$|(^|\/)(?:tests?|__tests__)\//i.test(file)) return !/\b(?:tests?|spec|coverage)\b|테스트/i.test(taskText);
  if (/\.(?:tsx|jsx|vue|svelte)$|(^|\/)components\//i.test(file)) return !summary.changeTypes.includes("UI");
  return false;
}

/**
 * Strong evidence that a file is a task TARGET: same-workstream continuity,
 * an identifier-shaped task token used in the file (exact or contained), or
 * a RARE task word in its path (rarity from the Code Index; any overlap when
 * the index is too small to weigh words).
 */
function hasStrongTargetSignal(file: string, summary: DocumentationSummary, index: CodeIndex): boolean {
  if (workstreamPriorBySummary.get(summary)?.has(file)) return true;
  const entry = index.files[file];
  const taskText = taskRoutingText(summary);
  const codeTokens = withoutNegatedTokens(explicitCodeTokens(taskText), summary);
  if (entry) {
    const usage = new Set((entry.tokens ?? []).map((token) => normalizeCodeToken(token)).filter(Boolean));
    const exact = [...codeTokens].some((token) => /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|\$|[A-Za-z]\.[A-Za-z]/.test(token) && usage.has(normalizeCodeToken(token)));
    if (exact || partialCodeTokenUsage(codeTokens, usage) > 0) return true;
  }
  const taskTokens = withoutNegatedTokens(meaningfulRankingTokens(taskText), summary);
  const weights = taskTokenWeights(summary, taskTokens);
  const pathTokens = meaningfulRankingTokens(file);
  return [...taskTokens].some((token) => pathTokens.has(token) && (weights ? (weights.get(token) ?? 0) >= RARE_TOKEN_WEIGHT : true));
}

function roleRank(role: PreparedTaskContextFile["role"]): number {
  return role === "TARGET" ? 0 : role === "CANDIDATE" ? 1 : 2;
}

function assignFileRoles(files: PreparedTaskContextFile[], summary: DocumentationSummary | undefined, index: CodeIndex, pathHints: string[], prior: string[]): void {
  if (!summary) {
    for (const file of files) file.role = file.relevance === "Reference" ? "REFERENCE" : pathHints.includes(file.path) ? "TARGET" : "CANDIDATE";
    return;
  }
  const scored = files
    .filter((file) => file.relevance !== "Reference" && !pathHints.includes(file.path))
    .map((file) => ({ file, score: readMapCandidateScore(file.path, summary, index, summary.fileChanges.find((change) => change.file === file.path)) }))
    .sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  let targets = 0;
  for (const file of files) {
    if (file.relevance === "Reference") file.role = "REFERENCE";
    else if (pathHints.includes(file.path)) {
      file.role = "TARGET";
      targets += 1;
    } else file.role = "CANDIDATE";
  }
  for (const [rank, entry] of scored.entries()) {
    if (targets >= TARGET_LIMIT || rank >= TARGET_LIMIT) break;
    if (top > 0 && entry.score >= top * TARGET_SCORE_RATIO && hasStrongTargetSignal(entry.file.path, summary, index)) {
      entry.file.role = "TARGET";
      targets += 1;
    }
  }
  // Continuity is part of the ranking basis (see workstreamPriorFiles), so
  // the reason says so for TARGETs as well as CANDIDATEs.
  for (const file of files) if (prior.includes(file.path) && file.role !== "REFERENCE" && file.reason && !/same workstream/i.test(file.reason)) file.reason = `Changed by the previous task in the same workstream. ${file.reason}`;
}

/**
 * Same-workstream continuity: when the previous finalized task's goal shares
 * at least two RARE terms with the current task, the files that task changed
 * (task-scoped only, never carried-over dirt) and that share a rare term with
 * the current task become low-cost candidates. Never a blanket "recent files"
 * list.
 */
function workstreamPriorFiles(state: ProjectState, records: HistoryRecord[], summary: DocumentationSummary, index: CodeIndex): string[] {
  const previousGoal = state.lastClosedTaskGoal ?? state.lastTaskGoal;
  // The direct predecessor is the most recent record that closed a TASK. A
  // later taskless follow-up finalization (a Stop hook catching edits made
  // after `dev-guard done`) has no taskScopedChangedFiles and must not mask
  // it — it used to, which emptied continuity after every real task. A
  // follow-up's own files (edits after `done`) belong to that same task.
  const previousFiles = previousTaskScopedFiles(records);
  if (!previousGoal || previousFiles.length === 0) return [];
  const currentTokens = withoutNegatedTokens(meaningfulRankingTokens(summary.goal ?? ""), summary);
  const weights = taskTokenWeights(summary, currentTokens);
  const rare = (token: string) => (weights ? (weights.get(token) ?? 0) >= RARE_TOKEN_WEIGHT : true);
  const previousTokens = meaningfulRankingTokens(previousGoal);
  const sharedRare = [...currentTokens].filter((token) => previousTokens.has(token) && rare(token));
  // Direct reference: the new task names the previous task's own structured
  // identifier ("Read required Phase5H artifacts" after "Phase 5H: ...").
  // That is stronger evidence than shared vocabulary and needs no rarity
  // threshold; generic words ("previous", "phase", "group") never qualify
  // because a structured identifier always carries a number.
  const directIds = previousTaskIdentifiers(previousGoal).filter((id) => currentTokens.has(id));
  if (directIds.length === 0 && sharedRare.length < 2) return [];
  workstreamGateBySummary.set(summary, true);
  const currentRare = new Set([...currentTokens].filter(rare));
  const wordsOf = (file: string) => {
    const entry = index.files[file];
    return new Set([...meaningfulRankingTokens(file), ...meaningfulRankingTokens([entry.summary ?? "", ...(entry.exports ?? []), ...(entry.symbols ?? []).map((symbol) => symbol.name)].join("\n"))]);
  };
  const namesDirectId = (file: string) => directIds.some((id) => wordsOf(file).has(id));
  const prior = previousFiles
    .filter((file) => index.files[file] && !isIgnoredWatchPath(file) && !isDevguardManagedDocPath(file) && !negatedTermInPath(file, summary))
    .filter((file) => namesDirectId(file) || [...currentRare].some((token) => wordsOf(file).has(token)));
  // The previous task's own named artifacts first, documents (its decision
  // and acceptance records) before data files.
  const rank = (file: string) => (namesDirectId(file) ? 0 : 2) + (/\.mdx?$/i.test(file) ? 0 : 1);
  const selected = [...prior].sort((a, b) => rank(a) - rank(b)).slice(0, 4);
  if (directIds.length > 0) workstreamDirectBySummary.set(summary, new Set(selected.filter(namesDirectId)));
  return selected;
}

/** How many closed tasks back an older executor may come from (previous task + this many more). */
const OLDER_LINEAGE_LOOKBACK = 2;

/**
 * Execution lineage of the last closed task (its follow-ups' own files count
 * as produced) and — only when that task ran no script and continued its
 * predecessor's workstream — the last execution-bearing task's within
 * OLDER_LINEAGE_LOOKBACK more closed tasks, each link workstream-continued.
 * A fixed, short look-back; never a history traversal.
 */
function previousExecutionLineage(records: HistoryRecord[]): LineageSources | undefined {
  const tasks: HistoryRecord[] = [];
  const followUpFiles: string[] = [];
  for (const record of [...records].reverse()) {
    if (tasks.length > OLDER_LINEAGE_LOOKBACK) break;
    if (record.untasked) continue;
    if (record.followUp) {
      if (tasks.length === 0) followUpFiles.push(...(record.taskScopedChangedFiles ?? []));
      continue;
    }
    tasks.push(record);
  }
  const [previous, ...earlier] = tasks;
  if (!previous?.executionLineage) return undefined;
  const recent = { ...previous.executionLineage, produced: [...new Set([...followUpFiles, ...previous.executionLineage.produced])] };
  if (recent.executed.length > 0) return { recent };
  let link = previous;
  for (const record of earlier) {
    if (!link.continuesWorkstream) break;
    if (record.executionLineage?.executed.length) return { recent, older: record.executionLineage };
    link = record;
  }
  return { recent };
}

/** The last closed task's task-scoped files plus those of any follow-up finalizations after it. */
function previousTaskScopedFiles(records: HistoryRecord[]): string[] {
  const files: string[] = [];
  for (const record of [...records].reverse()) {
    if (record.untasked || !record.taskScopedChangedFiles?.length) continue;
    files.push(...record.taskScopedChangedFiles);
    if (!record.followUp) break;
  }
  return [...new Set(files)];
}

/** Structured identifiers a task names itself by: those in its title (before the first ":" or within its first 80 characters). */
function previousTaskIdentifiers(goal: string): string[] {
  const colon = goal.indexOf(":");
  const title = colon > 0 && colon <= 120 ? goal.slice(0, colon) : goal.slice(0, 80);
  return structuredIdentifierTokens(title);
}

// Reference-only (task-excluded) files never fill more than 2 of the 8 slots.
function capReferenceOnlyFiles(files: string[], summary: DocumentationSummary | undefined, pathHints: string[]): string[] {
  let references = 0;
  return files.filter((file) => {
    if (pathHints.includes(file) || !negatedTermInPath(file, summary)) return true;
    references += 1;
    return references <= 2;
  });
}

/**
 * Compact validation status for the default `prepare_task_context` return —
 * reuses the SAME freshness partitioning Quality Report/Handoff use
 * (`partitionQaResultsByFreshness`/`isEvidenceFresh`), not a re-derived
 * notion of "current", so a fresh agent sees real recorded evidence instead
 * of needing to open Quality Report just to learn whether any exists.
 */
/**
 * DG-02: `partitionQaResultsByFreshness`'s "fresh" bucket only proves the
 * CODE state still matches (codeStateHash/gitHead take precedence over
 * sessionId in `isEvidenceFresh` — see that function) — it does not prove
 * the evidence belongs to the CURRENT task. Two different tasks started
 * back-to-back with no code change in between share the same
 * codeStateHash, so without this extra split, Task A's evidence would
 * read as "fresh" for Task B too. `runtime.sessionId` is already DevGuard's
 * existing task/session-lineage identity (regenerated on every new,
 * non-continuing `prepare_task_context` call; preserved by
 * `continueCurrentTask`; already stamped on every recorded
 * QAExecutionResult — see recordQAExecutionResult) — reused here rather
 * than inventing a second identity concept. Legacy evidence with no
 * `sessionId` at all safely falls to "other task" (never promoted to
 * current-task-fresh), per the same fail-closed default used elsewhere in
 * this file for missing provenance.
 */
async function buildPreparedTaskValidationSummary(root: string, runtime: RuntimeState, codeState?: Promise<{ gitHead: string; codeStateHash?: string }>, lifecycle?: Map<string, Lifecycle>): Promise<PreparedTaskValidationSummary> {
  const { gitHead, codeStateHash } = await (codeState ?? resolveCurrentCodeState(root)).catch(() => ({ gitHead: "", codeStateHash: undefined }));
  const currentGitState = { gitHead, codeStateHash, sessionId: runtime.sessionId };
  const { fresh, stale, unbound } = partitionQaResultsByFreshness(runtime.qaResults, currentGitState, lifecycle);
  const taskFresh: Record<string, QAExecutionResult> = {};
  const otherTask: Record<string, QAExecutionResult> = {};
  for (const [key, entry] of Object.entries(fresh)) {
    if (entry.sessionId && runtime.sessionId && entry.sessionId === runtime.sessionId) taskFresh[key] = entry;
    else otherTask[key] = entry;
  }
  const freshEntries = Object.values(taskFresh)
    .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
    .slice(0, 10)
    .map((entry) => ({ name: entry.name, kind: entry.kind, status: entry.status, summary: entry.summary }));
  return {
    freshCount: Object.keys(taskFresh).length,
    staleCount: Object.keys(stale).length,
    otherTaskCount: Object.keys(otherTask).length,
    unboundCount: Object.keys(unbound).length,
    fresh: freshEntries
  };
}

export async function generateProjectHandoff(root: string, options: { completionSource?: CompletionSource; verifiedState?: ProjectStateView } = {}): Promise<string> {
  perfMark("generateProjectHandoff:entry");
  await ensureDevguardWorkspace(root);
  const locale = await refreshRuntimeLocale(root);
  perfMark("generateProjectHandoff:locale-done");
  const [project, architecture, decisions, tasks, records, historySummary, decisionCandidates, qualityReport, qualityReportState, nextPrompt, hookStatus, state, projectKnowledge, runtime] = await Promise.all([
    readRequiredText(root, devguardPaths.project),
    readRequiredText(root, devguardPaths.architecture),
    readRequiredText(root, devguardPaths.decisions),
    readRequiredText(root, devguardPaths.tasks),
    // Bounded tail read (see readHistoryRecords) — history.jsonl grows
    // without bound over a long-lived project, so this must never load the
    // whole file just to keep the last 5 records.
    readHistoryRecords(root, 5),
    readRequiredText(root, historySummaryPath),
    readRequiredText(root, decisionCandidatesPath),
    readRequiredText(root, qualityReportPath),
    // Structured QualityReport sidecar; absent on older `.devguard` state,
    // in which case renderProjectHandoff falls back to parsing the markdown.
    readJsonFile<QualityReport | null>(fromRoot(root, devguardPaths.qualityReportState), null),
    readRequiredText(root, promptPath),
    readRequiredText(root, hookStatusPath),
    readJsonFile<ProjectState>(fromRoot(root, statePath), {})
      .then((value) => JSON.stringify(value, null, 2))
      .catch(() => "확인 필요"),
    readRequiredText(root, devguardPaths.projectKnowledge),
    readRuntimeState(root)
  ]);
  perfMark("generateProjectHandoff:reads-done");
  // The same projection Quality Report/prepare/dashboard read: handed in by
  // `done`, otherwise recomputed (and cached) from the ledger.
  const verifiedState = options.verifiedState ?? (await computeProjectState(root, { resolveCodeStateHash: () => computeWorkingTreeContentHash(root), openTask: openTaskForProjection(root, runtime) }).catch(() => undefined));
  const handoff = renderProjectHandoff({
    verifiedStatus: verifiedCompletionStatus(verifiedState),
    project,
    architecture,
    decisions,
    tasks,
    records,
    historySummary,
    decisionCandidates,
    qualityReport,
    qualityReportState: qualityReportState ?? undefined,
    nextPrompt,
    hookStatus,
    state,
    projectKnowledge,
    locale,
    runtimeSessionId: runtime.sessionId,
    currentTaskText: runtime.currentTask?.text,
    completionSource: options.completionSource
  });
  perfMark("generateProjectHandoff:render-done");
  await writeTextFile(fromRoot(root, projectHandoffPath), withVerifiedStateSection(handoff, verifiedStateMarkdown(verifiedState, locale)));
  perfMark("generateProjectHandoff:write-done");
  return projectHandoffPath;
}

export async function generateReadMap(root: string, preloaded?: ResumeRawInputs, preloadedContext?: ResumeContext): Promise<string> {
  perfMark("generateReadMap:entry");
  await ensureDevguardWorkspace(root);
  perfMark("generateReadMap:ensureWorkspace-done");
  const raw = preloaded ?? (await loadResumeRawInputs(root));
  const context = preloadedContext ?? resolveResumeContext(raw);
  perfMark("generateReadMap:context-ready");
  const markdown = renderReadMap({ files: context.files, state: raw.state, projectKnowledge: raw.projectKnowledge, codeIndex: raw.codeIndex, locale: raw.locale, documentationSummary: context.summary, taskSource: context.source, filesResolved: context.filesResolved });
  perfMark("generateReadMap:render-done");
  await writeTextFile(fromRoot(root, readMapPath), markdown);
  perfMark("generateReadMap:write-done");
  return readMapPath;
}

/** Files a start adds to an existing index that has room (bounded: a start stays fast). */
const CODE_INDEX_TOPUP_PER_RUN = 400;

export async function ensureCodeIndex(root: string, enumeration?: ProjectFileList): Promise<{ path: string; generated: boolean; filesIndexed: number; toppedUp?: number; pruned?: boolean; warning?: string }> {
  await ensureDevguardWorkspace(root);
  const loaded = await loadCodeIndex(root);
  const current = loaded.index;
  if (Object.keys(current.files).length > 0) {
    // An index written by an older version (unbounded, pretty-printed) is
    // pruned and rewritten compact once — its reusable entries survive.
    // With room under the budget, the files the initial build would pick
    // (sources first) that are still missing are added, a bounded batch per
    // start: the index converges without a full rebuild.
    let changed = loaded.pruned || loaded.legacyFormat;
    let toppedUp = 0;
    const room = loaded.maxFiles - Object.keys(current.files).length;
    if (enumeration && room > 0) {
      try {
        const wanted = await listInitialCodeIndexFiles(root, enumeration, loaded.maxFiles, loaded.isExcluded);
        // Source code only: documents and data enter through the initial
        // build and task changes, so a start never rewrites the index just
        // because an instruction file appeared after the first build.
        const missing = wanted.filter((file) => !current.files[file] && codeIndexTier(file) === "SOURCE" && !/\.json$/i.test(file)).slice(0, Math.min(room, CODE_INDEX_TOPUP_PER_RUN));
        const contents = await mapWithConcurrency(missing, 16, (file) => readIndexableFileContent(root, file));
        missing.forEach((file, index) => {
          const content = contents[index];
          if (!content?.trim()) return;
          current.files[file] = buildCodeIndexFile(file, content);
          toppedUp += 1;
        });
        changed ||= toppedUp > 0;
      } catch {
        // A failed top-up leaves the existing index as it was.
      }
    }
    if (changed) await writeCodeIndex(root, current);
    return { path: codeIndexPath, generated: false, filesIndexed: Object.keys(current.files).length, ...(toppedUp > 0 ? { toppedUp } : {}), ...(loaded.pruned ? { pruned: true } : {}) };
  }
  try {
    const files = await listInitialCodeIndexFiles(root, enumeration, loaded.maxFiles, loaded.isExcluded);
    const next: CodeIndex = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      files: {}
    };
    // Reads overlap (bounded) — the bootstrap was I/O-wait bound when each
    // file awaited the previous one. Insertion order stays the sorted order.
    const contents = await mapWithConcurrency(files, 16, (file) => readIndexableFileContent(root, file));
    files.forEach((file, index) => {
      const content = contents[index];
      if (content?.trim()) next.files[file] = buildCodeIndexFile(file, content);
    });
    await writeCodeIndex(root, next);
    return { path: codeIndexPath, generated: true, filesIndexed: Object.keys(next.files).length };
  } catch (error) {
    return {
      path: codeIndexPath,
      generated: false,
      filesIndexed: 0,
      warning: error instanceof Error ? error.message : String(error)
    };
  }
}

// Bounded-concurrency map — each item's own I/O (fileExists/readTextFile
// below) is independent of every other item, so running them fully
// sequentially (one await at a time) pays pure event-loop round-trip
// latency per file for no reason; running all of them via a single
// unbounded Promise.all risks an fd/memory spike on a large Code Index.
// `limit` bounds how many run concurrently at once.
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

// Invalidation Contract: a stored Code Index entry is reused as-is when its
// file path's CURRENT content hash still matches `entry.hash` AND it already
// has derived metadata (`entry.tokens`). It is rehydrated only when the file
// is new, its content changed (hash mismatch), it was removed, or its
// derived metadata is missing (e.g. an older index entry written before
// `tokens` existed). A new task, a different task keyword, a different
// `prepare_task_context` call, or a different sessionId are NEVER reasons to
// invalidate a file's own entry — none of them describe the file itself.
// This function used to take the task's text and treat "none of this task's
// vocabulary appears in the file's cached tokens" as if it meant "this
// file's cache is stale," which is almost always true for almost every file
// (a file that genuinely never mentions e.g. "localStorage" never will,
// however many times its tokens are recomputed) — so nearly every indexed
// file was fully re-tokenized via extractSearchTokens/buildCodeIndexFile on
// every single call, regardless of whether its content had actually
// changed. The task string is no longer read here at all.
// One-time migration: index entries carrying a block label that is no longer
// produced (retired product-specific markers, or "Front Card"/"Back Card"
// labels not backed by the literal phrase) are re-extracted instead of reused.
const RETIRED_BLOCK_MARKERS = new Set(["Front Card", "Back Card", "Ability", "Meta Map", "Quick Match", "Quality Report", "Handoff", "Working Context"]);

function hasStaleCardBlockLabel(entry: CodeIndexFile, content: string): boolean {
  if (entry.blocks.some((block) => RETIRED_BLOCK_MARKERS.has(block.name))) return true;
  // Entries built before content-derived document summaries carried a flat
  // diff boilerplate ("Updates documentation text ...") instead.
  const contentSummary = contentDerivedSummary(entry.path, content);
  return Boolean(contentSummary && entry.summary !== contentSummary);
}

/** Returns the Code Index as it stands after hydration, so the caller does not parse it again. */
async function hydrateCodeIndex(root: string): Promise<CodeIndex> {
  const hydrateStart = performance.now();
  const loaded = await loadCodeIndex(root);
  const current = loaded.index;
  const stats = { indexEntries: 0, entriesReused: 0, entriesRehydrated: 0, filesRead: 0, bytesRead: 0, tokenExtractions: 0 };
  if (Object.keys(current.files).length === 0) return current;
  const entries = Object.values(current.files).filter((entry) => isIndexableSourceFile(entry.path));
  stats.indexEntries = entries.length;
  const next: CodeIndex = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    files: { ...current.files }
  };
  let changed = loaded.pruned || loaded.legacyFormat;
  await mapWithConcurrency(entries, 8, async (entry) => {
    const path = fromRoot(root, entry.path);
    if (!(await fileExists(path))) {
      delete next.files[entry.path];
      changed = true;
      stats.entriesRehydrated += 1;
      return;
    }
    const content = await readTextFile(path).catch(() => "");
    stats.filesRead += 1;
    stats.bytesRead += content.length;
    if (!content.trim()) return;
    const hash = hashText(content);
    if (entry.hash === hash && entry.tokens?.length && !hasStaleCardBlockLabel(entry, content)) {
      stats.entriesReused += 1;
      return;
    }
    next.files[entry.path] = buildCodeIndexFile(entry.path, content, undefined, hash);
    stats.tokenExtractions += 1;
    stats.entriesRehydrated += 1;
    changed = true;
  });
  if (changed) await writeCodeIndex(root, next);
  perfReport("Code Index Hydration", {
    entries: stats.indexEntries,
    reused: stats.entriesReused,
    rehydrated: stats.entriesRehydrated,
    filesRead: stats.filesRead,
    bytesRead: stats.bytesRead,
    tokenExtractions: stats.tokenExtractions,
    duration: `${(performance.now() - hydrateStart).toFixed(1)}ms`
  });
  return changed ? next : current;
}

export async function generateCodeMap(root: string, preloaded?: ResumeRawInputs, preloadedContext?: ResumeContext, readCandidatesCache?: Map<string, CodeIndexSymbol[]>): Promise<string> {
  perfMark("generateCodeMap:entry");
  await ensureDevguardWorkspace(root);
  perfMark("generateCodeMap:ensureWorkspace-done");
  const raw = preloaded ?? (await loadResumeRawInputs(root));
  const context = preloadedContext ?? resolveResumeContext(raw);
  perfMark("generateCodeMap:context-ready");
  const files = readableContextFiles(context.files, context.summary, raw.codeIndex, context.filesResolved);
  const fileContents = await Promise.all(files.slice(0, 6).map(async (file) => ({
    file,
    content: await readTextFile(fromRoot(root, file)).catch(() => "")
  })));
  perfMark("generateCodeMap:fileContents-read");
  const markdown = renderCodeMap({ files, fileContents, state: raw.state, projectKnowledge: raw.projectKnowledge, codeIndex: raw.codeIndex, locale: raw.locale, documentationSummary: context.summary, readCandidatesCache });
  perfMark("generateCodeMap:render-done");
  await writeTextFile(fromRoot(root, codeMapPath), markdown);
  perfMark("generateCodeMap:write-done");
  return codeMapPath;
}

export async function generateAgentBrief(root: string, preloaded?: ResumeRawInputs, preloadedContext?: ResumeContext): Promise<string> {
  perfMark("generateAgentBrief:entry");
  await ensureDevguardWorkspace(root);
  perfMark("generateAgentBrief:ensureWorkspace-done");
  const [raw, qualityContent] = await Promise.all([
    preloaded ? Promise.resolve(preloaded) : loadResumeRawInputs(root),
    readTextFile(fromRoot(root, qualityReportPath))
  ]);
  const context = preloadedContext ?? resolveResumeContext(raw);
  perfMark("generateAgentBrief:context-ready");
  const quality = parseQuality(qualityContent);
  const markdown = renderAgentBrief({ files: context.files, state: raw.state, quality, projectKnowledge: raw.projectKnowledge, codeIndex: raw.codeIndex, locale: raw.locale, documentationSummary: context.summary, taskSource: context.source, filesResolved: context.filesResolved });
  perfMark("generateAgentBrief:render-done");
  await mkdir(fromRoot(root, devguardPaths.contextDir), { recursive: true });
  await writeTextFile(fromRoot(root, devguardPaths.agentBrief), markdown);
  perfMark("generateAgentBrief:write-done");
  return devguardPaths.agentBrief;
}

export async function generateWorkingContext(root: string, preloaded?: ResumeRawInputs, preloadedContext?: ResumeContext): Promise<string> {
  perfMark("generateWorkingContext:entry");
  await ensureDevguardWorkspace(root);
  perfMark("generateWorkingContext:ensureWorkspace-done");
  const raw = preloaded ?? (await loadResumeRawInputs(root));
  const beforeAgent = preloadedContext ?? resolveResumeContext(raw);
  perfMark("generateWorkingContext:context-ready");
  const context = renderWorkingContext({ files: beforeAgent.files, state: raw.state, historyRecords: raw.records, projectKnowledge: raw.projectKnowledge, locale: raw.locale, documentationSummary: beforeAgent.summary, taskSource: beforeAgent.source });
  perfMark("generateWorkingContext:render-done");
  await writeTextFile(fromRoot(root, workingContextPath), context);
  perfMark("generateWorkingContext:write-done");
  return workingContextPath;
}

/**
 * Project purpose priority (see task spec): (1) an explicit description in
 * project.md/README/package metadata — handled by the caller's
 * firstSectionBullet check before this is ever invoked; (2) Project
 * Knowledge's own structural summary; (3) architecture/module structure;
 * (4) dominant application structure (this function, using sourceRoots);
 * (5) unknown. This never invents a business/product purpose — only a
 * structural description grounded in what was actually indexed (framework,
 * language, package manager, monorepo app/package layout).
 */
function deriveProjectPurposeFromKnowledge(knowledge: ProjectKnowledge | undefined): string | undefined {
  if (!knowledge || knowledge.summary.filesIndexed === 0) return undefined;
  const roots = knowledge.summary.sourceRoots;
  const appNames = [...new Set(roots.filter((root) => root.startsWith("apps/")).map((root) => root.split("/")[1]))];
  const isMonorepo = appNames.length > 0 || roots.includes("apps");
  if (isMonorepo) {
    const parts: string[] = [];
    if (appNames.length > 0) parts.push(appNames.join(", "));
    if (roots.some((root) => root === "packages" || root.startsWith("packages/"))) parts.push("shared packages");
    if (roots.some((root) => root === "infra" || root.startsWith("infra/"))) parts.push("infrastructure");
    const detail = parts.length > 0 ? ` with ${parts.join(", ")}` : "";
    return `Multi-app ${knowledge.summary.language} monorepo${detail}.`;
  }
  return `${knowledge.summary.framework} ${knowledge.summary.language} project (${knowledge.summary.packageManager}), ${knowledge.summary.filesIndexed} files indexed.`;
}

export async function generateAgentContext(root: string, preloaded?: ResumeRawInputs, preloadedContext?: ResumeContext): Promise<string> {
  perfMark("generateAgentContext:entry");
  await ensureDevguardWorkspace(root);
  perfMark("generateAgentContext:ensureWorkspace-done");
  const [project, decisions, qualityContent, qualityReportState, projectKnowledge, raw] = await Promise.all([
    readTextFile(fromRoot(root, devguardPaths.project)),
    readTextFile(fromRoot(root, devguardPaths.decisions)),
    readTextFile(fromRoot(root, qualityReportPath)),
    readJsonFile<QualityReport | null>(fromRoot(root, devguardPaths.qualityReportState), null),
    readProjectKnowledge(root),
    preloaded ? Promise.resolve(preloaded) : loadResumeRawInputs(root)
  ]);
  const { state, runtime, records: historyRecords, codeIndex } = raw;
  const projectPurpose = firstSectionBullet(project, "프로젝트 목적") ?? deriveProjectPurposeFromKnowledge(projectKnowledge) ?? "확인 필요";
  // Structured QA source first (same object Quality Report/Handoff use), the
  // markdown-parsing fallback only for `.devguard` state written before the
  // structured sidecar existed.
  const quality = qualityReportState ? parsedQualityFromReport(qualityReportState) : parseQuality(qualityContent);
  const importantDecisions = extractDecisionLines(decisions);
  const lastChangedFiles = state.lastChangedFiles ?? [];
  perfMark("generateAgentContext:raw-ready");
  const beforeAgent = preloadedContext ?? resolveBeforeAgentContext({ state, runtime, records: historyRecords, codeIndex });
  perfMark("generateAgentContext:context-ready");
  const documentationSummary = beforeAgent.summary;
  // Current goal must come from the SAME canonical task-goal resolution
  // Working Context/Handoff use (`beforeAgent`/`documentationSummary`), not
  // from project.md's "현재 목표" template section — that field is a
  // separate, user-editable document nothing ever populates automatically,
  // so relying on it as the primary source is what produced "current goal:
  // 확인 필요" next to a real, current task goal elsewhere.
  const currentGoal = documentationSummary?.goal ?? firstSectionBullet(project, "현재 목표") ?? "확인 필요";
  const lastSummary = documentationSummary?.overview?.join("; ") ?? (state.lastSummary ? historyIntentOnly(state.lastSummary) : undefined) ?? "확인 필요";
  const recentHistory = historyRecords
    .slice(-3)
    .reverse()
    .map((r) => `${r.timestamp}: ${historyIntentOnly(r.inferredSummary)}`);
  const markdown = renderAgentContext({
    projectPurpose,
    currentGoal,
    lastSummary,
    recentHistory,
    lastChangedFiles,
    qualityVerdict: quality.verdict,
    qualityWhy: quality.why,
    importantDecisions,
    documentationSummary,
    taskSource: beforeAgent.source
  });
  perfMark("generateAgentContext:render-done");
  await mkdir(fromRoot(root, devguardPaths.contextDir), { recursive: true });
  await writeTextFile(fromRoot(root, devguardPaths.agentContext), markdown);
  perfMark("generateAgentContext:write-done");
  return devguardPaths.agentContext;
}

export async function generateNextClaudePrompt(root: string): Promise<string> {
  await ensureDevguardWorkspace(root);
  const [qualityContent, state] = await Promise.all([
    readTextFile(fromRoot(root, qualityReportPath)),
    readJsonFile<ProjectState>(fromRoot(root, statePath), {})
  ]);
  const nextPromptContent = await readTextFile(fromRoot(root, promptPath));
  const quality = parseQuality(qualityContent);
  const nextTask = extractNextTask(nextPromptContent, "", JSON.stringify(state));
  const markdown = renderNextClaudePrompt({ qualityVerdict: quality.verdict, nextBestTask: nextTask });
  await writeTextFile(fromRoot(root, devguardPaths.nextClaudePrompt), markdown);
  return devguardPaths.nextClaudePrompt;
}

function workingContextFiles(state: ProjectState, records: HistoryRecord[]): string[] {
  const files = state.lastChangedFiles?.length ? state.lastChangedFiles : lastHistoryFiles(records);
  return [...new Set(files.filter((file) => !isIgnoredWatchPath(file) && !isDevguardManagedDocPath(file)))].sort();
}

/**
 * Single Resolution Path: the raw inputs shared by every before-agent
 * renderer that routes file/task context off current runtime/project state
 * (Read Map, Code Map, Working Context, Agent Brief). Each of those used to
 * independently re-read these same five sources inside its own `generate*`
 * wrapper (and `prepareTaskContext` read them again afterward on top of
 * that) — this is purely an opt-in shared cache a caller may pass as
 * `preloaded`; every `generate*` export still works standalone with no
 * behavior change for any existing caller that does not pass one.
 */
export interface ResumeRawInputs {
  locale: DevGuardLocale;
  state: ProjectState;
  runtime: RuntimeState;
  records: HistoryRecord[];
  projectKnowledge: string;
  codeIndex: CodeIndex;
}

export async function loadResumeRawInputs(root: string, runtimeOverride?: RuntimeState, codeIndexOverride?: CodeIndex): Promise<ResumeRawInputs> {
  const locale = await refreshRuntimeLocale(root);
  const [state, runtime, records, projectKnowledge, codeIndex] = await Promise.all([
    readJsonFile<ProjectState>(fromRoot(root, statePath), {}),
    runtimeOverride ?? readRuntimeState(root),
    readHistoryRecords(root, 5),
    readTextFile(fromRoot(root, devguardPaths.projectKnowledge)),
    codeIndexOverride ?? loadCodeIndex(root).then((loaded) => loaded.index)
  ]);
  return { locale, state, runtime, records, projectKnowledge, codeIndex };
}

type ResumeContext = ReturnType<typeof resolveBeforeAgentContext>;

function resolveResumeContext(raw: ResumeRawInputs): ResumeContext {
  return resolveBeforeAgentContext({ state: raw.state, runtime: raw.runtime, records: raw.records, codeIndex: raw.codeIndex });
}

type ContextTaskSource = "explicit-before-agent-input" | "resumed-session-summary" | "history-fallback" | "none";

/**
 * Task Boundary Contract, applied to Working Context / Agent Context / Read
 * Map / Code Map generation (not just Handoff — see resolveSessionTaskGoal
 * for the equivalent used by processDoneEvent/generateProjectHandoff, which
 * this mirrors). Without an explicit `runtime.currentTask` this round, the
 * last recorded goal/summary may ONLY be reused if it is provably from the
 * SAME session lineage (`state.lastTaskGoalSessionId === runtime.sessionId`)
 * — e.g. a second Working Context regeneration mid-task. A summary left
 * over from a different (possibly much older) session must never be
 * promoted as if it were the current task; when there is no session-
 * verified goal, this returns no goal at all (source "none"), only a plain
 * recently-touched-files list as background, never a task/goal claim.
 */
function resolveBeforeAgentContext(input: {
  state: ProjectState;
  runtime: RuntimeState;
  records: HistoryRecord[];
  codeIndex: CodeIndex;
}): { summary?: DocumentationSummary; files: string[]; source: ContextTaskSource; filesResolved: boolean; workstreamPrior?: string[] } {
  const currentTask = input.runtime.currentTask?.text?.trim();
  if (currentTask) {
    const baseSummary = registerTokenWeightIndex(beforeAgentTaskSummary(currentTask, input.codeIndex), input.codeIndex);
    const workstreamPrior = workstreamPriorFiles(input.state, input.records, baseSummary, input.codeIndex);
    const candidateFiles = [...new Set([...taskRelevantIndexCandidates(baseSummary, input.codeIndex, new Set()).slice(0, 12), ...workstreamPrior])];
    const summary = registerTokenWeightIndex(beforeAgentTaskSummary(currentTask, input.codeIndex, candidateFiles), input.codeIndex);
    workstreamPriorBySummary.set(summary, new Set(workstreamPrior));
    const directPrior = workstreamDirectBySummary.get(baseSummary);
    if (directPrior) workstreamDirectBySummary.set(summary, directPrior);
    if (workstreamGateBySummary.get(baseSummary)) workstreamGateBySummary.set(summary, true);
    return {
      summary,
      workstreamPrior,
      // This IS the one, full readableContextFiles resolution for this call
      // (it scans the whole Code Index via taskRelevantIndexCandidates).
      // filesResolved: true tells every downstream render function (Read
      // Map/Code Map/Agent Brief) this list is already final, so they don't
      // each re-run that same full-index scan on files that can't change —
      // see readableContextFiles's `alreadyResolved` fast path.
      files: readableContextFiles(candidateFiles, summary, input.codeIndex),
      source: "explicit-before-agent-input",
      filesResolved: true
    };
  }
  const files = workingContextFiles(input.state, input.records);
  // Same-session-lineage decision as Handoff's resolveSessionTaskGoal (this
  // branch is reached only when there is no explicit runtime.currentTask, so
  // currentTaskText is intentionally omitted) — one shared gating condition
  // instead of two independently written boolean expressions that could
  // silently drift apart.
  const sessionGoal = resolveSessionTaskGoal({
    runtimeSessionId: input.runtime.sessionId,
    previousGoal: input.state.lastTaskGoal,
    previousGoalSessionId: input.state.lastTaskGoalSessionId
  });
  if (sessionGoal.goal && input.state.lastDocumentationSummary) {
    return {
      summary: input.state.lastDocumentationSummary,
      files,
      source: "resumed-session-summary",
      filesResolved: false
    };
  }
  return {
    files,
    source: files.length > 0 ? "history-fallback" : "none",
    filesResolved: false
  };
}

function beforeAgentTaskSummary(task: string, index: CodeIndex, candidates: string[] = []): DocumentationSummary {
  const types = inferTaskChangeTypes(task);
  const affected = affectedAreasFromDocumentation([], types);
  return {
    goal: task,
    overview: [`Current Task: ${task}`, ...beforeAgentTaskIntentHints(task), "Task Source: Explicit Before-Agent Input"],
    changeTypes: types,
    impact: {
      affected,
      unaffected: [],
      risk: "None",
      riskReason: "Before-Agent context preparation only; no source change has been finalized."
    },
    fileChanges: candidates.map((file) => beforeAgentFileChange(file, index.files[file], types)),
    qaChecks: ["Use Read Map to choose the first file.", "Use Code Map ranges before opening full files."],
    remainingWork: ["Implement the current task after reading the targeted context."],
    structure: ["Before-Agent task", "↓", "Code Index Task Routing", "↓", "Read Map / Code Map / Agent Brief"],
    excludedAreas: taskScopeConstraints(task),
    constraints: extractTaskConstraints(task)
  };
}

function beforeAgentTaskIntentHints(task: string): string[] {
  const text = task.toLowerCase();
  const hints: string[] = [];
  if (/api|route|handler|response|og|이미지|응답|endpoint/.test(text)) hints.push("Task Intent: API route response handler");
  if (/og|이미지/.test(text)) hints.push("Task Intent: OG image response");
  if (/ui|화면|카드|card|component|컴포넌트|layout|button|cta|문장|영역/.test(text) && !/api|route|handler|response|og|응답|endpoint/.test(text)) {
    hints.push("Task Intent: user-facing UI component");
  }
  return hints;
}

function inferTaskChangeTypes(task: string): ChangeType[] {
  const text = task.toLowerCase();
  const types = new Set<ChangeType>();
  const isRouteOrApiTask = /api|route|handler|response|og|응답|endpoint/.test(text);
  if (/api|route|handler|response|og|이미지|응답|endpoint/.test(text)) types.add("Logic");
  if (!isRouteOrApiTask && /ui|화면|카드|card|component|컴포넌트|layout|button|cta|profile|프로필|문장|영역/.test(text)) types.add("UI");
  if (/docs|readme|문서/.test(text)) types.add("Docs");
  if (/config|설정|package|환경/.test(text)) types.add("Config");
  if (/locale|i18n|번역|한국어|영어/.test(text)) types.add("i18n");
  return types.size > 0 ? [...types] : ["Logic"];
}

function beforeAgentFileChange(file: string, indexed: CodeIndexFile | undefined, types: ChangeType[]): DocumentationFileChange {
  const primary = primaryIndexedSymbol(indexed);
  return {
    file,
    type: types,
    purpose: indexed?.role ?? indexed?.summary ?? "Code Index matched this file to the current task.",
    changes: [indexed?.summary ?? "Read this candidate because it matched the current task."],
    userImpact: indexed?.userImpact?.slice(0, 2) ?? [],
    qa: [primary?.editPoint ?? "Open the Code Map range before reading the full file."]
  };
}

function taskSourceLabel(source: ContextTaskSource, locale: DevGuardLocale): string {
  if (source === "explicit-before-agent-input") return "Explicit Before-Agent Input";
  if (source === "resumed-session-summary") return "Resumed Session Summary (same task lineage)";
  if (source === "history-fallback") return "History fallback (no active task)";
  return "None";
}

/**
 * Whether `taskSource` reflects an actual current task DevGuard can route
 * entry files/reading order for. "history-fallback"/"none" are background-
 * only (see resolveBeforeAgentContext) — recommending recently-touched
 * files (README, package.json, old handoff-adjacent files, ...) as if they
 * were the current task's entry points is exactly the stale routing this
 * must not produce; callers should show an explicit no-routing message
 * instead.
 */
function hasTaskSpecificRouting(source: ContextTaskSource | undefined): boolean {
  return source === "explicit-before-agent-input" || source === "resumed-session-summary";
}

function preparedTaskContextFile(file: string, summary: DocumentationSummary | undefined, index: CodeIndex, content = "", isExplicitPathHint = false, readCandidatesCache?: Map<string, CodeIndexSymbol[]>): PreparedTaskContextFile {
  const indexed = index.files[file];
  const trust = contextTrustForFile(file, indexed, undefined, "en-US");
  const fileSummary = summary?.fileChanges.find((change) => change.file === file);
  let ranges = indexedReadCandidates(indexed ?? emptyCodeIndexFile(file), summary, fileSummary, content, readCandidatesCache)
    .slice(0, 5)
    .map((range) => ({
      startLine: range.startLine,
      endLine: range.endLine,
      label: range.name,
      confidence: range.priority === 0 && /^exact code usage:/.test(range.name) ? "High" : trust.confidence,
      reason: range.editPoint ?? range.summary
    }));
  // DG-01 explicit path hint: the task named this exact file, so it must
  // never come back with zero ranges just because it is not (yet) in the
  // Code Index — fall back to the top of the file rather than nothing.
  if (isExplicitPathHint && ranges.length === 0 && content.trim()) {
    const lineCount = content.split(/\r?\n/).length;
    ranges = [{
      startLine: 1,
      endLine: Math.min(60, lineCount),
      label: "top of file",
      confidence: "Medium",
      reason: "Task named this file directly; it is not yet in the Code Index, so no symbol-level range is available — start from the top."
    }];
  }
  const negatedTerm = isExplicitPathHint ? undefined : negatedTermInPath(file, summary);
  if (negatedTerm) {
    return {
      path: file,
      relevance: "Reference",
      reason: `Task excludes "${negatedTerm}" changes — reference/comparison only, not an edit target.`,
      ranges: ranges.slice(0, 2)
    };
  }
  return {
    path: file,
    relevance: isExplicitPathHint ? "Targeted" : ranges.some((range) => range.confidence === "High") ? "Targeted" : trust.relevance,
    reason: isExplicitPathHint && !indexed
      ? "Task explicitly named this file by its repository path; it is not yet in the Code Index."
      : taskSpecificFileReason(file, indexed, summary, ranges) ?? indexed?.summary ?? fileSummary?.purpose ?? "Code Index candidate matched the current task.",
    ranges
  };
}

function emptyCodeIndexFile(file: string): CodeIndexFile {
  return {
    path: file,
    hash: "",
    role: "",
    summary: "",
    imports: [],
    exports: [],
    symbols: [],
    blocks: [],
    updatedAt: ""
  };
}

// The reason states the actual ranking basis of the file's best range —
// exact identifier usage vs plain task-term overlap — rather than a
// classifier's guess about what the code is for. Workstream continuity is
// prefixed separately (see assignFileRoles); everything else falls back to
// the Code Index summary.
function taskSpecificFileReason(file: string, indexed: CodeIndexFile | undefined, summary: DocumentationSummary | undefined, ranges: PreparedTaskContextRange[]): string | undefined {
  const exact = ranges.find((range) => range.label.startsWith("exact code usage: "));
  if (exact) return `Uses ${exact.label.slice("exact code usage: ".length)} named in the task (lines ${exact.startLine}-${exact.endLine}).`;
  const terms = ranges.find((range) => range.label.startsWith("task terms: "));
  if (terms && indexed?.summary) return `Task terms ${terms.label.slice("task terms: ".length)} appear here. ${indexed.summary}`;
  if (terms) return `Task terms ${terms.label.slice("task terms: ".length)} appear in ${file}.`;
  return undefined;
}

function aggregateFreshness(trusts: ContextTrust[]): ContextFreshness {
  if (trusts.length === 0) return "Unknown";
  if (trusts.some((trust) => trust.freshness === "Stale")) return "Stale";
  if (trusts.every((trust) => trust.freshness === "Fresh")) return "Fresh";
  return "Unknown";
}

function aggregateCoverage(trusts: ContextTrust[]): ContextCoverage {
  if (trusts.length === 0) return "Unknown";
  if (trusts.every((trust) => trust.coverage === "Focused")) return "Focused";
  if (trusts.some((trust) => trust.coverage === "Partial" || trust.coverage === "Focused")) return "Partial";
  return "Unknown";
}

/**
 * DG-01 defense-in-depth (explicit path hint): a Code Index bootstrap —
 * even a generically correct one (see discoverWorkspaceSourceRoots) — can
 * still be momentarily incomplete or stale (a fresh project before the
 * first full index, a per-directory cap, a file created after the last
 * index run). If the task text names a real, existing repository-relative
 * file path, that file must still surface as a candidate instead of
 * silently disappearing because ranking never saw it in the Code Index.
 * Deliberately conservative: only path-shaped tokens (a slash plus a
 * recognized extension) that resolve to a real file inside the project
 * root, with no traversal and not excluded by the canonical generated/
 * build-artifact policy, are used — a plain word or phrase is never
 * mistaken for a path.
 */
const PATH_LIKE_TOKEN_PATTERN = /[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+/g;

function extractPathLikeTokens(text: string): string[] {
  const matches = text.match(PATH_LIKE_TOKEN_PATTERN) ?? [];
  return [...new Set(matches.map((token) => token.replace(/^[`'"]+|[`'",.;:)]+$/g, "")))];
}

async function resolveExplicitTaskPathHints(task: string, root: string): Promise<string[]> {
  const resolved: string[] = [];
  for (const candidate of extractPathLikeTokens(task)) {
    const normalized = candidate.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) continue;
    if (isIgnoredWatchPath(normalized)) continue;
    const absolute = fromRoot(root, normalized);
    const stats = await stat(absolute).catch(() => undefined);
    if (!stats?.isFile()) continue;
    resolved.push(normalized);
  }
  return [...new Set(resolved)];
}

function preparedTaskWarnings(files: PreparedTaskContextFile[], index: CodeIndex): string[] {
  const warnings: string[] = [];
  if (Object.keys(index.files).length === 0) warnings.push("Code Index is missing. Run dev-guard done in this project before relying on routed context.");
  if (files.length === 0) warnings.push("No file candidates were found for this task.");
  if (files.some((file) => file.ranges.length === 0)) warnings.push("Some candidate files have no range candidates. Open only the listed files first, then inspect manually if needed.");
  return warnings;
}

// Generic coverage gap: an identifier-shaped token the task names
// explicitly (camelCase, snake_case, dotted access) that none of the routed
// ranges contain. Only identifiers — a prose word missing from the ranges is
// not a gap worth a warning.
function preparedTaskCoverageGaps(files: PreparedTaskContextFile[], summary: DocumentationSummary | undefined): string[] {
  if (!summary) return [];
  const rangeText = normalizeCodeToken(files.flatMap((file) => [file.path, ...file.ranges.map((range) => `${range.label} ${range.reason}`)]).join("\n"));
  const identifiers = [...explicitCodeTokens(taskRoutingText(summary))].filter((token) => isIdentifierShaped(token));
  const missing = [...new Set(identifiers)].filter((token) => !rangeText.includes(normalizeCodeToken(token)));
  return missing.slice(0, 2).map((token) => `Coverage gap: \`${token}\` was not located in the listed ranges; search for it narrowly only if the ranges are insufficient.`);
}

function isIdentifierShaped(token: string): boolean {
  return /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|\$|[A-Za-z]\.[A-Za-z]/.test(token);
}

function renderReadMap(input: { files: string[]; state: ProjectState; projectKnowledge: string; codeIndex: CodeIndex; locale: DevGuardLocale; documentationSummary?: DocumentationSummary; taskSource?: ContextTaskSource; filesResolved?: boolean }): string {
  const profile = parseWorkingProjectKnowledge(input.projectKnowledge);
  // Trust the caller's session-gated resolution (resolveBeforeAgentContext); do NOT
  // fall back to raw state.lastDocumentationSummary here, or a stale cross-session
  // summary would bypass the session-lineage gate and reappear as the active goal.
  const documentationSummary = input.documentationSummary;
  const files = readableContextFiles(input.files, documentationSummary, input.codeIndex, input.filesResolved);
  const entryFiles = readMapEntryFiles(files, profile, documentationSummary);
  const readTargets = readMapTargets(documentationSummary, files, input.codeIndex, input.locale);
  const trustSummary = contextTrustSummary(files, input.codeIndex, input.locale);
  const skipTargets = readMapSkips(documentationSummary, files, input.locale);
  const recentChanges = documentationSummary?.overview?.length
    ? documentationSummary.overview.slice(0, 4).map((item) => localizeSentence(item, input.locale))
    : [input.locale === "ko-KR" ? "최근 변경 요약 없음" : "No recent change summary available"];
  return [
    "# Read Map",
    "",
    "> Before-Agent guide. Read this before opening source files.",
    "",
    "## Agent Lifecycle",
    "",
    "- Phase: Before Agent",
    "- Priority: Required",
    "- Use this before repository search or broad file reads.",
    "",
    "## Context Trust",
    "",
    ...formatBullets(trustSummary),
    "",
    "## Task Goal",
    "",
    `- ${localizeSentence(documentationSummary?.goal ?? "Goal needs confirmation because no changed files were detected.", input.locale)}`,
    `- Task Source: ${taskSourceLabel(input.taskSource ?? "none", input.locale)}`,
    "",
    "## 읽기 순서",
    ...(hasTaskSpecificRouting(input.taskSource)
      ? entryFiles.map((file, index) => `${index + 1}. \`${file}\``)
      : [input.locale === "ko-KR" ? "현재 task 기준 파일 우선순위를 제공할 수 없습니다. `prepare_task_context`를 호출하세요." : "No current task-specific routing available. Call `prepare_task_context`."]),
    "",
    "## 우선 읽을 영역",
    ...formatBullets(readTargets),
    "",
    "## 읽지 않아도 되는 영역",
    ...formatBullets(skipTargets),
    "",
    "## 최근 변경",
    ...formatBullets(recentChanges),
    "",
    "## QA 주의사항",
    ...formatBullets((documentationSummary?.qaChecks ?? []).slice(0, 5).map((item) => localizeSentence(item, input.locale))),
    "",
    "## 사용 규칙",
    "- 위 진입 파일과 우선 영역부터 읽는다.",
    "- 전체 프로젝트 검색은 Read Map으로 부족할 때만 수행한다.",
    "- 수정 제외 영역은 사용자가 명시하지 않는 한 열지 않는다."
  ].join("\n") + "\n";
}

function renderCodeMap(input: {
  files: string[];
  fileContents: Array<{ file: string; content: string }>;
  state: ProjectState;
  projectKnowledge: string;
  codeIndex: CodeIndex;
  locale: DevGuardLocale;
  documentationSummary?: DocumentationSummary;
  readCandidatesCache?: Map<string, CodeIndexSymbol[]>;
}): string {
  // Trust the caller's session-gated resolution (resolveBeforeAgentContext); do NOT
  // fall back to raw state.lastDocumentationSummary here, or a stale cross-session
  // summary would bypass the session-lineage gate and reappear as the active goal.
  const documentationSummary = input.documentationSummary;
  // generateCodeMap always passes a `files` list that already went through
  // readableContextFiles itself, so this can always use the cheap fast path
  // (see readableContextFiles's `alreadyResolved` doc comment).
  const readableFiles = readableContextFiles(input.files, documentationSummary, input.codeIndex, true);
  const fileContents = input.fileContents.filter((item) => readableFiles.includes(item.file) && (item.content.trim() || input.codeIndex.files[item.file]));
  const files = fileContents.length > 0 ? fileContents : readableFiles.slice(0, 6).map((file) => ({ file, content: "" }));
  const lines: string[] = [
    "# Code Map",
    "",
    "> File-internal map. Use this to avoid reading entire files.",
    "",
    "## Agent Lifecycle",
    "",
    "- Phase: During Agent",
    "- Priority: Required after Read Map selects a file.",
    "- Use listed ranges first; open the rest of the file only when the range is insufficient.",
    "",
    "## 현재 작업 구조",
    ...(documentationSummary?.structure?.length ? documentationSummary.structure.map((item) => localizeSentence(item, input.locale)) : ["확인 필요"]),
    "",
    "## 파일별 읽기 지도"
  ];
  for (const item of files) {
    const sections = extractCodeSections(item.file, item.content);
    const indexed = input.codeIndex.files[item.file];
    const trust = contextTrustForFile(item.file, indexed, item.content, input.locale);
    const summary = documentationSummary?.fileChanges.find((file) => file.file === item.file);
    lines.push("", `### \`${item.file}\``);
    lines.push("", "Context Trust", `- ${formatContextTrust(trust)}`);
    lines.push("", "역할", `- ${localizeSentence(summary?.purpose ?? codeMapFilePurpose(item.file), input.locale)}`);
    if (indexed?.userImpact?.length) {
      lines.push("", "사용자 영향");
      for (const impact of indexed.userImpact.slice(0, 2)) lines.push(`- ${localizeSentence(impact, input.locale)}`);
    }
    if (indexed?.developerImpact?.length) {
      lines.push("", "개발자 영향");
      for (const impact of indexed.developerImpact.slice(0, 2)) lines.push(`- ${localizeSentence(impact, input.locale)}`);
    }
    lines.push("", "먼저 읽을 영역");
    for (const section of codeMapReadRanges(indexed, sections.readFirst, documentationSummary, summary, item.content, input.readCandidatesCache).slice(0, 8)) lines.push(`- ${section}`);
    lines.push("", "수정 후보");
    for (const section of codeMapEditTargets(summary, sections.readFirst, input.locale)) lines.push(`- ${section}`);
    lines.push("", "읽지 않아도 되는 영역");
    for (const section of sections.skip) lines.push(`- ${section}`);
  }
  if (files.length === 0) {
    lines.push("", "- 변경 파일 없음. Project Knowledge와 Handoff를 기준으로 진입 파일을 다시 확인하세요.");
  }
  return lines.join("\n") + "\n";
}

function renderAgentBrief(input: {
  files: string[];
  state: ProjectState;
  quality: ParsedQuality;
  projectKnowledge: string;
  codeIndex: CodeIndex;
  locale: DevGuardLocale;
  documentationSummary?: DocumentationSummary;
  taskSource?: ContextTaskSource;
  filesResolved?: boolean;
}): string {
  const profile = parseWorkingProjectKnowledge(input.projectKnowledge);
  // Trust the caller's session-gated resolution (resolveBeforeAgentContext); do NOT
  // fall back to raw state.lastDocumentationSummary here, or a stale cross-session
  // summary would bypass the session-lineage gate and reappear as the active goal.
  const summary = input.documentationSummary;
  const files = readableContextFiles(input.files, summary, input.codeIndex, input.filesResolved);
  const entryFiles = readMapEntryFiles(files, profile, summary).slice(0, 5);
  const skipTargets = readMapSkips(summary, files, input.locale).slice(0, 8);
  const qa = (summary?.qaChecks ?? input.quality.requiredVerification).slice(0, 4).map((item) => localizeSentence(item, input.locale));
  const focus = summary?.overview.length ? summary.overview.slice(0, 3).map((item) => localizeSentence(item, input.locale)) : [localizeSentence(summary?.goal ?? "Goal needs confirmation because no changed files were detected.", input.locale)];
  return [
    "# Agent Brief",
    "",
    "> Compact before-agent brief. Use this to start without repository-wide discovery.",
    "",
    "## Agent Lifecycle",
    "",
    "- Phase: Before Agent",
    "- Priority: Required",
    "- Role: task intent, constraints, and context consumption order.",
    "- Source of truth for file priority: `.devguard/reports/read-map.md`.",
    "- Source of truth for line ranges: `.devguard/reports/code-map.md`.",
    "",
    "## 현재 목표",
    `- ${localizeSentence(summary?.goal ?? "Goal needs confirmation because no changed files were detected.", input.locale)}`,
    `- Task Source: ${taskSourceLabel(input.taskSource ?? "none", input.locale)}`,
    "",
    "## 작업 초점",
    ...formatBullets(focus),
    "",
    "## 수정 제외",
    ...formatBullets(skipTargets),
    "",
    "## 진입 파일",
    ...(hasTaskSpecificRouting(input.taskSource)
      ? entryFiles.map((file, index) => `${index + 1}. \`${file}\``)
      : ["현재 task 기준 진입 파일을 제공할 수 없습니다. `prepare_task_context`를 호출하세요."]),
    "",
    "## 읽기 규칙",
    `1. \`${devguardPaths.readMap}\`에서 읽을 파일을 고른다.`,
    `2. \`${devguardPaths.codeMap}\`에서 해당 파일의 range만 연다.`,
    `3. 구조 배경이 필요할 때만 \`${devguardPaths.workingContext}\`를 읽는다.`,
    "4. 전체 프로젝트 검색은 마지막 수단으로만 사용한다.",
    "",
    "## QA 주의사항",
    ...formatBullets(qa)
  ].join("\n") + "\n";
}

// `alreadyResolved` is a fast path for callers that already received this
// exact `files` list FROM a prior readableContextFiles call for the same
// (summary, index) pair — see resolveBeforeAgentContext's filesResolved
// flag. Re-running the full computation on an already-resolved list is a
// no-op (taskRelevantIndexCandidates's `existing` filter excludes every
// candidate it would otherwise re-discover, since they're already in
// `files`), but it still pays the full Code Index scan to prove that;
// skipping straight to the cheap re-sort avoids paying that scan again for
// the same result. Only safe when `files` truly came from a prior call —
// never pass true for a caller-supplied/raw file list.
function readableContextFiles(files: string[], summary: DocumentationSummary | undefined, index: CodeIndex, alreadyResolved = false): string[] {
  if (!summary?.fileChanges.length) return files;
  if (alreadyResolved) return sortReadMapCandidates([...new Set(files)], summary, index);
  const changeContext = [...new Set([
    ...files,
    ...summary.fileChanges.map((file) => file.file)
  ])]
    .filter((file) => !isIgnoredWatchPath(file) && !isDevguardManagedDocPath(file))
    .filter((file) => !isIndexableSourceFile(file) || Boolean(index.files[file]));
  const readable = [
    ...changeContext,
    ...taskRelevantIndexCandidates(summary, index, new Set(changeContext))
  ];
  return sortReadMapCandidates(readable, summary, index);
}

function readMapEntryFiles(files: string[], profile: { entryPoints: string[]; architecture: Array<{ name: string; files: string[] }> }, summary?: DocumentationSummary): string[] {
  const available = new Set(files);
  const summaryFiles = summary?.fileChanges.map((file) => file.file).filter((file) => available.has(file)) ?? [];
  const changedEntryFiles = [...new Set([...files, ...summaryFiles])].filter((file) => !isDevguardManagedDocPath(file));
  if (changedEntryFiles.length > 0) return changedEntryFiles.slice(0, 8);
  return [...new Set(profile.entryPoints)].filter((file) => !isDevguardManagedDocPath(file)).slice(0, 8);
}

// Cheap, lossless prefilter for taskRelevantIndexCandidates: every path to a
// nonzero taskIndexCandidateScore requires at least one of exactUsageOverlap,
// exactSymbolOverlap, pathOverlap, symbolOverlap, tokenOverlap, or routeScore
// to be non-zero (see that function's own early `return 0` gates).
// exactUsageOverlap and routeScore are already cheap to compute exactly
// (file.tokens is precomputed; routeScore only tests the path, not full
// tokenization). For the rest (*Overlap via meaningfulRankingTokens), this
// checks plain substring membership against the SAME untokenized source
// text instead of running the regex-heavy tokenizer: camelCase-splitting and
// punctuation-to-space conversion only ever insert separators, they never
// reorder or delete characters, so any token meaningfulRankingTokens could
// produce from this text is necessarily a contiguous substring of its
// lowercase, unsplit form. A file can therefore only be skipped here if NONE
// of those signals could possibly fire — false positives (filtered-in files
// that still score 0) are fine; false negatives are not possible by this
// argument. `taskWords`/`codeTokenSquashed` are precomputed ONCE per
// taskRelevantIndexCandidates call, not per file.
function cheapCandidatePrefilterPasses(file: CodeIndexFile, taskWords: string[], codeTokenSquashed: string[], codeTokens: Set<string>, summary: DocumentationSummary): boolean {
  const usageTokens = normalizedUsageTokens(file);
  if ([...codeTokens].some((token) => usageTokens.has(normalizeCodeToken(token)))) return true;
  if (routePathMatchScore(file.path, summary) !== 0) return true;
  const raw = indexedCandidateText(file).toLowerCase();
  if (taskWords.some((word) => raw.includes(word))) return true;
  // Prose tasks also match code identifiers by sub-word (see usageSubwords),
  // so the prefilter must look at the file's code tokens too to stay lossless.
  if (taskWords.length > PROSE_TASK_TOKEN_THRESHOLD) {
    const usage = (file.tokens ?? []).join(" ").toLowerCase();
    if (taskWords.some((word) => word.length >= 4 && usage.includes(word))) return true;
  }
  const squashed = raw.replace(/[^a-z0-9가-힣]/g, "");
  return codeTokenSquashed.some((token) => squashed.includes(token));
}

function taskRelevantIndexCandidates(summary: DocumentationSummary, index: CodeIndex, existing: Set<string>): string[] {
  const taskTokens = withoutNegatedTokens(meaningfulRankingTokens(taskRoutingText(summary)), summary);
  const codeTokens = withoutNegatedTokens(explicitCodeTokens(taskRoutingText(summary)), summary);
  if (taskTokens.size === 0 && codeTokens.size === 0) return [];
  const taskWords = [...taskTokens];
  const codeTokenSquashed = [...codeTokens].map((token) => normalizeCodeToken(token)).filter(Boolean);
  const scored = Object.values(index.files)
    .filter((file) => !existing.has(file.path))
    .filter((file) => !isIgnoredWatchPath(file.path) && !isDevguardManagedDocPath(file.path))
    .filter((file) => !shouldExcludeContextCandidate(file.path, summary))
    .filter((file) => !isBuildOutputPath(file.path))
    .filter((file) => cheapCandidatePrefilterPasses(file, taskWords, codeTokenSquashed, codeTokens, summary))
    .map((file) => ({
      file: file.path,
      score: taskIndexCandidateScore(file, taskTokens, codeTokens, summary)
    }))
    .filter((candidate) => candidate.score >= 8);
  const relationScores = relatedCandidateScores(scored, index);
  const byFile = [...scored, ...relationScores].reduce((acc, candidate) => {
    const current = acc.get(candidate.file);
    if (!current || candidate.score > current.score) acc.set(candidate.file, candidate);
    return acc;
  }, new Map<string, { file: string; score: number }>());
  return [...byFile.values()]
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, 8)
    .map((candidate) => candidate.file);
}

function taskIndexCandidateScore(file: CodeIndexFile, taskTokens: Set<string>, codeTokens: Set<string>, summary: DocumentationSummary): number {
  const candidateTokens = meaningfulRankingTokens(indexedCandidateText(file));
  const pathTokens = meaningfulRankingTokens(file.path);
  const symbolTokens = meaningfulRankingTokens([
    ...file.exports,
    ...file.symbols.map((symbol) => symbol.name),
    ...file.blocks.map((block) => block.name)
  ].join("\n"));
  const usageTokens = normalizedUsageTokens(file);
  const importTokens = meaningfulRankingTokens(file.imports.join("\n"));
  const tokenOverlap = [...taskTokens].filter((token) => candidateTokens.has(token)).length;
  const pathOverlap = [...taskTokens].filter((token) => pathTokens.has(token)).length;
  const symbolOverlap = [...taskTokens].filter((token) => symbolTokens.has(token)).length;
  const weights = taskTokenWeights(summary, taskTokens);
  const weightedTokenOverlap = weightedOverlap(taskTokens, candidateTokens, weights);
  const weightedPathOverlap = weightedOverlap(taskTokens, pathTokens, weights);
  const weightedSymbolOverlap = weightedOverlap(taskTokens, symbolTokens, weights);
  const usageWordOverlap = taskTokens.size > PROSE_TASK_TOKEN_THRESHOLD ? weightedOverlap(taskTokens, usageSubwords(file), weights) : 0;
  const partialUsageOverlap = partialCodeTokenUsage(codeTokens, usageTokens);
  const importOverlap = [...taskTokens].filter((token) => importTokens.has(token)).length;
  const exactUsageOverlap = [...codeTokens].filter((token) => usageTokens.has(normalizeCodeToken(token))).length;
  const exactSymbolOverlap = [...codeTokens].filter((token) => symbolTokens.has(normalizeCodeToken(token)) || pathTokens.has(normalizeCodeToken(token))).length;
  const routeScore = routePathMatchScore(file.path, summary);
  if (pathOverlap === 0 && symbolOverlap === 0 && tokenOverlap < 3 && exactUsageOverlap === 0 && exactSymbolOverlap === 0 && routeScore === 0 && usageWordOverlap < 0.5 && partialUsageOverlap === 0) return 0;
  if (tokenOverlap < 2 && exactUsageOverlap === 0 && exactSymbolOverlap === 0 && routeScore === 0 && usageWordOverlap < 0.5 && partialUsageOverlap === 0) return 0;
  const implementationSignal = file.symbols.some((symbol) => symbol.kind === "component" || symbol.kind === "function" || symbol.kind === "class") ? 2 : 0;
  const blockSignal = file.blocks.length > 0 ? 2 : 0;
  const generatedPenalty = shouldExcludeContextCandidate(file.path, summary) ? -80 : 0;
  const negatedPenalty = negatedTermInPath(file.path, summary) ? -60 : 0;
  return negatedPenalty + usageWordOverlap * 12 + partialUsageOverlap * 18 + exactUsageOverlap * 35 + exactSymbolOverlap * 22 + routeScore + weightedPathOverlap * 5 + weightedSymbolOverlap * 4 + weightedTokenOverlap * 2 + importOverlap + implementationSignal + blockSignal + generatedPenalty;
}

// Negative intent: terms the task explicitly keeps out of scope ("without
// importing Shadow changes", "X 변경 금지") must never act as POSITIVE
// ranking tokens, and files named after them are demoted to reference-only
// context instead of edit candidates. Memoized per goal string — the same
// summary is scored once per candidate file.
const negatedTermsCache = new Map<string, Set<string>>();

function negatedTaskTerms(summary: DocumentationSummary): Set<string> {
  const goal = summary.goal ?? "";
  let terms = negatedTermsCache.get(goal);
  if (!terms) {
    terms = new Set(extractNegatedTerms(goal));
    if (negatedTermsCache.size > 64) negatedTermsCache.clear();
    negatedTermsCache.set(goal, terms);
  }
  return terms;
}

// Rarity weighting for plain task-word overlap. On a long task description
// most words are common across the repository ("production", "release",
// "tests") and a flat +1 per shared word lets any long document outrank the
// files that share the task's DISTINCTIVE words ("standby", "retention").
// Each word is weighted by inverse document frequency over the Code Index,
// capped at the old flat weight of 1 so no score can grow past what it was.
// Only applied once the index is large enough for frequencies to mean
// something (small fixture repos keep the flat weights).
const MIN_FILES_FOR_TOKEN_WEIGHTING = 50;
const tokenWeightIndex = new WeakMap<DocumentationSummary, CodeIndex>();
// Keyed by the Code Index object itself (loaded once per call), not by the
// summary: a token's weight depends only on the index, and every summary of
// the call shares it. The lowercased per-file texts are built once per index.
const tokenWeightCache = new WeakMap<CodeIndex, { texts: string[]; weights: Map<string, number> } | null>();

function registerTokenWeightIndex(summary: DocumentationSummary, index: CodeIndex): DocumentationSummary {
  tokenWeightIndex.set(summary, index);
  return summary;
}

function taskTokenWeights(summary: DocumentationSummary, taskTokens: Set<string>): Map<string, number> | undefined {
  const index = tokenWeightIndex.get(summary);
  if (!index) return undefined;
  // Called once per scored file: everything per-index is built once.
  let cached = tokenWeightCache.get(index);
  if (!cached) {
    const files = Object.values(index.files);
    cached = files.length < MIN_FILES_FOR_TOKEN_WEIGHTING
      ? null
      : { texts: files.map((file) => `${indexedCandidateText(file)}\n${(file.tokens ?? []).join(" ")}`.toLowerCase()), weights: new Map() };
    tokenWeightCache.set(index, cached);
  }
  if (!cached) return undefined;
  const { texts, weights } = cached;
  const scale = Math.log((texts.length + 1) / 2);
  for (const token of taskTokens) {
    if (weights.has(token)) continue;
    let df = 0;
    for (const text of texts) if (text.includes(token)) df += 1;
    weights.set(token, Math.min(1, Math.max(0.1, Math.log((texts.length + 1) / (df + 1)) / scale)));
  }
  return weights;
}

// Normalized code-usage tokens of an index entry, cached per entry object
// (entries are immutable for the lifetime of the call's loaded index).
const normalizedUsageCache = new WeakMap<CodeIndexFile, Set<string>>();

function normalizedUsageTokens(file: CodeIndexFile): Set<string> {
  let tokens = normalizedUsageCache.get(file);
  if (!tokens) {
    tokens = new Set((file.tokens ?? []).map((token) => normalizeCodeToken(token)).filter(Boolean));
    normalizedUsageCache.set(file, tokens);
  }
  return tokens;
}

// Code identifiers split into words ("isStandbyMode" -> is/standby/mode), so
// a prose task word can match code it names. Cached per index entry object.
const usageSubwordCache = new WeakMap<CodeIndexFile, Set<string>>();

function usageSubwords(file: CodeIndexFile): Set<string> {
  let words = usageSubwordCache.get(file);
  if (!words) {
    words = meaningfulRankingTokens((file.tokens ?? []).join(" ").replace(/_/g, " "));
    usageSubwordCache.set(file, words);
  }
  return words;
}

// An identifier-shaped task token ("STANDBY_MODE") also counts when a code
// identifier CONTAINS it ("isStandbyMode"). Long tokens only (>= 8 chars
// normalized), so short fragments never match everything.
function partialCodeTokenUsage(codeTokens: Set<string>, usageTokens: Set<string>): number {
  let count = 0;
  for (const token of codeTokens) {
    const normalized = normalizeCodeToken(token);
    if (normalized.length < 8 || usageTokens.has(normalized)) continue;
    for (const usage of usageTokens) {
      if (usage.length > normalized.length && usage.includes(normalized)) {
        count += 1;
        break;
      }
    }
  }
  return Math.min(count, 3);
}

function weightedOverlap(taskTokens: Set<string>, candidateTokens: Set<string>, weights: Map<string, number> | undefined): number {
  let total = 0;
  for (const token of taskTokens) if (candidateTokens.has(token)) total += weights?.get(token) ?? 1;
  return total;
}

function withoutNegatedTokens(tokens: Set<string>, summary: DocumentationSummary): Set<string> {
  const negated = negatedTaskTerms(summary);
  if (negated.size === 0) return tokens;
  return new Set([...tokens].filter((token) => !negated.has(token.toLowerCase()) && !negated.has(normalizeCodeToken(token))));
}

function negatedTermInPath(file: string, summary: DocumentationSummary | undefined): string | undefined {
  if (!summary) return undefined;
  const negated = negatedTaskTerms(summary);
  if (negated.size === 0) return undefined;
  const segments = new Set(file.toLowerCase().split(/[^a-z0-9가-힣]+/).filter(Boolean));
  return [...negated].find((term) => segments.has(term) || file.toLowerCase().includes(`/${term}/`));
}

// DevGuard's own fixed scaffolding lines (see beforeAgentTaskSummary). They
// describe DevGuard's workflow, not the task, and their words ("map",
// "ranges", "routing", "input") must never become ranking tokens.
const ROUTING_BOILERPLATE_LINES = new Set([
  "Task Source: Explicit Before-Agent Input",
  "Use Read Map to choose the first file.",
  "Use Code Map ranges before opening full files.",
  "Implement the current task after reading the targeted context.",
  "Before-Agent task",
  "↓",
  "Code Index Task Routing",
  "Read Map / Code Map / Agent Brief"
]);

function taskRoutingText(summary: DocumentationSummary): string {
  const lines = (items: string[]) => items.filter((line) => !ROUTING_BOILERPLATE_LINES.has(line.trim())).join("\n");
  return [
    summary.goal,
    lines(summary.overview),
    lines(summary.structure),
    lines(summary.remainingWork),
    lines(summary.qaChecks)
  ].join("\n");
}

function indexedCandidateText(file: CodeIndexFile): string {
  return [
    file.path,
    file.role,
    file.summary,
    ...(file.userImpact ?? []),
    ...(file.developerImpact ?? []),
    ...file.imports,
    ...file.exports,
    ...file.symbols.map((symbol) => `${symbol.name} ${symbol.role ?? ""} ${symbol.summary} ${symbol.editPoint ?? ""}`),
    ...file.blocks.map((block) => `${block.name} ${block.role ?? ""} ${block.summary} ${block.editPoint ?? ""}`)
  ].join("\n");
}

function readMapTargets(summary: DocumentationSummary | undefined, files: string[], index: CodeIndex, locale: DevGuardLocale): string[] {
  if (summary?.fileChanges.length) {
    return sortReadMapCandidates(files, summary, index).flatMap((filePath) => {
      const file = summary.fileChanges.find((item) => item.file === filePath);
      const indexed = index.files[filePath];
      const primary = primaryIndexedSymbol(indexed);
      const trust = contextTrustForFile(filePath, indexed, undefined, locale);
      const trustPrefix = contextTrustBadge(trust);
      const mainReason = indexed?.summary ?? file?.changes[0] ?? file?.purpose ?? (locale === "ko-KR" ? "작업 목표와 Code Index가 일치하는 후보입니다." : "Code Index candidate matched the task goal.");
      const developerHint = indexed?.developerImpact?.[0];
      return [
        `${filePath}${formatPrimaryRange(indexed)}: ${trustPrefix} ${localizeSentence(mainReason, locale)}`,
        ...(primary?.editPoint ? [`${filePath}:${primary.startLine}-${primary.endLine}: ${trustPrefix} ${localizeSentence(primary.editPoint, locale)}`] : []),
        ...(file?.userImpact[0] ? [`${filePath}: ${trustPrefix} ${localizeSentence(file.userImpact[0], locale)}`] : []),
        ...(developerHint ? [`${filePath}: ${trustPrefix} ${localizeSentence(developerHint, locale)}`] : [])
      ];
    }).slice(0, 10);
  }
  return files.length > 0 ? files.slice(0, 8).map((file) => `${file}: ${locale === "ko-KR" ? "변경 지점 확인" : "check changed area"}`) : [locale === "ko-KR" ? "수정 대상 확인 필요" : "Targets need confirmation"];
}

function sortReadMapCandidates(files: string[], summary: DocumentationSummary, index: CodeIndex): string[] {
  // Each candidate is scored ONCE (the score tokenizes the task and the
  // file's index entry), not inside the comparator, which ran it O(n log n)
  // times: seconds of every `done` on a large Code Index.
  const changes = new Map<string, DocumentationFileChange>();
  for (const change of summary.fileChanges) if (!changes.has(change.file)) changes.set(change.file, change);
  return [...new Set(files)]
    .map((file) => ({
      file,
      // Negative intent is structural, not a score: files the task explicitly
      // excludes always come after every non-excluded candidate.
      excluded: Number(Boolean(negatedTermInPath(file, summary))),
      score: readMapCandidateScore(file, summary, index, changes.get(file))
    }))
    .sort((a, b) => a.excluded - b.excluded || b.score - a.score || a.file.localeCompare(b.file))
    .map((entry) => entry.file);
}

function readMapCandidateScore(file: string, summary: DocumentationSummary, index: CodeIndex, change?: DocumentationFileChange): number {
  const indexed = index.files[file];
  const taskText = taskRoutingText(summary);
  const codeTokens = withoutNegatedTokens(explicitCodeTokens(taskText), summary);
  const candidateText = [
    file,
    change?.purpose ?? "",
    ...(change?.changes ?? []),
    ...(change?.userImpact ?? []),
    indexed?.role ?? "",
    indexed?.summary ?? "",
    ...(indexed?.tokens ?? []),
    ...(indexed?.exports ?? []),
    ...(indexed?.developerImpact ?? []),
    ...(indexed?.blocks.map((block) => block.name) ?? []),
    ...(indexed?.symbols.slice(0, 12).map((symbol) => symbol.name) ?? [])
  ].join("\n");
  const text = [
    taskText,
    candidateText
  ].join("\n");
  const taskTokens = withoutNegatedTokens(meaningfulRankingTokens(taskText), summary);
  const candidateTokens = meaningfulRankingTokens(candidateText);
  const tokenOverlap = [...taskTokens].filter((token) => candidateTokens.has(token)).length;
  const pathTokenOverlap = [...taskTokens].filter((token) => meaningfulRankingTokens(file).has(token)).length;
  const symbolTokenOverlap = [...taskTokens].filter((token) =>
    meaningfulRankingTokens([...(indexed?.exports ?? []), ...(indexed?.symbols.map((symbol) => symbol.name) ?? []), ...(indexed?.blocks.map((block) => block.name) ?? [])].join("\n")).has(token)
  ).length;
  const usageTokens = new Set((indexed?.tokens ?? []).map((token) => normalizeCodeToken(token)).filter(Boolean));
  const exactUsageOverlap = [...codeTokens].filter((token) => usageTokens.has(normalizeCodeToken(token))).length;
  const exactSymbolOverlap = [...codeTokens].filter((token) =>
    meaningfulRankingTokens([...(indexed?.exports ?? []), ...(indexed?.symbols.map((symbol) => symbol.name) ?? [])].join("\n")).has(normalizeCodeToken(token))
  ).length;
  // Task-text only: testing the candidate's OWN text here made every file
  // with a UI-named block ("Front Card") score itself as a UI task.
  const isUiTask = summary.changeTypes.includes("UI") || /user-facing UI|layout|interaction|component/i.test(taskText);
  const isDocsTask = summary.changeTypes.includes("Docs");
  const isConfigTask = summary.changeTypes.includes("Config") || summary.changeTypes.includes("Release");
  const isQaTask = summary.changeTypes.includes("QA");
  const isRouteOrApiTask = summary.changeTypes.includes("Logic") && /api|route|handler|response|og|응답|endpoint/i.test(taskText);
  const hasComponentOwner = Boolean(indexed?.symbols.some((symbol) => symbol.kind === "component"));
  const hasUiBlock = Boolean(indexed?.blocks.some((block) => /card|hero|layout|status|settings|footer|theme|button|form|modal|view|screen|page/i.test(block.name)));
  const routeLike = /(^|\/)(api|routes?)\/|\/route\.[tj]sx?$/i.test(file);
  const pageLike = /(^|\/)(app|pages|src\/app|src\/pages)\/.*page\.[tj]sx?$/i.test(file);
  const componentLike = /(^|\/)(components|ui|views|screens)\//i.test(file);
  const helperLike = /(^|\/)(lib|utils|hooks|services|server)\//i.test(file);
  const implementationOwner = hasComponentOwner || hasUiBlock || indexed?.exports.length;
  let score = 0;

  if (change) score += 20;
  if (indexed) score += 8;
  score += exactUsageOverlap * 40;
  score += exactSymbolOverlap * 24;
  score += routePathMatchScore(file, summary);
  const weights = taskTokenWeights(summary, taskTokens);
  if (taskTokens.size > PROSE_TASK_TOKEN_THRESHOLD && indexed) score += weightedOverlap(taskTokens, usageSubwords(indexed), weights) * 16;
  score += partialCodeTokenUsage(codeTokens, usageTokens) * 24;
  score += weightedOverlap(taskTokens, candidateTokens, weights) * 10;
  score += weightedOverlap(taskTokens, meaningfulRankingTokens(file), weights) * 14;
  score += (symbolTokenOverlap > 0 ? weightedOverlap(taskTokens, meaningfulRankingTokens([...(indexed?.exports ?? []), ...(indexed?.symbols.map((symbol) => symbol.name) ?? []), ...(indexed?.blocks.map((block) => block.name) ?? [])].join("\n")), weights) : 0) * 12;
  if (hasComponentOwner) score += 8;
  if (indexed?.blocks.length) score += 4;
  const developerImpact = indexed?.developerImpact?.join("\n") ?? "";
  if (/visible .*sections?|visible .*component|user-facing .*section|before opening data|before opening auth|before opening routing/i.test(developerImpact)) score += 10;
  if (/Start from the indexed symbols and blocks before reading the full file/i.test(developerImpact)) score -= 4;

  if (isUiTask) {
    if (componentLike) score += 12;
    if (hasComponentOwner) score += 10;
    if (hasUiBlock) score += 8;
    if (pageLike && implementationOwner) score += 4;
    if (helperLike && tokenOverlap === 0) score -= 6;
    if (routeLike && exactUsageOverlap === 0 && routePathMatchScore(file, summary) === 0 && !hasUiBlock) score -= 14;
  }

  if (isRouteOrApiTask) {
    if (routeLike) score += 22;
    if (pageLike && pathTokenOverlap > 0) score += 4;
    if (componentLike && pathTokenOverlap === 0 && symbolTokenOverlap === 0) score -= 12;
  }

  if (isDocsTask) {
    if (/^(docs|README|.*\.md$)/i.test(file)) score += 25;
    if (/\.(tsx|jsx)$/i.test(file)) score -= 8;
  }
  if (isConfigTask) {
    if (/package\.json|pnpm-lock|package-lock|tsconfig|config|\.npmrc/i.test(file)) score += 25;
  }
  if (isQaTask) {
    if (/(^|\/)(?:tests?|__tests__|e2e|qa)\/|\.(?:test|spec)\.[\w]+$/i.test(file)) score += 20;
  }

  if (/Updates the user-facing wording from ".+" to "[@\w/.-]+"/i.test(text)) score -= 12;
  // A doc the previous same-workstream task produced (a phase decision, an
  // acceptance record) is continuity context, not a generic doc to demote.
  if (shouldExcludeContextCandidate(file, summary) && !workstreamPriorBySummary.get(summary)?.has(file)) score -= 90;
  if (negatedTermInPath(file, summary)) score -= 60;
  if (workstreamPriorBySummary.get(summary)?.has(file)) score += 30;
  if (workstreamDirectBySummary.get(summary)?.has(file)) score += 25;
  if (isLowSignalForTask(file, summary) && !hasStrongTargetSignal(file, summary, index)) score -= 15;
  const primary = primaryIndexedSymbol(indexed);
  if (primary && primary.endLine - primary.startLine > 250) score -= 8;
  return score;
}

// Above this many meaningful words a task is treated as prose: plain words
// are no longer promoted to exact code tokens (see explicitCodeTokens) and
// instead match code usage only through rarity-weighted overlap.
const PROSE_TASK_TOKEN_THRESHOLD = 12;

function explicitCodeTokens(value: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of value.matchAll(/`([^`]+)`/g)) {
    for (const token of match[1].split(/[^A-Za-z0-9_$.[\]/-]+/)) addCodeToken(tokens, token);
  }
  // On a long (prose) task only identifier-SHAPED words count as explicit code tokens (camelCase,
  // snake_case/SCREAMING_CASE, `$`, dotted access). A plain prose word
  // ("production", "release", "Shadow") is already a normal ranking token
  // via meaningfulRankingTokens; promoting every word of a long task to an
  // exact-usage code token (worth 35–40 points each) made prose-heavy docs
  // outrank the real implementation files on any long task description.
  const isProseTask = meaningfulRankingTokens(value).size > PROSE_TASK_TOKEN_THRESHOLD;
  for (const match of value.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?\b/g)) {
    if (!isProseTask || /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|\$|[A-Za-z]\.[A-Za-z]/.test(match[0])) addCodeToken(tokens, match[0]);
  }
  for (const match of value.matchAll(/(?:^|[\s(["'`])\/[A-Za-z0-9_./:[\]-]+/g)) {
    addCodeToken(tokens, match[0].trim());
  }
  const lower = value.toLowerCase();
  const meaningful = [...meaningfulRankingTokens(value)];
  // Bigram synthesis ("card style" -> cardStyle) guesses an identifier from
  // a SHORT phrase. On a long prose task it fabricates hundreds of fake
  // identifiers from unrelated adjacent words, each worth an exact-match
  // score, so it is skipped once the task is clearly prose.
  const synthesizeBigrams = meaningful.length <= PROSE_TASK_TOKEN_THRESHOLD;
  for (let index = 0; synthesizeBigrams && index < meaningful.length - 1; index += 1) {
    const first = meaningful[index];
    const second = meaningful[index + 1];
    if (/^[a-z][a-z0-9]+$/.test(first) && /^[a-z][a-z0-9]+$/.test(second)) {
      addCodeToken(tokens, `${first}${second[0]?.toUpperCase() ?? ""}${second.slice(1)}`);
      addCodeToken(tokens, `${first}_${second}`);
      addCodeToken(tokens, `${first}-${second}`);
    }
  }
  return tokens;
}

function addCodeToken(tokens: Set<string>, token: string): void {
  const cleaned = token.trim().replace(/^[^A-Za-z0-9_$/.[]+|[^A-Za-z0-9_$\]/.-]+$/g, "");
  if (!cleaned) return;
  const normalized = normalizeCodeToken(cleaned);
  if (!normalized || normalized.length < 2) return;
  const stop = new Set(["the", "and", "for", "from", "with", "this", "that", "current", "request", "user", "task", "code", "file", "files"]);
  if (stop.has(normalized)) return;
  tokens.add(cleaned);
  tokens.add(normalized);
}

// Pure string normalization, hit once per (task token x scored file): memoized
// with a bounded map (no staleness possible — the output depends only on the input).
const normalizedCodeTokenMemo = new Map<string, string>();

function normalizeCodeToken(value: string): string {
  let normalized = normalizedCodeTokenMemo.get(value);
  if (normalized === undefined) {
    normalized = value
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[^A-Za-z0-9가-힣]+/g, " ")
      .toLowerCase()
      .replace(/\s+/g, "");
    if (normalizedCodeTokenMemo.size >= 50_000) normalizedCodeTokenMemo.clear();
    normalizedCodeTokenMemo.set(value, normalized);
  }
  return normalized;
}

// Generated build/deploy output (e.g. AWS CDK's cdk.out) is never a task
// edit target, regardless of how many task words its manifests contain.
function isBuildOutputPath(file: string): boolean {
  return /(^|\/)(cdk\.out|dist|build|\.next|\.turbo|coverage|\.vercel\/output)\//.test(file);
}

function shouldExcludeContextCandidate(file: string, summary: DocumentationSummary): boolean {
  if (isAgentInstructionTask(taskRoutingText(summary))) return false;
  // A document named by a structured identifier the task states explicitly
  // ("phase5i", "rfc123") is a requested artifact, not a generic doc.
  if (namesTaskStructuredId(file, summary)) return false;
  return /^(AGENTS|CLAUDE)\.md$/i.test(file) || /^README(?:\.[\w-]+)?\.md$/i.test(file) || /^docs\//i.test(file);
}

const taskStructuredIdCache = new WeakMap<DocumentationSummary, Set<string>>();

function namesTaskStructuredId(file: string, summary: DocumentationSummary): boolean {
  let ids = taskStructuredIdCache.get(summary);
  if (!ids) {
    ids = new Set(structuredIdentifierTokens(taskRoutingText(summary)));
    taskStructuredIdCache.set(summary, ids);
  }
  if (ids.size === 0) return false;
  const pathTokens = meaningfulRankingTokens(file);
  return [...ids].some((id) => pathTokens.has(id));
}

function isAgentInstructionTask(taskText: string): boolean {
  return /devguard|dev-guard|claude|codex|mcp|agent instruction|agents\.md|claude\.md|readme|문서|설정|setup|handoff/i.test(taskText);
}

function routePathMatchScore(file: string, summary: DocumentationSummary): number {
  const lowerTask = taskRoutingText(summary).toLowerCase();
  return /\b(?:api|endpoint|response)\b|응답/.test(lowerTask) && /(^|\/)api\//i.test(file) ? 24 : 0;
}

function relatedCandidateScores(scored: Array<{ file: string; score: number }>, index: CodeIndex): Array<{ file: string; score: number }> {
  const related: Array<{ file: string; score: number }> = [];
  const top = scored.filter((candidate) => candidate.score >= 30).sort((a, b) => b.score - a.score).slice(0, 4);
  for (const candidate of top) {
    for (const relatedFile of resolveIndexedImports(candidate.file, index)) {
      if (relatedFile !== candidate.file) related.push({ file: relatedFile, score: relatedScore(candidate.score, 0.45) });
    }
    for (const importer of indexedImporters(candidate.file, index)) {
      related.push({ file: importer, score: relatedScore(candidate.score, 0.4) });
    }
  }
  return related;
}

// Dependency relevance is a supporting signal: a neighbor inherits only a
// fraction of its parent's score (it used to inherit parent - 12), so it can
// no longer outrank files that match the task directly.
function relatedScore(parentScore: number, factor: number): number {
  return Math.max(8, Math.round(parentScore * factor));
}

function resolveIndexedImports(file: string, index: CodeIndex): string[] {
  const entry = index.files[file];
  if (!entry) return [];
  return entry.imports.flatMap((specifier) => resolveImportSpecifier(file, specifier, index)).slice(0, 8);
}

function indexedImporters(file: string, index: CodeIndex): string[] {
  return Object.values(index.files)
    .filter((entry) => entry.path !== file)
    .filter((entry) => entry.imports.some((specifier) => resolveImportSpecifier(entry.path, specifier, index).includes(file)))
    .map((entry) => entry.path)
    .slice(0, 8);
}

function resolveImportSpecifier(fromFile: string, specifier: string, index: CodeIndex): string[] {
  if (!specifier.startsWith(".")) return [];
  const baseDir = dirname(fromFile);
  const raw = join(baseDir, specifier).replace(/\\/g, "/").replace(/^\.\//, "");
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}.jsx`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
    `${raw}/index.js`,
    `${raw}/index.jsx`
  ];
  return candidates.filter((candidate) => Boolean(index.files[candidate]));
}

function meaningfulRankingTokens(value: string): Set<string> {
  // camelCase splits at lower→Upper, and at digit→Capitalized word
  // ("item2Name"), but NOT at a digit followed by a lone capital: "Phase5C"
  // / "V2X" are one name, and must tokenize like the lowercase path segment
  // ("phase5c") they refer to.
  const expanded = value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([0-9])([A-Z][a-z])/g, "$1 $2")
    .replace(/[_/.[\]{}():"'`|@]+/g, " ")
    .toLowerCase();
  const stop = new Set([
    "the",
    "and",
    "for",
    "from",
    "with",
    "this",
    "that",
    "current",
    "changed",
    "change",
    "changes",
    "update",
    "updates",
    "adjusts",
    "behavior",
    "component",
    "components",
    "data",
    "implementation",
    "index",
    "page",
    "service",
    "services",
    "support",
    "request",
    "user",
    "util",
    "utils",
    "facing",
    "source",
    "file",
    "files",
    "tsx",
    "jsx",
    "typescript",
    "javascript"
  ]);
  const tokens = new Set(
    expanded
      .split(/[^a-z0-9가-힣]+/i)
      .map((token) => token.trim())
      .filter((token) => (token.length >= 3 || token === "og") && !stop.has(token))
  );
  for (const id of structuredIdentifierTokens(value)) tokens.add(id);
  return tokens;
}

// "Phase 5H", "Phase5H", "Phase-5H", "phase_5h" -> "phase5h"; "Step 12B" ->
// "step12b"; "RFC 123" -> "rfc123". Shorthand siblings after a slash are
// expanded with the same prefix ("Phase5H/5D" -> phase5h, phase5d). Only a
// 2-12 letter word directly followed by a number(+one letter) qualifies, and
// a separated plain number needs a capitalized/upper-case word ("RFC 123",
// "Step 4"), so ordinary prose ("top 10 files") is not glued together. The
// canonical form is ADDED next to the ordinary tokens, never replacing them.
const STRUCTURED_ID = /(?<![A-Za-z0-9])([A-Za-z]{2,12})([\s_-]?)(\d{1,4}[A-Za-z]?)(?![A-Za-z0-9])((?:\s*\/\s*\d{1,4}[A-Za-z]?(?![A-Za-z0-9]))*)/g;

export function structuredIdentifierTokens(value: string): string[] {
  const ids: string[] = [];
  for (const match of value.matchAll(STRUCTURED_ID)) {
    const [, word, separator, suffix, siblings] = match;
    const capitalized = /^[A-Z]/.test(word);
    if (separator && !/[A-Za-z]$/.test(suffix) && !capitalized) continue;
    if (separator && /^[a-z]/.test(word) && !/[A-Za-z]$/.test(suffix)) continue;
    const prefix = word.toLowerCase();
    ids.push(`${prefix}${suffix.toLowerCase()}`);
    for (const sibling of siblings.matchAll(/\d{1,4}[A-Za-z]?/g)) ids.push(`${prefix}${sibling[0].toLowerCase()}`);
  }
  return [...new Set(ids)];
}

function readMapSkips(summary: DocumentationSummary | undefined, files: string[], locale: DevGuardLocale): string[] {
  const excluded = summary?.excludedAreas?.length ? summary.excludedAreas : workingExcludedAreas(inferWorkingDomains(files));
  return excluded.map((item) => localizeSentence(item, locale)).slice(0, 10);
}

function formatPrimaryRange(file?: CodeIndexFile): string {
  const symbol = primaryIndexedSymbol(file);
  return symbol ? `:${symbol.startLine}-${symbol.endLine}` : "";
}

function contextTrustSummary(files: string[], index: CodeIndex, locale: DevGuardLocale): string[] {
  if (files.length === 0) {
    return [
      locale === "ko-KR"
        ? "Priority: Required; Index Freshness: Unknown; Relevance: Unknown; Range Confidence: Low; Coverage: Unknown; Source: Rule Only; Reason: 변경 파일이 없어 진입 범위를 확인할 수 없습니다."
        : "Priority: Required; Index Freshness: Unknown; Relevance: Unknown; Range Confidence: Low; Coverage: Unknown; Source: Rule Only; Reason: no changed files are available."
    ];
  }
  return files.slice(0, 6).map((file) => `${file}: ${formatContextTrust(contextTrustForFile(file, index.files[file], undefined, locale))}`);
}

function contextTrustForFile(file: string, indexed: CodeIndexFile | undefined, content: string | undefined, locale: DevGuardLocale): ContextTrust {
  if (indexed && content?.trim()) {
    const freshness: ContextFreshness = hashText(content) === indexed.hash ? "Fresh" : "Stale";
    return {
      priority: "Required",
      freshness,
      relevance: "Candidate",
      confidence: freshness === "Fresh" ? "Medium" : "Low",
      coverage: "Focused",
      source: freshness === "Fresh" ? "Code Index + Current Hash" : "Code Index + Hash Mismatch",
      reason:
        freshness === "Fresh"
          ? locale === "ko-KR"
            ? "현재 파일 해시가 Code Index와 일치합니다. 이는 최신성 신호이며 작업 관련성이나 range 정확도를 보장하지는 않습니다."
            : "current file hash matches the Code Index. This proves freshness, not task relevance or range accuracy."
          : locale === "ko-KR"
            ? "파일 내용이 Code Index 이후 변경되었습니다."
            : "file content changed after the Code Index was generated."
    };
  }
  if (indexed) {
    return {
      priority: "Required",
      freshness: "Fresh",
      relevance: "Candidate",
      confidence: "Medium",
      coverage: "Partial",
      source: "Code Index",
      reason: locale === "ko-KR" ? "Code Index 항목이 있습니다. 이는 읽기 후보 신호이며 누락 파일이 없다는 보장은 아닙니다." : "Code Index entry is available. This is a read-candidate signal, not a guarantee that coverage is complete."
    };
  }
  if (isIndexableSourceFile(file)) {
    return {
      priority: "Required",
      freshness: "Stale",
      relevance: "Candidate",
      confidence: "Low",
      coverage: "Unknown",
      source: "Rule Only",
      reason: locale === "ko-KR" ? "소스 파일이지만 Code Index 항목이 없습니다." : "source file has no Code Index entry."
    };
  }
  return {
    priority: "Recommended",
    freshness: "Unknown",
    relevance: "Unknown",
    confidence: "Low",
    coverage: "Unknown",
    source: "Rule Only",
    reason: locale === "ko-KR" ? "문서 또는 설정 파일은 line-range 신뢰도와 coverage를 계산하지 않습니다." : "document or config file ranges and coverage are not hash-verified."
  };
}

function formatContextTrust(trust: ContextTrust): string {
  return `Priority: ${trust.priority}; Index Freshness: ${trust.freshness}; Relevance: ${trust.relevance}; Range Confidence: ${trust.confidence}; Coverage: ${trust.coverage}; Source: ${trust.source}; Reason: ${trust.reason}`;
}

function contextTrustBadge(trust: ContextTrust): string {
  return `[${trust.priority} · ${trust.freshness} index · ${trust.relevance} relevance · ${trust.confidence} range]`;
}

function codeMapReadRanges(file: CodeIndexFile | undefined, fallback: string[], taskSummary?: DocumentationSummary, fileSummary?: DocumentationFileChange, content = "", cache?: Map<string, CodeIndexSymbol[]>): string[] {
  if (!file) return fallback;
  const candidates = indexedReadCandidates(file, taskSummary, fileSummary, content, cache);
  const ranges = candidates.slice(0, 8).map((symbol, index) =>
    [
      `${index + 1}. ${symbol.name} (${symbol.kind}) lines ${symbol.startLine}-${symbol.endLine}`,
      `   - 역할: ${symbol.role ?? symbol.summary}`,
      `   - 수정 포인트: ${symbol.editPoint ?? symbol.summary}`,
      `   - QA: ${symbol.qa ?? "changed behavior stays inside this range"}`
    ].join("\n")
  );
  return ranges.length > 0 ? ranges : fallback;
}

function primaryIndexedSymbol(file?: CodeIndexFile): CodeIndexSymbol | undefined {
  if (!file) return undefined;
  return indexedReadCandidates(file)[0];
}

// Call-scope memo only — NOT a persistent/cross-call cache. `generateCodeMap`
// and `preparedTaskContextFile` (via prepareTaskContext's `structuredFiles`
// step) independently compute indexedReadCandidates for a heavily
// overlapping file set, from the SAME taskSummary/fileSummary/content within
// one prepare_task_context call. A caller only passes `cache` when it can
// guarantee that identical (taskSummary, fileSummary, content) invariant —
// see its two call sites. Callers with no task context (e.g.
// primaryIndexedSymbol) never pass one, so they always compute fresh and
// can't collide with a cached with-task-context result for the same path.
function indexedReadCandidates(file: CodeIndexFile, taskSummary?: DocumentationSummary, fileSummary?: DocumentationFileChange, content = "", cache?: Map<string, CodeIndexSymbol[]>): CodeIndexSymbol[] {
  const cached = cache?.get(file.path);
  if (cached) return cached;
  const documentRanges = documentReadRanges(file.path, content, taskSummary);
  if (documentRanges) {
    cache?.set(file.path, documentRanges);
    return documentRanges;
  }
  const taskSpecific = extractTaskSpecificRanges(file.path, content, taskSummary);
  // taskSummary/fileSummary are fixed for this whole sort — compute their
  // (regex-heavy) token derivation ONCE instead of inside codeMapRangeScore,
  // which this comparator calls O(n log n) times per file.
  const taskCtx = codeMapRangeTaskContext(taskSummary, fileSummary);
  const ranges = [...taskSpecific, ...file.blocks, ...file.symbols];
  const scores = new Map(ranges.map((range) => [range, codeMapRangeScore(file, range, taskCtx)]));
  const sorted = ranges.sort((a, b) => {
    const score = scores.get(b)! - scores.get(a)!;
    if (score !== 0) return score;
    const priority = codeMapSymbolPriority(file.path, a) - codeMapSymbolPriority(file.path, b);
    return priority !== 0 ? priority : a.startLine - b.startLine;
  });
  const result = dedupeOverlappingRanges(sorted);
  cache?.set(file.path, result);
  return result;
}

const SMALL_DOCUMENT_LINES = 40;
const DOCUMENT_RANGE_LIMIT = 3;

/**
 * Task-relevant sections of a Markdown or JSON file (see document-ranges.ts
 * for structure). Each section is scored with the same generic primitives
 * as code: rarity-weighted task-term overlap (heading/key words count
 * triple), exact identifiers from the task, and structured identifiers
 * ("phase5h"). Only sections with a positive score are returned, best
 * first, labelled with what they are and what matched. Undefined means "no
 * structure to use" (not a doc, minified JSON, no headings) — the caller's
 * existing symbol/token ranges apply. A small document, or a task that
 * explicitly asks for a whole-document review, gets one whole-file range.
 */
function documentReadRanges(path: string, content: string, summary?: DocumentationSummary): CodeIndexSymbol[] | undefined {
  if (!summary || !content.trim()) return undefined;
  if (SCRIPT_RANGE_FILE.test(path)) return scriptReadRanges(path, content, summary);
  const isMarkdown = /\.mdx?$/i.test(path);
  if (!isMarkdown && !/\.json$/i.test(path)) return undefined;
  const lineCount = content.replace(/\n+$/, "").split(/\r?\n/).length;
  const taskText = taskRoutingText(summary);
  const wholeRequested = /\b(?:entire|whole|full)\s+(?:doc|document|file)|\breview\s+the\s+(?:whole|entire)|전체\s*(?:문서|파일)|문서\s*전체/i.test(taskText);
  if (lineCount <= SMALL_DOCUMENT_LINES || wholeRequested) {
    return [{
      name: `whole document (${lineCount} lines)`,
      kind: "block",
      startLine: 1,
      endLine: lineCount,
      summary: wholeRequested ? "The task asks for the whole document." : "Short document; read it whole.",
      editPoint: wholeRequested ? "The task asks for the whole document." : "Short document; read it whole.",
      priority: 1
    }];
  }
  const sections = isMarkdown ? markdownSections(content) : jsonSectionsForReading(jsonSections(content));
  if (sections.length === 0) return undefined;
  const lines = content.split(/\r?\n/);
  const taskTokens = withoutNegatedTokens(meaningfulRankingTokens(taskText), summary);
  const weights = taskTokenWeights(summary, taskTokens);
  const identifiers = [...withoutNegatedTokens(explicitCodeTokens(taskText), summary)].filter((token) => isIdentifierShaped(token));
  const structuredIds = new Set(structuredIdentifierTokens(taskText));
  const scored = sections
    // A top-level heading spanning (almost) the whole file is the document
    // itself, not a focused section.
    .filter((section) => !(section.kind === "markdown" && section.endLine - section.startLine + 1 >= lineCount * 0.8 && sections.length > 1))
    .map((section) => scoreDocumentSection(section, taskTokens, weights, identifiers, structuredIds))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.section.startLine - b.section.startLine);
  if (scored.length === 0) return undefined;
  // A 1-line JSON range is only useful when that line is a complete
  // decision ("status": "BLOCKED"); an object/array opening line alone was
  // always followed by a whole-file read.
  // Weak single-word matches never ride along next to a strong section.
  const floor = scored[0].score * WEAK_SECTION_SCORE_RATIO;
  const usable = scored.filter(({ section, score }) => score >= floor && (isMarkdown || section.endLine > section.startLine || isCompleteJsonLine(lines[section.startLine - 1] ?? "")));
  if (usable.length === 0) return undefined;
  const spans = usable.map(({ section, matched, score }) => {
    const span = section.kind === "markdown" ? readableMarkdownSpan(section, sections) : { startLine: section.startLine, endLine: section.endLine };
    return { ...span, names: [section.name], kind: section.kind, matched, score };
  });
  const ranges = (isMarkdown ? mergeAdjacentSpans(spans) : spans).map(({ startLine, endLine, names, kind, matched, score }) => {
    const prefix = kind === "markdown" ? (names.length > 1 || endLine > startLine ? "markdown section" : "markdown heading") : kind === "json-item" ? "json item" : "json key";
    const reason = `Matches ${matched.slice(0, 4).join(", ")}.`;
    return {
      name: truncateLine(`${prefix}: ${names.join("; ")}`, 64),
      kind: "block" as const,
      startLine,
      endLine,
      summary: reason,
      editPoint: reason,
      priority: score >= 8 ? 0 : 2,
      score
    };
  });
  const best = ranges.sort((a, b) => b.score - a.score || a.startLine - b.startLine).map(({ score: _score, ...range }) => range);
  return dedupeOverlappingRanges(best).slice(0, DOCUMENT_RANGE_LIMIT);
}

const WEAK_SECTION_SCORE_RATIO = 0.4;
/**
 * A script: whole when small (see WHOLE_FILE_SCRIPT_TOKENS); otherwise the
 * top-level sections that match the task, else its header and main block —
 * never a blind top-of-file slice. Undefined when no structure is found.
 */
function scriptReadRanges(path: string, content: string, summary: DocumentationSummary): CodeIndexSymbol[] | undefined {
  const lineCount = content.replace(/\n+$/, "").split(/\r?\n/).length;
  if (estimateTextTokens(content) <= WHOLE_FILE_SCRIPT_TOKENS) {
    return [{ name: `whole script (${lineCount} lines)`, kind: "block", startLine: 1, endLine: lineCount, summary: "Small script; read it whole.", editPoint: "Small script; read it whole.", priority: 1 }];
  }
  const sections = scriptSections(path, content);
  if (sections.length === 0) return undefined;
  const taskText = taskRoutingText(summary);
  const taskTokens = withoutNegatedTokens(meaningfulRankingTokens(taskText), summary);
  const weights = taskTokenWeights(summary, taskTokens);
  const identifiers = [...withoutNegatedTokens(explicitCodeTokens(taskText), summary)].filter((token) => isIdentifierShaped(token));
  const structuredIds = new Set(structuredIdentifierTokens(taskText));
  const scored = sections.map((section) => scoreDocumentSection(section, taskTokens, weights, identifiers, structuredIds)).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score);
  const floor = (scored[0]?.score ?? 0) * WEAK_SECTION_SCORE_RATIO;
  const chosen = scored.length > 0
    ? scored.filter((entry) => entry.score >= floor).map(({ section, matched }) => ({ section, reason: `Matches ${matched.slice(0, 4).join(", ")}.` }))
    : sections.filter((section) => section.name === "module header" || section.name === "main block").map((section) => ({ section, reason: "Script entry: header and main block." }));
  return chosen.slice(0, DOCUMENT_RANGE_LIMIT).map(({ section, reason }) => ({
    name: truncateLine(`script ${section.name}`, 64),
    kind: "block" as const,
    startLine: section.startLine,
    endLine: section.endLine,
    summary: reason,
    editPoint: reason,
    priority: 2
  }));
}

/** Below this a Markdown section cannot carry a decision with its reasons; agents re-read the whole file instead. */
const MIN_MARKDOWN_SECTION_LINES = 12;
const MAX_MARKDOWN_SECTION_LINES = 80;
/** A top-level JSON object value longer than this is offered by its own properties (one level, never deeper). */
const LARGE_JSON_OBJECT_LINES = 200;

/**
 * Extends a too-short section through the sibling sections that follow it
 * (never past its parent's end) until it is a readable unit — heading,
 * body and the immediately related sections — capped in length.
 */
function readableMarkdownSpan(section: DocumentSection, all: DocumentSection[]): { startLine: number; endLine: number } {
  let endLine = section.endLine;
  if (endLine - section.startLine + 1 >= MIN_MARKDOWN_SECTION_LINES) return { startLine: section.startLine, endLine };
  for (const next of all) {
    if (next.startLine <= endLine) continue;
    if (next.level < section.level) break;
    if (next.endLine - section.startLine + 1 > MAX_MARKDOWN_SECTION_LINES) break;
    endLine = Math.max(endLine, next.endLine);
    if (endLine - section.startLine + 1 >= MIN_MARKDOWN_SECTION_LINES) break;
  }
  return { startLine: section.startLine, endLine };
}

function mergeAdjacentSpans<T extends { startLine: number; endLine: number; names: string[]; matched: string[]; score: number }>(spans: T[]): T[] {
  const merged: T[] = [];
  for (const span of [...spans].sort((a, b) => a.startLine - b.startLine)) {
    const last = merged.at(-1);
    if (last && span.startLine <= last.endLine + 2 && Math.max(last.endLine, span.endLine) - last.startLine + 1 <= MAX_MARKDOWN_SECTION_LINES) {
      last.endLine = Math.max(last.endLine, span.endLine);
      last.names = [...last.names, ...span.names];
      last.matched = [...new Set([...last.matched, ...span.matched])];
      last.score = Math.max(last.score, span.score);
    } else merged.push({ ...span, names: [...span.names] });
  }
  return merged;
}

/** Top-level sections, with a very large top-level object replaced by its own properties. */
function jsonSectionsForReading(sections: DocumentSection[]): DocumentSection[] {
  const large = sections.filter((section) => section.kind === "json-key" && section.endLine - section.startLine + 1 > LARGE_JSON_OBJECT_LINES);
  const insideLarge = (section: DocumentSection) => large.find((parent) => section.startLine > parent.startLine && section.endLine <= parent.endLine);
  const split = new Set(large.filter((parent) => sections.some((section) => section.kind === "json-child" && insideLarge(section) === parent)));
  return sections.filter((section) => (section.kind === "json-child" ? split.has(insideLarge(section) as DocumentSection) : !split.has(section)));
}

function isCompleteJsonLine(line: string): boolean {
  const text = line.trim().replace(/,$/, "");
  if (/^"(?:[^"\\]|\\.)*"\s*:\s*(?![[{])\S/.test(text)) return true;
  const opens = (text.match(/[[{]/g) ?? []).length;
  return opens > 0 && opens === (text.match(/[\]}]/g) ?? []).length && !/^"[^"]*"\s*:\s*(?:\[\s*\]|\{\s*\})$/.test(text);
}

function scoreDocumentSection(section: DocumentSection, taskTokens: Set<string>, weights: Map<string, number> | undefined, identifiers: string[], structuredIds: Set<string>): { section: DocumentSection; score: number; matched: string[] } {
  const nameTokens = meaningfulRankingTokens(section.name);
  const bodyTokens = meaningfulRankingTokens(section.text);
  const normalizedBody = normalizeCodeToken(section.text);
  const matched: string[] = [];
  let score = weightedOverlap(taskTokens, nameTokens, weights) * 3 + weightedOverlap(taskTokens, bodyTokens, weights);
  for (const token of taskTokens) if (nameTokens.has(token) || bodyTokens.has(token)) matched.push(token);
  for (const identifier of identifiers) {
    if (normalizedBody.includes(normalizeCodeToken(identifier))) {
      score += 4;
      matched.unshift(identifier);
    }
  }
  for (const id of structuredIds) {
    if (nameTokens.has(id)) score += 4;
    else if (bodyTokens.has(id)) score += 2;
  }
  return { section, score, matched: [...new Set(matched)] };
}

function extractTaskSpecificRanges(file: string, content: string, taskSummary?: DocumentationSummary): CodeIndexSymbol[] {
  if (!content.trim() || !taskSummary) return [];
  const taskText = taskRoutingText(taskSummary);
  const codeTokens = explicitCodeTokens(taskText);
  if (codeTokens.size === 0) return [];
  const normalizedTokens = new Set([...codeTokens].map((token) => normalizeCodeToken(token)).filter(Boolean));
  const lines = content.split(/\r?\n/);
  const matches: Array<{ index: number; tokens: string[] }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNormalized = normalizeCodeToken(line);
    const hitTokens = [...normalizedTokens].filter((token) => token.length >= 2 && lineNormalized.includes(token));
    if (hitTokens.length > 0) matches.push({ index, tokens: hitTokens });
  }
  if (matches.length === 0) return [];
  const clusters: Array<{ start: number; end: number; tokens: Set<string> }> = [];
  for (const match of matches) {
    const start = Math.max(0, match.index - 8);
    const end = Math.min(lines.length - 1, match.index + 10);
    const previous = clusters[clusters.length - 1];
    if (previous && start <= previous.end + 24 && Math.max(previous.end, end) - previous.start <= 90) {
      previous.end = Math.max(previous.end, end);
      for (const token of match.tokens) previous.tokens.add(token);
    } else {
      clusters.push({ start, end, tokens: new Set(match.tokens) });
    }
  }
  return clusters
    .map((cluster) => {
      const text = lines.slice(cluster.start, cluster.end + 1).join("\n");
      const actualSignals = taskRangeSignals(text, codeTokens);
      return {
        name: taskRangeLabel(actualSignals, [...cluster.tokens]),
        kind: "block" as const,
        startLine: cluster.start + 1,
        endLine: cluster.end + 1,
        summary: `Task-specific exact code range in ${file}.`,
        role: "Exact task-token usage range.",
        editPoint: taskRangeReason(actualSignals),
        qa: "Verify the exact usage participates in the requested behavior.",
        priority: 0
      };
    })
    .filter((range) => range.endLine >= range.startLine)
    .sort((a, b) => taskSpecificRangePriority(a) - taskSpecificRangePriority(b) || a.startLine - b.startLine)
    .slice(0, 6);
}

// Signals are the task's own identifier-shaped tokens (camelCase,
// snake_case, dotted access) literally present in the range — never a fixed
// vocabulary — so the label always names what actually matched.
function taskRangeSignals(text: string, codeTokens: Set<string>): string[] {
  const signals = new Set<string>();
  for (const token of codeTokens) {
    if (isIdentifierShaped(token) && text.includes(token)) signals.add(token);
  }
  return [...signals];
}

function taskRangeLabel(signals: string[], matchedTokens: string[] = []): string {
  if (signals.length > 0) return `exact code usage: ${signals.slice(0, 3).join(", ")}`;
  return matchedTokens.length > 0 ? `task terms: ${matchedTokens.slice(0, 3).join(", ")}` : "task-specific code range";
}

function taskRangeReason(signals: string[]): string {
  return signals.length > 0
    ? `Contains ${signals.slice(0, 6).join(", ")}; these exact code signals match the task and should be read before generic JSX sections.`
    : "Contains exact task tokens; read this before broad search.";
}

function taskSpecificRangePriority(range: CodeIndexSymbol): number {
  return range.name.startsWith("exact code usage: ") ? 0 : 1;
}

function codeMapRangeTaskContext(taskSummary?: DocumentationSummary, fileSummary?: DocumentationFileChange): { taskText: string; taskTokens: Set<string>; codeTokens: Set<string>; isUiTask: boolean } {
  const taskText = [
    taskSummary ? taskRoutingText(taskSummary) : "",
    fileSummary?.purpose ?? "",
    ...(fileSummary?.changes ?? []),
    ...(fileSummary?.userImpact ?? []),
    ...(fileSummary?.qa ?? [])
  ].join("\n");
  const taskTokens = meaningfulRankingTokens([
    taskText
  ].join("\n"));
  const codeTokens = explicitCodeTokens(taskText);
  const isUiTask = Boolean(taskSummary?.changeTypes.includes("UI") || /\b(?:ui|layout|interaction|card|section|screen|view|cta|button|form)\b/i.test(taskText));
  return { taskText, taskTokens, codeTokens, isUiTask };
}

function codeMapRangeScore(file: CodeIndexFile, symbol: CodeIndexSymbol, taskCtx: { taskText: string; taskTokens: Set<string>; codeTokens: Set<string>; isUiTask: boolean }): number {
  const { taskText, taskTokens, codeTokens, isUiTask } = taskCtx;
  const rangeText = [
    symbol.name,
    symbol.kind,
    symbol.summary,
    symbol.role ?? "",
    symbol.editPoint ?? "",
    symbol.qa ?? ""
  ].join("\n");
  const rangeTokens = meaningfulRankingTokens([
    rangeText
  ].join("\n"));
  const nameTokens = meaningfulRankingTokens(symbol.name);
  const editTokens = meaningfulRankingTokens(`${symbol.role ?? ""}\n${symbol.editPoint ?? ""}\n${symbol.summary}`);
  const tokenOverlap = [...taskTokens].filter((token) => rangeTokens.has(token)).length;
  const nameOverlap = [...taskTokens].filter((token) => nameTokens.has(token)).length;
  const editOverlap = [...taskTokens].filter((token) => editTokens.has(token)).length;
  const exactCodeOverlap = [...codeTokens].filter((token) => normalizeCodeToken(rangeText).includes(normalizeCodeToken(token))).length;
  const lineCount = Math.max(1, symbol.endLine - symbol.startLine + 1);
  const fileMaxLine = Math.max(...[...file.blocks, ...file.symbols].map((candidate) => candidate.endLine), lineCount);
  const uiRange = /visible|user-facing|layout|interaction|cta|form|button|section|card|page|screen|view|front|back|hero|footer/i.test(rangeText);
  const behaviorRange = /handler|route|response|login|auth|submit|click|toggle|open|close|show|hide/i.test(rangeText);
  let score = 0;

  score += exactCodeOverlap * 45;
  score += nameOverlap * 18;
  score += editOverlap * 10;
  score += tokenOverlap * 6;
  if (symbol.priority === 0 && /^exact code usage: /.test(symbol.name)) score += 60;
  if (file.exports.includes(symbol.name)) score += 8;
  if (symbol.kind === "block") score += 6;
  if (symbol.kind === "component" || symbol.kind === "function" || symbol.kind === "class") score += 5;
  if (uiRange || behaviorRange) score += 4;
  if (isUiTask && symbol.kind === "block" && uiRange) score += 18;
  if (isUiTask && symbol.kind === "component" && uiRange) score += 8;
  if (isUiTask && (symbol.kind === "function" || symbol.kind === "const") && !uiRange && !behaviorRange) score -= 12;
  if (isUiTask && symbol.kind === "function" && tokenOverlap < 2 && nameOverlap === 0) score -= 10;
  if (typeof symbol.priority === "number") score += Math.max(0, 8 - symbol.priority);

  if (nameOverlap === 0 && /mark|brand|logo|icon|seal|watermark/i.test(symbol.name)) score -= 30;
  if (nameOverlap === 0 && tokenOverlap === 0 && /helper|utility|util|constant/i.test(symbol.name)) score -= 12;
  if (symbol.kind === "type" || symbol.kind === "interface") score -= 8;
  if (symbol.kind === "const") score -= tokenOverlap > 0 ? 10 : 18;
  if (lineCount <= 2 && symbol.kind !== "const" && symbol.kind !== "type" && symbol.kind !== "interface") score -= 3;
  if (lineCount > 250) score -= 10;
  if (fileMaxLine > 80 && lineCount / fileMaxLine > 0.75) score -= 8;
  return score;
}

function dedupeOverlappingRanges(candidates: CodeIndexSymbol[]): CodeIndexSymbol[] {
  const selected: CodeIndexSymbol[] = [];
  for (const candidate of candidates) {
    const duplicateIndex = selected.findIndex((existing) => rangesOverlapRatio(existing, candidate) >= 0.8 && rangeSizeRatio(existing, candidate) >= 0.7);
    if (duplicateIndex >= 0) {
      const existing = selected[duplicateIndex];
      const existingSize = existing.endLine - existing.startLine + 1;
      const candidateSize = candidate.endLine - candidate.startLine + 1;
      if (existing.priority !== 0 && candidate.priority === 0) selected[duplicateIndex] = candidate;
      else if (existing.priority !== 0 && candidateSize < existingSize && candidateSize >= 4) selected[duplicateIndex] = candidate;
      continue;
    }
    const enclosing = selected.find((existing) => existing.startLine <= candidate.startLine && existing.endLine >= candidate.endLine);
    if (enclosing) {
      const enclosingSize = enclosing.endLine - enclosing.startLine + 1;
      const candidateSize = candidate.endLine - candidate.startLine + 1;
      if (candidateSize >= 4 && candidateSize / enclosingSize < 0.7) selected.push(candidate);
      continue;
    }
    const enclosed = selected.find((existing) => candidate.startLine <= existing.startLine && candidate.endLine >= existing.endLine);
    if (enclosed) {
      const enclosedSize = enclosed.endLine - enclosed.startLine + 1;
      const candidateSize = candidate.endLine - candidate.startLine + 1;
      if ((candidate.kind === "component" || candidate.kind === "function" || candidate.kind === "class") && enclosedSize / candidateSize < 0.7) selected.push(candidate);
      continue;
    }
    selected.push(candidate);
  }
  return selected;
}

function rangeSizeRatio(a: CodeIndexSymbol, b: CodeIndexSymbol): number {
  const aSize = a.endLine - a.startLine + 1;
  const bSize = b.endLine - b.startLine + 1;
  return Math.min(aSize, bSize) / Math.max(1, Math.max(aSize, bSize));
}

function rangesOverlapRatio(a: CodeIndexSymbol, b: CodeIndexSymbol): number {
  const start = Math.max(a.startLine, b.startLine);
  const end = Math.min(a.endLine, b.endLine);
  if (end < start) return 0;
  const overlap = end - start + 1;
  const smaller = Math.min(a.endLine - a.startLine + 1, b.endLine - b.startLine + 1);
  return overlap / Math.max(1, smaller);
}

function codeMapSymbolPriority(file: string, symbol: CodeIndexSymbol): number {
  const name = symbol.name.toLowerCase();
  if (typeof symbol.priority === "number") return symbol.priority;
  if (/runtime-state\.ts$/.test(file)) {
    if (/readmap|codemap|agentbrief|codeindex|changelog|agent brief|read map|code map|updatecodeindex|appendchangelog/.test(name)) return 0;
    if (/documentation|workingcontext|agentcontext|handoff|processdoneevent/.test(name)) return 1;
  }
  if (/paths\.ts$/.test(file) && /devguardpaths|read map|code map|agent brief/.test(name)) return 0;
  if (/install-agent-instructions\.ts$/.test(file) && /shareddevguardinstructions|agentsmdsection|claudemdsection/.test(name)) return 0;
  if (/index\.ts$/.test(file) && /rundone|runhandoff|printhelp/.test(name)) return 0;
  if (symbol.kind === "block") return 2;
  if (symbol.kind === "function" || symbol.kind === "component") return 3;
  return 5;
}

function extractCodeSections(file: string, content: string): { readFirst: string[]; skip: string[] } {
  if (!content.trim()) {
    return {
      readFirst: [codeMapFilePurpose(file)],
      skip: ["Unchanged adjacent modules"]
    };
  }
  const names = new Set<string>();
  const patterns = [
    /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/gm,
    /^\s*(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=/gm,
    /^\s*(?:export\s+)?interface\s+([A-Za-z0-9_]+)/gm,
    /^\s*(?:export\s+)?type\s+([A-Za-z0-9_]+)/gm,
    /<([A-Z][A-Za-z0-9_.]*)\b/g
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1] && names.size < 12) names.add(match[1]);
    }
  }
  const readFirst = [...names].slice(0, 8);
  return {
    readFirst: readFirst.length > 0 ? readFirst : [codeMapFilePurpose(file)],
    skip: codeMapSkipSections(file, content)
  };
}

function codeMapFilePurpose(file: string): string {
  if (/runtime-state\.ts$/.test(file)) return "done / report / handoff / context generation";
  if (/dashboard\.ts$/.test(file)) return "dashboard rendering and API state";
  if (/watch\.ts$/.test(file)) return "watch engine";
  if (/index\.ts$/.test(file)) return "CLI router";
  if (/install-agent-instructions\.ts$/.test(file)) return "AGENTS.md / CLAUDE.md generation";
  if (/README|docs\//i.test(file)) return "user documentation";
  return "changed file";
}

function codeMapEditTargets(summary: DocumentationFileChange | undefined, fallback: string[], locale: DevGuardLocale): string[] {
  if (summary?.changes.length) return summary.changes.slice(0, 4).map((item) => localizeSentence(item, locale));
  return fallback.slice(0, 4);
}

function codeMapSkipSections(file: string, content: string): string[] {
  const skips = new Set<string>();
  if (!/runtime-state\.ts$/.test(file)) skips.add("Unrelated helpers in this file");
  if (/runtime-state\.ts$/.test(file)) {
    skips.add("watch runtime write path unless watch behavior is requested");
    skips.add("hook runtime integration unless hook behavior is requested");
    skips.add("dashboard rendering unless dashboard files changed");
  }
  if (/dashboard\.ts$/.test(file)) skips.add("report generation logic");
  if (/auth|login|session/i.test(content)) skips.add("Auth flow unless directly requested");
  if (/database|schema|prisma|supabase/i.test(content)) skips.add("Database flow unless directly requested");
  return [...skips].slice(0, 6);
}

function renderWorkingContext(input: { files: string[]; state: ProjectState; historyRecords: HistoryRecord[]; projectKnowledge: string; locale: DevGuardLocale; documentationSummary?: DocumentationSummary; taskSource?: ContextTaskSource }): string {
  const profile = parseWorkingProjectKnowledge(input.projectKnowledge);
  const domains = inferWorkingDomains(input.files);
  // Trust the caller's session-gated resolution (resolveBeforeAgentContext); do NOT
  // fall back to raw state.lastDocumentationSummary here, or a stale cross-session
  // summary would bypass the session-lineage gate and reappear as the active goal.
  const documentationSummary = input.documentationSummary;
  const entryFiles = workingEntryFiles(input.files, profile);
  const componentTree = workingComponentTree(domains);
  const excludedAreas = documentationSummary?.excludedAreas.length ? documentationSummary.excludedAreas.map((item) => localizeSentence(item, input.locale)) : workingExcludedAreas(domains);
  // With no active task (documentationSummary undefined here means
  // taskSource is "history-fallback"/"none" — see resolveBeforeAgentContext),
  // workingCurrentWork's own fallback would otherwise infer a "current
  // work" description from recently-touched files/domains (history) or
  // state.lastSummary — exactly the "history promoted as current task"
  // pattern this must not do. Say plainly that there is no active task.
  const currentWork = documentationSummary?.goal
    ? localizeSentence(documentationSummary.goal, input.locale)
    : input.locale === "ko-KR"
      ? "현재 활성화된 DevGuard task가 없습니다. `prepare_task_context`를 호출하세요."
      : "No active DevGuard task. Call `prepare_task_context` for the current request.";
  const structure = documentationSummary?.structure.length ? documentationSummary.structure.map((item) => localizeSentence(item, input.locale)) : workingCurrentStructure(domains);
  const tips = workingTips(domains);

  return [
    "# Working Context",
    "",
    "> Structural workspace map. Use this for project/work-area context, not for next-step instructions.",
    "",
    "## 문서 역할",
    "- 현재 작업이 속한 구조와 제외 범위를 설명합니다.",
    `- 파일 읽기 순서는 \`${devguardPaths.readMap}\`이 원본입니다.`,
    `- 파일 내부 line range는 \`${devguardPaths.codeMap}\`이 원본입니다.`,
    `- 다음 행동과 검증 상태는 \`${devguardPaths.projectHandoff}\`와 \`${devguardPaths.qualityReport}\`가 원본입니다.`,
    "",
    "## 현재 작업",
    `- ${currentWork}`,
    `- Task Source: ${taskSourceLabel(input.taskSource ?? "none", input.locale)}`,
    "",
    "## 작업 범위",
    "",
    "수정 대상",
    ...formatBullets(workingTargets(domains)),
    "",
    "수정 제외",
    ...formatBullets(excludedAreas),
    "",
    "## 진입 파일",
    ...(hasTaskSpecificRouting(input.taskSource)
      ? entryFiles.map((file, index) => `${index + 1}. \`${file}\``)
      : ["현재 task 기준 진입 파일을 제공할 수 없습니다. `prepare_task_context`를 호출하세요."]),
    "",
    "## 컴포넌트 관계",
    ...(componentTree.length > 0 ? componentTree : ["- (no structural map; start from the entry files above)"]),
    "",
    "## 현재 구조",
    ...structure,
    "",
    "## AI 작업 팁",
    ...formatBullets(tips)
  ].join("\n") + "\n";
}

function parseWorkingProjectKnowledge(content: string): { entryPoints: string[]; architecture: Array<{ name: string; files: string[] }> } {
  try {
    const parsed = JSON.parse(content) as {
      summary?: { entryPoints?: string[] };
      architecture?: { modules?: Array<{ name?: string; files?: string[] }> };
    };
    return {
      entryPoints: parsed.summary?.entryPoints ?? [],
      architecture: (parsed.architecture?.modules ?? []).map((module) => ({
        name: module.name ?? "Unknown",
        files: module.files ?? []
      }))
    };
  } catch {
    return { entryPoints: [], architecture: [] };
  }
}

function inferWorkingDomains(files: string[]): Set<string> {
  const domains = new Set<string>();
  for (const file of files) {
    if (/packages\/cli\/src\/dashboard/i.test(file)) domains.add("dashboard");
    if (/packages\/cli\/src\/(runtime-state|self|report|review|quality)/i.test(file)) domains.add("reports");
    if (/packages\/cli\/src\/(index|configure|config|paths|init|prepare)/i.test(file)) domains.add("cli");
    if (/packages\/cli\/src\/(watch|watch-format)/i.test(file)) domains.add("watch");
    if (/packages\/cli\/src\/(hooks|agent-strategies)/i.test(file)) domains.add("hooks");
    if (/packages\/cli\/src\/knowledge/i.test(file)) domains.add("knowledge");
    if (/docs\/|README|\.md$/i.test(file)) domains.add("docs");
    if (/packages\/core\//i.test(file)) domains.add("core");
    if (/package\.json|pnpm-lock|tsconfig|\.npmrc/i.test(file)) domains.add("config");
  }
  if (domains.size === 0) domains.add("general");
  return domains;
}

function workingCurrentWork(state: ProjectState, domains: Set<string>): string {
  if (domains.has("reports")) return "Quality Report / Working Context 생성 흐름 개선";
  if (domains.has("dashboard")) return "Dashboard UX 또는 상태 렌더링 조정";
  if (domains.has("watch")) return "watch 런타임 상태 추적 조정";
  if (domains.has("hooks")) return "agent hook/notify 자동 완료 흐름 조정";
  if (domains.has("knowledge")) return "Project Knowledge 생성 및 활용 조정";
  return state.lastSummary && state.lastSummary !== "확인 필요" ? historyIntentOnly(state.lastSummary) : "현재 작업 목표 확인 필요";
}

function workingTargets(domains: Set<string>): string[] {
  const targets: string[] = [];
  if (domains.has("reports")) targets.push("Generated report pipeline", "Quality Report rendering", "Working Context structure map", "runtime QA metadata");
  if (domains.has("dashboard")) targets.push("Dashboard rendering", "Dashboard i18n copy", "Dashboard API state mapping");
  if (domains.has("cli")) targets.push("CLI command routing", "generated artifact output list", "configuration paths");
  if (domains.has("watch")) targets.push("watch runtime state", "pending file tracking", "dashboard refresh state");
  if (domains.has("hooks")) targets.push("Claude/Codex completion triggers", "hook script status", "agent strategy verification");
  if (domains.has("knowledge")) targets.push("Project Knowledge extraction", "first-run project understanding");
  if (hasDevGuardSelfDomain(domains) && domains.has("docs")) targets.push("README/docs user-facing guidance");
  if (hasDevGuardSelfDomain(domains) && domains.has("config")) targets.push("package/config metadata");
  return targets.length > 0 ? [...new Set(targets)] : ["진입 파일 목록 기준 (현재 task의 Code Index routing)"];
}

// No unsourced exclusions: these used to be DevGuard-repo domain defaults
// ("Dashboard UI", "auth / database / routing") rendered for every project.
// Real exclusions come from the task text (taskScopeConstraints).
function workingExcludedAreas(_domains: Set<string>): string[] {
  return [];
}

// Domains inferWorkingDomains derives from DevGuard's OWN source layout;
// the DevGuard-specific trees/tips/targets apply only when one is present.
const DEVGUARD_SELF_DOMAINS = new Set(["dashboard", "reports", "cli", "watch", "hooks", "knowledge", "core"]);

function hasDevGuardSelfDomain(domains: Set<string>): boolean {
  return [...domains].some((domain) => DEVGUARD_SELF_DOMAINS.has(domain));
}

function workingEntryFiles(files: string[], profile: { entryPoints: string[]; architecture: Array<{ name: string; files: string[] }> }): string[] {
  const priority = [
    "packages/cli/src/runtime-state.ts",
    "packages/cli/src/self.ts",
    "packages/cli/src/index.ts",
    "packages/cli/src/paths.ts",
    "packages/cli/src/dashboard.ts",
    "packages/cli/src/dashboard-i18n.ts",
    "packages/cli/src/watch.ts",
    "packages/cli/src/knowledge.ts"
  ];
  const scopedFiles = files.filter((file) => /\.(ts|tsx|js|jsx|md|json)$/i.test(file));
  const candidates =
    scopedFiles.length > 0
      ? [...priority.filter((file) => scopedFiles.includes(file)), ...scopedFiles]
      : [...profile.entryPoints, ...profile.architecture.flatMap((module) => module.files.slice(0, 2))];
  return [...new Set(candidates)].slice(0, 8);
}

function workingComponentTree(domains: Set<string>): string[] {
  if (domains.has("reports")) {
    return [
      "dev-guard done",
      "├── processDoneEvent",
      "│   ├── assessCompletionQuality",
      "│   ├── renderQualityReport",
      "│   ├── generateProjectHandoff",
      "│   ├── generateWorkingContext",
      "│   ├── generateAgentContext",
      "│   └── generateNextClaudePrompt",
      "└── writes generated artifacts under `.devguard/reports`, `.devguard/context`, `.devguard/prompts`",
      "",
      "dev-guard self-check",
      "├── runs validation steps",
      "└── recordQAExecutionResult → runtime QA metadata"
    ];
  }
  if (domains.has("dashboard")) {
    return [
      "Dashboard",
      "├── Status",
      "├── Next Action",
      "├── Quick Actions",
      "├── Session Summary",
      "├── Settings",
      "└── Advanced Details"
    ];
  }
  if (domains.has("watch")) {
    return [
      "dev-guard watch",
      "├── file change filter",
      "├── runtime state writer",
      "├── dashboard server",
      "└── external done/status refresh observer"
    ];
  }
  if (!hasDevGuardSelfDomain(domains)) return [];
  return ["CLI", "├── packages/cli/src/index.ts", "├── command implementation files", "└── generated `.devguard` artifacts"];
}

function workingCurrentStructure(domains: Set<string>): string[] {
  if (domains.has("reports")) {
    return [
      "CLI command",
      "↓",
      "`processDoneEvent`",
      "↓",
      "quality assessment + runtime QA metadata",
      "↓",
      "generated reports/prompts/context files"
    ];
  }
  if (domains.has("dashboard")) {
    return ["Dashboard API state", "↓", "normalized dashboard state", "↓", "compact home cards", "↓", "advanced details"];
  }
  return ["CLI entry", "↓", "command handler", "↓", "runtime state", "↓", "generated `.devguard` artifacts"];
}

function workingTips(domains: Set<string>): string[] {
  const tips = ["Start with the entry files above before opening adjacent modules.", "Do not scan `.devguard/**`; it is generated runtime state."];
  if (!hasDevGuardSelfDomain(domains)) return tips;
  if (domains.has("reports")) tips.push("For generated report behavior, start in `packages/cli/src/runtime-state.ts`.", "For QA result capture, start in `packages/cli/src/self.ts`.");
  if (!domains.has("dashboard")) tips.push("Dashboard UI is not part of the current edit unless a dashboard file appears in changed files.");
  if (!domains.has("hooks")) tips.push("Hook runtime is not part of the current edit.");
  if (!domains.has("watch")) tips.push("watch auto-finalization behavior is not part of the current edit.");
  return tips;
}

function renderAgentContext(input: {
  projectPurpose: string;
  currentGoal: string;
  lastSummary: string;
  recentHistory: string[];
  lastChangedFiles: string[];
  qualityVerdict: string;
  qualityWhy: string[];
  importantDecisions: string[];
  documentationSummary?: DocumentationSummary;
  taskSource?: ContextTaskSource;
}): string {
  return [
    "# Agent Context",
    "",
    "> Session state and context usage rules. This is not a Handoff or Quality Report copy.",
    "",
    "## Context Entry",
    "",
    "### New Task",
    "1. Call DevGuard MCP `prepare_task_context` with the current user request.",
    "2. Open the returned highest-priority file and line range first.",
    "3. Expand only when callers, dependencies, routes, schemas, tests, or data flow require it.",
    `4. Use \`${devguardPaths.agentBrief}\`, \`${devguardPaths.readMap}\`, and \`${devguardPaths.codeMap}\` only when MCP is unavailable or its result is insufficient.`,
    `5. Do not treat \`${devguardPaths.projectHandoff}\` as the source of truth for a new task.`,
    "",
    "### Resumed Task",
    `1. Read \`${devguardPaths.projectHandoff}\` only when the user explicitly asks to continue previous work.`,
    "2. Convert the handoff next action into a concrete task.",
    "3. Call DevGuard MCP `prepare_task_context` with that concrete task.",
    "4. Continue from the returned file and range recommendations.",
    "",
    "### MCP Fallback",
    `1. \`${devguardPaths.agentBrief}\` — task intent and constraints`,
    `2. \`${devguardPaths.readMap}\` — file priority`,
    `3. \`${devguardPaths.codeMap}\` — file-internal ranges`,
    `4. \`${devguardPaths.workingContext}\` — structural background only when needed`,
    "",
    "## Current State",
    `- project purpose: ${input.projectPurpose}`,
    `- current goal: ${input.currentGoal}`,
    `- task source: ${taskSourceLabel(input.taskSource ?? "none", "en-US")}`,
    `- current change summary: ${input.lastSummary}`,
    "",
    "## Previous Session History",
    "> Background only — these are past sessions, not the current task. Do not treat any line below as describing current work.",
    ...input.recentHistory
      .map(sanitizeHandoffText)
      .filter(isUsefulHandoffText)
      .slice(0, 3)
      .map((line) => `- ${line}`),
    "",
    "## Quality Status",
    `- verdict: ${input.qualityVerdict}`,
    `- details: \`${devguardPaths.qualityReport}\``,
    "",
    "## Handoff Scope",
    `- previous-session handoff: \`${devguardPaths.projectHandoff}\``,
    "- use it by default only for explicitly resumed work",
    "- for new tasks, call `prepare_task_context` first and treat the user request as authoritative",
    "",
    "## Important Decisions",
    ...formatBullets(input.importantDecisions),
    "",
    "## Do Not Touch",
    ...(input.documentationSummary?.excludedAreas.length
      ? input.documentationSummary.excludedAreas.slice(0, 8).map((area) => `- ${area}`)
      : []),
    `- \`${devguardPaths.reportsDir}\`, \`${devguardPaths.promptsDir}\`, \`${devguardPaths.contextDir}\`, \`${devguardPaths.runtime}\` — auto-generated by dev-guard`,
    "- large refactors not explicitly requested",
    "",
    "## Additional Context",
    `- project knowledge: \`${devguardPaths.projectKnowledge}\``,
    `- architecture: \`${devguardPaths.architecture}\``,
    `- decisions: \`${devguardPaths.decisions}\``
  ].join("\n") + "\n";
}

function renderNextClaudePrompt(input: { qualityVerdict: string; nextBestTask: string }): string {
  return [
    "# Next Claude Prompt",
    "",
    "> Fallback artifact. When DevGuard MCP is available, `prepare_task_context` already returns everything below — do not read this file in addition.",
    "",
    "For a new task:",
    "",
    "1. Call DevGuard MCP `prepare_task_context` with the user's current request.",
    "2. Open the returned highest-priority file and line range first.",
    "3. Expand only when dependencies or data flow require it.",
    "",
    "For explicitly resumed work:",
    "",
    `1. Read \`${devguardPaths.projectHandoff}\`.`,
    "2. Convert the next action into a concrete task.",
    "3. Call `prepare_task_context`.",
    "",
    "MCP fallback:",
    "",
    `1. \`${devguardPaths.agentBrief}\` — task intent and constraints`,
    `2. \`${devguardPaths.readMap}\` — what to read first`,
    `3. \`${devguardPaths.codeMap}\` — where to read inside changed files`,
    `4. \`${devguardPaths.workingContext}\` — structural background only when needed`,
    "",
    "Do not use project handoff as the source of truth for a new task.",
    "Do not perform repository-wide scans when DevGuard returns relevant candidates.",
    "",
    "---",
    "",
    `Quality: **${input.qualityVerdict}**`,
    "",
    `Next Task: ${input.nextBestTask}`
  ].join("\n") + "\n";
}

function buildDocumentationSummary(input: {
  changedFiles: string[];
  diffText: string;
  diffStat: string;
  taskText: string;
  canonicalGoal?: string;
  qaResults?: Record<string, QAExecutionResult>;
  staleQaResults?: Record<string, QAExecutionResult>;
  /** Evidence recorded with no active DevGuard task (see Task Binding
   *  Contract) — real, never silently attached to current-task QA facts,
   *  but surfaced diagnostically in remainingWork. */
  unboundQaResults?: Record<string, QAExecutionResult>;
  /** The explicit current task text only (not tasks.md/project.md prose), used
   *  for constraint extraction so unrelated document text can't be misread
   *  as a current-task constraint. */
  currentTaskText?: string;
}): DocumentationSummary {
  const fileDiffs = splitUnifiedDiffByFile(input.diffText);
  const fileChanges = (input.changedFiles.length > 0 ? input.changedFiles : [...fileDiffs.keys()]).map((file) =>
    summarizeDocumentationFileChange(file, fileDiffs.get(file) ?? "")
  );
  const changeTypes = uniqueChangeTypes(fileChanges.flatMap((file) => file.type));
  const affected = affectedAreasFromDocumentation(fileChanges, changeTypes);
  const risk = documentationRisk(fileChanges, changeTypes);
  const constraints = extractTaskConstraints(input.currentTaskText);
  return {
    goal: documentationGoal(input.taskText, fileChanges, changeTypes, input.canonicalGoal),
    overview: documentationOverview(fileChanges, changeTypes),
    changeTypes,
    impact: {
      affected,
      unaffected: [],
      risk: risk.level,
      riskReason: risk.reason
    },
    fileChanges,
    qaChecks: documentationQAChecks(fileChanges, changeTypes, input.qaResults, constraints),
    remainingWork: documentationRemainingWork(fileChanges, changeTypes, input.qaResults, input.staleQaResults, input.unboundQaResults),
    structure: documentationStructure(changeTypes),
    excludedAreas: taskScopeConstraints(input.currentTaskText),
    constraints
  };
}

/**
 * Extracts structured, actionable constraints from the explicit current
 * task text. This is intentionally a small fixed-pattern matcher, not a
 * general NLP parser — only constraint kinds DevGuard can actually act on
 * (filtering recommended commands) get a dedicated kind; every other
 * constraint-shaped sentence is kept verbatim as CUSTOM so it still survives
 * into Handoff/Next Prompt for a human to read, even though DevGuard cannot
 * enforce it automatically.
 */
export function extractTaskConstraints(taskText: string | undefined): TaskConstraint[] {
  if (!taskText || !taskText.trim()) return [];
  const constraints: TaskConstraint[] = [];
  const add = (kind: TaskConstraint["kind"], text: string) => {
    if (!constraints.some((item) => item.kind === kind)) constraints.push({ kind, text } as TaskConstraint);
  };
  if (/\bno\s+devguard\s+cli\b/i.test(taskText) || /devguard\s*cli\S*\s*(를|을)?\s*(사용하지|실행하지)\s*(마|말)/.test(taskText)) {
    add("NO_DEVGUARD_CLI", "no DevGuard CLI");
  }
  if (/\bno\s+full[- ]repo(\s+lint)?(\s*\/?\s*test)?(\s*\/?\s*build)?\b/i.test(taskText) && /build/i.test(taskText)) {
    add("NO_FULL_REPO_BUILD", "no full repo build");
  } else if (/전체\s*(레포|repo)?\s*(빌드|build)\s*(는|은)?\s*(금지|하지\s*않|안\s*함|no)/i.test(taskText)) {
    add("NO_FULL_REPO_BUILD", "no full repo build");
  }
  if (/\bno\s+full[- ]repo(\s+lint)?(\s*\/?\s*test)?(\s*\/?\s*build)?\b/i.test(taskText) && /\btest\b/i.test(taskText)) {
    add("NO_FULL_REPO_TEST", "no full repo test");
  } else if (/전체\s*(레포|repo)?\s*(테스트|test)\s*(는|은)?\s*(금지|하지\s*않|안\s*함|no)/i.test(taskText)) {
    add("NO_FULL_REPO_TEST", "no full repo test");
  }
  if (/\bno\s+commit\b/i.test(taskText) || /커밋\s*(금지|하지\s*마|안\s*됨)/i.test(taskText) || /commit\s*\/?\s*push\s*forbidden/i.test(taskText)) {
    add("NO_COMMIT", "no commit");
  }
  if (/\bno\s+push\b/i.test(taskText) || /푸시\s*(금지|하지\s*마|안\s*됨)/i.test(taskText) || /commit\s*\/?\s*push\s*forbidden/i.test(taskText)) {
    add("NO_PUSH", "no push");
  }
  return constraints;
}

interface TaskConstraintFlags {
  noDevGuardCli: boolean;
  noFullRepoBuild: boolean;
  noFullRepoTest: boolean;
  noCommit: boolean;
  noPush: boolean;
}

function taskConstraintFlags(constraints: TaskConstraint[] | undefined): TaskConstraintFlags {
  const kinds = new Set((constraints ?? []).map((item) => item.kind));
  return {
    noDevGuardCli: kinds.has("NO_DEVGUARD_CLI"),
    noFullRepoBuild: kinds.has("NO_FULL_REPO_BUILD"),
    noFullRepoTest: kinds.has("NO_FULL_REPO_TEST"),
    noCommit: kinds.has("NO_COMMIT"),
    noPush: kinds.has("NO_PUSH")
  };
}

/** Whether running `command` would violate one of the given constraints. */
function commandViolatesConstraints(command: string, flags: TaskConstraintFlags): boolean {
  const trimmed = command.trim();
  const isDevGuardCliCommand = /^dev-guard\b/.test(trimmed) || /\bdev-guard\s+(done|self-check|status|handoff|doctor|check|review|reset)\b/.test(trimmed);
  if (flags.noDevGuardCli && isDevGuardCliCommand) return true;
  const isScopedCommand = /--filter|--workspace|-w\s/.test(trimmed);
  if (flags.noFullRepoBuild && !isScopedCommand && /^(pnpm|npm|yarn)\s+(run\s+)?build\b/.test(trimmed)) return true;
  if (flags.noFullRepoTest && !isScopedCommand && /^(pnpm|npm|yarn)\s+(run\s+)?test\b/.test(trimmed)) return true;
  if (flags.noCommit && /\bgit\s+commit\b/.test(trimmed)) return true;
  if (flags.noPush && /\bgit\s+push\b/.test(trimmed)) return true;
  return false;
}

/**
 * The one place candidate commands (Next QA actions, Handoff verification
 * commands, Next Prompt resume steps) are filtered against current-task
 * constraints. Every renderer that recommends a command must pass its
 * candidates through this instead of re-deciding per-renderer which
 * commands are allowed.
 */
export function filterCommandsByConstraints(commands: string[], constraints: TaskConstraint[] | undefined): string[] {
  if (!constraints || constraints.length === 0) return commands;
  const flags = taskConstraintFlags(constraints);
  return commands.filter((command) => !commandViolatesConstraints(command, flags));
}

/**
 * Same filtering, but for prose lines that mention a command inside
 * backticks (e.g. "Run `dev-guard done`.") rather than bare command
 * strings. `documentationSummary.qaChecks` — consumed directly by Read Map,
 * Quality Report's Next QA Actions, and Handoff's Next Task section — is
 * exactly this shape, so it needs the same constraint gate as
 * filterCommandsByConstraints, applied once at the point qaChecks is built
 * rather than by every renderer that reads it.
 */
function filterTextLinesByConstraints(lines: string[], constraints: TaskConstraint[] | undefined): string[] {
  if (!constraints || constraints.length === 0) return lines;
  const flags = taskConstraintFlags(constraints);
  return lines.filter((line) => {
    const codeSpans = [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    return !codeSpans.some((span) => commandViolatesConstraints(span, flags));
  });
}

function splitUnifiedDiffByFile(diffText: string): Map<string, string> {
  const files = new Map<string, string>();
  let current: string | undefined;
  let buffer: string[] = [];
  const flush = () => {
    if (current) files.set(current, buffer.join("\n"));
    buffer = [];
  };
  for (const line of diffText.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match) {
      flush();
      current = match[2];
      buffer = [line];
    } else if (current) {
      buffer.push(line);
    }
  }
  flush();
  return files;
}

function summarizeDocumentationFileChange(file: string, diff: string): DocumentationFileChange {
  const added = diffLines(diff, "+");
  const removed = diffLines(diff, "-");
  const type = inferDocumentationChangeTypes(file, added, removed);
  const changes = inferConcreteChanges(file, added, removed, type);
  return {
    file,
    type,
    purpose: inferDocumentationFilePurpose(file, type),
    changes,
    userImpact: inferUserImpact(file, changes, type),
    qa: inferConcreteQA(file, type, added, removed)
  };
}

function diffLines(diff: string, prefix: "+" | "-"): string[] {
  return diff
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix) && !line.startsWith(`${prefix}${prefix}${prefix}`))
    .map((line) => line.slice(1).trim())
    .filter(Boolean)
    .slice(0, 80);
}

function inferDocumentationChangeTypes(file: string, added: string[], removed: string[]): ChangeType[] {
  const text = `${file}\n${added.join("\n")}\n${removed.join("\n")}`;
  const types = new Set<ChangeType>();
  if (/\.(tsx|jsx)$|components\//i.test(file) || /className|<details|<summary|aria-|button|card|layout|spacing|mobile|overflow/i.test(text)) types.add("UI");
  if (/dashboard-i18n|locale|translation/i.test(file)) types.add("i18n");
  if (/runtime-state|quality|handoff|context|report|prompt|summary|QA|documentation/i.test(file) || /DocumentationSummary|documentationSummary|buildDocumentationSummary/i.test(text)) types.add("QA");
  if (/package\.json|pnpm-lock|package-lock|yarn\.lock|bun\.lockb?|\.npmrc|tsconfig/i.test(file)) types.add("Config");
  if (/docs\/release|release-notes|package\.json|pnpm-lock/i.test(file) && /version|release|publish|0\.\d+\.\d+/i.test(text)) types.add("Release");
  if (/README|docs\/|\.md$/i.test(file)) types.add("Docs");
  if (/function|=>|return|if \(|const |let |interface |type /i.test(text)) types.add("Logic");
  if (/rename|extract|helper|dedupe|refactor/i.test(text)) types.add("Refactor");
  if (/schema|json|config|state|data|null|fallback/i.test(text)) types.add("Data");
  if (/build|self-check|typecheck|tsc|CI/i.test(text)) types.add("Build");
  return types.size > 0 ? [...types] : ["Logic"];
}

// Project-neutral by contract: purposes come from generic path/type signals
// only, never from DevGuard's own source file names (an unrelated project's
// `index.ts` or `dashboard.ts` is not DevGuard's CLI or Dashboard).
function inferDocumentationFilePurpose(file: string, types: ChangeType[]): string {
  if (/(^|\/)(AGENTS|CLAUDE)\.md$/.test(file)) return "agent startup instructions";
  if (/README|docs\//i.test(file)) return "user-facing documentation";
  if (/package\.json|pnpm-lock\.yaml/i.test(file)) return "release and package metadata";
  if (/\.sql$/i.test(file) || /(^|\/)migrations?\//i.test(file)) return "database schema migration";
  if (types.includes("UI")) return "user interface behavior";
  if (types.includes("Docs")) return "documentation";
  return "implementation logic";
}

// Minimal, deterministic DDL keyword detection for .sql migration files —
// not a SQL parser. Only reports what's literally present in added lines,
// so it never fabricates schema detail; a file with no recognizable DDL
// keyword still correctly falls through to "no diff detail available"
// rather than guessing.
function inferSqlMigrationChanges(file: string, added: string[]): string[] {
  if (!/\.sql$/i.test(file)) return [];
  const changes: string[] = [];
  const text = added.join("\n");
  const tableMatches = [...text.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?["`]?([\w.]+)["`]?/gi)].map((m) => m[1]);
  const alterMatches = [...text.matchAll(/alter\s+table\s+["`]?([\w.]+)["`]?/gi)].map((m) => m[1]);
  const indexMatches = [...text.matchAll(/create\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?["`]?([\w.]+)["`]?/gi)].map((m) => m[1]);
  const dropMatches = [...text.matchAll(/drop\s+table\s+(?:if\s+exists\s+)?["`]?([\w.]+)["`]?/gi)].map((m) => m[1]);
  if (tableMatches.length > 0) changes.push(`Creates table(s): ${[...new Set(tableMatches)].slice(0, 5).join(", ")}.`);
  if (alterMatches.length > 0) changes.push(`Alters table(s): ${[...new Set(alterMatches)].slice(0, 5).join(", ")}.`);
  if (indexMatches.length > 0) changes.push(`Creates index(es): ${[...new Set(indexMatches)].slice(0, 5).join(", ")}.`);
  if (dropMatches.length > 0) changes.push(`Drops table(s): ${[...new Set(dropMatches)].slice(0, 5).join(", ")}.`);
  if (changes.length === 0 && /\S/.test(text)) changes.push("Modifies a database migration file (specific DDL statements were not recognized from the diff).");
  return changes.slice(0, 4);
}

function inferConcreteChanges(file: string, added: string[], removed: string[], types: ChangeType[]): string[] {
  const changes = new Set<string>();
  for (const change of inferSqlMigrationChanges(file, added)) changes.add(change);
  const fileSpecificChanges = inferFileSpecificPipelineChanges(file, added, removed);
  for (const change of fileSpecificChanges) changes.add(change);
  for (const change of inferFeatureLevelChanges(file, added, removed)) changes.add(change);
  if (fileSpecificChanges.length === 0) {
    for (const change of detectTextReplacements(added, removed)) changes.add(change);
  }
  if (added.some((line) => /<details|<summary|collapsible details/i.test(line))) changes.add("Moves long supporting content into collapsible details sections.");
  if (types.includes("Docs") && changes.size === 0) changes.add("Updates documentation text to match the current workflow.");
  if (types.includes("i18n") && changes.size === 0) changes.add("Updates localized user-facing copy.");
  if (types.includes("UI") && changes.size === 0) changes.add("Adjusts UI rendering or interaction behavior.");
  if (changes.size === 0) changes.add(added.length > 0 || removed.length > 0 ? "Updates implementation support for the current request." : "No diff detail was available for this file.");
  return [...changes].slice(0, 5);
}

function inferFeatureLevelChanges(file: string, added: string[], removed: string[]): string[] {
  const text = [...added, ...removed].join("\n");
  const changes = new Set<string>();
  // Generic UI vocabulary only. Product-specific component names (from any
  // one project, including DevGuard itself) must never be matched here: the
  // sentence would be reported as a change in every unrelated project whose
  // diff happens to contain the same word.
  if (/<details|<summary|collapsible details/i.test(text)) changes.add("Moves long secondary content into collapsible details sections.");
  if (/theme toggle|Theme Toggle|dark mode|light mode/i.test(text)) changes.add("Adds or adjusts the Theme Toggle.");
  if (/\bfooter\b|Footer|site footer/i.test(text)) changes.add("Adds or adjusts the Footer.");
  return [...changes].filter((change) => !isCodeLevelChange(change)).slice(0, 6);
}

function inferFileSpecificPipelineChanges(file: string, added: string[], removed: string[]): string[] {
  const changes = new Set<string>();
  // Path-only and project-neutral: any project may edit its own agent
  // instruction files, and DevGuard cannot know what the new text says.
  if (/(^|\/)(AGENTS|CLAUDE)\.md$/.test(file) && (added.length > 0 || removed.length > 0)) {
    changes.add("Updates agent startup instructions.");
  }
  return [...changes];
}

function inferUserImpact(file: string, changes: string[], types: ChangeType[]): string[] {
  const text = `${file}\n${changes.join("\n")}`;
  const impact = new Set<string>();
  if (/collapsible details|<details|details sections/i.test(text)) impact.add("Long secondary content stays available without overwhelming the main screen.");
  if (/Theme Toggle/i.test(text)) impact.add("Users can switch visual theme from the visible UI control.");
  if (/Footer/i.test(text)) impact.add("The page has clearer bottom navigation or product framing.");
  if (types.includes("Docs")) impact.add("Readers get guidance that better matches the current workflow.");
  if (impact.size === 0 && types.includes("UI")) impact.add("The changed UI should be checked in the actual user flow.");
  if (impact.size === 0 && types.includes("QA")) impact.add("Generated reports should be reviewed as the behavior under test.");
  return [...impact].slice(0, 4);
}

/**
 * Positionally pairs quoted string literals removed vs added and, if
 * confidence is high enough that BOTH sides look like natural-language
 * user-facing copy (see looksLikeUserFacingCopy), reports it as a wording
 * change. Module specifiers, import paths, package names, route paths, CSS
 * class names, and other identifier-shaped literals never produce this —
 * per the "if confidence is low, say less" rule, a change whose literal
 * strings don't look like prose gets no wording claim at all, rather than a
 * specific-looking but potentially wrong one (e.g. "@partner-flow/contracts"
 * → "next/link" from an import statement being reported as a UI copy edit).
 */
function detectTextReplacements(added: string[], removed: string[]): string[] {
  const additions = extractQuotedTerms(added);
  const removals = extractQuotedTerms(removed);
  const replacements: string[] = [];
  for (let index = 0; index < Math.min(additions.length, removals.length, 6); index += 1) {
    const addedTerm = additions[index];
    const removedTerm = removals[index];
    if (addedTerm && removedTerm && addedTerm !== removedTerm) {
      if (isGenericReplacementTerm(addedTerm) || isGenericReplacementTerm(removedTerm)) continue;
      if (!looksLikeUserFacingCopy(addedTerm) || !looksLikeUserFacingCopy(removedTerm)) continue;
      replacements.push(`Updates the user-facing wording from "${removedTerm}" to "${addedTerm}".`);
    }
  }
  return replacements;
}

function isCodeLevelChange(value: string): boolean {
  return /className|Tailwind|HTML attribute|aria-|const |function |interface |type |import |export|return /i.test(value);
}

function isGenericReplacementTerm(value: string): boolean {
  return /^(none|확인 필요|low|medium|high|pass|fail|unknown|needs_review|blocked|en-US|ko-KR|documentationSummary|DocumentationSummary|changeTypes|fileChanges|overview|userImpact)$/i.test(value.trim());
}

/**
 * Whether a quoted string literal looks like natural-language user-facing
 * copy rather than an identifier: module specifier, import/route path,
 * package name, CSS class name, enum value, or bare symbol name. Those are
 * excluded per the requirement that import paths/module names/unrelated
 * identifiers are never reported as user-facing wording changes.
 */
function looksLikeUserFacingCopy(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Scoped package name or any multi-segment path-like specifier, e.g.
  // "@partner-flow/contracts", "next/link", "./components/Foo".
  if (/^\.{0,2}\/?@?[\w.-]+(\/[\w.-]+)+$/.test(trimmed)) return false;
  // Route/absolute path.
  if (/^\/[\w\-/:]*$/.test(trimmed)) return false;
  // A single bare token (no whitespace) with no Korean text reads as an
  // identifier, enum value, CSS class name, or symbol name, not prose.
  if (!/\s/.test(trimmed) && !/[가-힣]/.test(trimmed)) return false;
  return true;
}

function extractQuotedTerms(lines: string[]): string[] {
  const terms: string[] = [];
  for (const line of lines) {
    // Import/require/export-from declarations only ever quote module
    // specifiers, never user-facing copy — exclude them at the source line
    // level so a specifier can never be scanned as a wording candidate.
    if (/^\s*(import|export)\b[^"'`]*\bfrom\b/.test(line)) continue;
    if (/^\s*(const|let|var)\s+.*=\s*require\(/.test(line)) continue;
    if (/^\s*import\(/.test(line.trim())) continue;
    const matches = [...line.matchAll(/["'`](.{2,80}?)["'`]/g)].map((match) => match[1]);
    for (const match of matches) {
      if (!/[{}()[\]=;]/.test(match) && !/^https?:/.test(match)) terms.push(match);
    }
  }
  return terms.slice(0, 8);
}

function inferConcreteQA(file: string, types: ChangeType[], added: string[], removed: string[]): string[] {
  const checks = new Set<string>();
  const text = `${file}\n${added.join("\n")}\n${removed.join("\n")}`;
  if (/theme toggle/i.test(text)) checks.add("Click the Theme Toggle and confirm the selected theme is visible and persistent as intended.");
  if (/<details|<summary|details/i.test(text)) checks.add("Expand and collapse details sections and confirm long content remains readable.");
  if (types.includes("UI")) {
    checks.add("Verify the changed UI in desktop and mobile width.");
    checks.add("Check overflow, spacing, and click/keyboard interaction for changed controls.");
  }
  if (/dashboard|components|\.tsx$|\.jsx$/i.test(file) && (added.some((line) => /details|summary/i.test(line)) || removed.some((line) => /details|summary/i.test(line)))) {
    checks.add("Open and close details sections and confirm refresh does not reset the intended state.");
  }
  if (types.includes("i18n")) checks.add("Verify Korean and English labels are natural and consistent.");
  if (types.includes("Config") || types.includes("Release")) checks.add("Verify package versions, dependency specifiers, and lockfile are consistent.");
  if (types.includes("Docs")) checks.add("Confirm docs describe commands and artifacts that actually exist.");
  if (types.includes("QA")) checks.add("Regenerate the affected reports or outputs and read them.");
  return [...checks].slice(0, 5);
}

const GENERIC_FILLER_SENTENCES = new Set([
  "No diff detail was available for this file.",
  "Updates implementation support for the current request.",
  "Adjusts UI rendering or interaction behavior."
]);

function documentationOverview(files: DocumentationFileChange[], types: ChangeType[]): string[] {
  if (files.length === 0) return ["No source changes were detected in the current diff."];
  const primary = [...new Set(files.slice(0, 4).flatMap((file) => file.changes.slice(0, 2)))];
  const meaningful = primary.filter((line) => !GENERIC_FILLER_SENTENCES.has(line));
  if (meaningful.length > 0) return meaningful.slice(0, 6);
  return ["Specific change content could not be summarized automatically — check the diff directly."];
}

/**
 * Domain Consistency Rule: this is the ONE place `documentationSummary.
 * impact.affected/unaffected` (consumed by Quality Report's Impact section,
 * Handoff, Agent Context's Do Not Touch list, and Working Context's
 * excluded-areas list) decides which domains a change touches. For
 * auth/database/api specifically, it reuses `classifyAreas` — the exact
 * same path-based classifier `processDoneEvent` uses for the "risky areas"
 * checklist WARN item — instead of a second, independently-maintained
 * check. A migration file under a database package can therefore never be
 * "Database" in one section and "Database unaffected" in another: both
 * come from calling classifyAreas on the same file list.
 */
function affectedAreasFromDocumentation(files: DocumentationFileChange[], types: ChangeType[]): string[] {
  const areas = new Set<string>();
  if (types.includes("UI")) areas.add("UI");
  if (types.includes("QA")) areas.add("Reports/generated output");
  if (types.includes("Docs")) areas.add("User docs");
  if (types.includes("Config")) areas.add("Package/config");
  if (types.includes("Release")) areas.add("Release metadata");
  if (types.includes("i18n")) areas.add("Locale/UI copy");
  if (files.some((file) => /(^|\/)(AGENTS|CLAUDE)\.md$/.test(file.file))) areas.add("Agent startup instructions");
  const domainAreas = classifyAreas(files.map((file) => file.file));
  if (domainAreas.includes("auth")) areas.add("Auth");
  if (domainAreas.includes("database")) areas.add("Database");
  if (domainAreas.includes("api")) areas.add("API");
  return areas.size > 0 ? [...areas] : ["Implementation"];
}

/**
 * Scope exclusions with a traceable source, replacing the old fixed list
 * ("Watch / Hooks / Auth / Database / Routing / Core engine") that described
 * DevGuard's OWN codebase and was rendered as "do not modify" in every
 * downstream project — including tasks that were literally Auth/DB work.
 * Every line carries its basis: `[task]` = stated in the current task text.
 * Project-config sources (protectedPaths) are appended by the caller that
 * has the config. Empty when nothing is stated — never a generic default.
 */
export function taskScopeConstraints(taskText: string | undefined): string[] {
  if (!taskText?.trim()) return [];
  const lines: string[] = [];
  const add = (line: string) => {
    if (!lines.some((existing) => existing.toLowerCase() === line.toLowerCase())) lines.push(line);
  };
  for (const term of extractNegatedTerms(taskText)) add(`keep "${term}" out of scope — reference/comparison only [task]`);
  for (const clause of taskText.split(/[;\n]+|(?<=[.!?])\s+/)) {
    const trimmed = clause.trim().replace(/\s+/g, " ");
    if (trimmed.length < 6) continue;
    if (/^(?:no|do not|don'?t|never|must not|preserve|keep|without)\b/i.test(trimmed) || /금지|하지\s*(?:말|마)|말\s*것/.test(trimmed)) {
      add(`${trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed} [task]`);
    }
  }
  for (const constraint of extractTaskConstraints(taskText)) {
    if (!lines.some((line) => line.toLowerCase().includes(constraint.text.toLowerCase().replace(/^no /, "")))) add(`${constraint.text} [task]`);
  }
  return lines.slice(0, 6);
}

function documentationQAChecks(
  files: DocumentationFileChange[],
  types: ChangeType[],
  qaResults?: Record<string, QAExecutionResult>,
  constraints?: TaskConstraint[]
): string[] {
  const checks: string[] = [];
  const seen = new Set<string>();
  const add = (item: string) => {
    if (!seen.has(item)) {
      seen.add(item);
      checks.push(item);
    }
  };

  for (const entry of qaEntriesByKind(qaResults, "RUNTIME_SMOKE")) {
    if (entry.status === "FAIL") add(`Fix and re-verify runtime smoke: ${entry.name}${entry.reason ? ` (${entry.reason})` : ""}.`);
    else if (entry.status === "UNKNOWN") add(`Resolve unresolved runtime smoke: ${entry.name}${entry.reason ? ` (${entry.reason})` : ""}.`);
  }
  const manualStatus = worstStatusAcrossNames(latestStatusesByName(qaResults, "MANUAL_QA"));
  if (types.includes("UI") && manualStatus !== "PASS") add("Perform manual browser/mobile QA for the changed UI.");

  for (const file of files) {
    for (const qa of file.qa) add(qa);
  }

  const flags = taskConstraintFlags(constraints);
  const buildStatus = worstStatusAcrossNames(latestStatusesByName(qaResults, "BUILD"));
  if ((types.includes("Build") || types.includes("Logic") || types.includes("QA")) && buildStatus !== "PASS" && !flags.noFullRepoBuild) {
    add("Run `pnpm run build`.");
  }
  // Generic tool recommendations only when this task actually changed files;
  // with nothing task-scoped to verify they were filler presented as the
  // "next task" in every artifact.
  if (!flags.noDevGuardCli && files.length > 0) {
    const selfCheckEntry = findQAEntry(qaResults, "CUSTOM", "self-check");
    if (!selfCheckEntry || selfCheckEntry.status !== "PASS") add("Run `dev-guard self-check`.");
    add("Run `dev-guard done`.");
  }
  // Defense in depth: any other command mention (e.g. from per-file `qa`
  // hints) still goes through the same text-line filter as everything else.
  return filterTextLinesByConstraints(checks, constraints).slice(0, 10);
}

function staleNotRecordedNote(staleQaResults: Record<string, QAExecutionResult> | undefined, kind: ValidationEvidenceKind, label: string, name?: string): string | undefined {
  const staleEntry = name
    ? findQAEntry(staleQaResults, kind, name)
    : latestValidationEntry(qaEntriesByKind(staleQaResults, kind));
  if (!staleEntry) return undefined;
  return `Previous ${label} ${staleEntry.status} became stale after the code state changed; it is not shown as current.`;
}

function documentationRemainingWork(
  files: DocumentationFileChange[],
  types: ChangeType[],
  qaResults?: Record<string, QAExecutionResult>,
  staleQaResults?: Record<string, QAExecutionResult>,
  unboundQaResults?: Record<string, QAExecutionResult>
): string[] {
  const remaining = new Set<string>();
  const buildStatus = worstStatusAcrossNames(latestStatusesByName(qaResults, "BUILD"));
  if (buildStatus === "NOT_RECORDED") {
    remaining.add(
      staleNotRecordedNote(staleQaResults, "BUILD", "Build") ??
        "Build result is not recorded in DevGuard (this does not mean the build was not run, only that no result was recorded)."
    );
  } else if (buildStatus === "FAIL") remaining.add("Recorded Build evidence failed; fix the build before this can be considered complete.");
  const selfCheckEntry = findQAEntry(qaResults, "CUSTOM", "self-check");
  if (!selfCheckEntry) {
    remaining.add(staleNotRecordedNote(staleQaResults, "CUSTOM", "Self Check", "self-check") ?? "Self Check result is not recorded in DevGuard.");
  } else if (selfCheckEntry.status === "FAIL") remaining.add(`Recorded Self Check evidence failed${selfCheckEntry.reason ? `: ${selfCheckEntry.reason}` : "."}`);

  const manualStatus = worstStatusAcrossNames(latestStatusesByName(qaResults, "MANUAL_QA"));
  if (types.includes("UI")) {
    if (manualStatus === "FAIL") remaining.add("Recorded Manual QA evidence failed for this UI change.");
    else if (manualStatus === "NOT_RECORDED") {
      remaining.add(staleNotRecordedNote(staleQaResults, "MANUAL_QA", "Manual QA") ?? "Manual browser/mobile QA is still needed for UI changes.");
    }
  }
  for (const entry of qaEntriesByKind(qaResults, "RUNTIME_SMOKE")) {
    if (entry.status === "FAIL") remaining.add(`Runtime smoke failed: ${entry.name}${entry.reason ? ` (${entry.reason})` : ""}.`);
    if (entry.status === "UNKNOWN") remaining.add(`Runtime smoke unresolved: ${entry.name}${entry.reason ? ` (${entry.reason})` : ""}.`);
  }
  if (types.includes("Docs")) remaining.add("Read changed docs and confirm examples match current behavior.");
  if (types.includes("QA")) remaining.add("Read the regenerated output and confirm it describes the actual change.");
  if (files.length === 0) remaining.add("No changed files were available; rerun after a real diff if this is unexpected.");
  // Evidence Binding diagnostic: real evidence exists but was recorded with
  // no active task, so it was excluded from the QA facts above — surfaced
  // so it isn't silently lost, distinct from "not recorded" (see
  // partitionQaResultsByFreshness / Task Binding Contract).
  const unboundCount = Object.keys(unboundQaResults ?? {}).length;
  if (unboundCount > 0) {
    remaining.add(
      `${unboundCount} validation result(s) were recorded with no active DevGuard task and are not used as current-task verification. Call prepare_task_context, then record_validation_result again to attribute them.`
    );
  }
  return [...remaining].slice(0, 8);
}

function documentationRisk(files: DocumentationFileChange[], types: ChangeType[]): { level: "None" | "Low" | "Medium" | "High"; reason: string } {
  if (files.length === 0) return { level: "None", reason: "No changed files were detected." };
  if (types.includes("Config") || types.includes("Release")) return { level: "Medium", reason: "Package or release metadata changed and should be checked before publishing." };
  if (types.includes("UI")) return { level: "Medium", reason: "UI changes need manual interaction and responsive checks." };
  if (types.includes("QA")) return { level: "Medium", reason: "Report or QA generation code changed; review the generated output, not just the build result." };
  if (types.includes("Docs")) return { level: "Low", reason: "Documentation changed without direct runtime logic changes." };
  return { level: "Low", reason: "No high-risk area was detected from changed file paths and diff content." };
}

/**
 * Generic, project-neutral flow sketch. Never name a specific product's
 * components or DevGuard's own artifacts here: this text is rendered into
 * every project's Handoff/Quality Report.
 */
function documentationStructure(types: ChangeType[]): string[] {
  if (types.includes("UI")) return ["UI entry", "↓", "feature-level UI state", "↓", "user-visible interaction"];
  if (types.includes("QA")) return ["changed report/QA logic", "↓", "regenerated output", "↓", "reviewed result"];
  if (types.includes("Docs")) return ["changed docs", "↓", "reader guidance"];
  return ["changed files", "↓", "affected behavior"];
}

function documentationGoal(taskText: string, files: DocumentationFileChange[], types: ChangeType[], canonicalGoal?: string): string {
  const explicitCanonical = canonicalGoal?.trim();
  if (explicitCanonical) {
    return explicitCanonical.length > 300 ? `${explicitCanonical.slice(0, 297)}...` : explicitCanonical;
  }
  const explicit = taskText
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-#*\s]+/, "").trim())
    .find((line) => /목표|goal|이번|작업|improve|fix|update/i.test(line) && line.length > 8 && line.length < 160);
  if (explicit) return explicit;
  // NOTE: this branch used to hardcode "Improve generated DevGuard
  // documentation so it explains feature-level changes from the current
  // session." — correct wording ONLY when the changed project IS DevGuard
  // itself (where "QA"-typed changes really are about its own doc
  // generation). As a generic fallback for ANY downstream project with
  // QA-typed changes (e.g. test files), that sentence is simply wrong and,
  // worse, reads as a specific, confident claim about unrelated work — a
  // real PartnerFlow Handoff showed this exact sentence next to 100+ files
  // of unrelated ad-serving changes. Kept generic like the UI/Docs branches
  // below; see handoffGoal for why any goal reaching this fallback is also
  // marked low-confidence rather than presented as settled fact.
  if (types.includes("QA")) return "Update QA/test-related files and verify the associated behavior still passes.";
  if (types.includes("UI")) return "Update the user-facing UI behavior and verify the changed interaction.";
  if (types.includes("Docs")) return "Update documentation to match the current DevGuard workflow.";
  if (files.length > 0) return `Update ${files.slice(0, 3).map((file) => file.file).join(", ")}.`;
  return "Goal needs confirmation because no changed files were detected.";
}

function uniqueChangeTypes(types: ChangeType[]): ChangeType[] {
  const order: ChangeType[] = ["UI", "i18n", "QA", "Logic", "Refactor", "Data", "Config", "Build", "Release", "Docs"];
  const set = new Set(types);
  return order.filter((type) => set.has(type));
}

export function classifyAreas(files: string[]): string[] {
  const areas = new Set<string>();
  for (const file of files) {
    if (/(^|\/)(auth|session|login|middleware)\b/i.test(file)) areas.add("auth");
    if (/(^|\/)(db|database|schema|migration|supabase)\b/i.test(file)) areas.add("database");
    if (/^(app\/api|pages\/api|src\/app\/api)\//i.test(file)) areas.add("api");
    if (/(^|\/)(config|package\.json|tsconfig|next\.config|vite\.config|middleware\.ts)/i.test(file)) areas.add("config");
    if (/\.(md|mdx)$/i.test(file) || /^docs\//i.test(file)) areas.add("docs");
    if (/(\.test|\.spec)\.[tj]sx?$|(^|\/)(tests?|__tests__)\//i.test(file)) areas.add("tests");
    if (/^packages\/cli\//i.test(file)) areas.add("cli");
    if (/^packages\/core\//i.test(file)) areas.add("core");
    if (/^(app|pages|components|src\/app|src\/components|styles|public)\//i.test(file)) areas.add("ui");
  }
  return areas.size > 0 ? [...areas].sort() : ["unknown"];
}

async function updateCodeIndex(root: string, changedFiles: string[], documentationSummary: DocumentationSummary): Promise<CodeIndex> {
  const loaded = await loadCodeIndex(root);
  const current = loaded.index;
  const next: CodeIndex = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    files: { ...current.files }
  };
  const touched = new Set<string>();
  for (const file of changedFiles) {
    // Admission (code-index-policy.ts): a changed data/evidence file outside
    // source directories is never added — the index is a bounded cache of
    // task targets, not a mirror of every file a task wrote.
    if (!isIndexableSourceFile(file) || !codeIndexTier(file) || loaded.isExcluded(file)) {
      delete next.files[file];
      continue;
    }
    if (!(await fileExists(fromRoot(root, file)))) {
      delete next.files[file];
      continue;
    }
    const content = await readIndexableFileContent(root, file);
    if (!content?.trim()) {
      delete next.files[file];
      continue;
    }
    const hash = hashText(content);
    const summary = documentationSummary.fileChanges.find((item) => item.file === file);
    const expectedSummary = functionalCodeIndexSummary(file, summary, content);
    if (next.files[file]?.hash === hash && next.files[file]?.summary === expectedSummary) continue;
    next.files[file] = buildCodeIndexFile(file, content, summary, hash);
    touched.add(file);
  }
  const policy = enforceCodeIndexPolicy(next.files, loaded.maxFiles, touched, loaded.isExcluded);
  next.files = policy.files;
  if (policy.evicted > 0) perfReport("Code Index Budget", { maxFiles: loaded.maxFiles, evicted: policy.evicted });
  await writeCodeIndex(root, next);
  return next;
}

/**
 * The Code Index as the policy allows it (code-index-policy.ts): read with a
 * higher size ceiling than generic JSON so an index an older version let
 * grow past 50 MB is pruned, not discarded and rebuilt from scratch.
 * `pruned`: entries were dropped (the caller persists the result);
 * `legacyFormat`: written pretty-printed by an older version.
 */
async function loadCodeIndex(root: string): Promise<{ index: CodeIndex; maxFiles: number; pruned: boolean; legacyFormat: boolean; isExcluded: (path: string) => boolean }> {
  const config = await readJsonFile<{ codeIndex?: { maxFiles?: unknown }; watch?: { exclude?: unknown } }>(fromRoot(root, ".devguard/config.json"), {});
  const maxFiles = resolveCodeIndexMaxFiles(config);
  const exclude = compileWatchExclude(config.watch?.exclude);
  const isExcluded = (path: string) => exclude.paths.length > 0 && matchWatchExclude(exclude, path) !== undefined;
  const path = fromRoot(root, codeIndexPath);
  const head = await readFilePrefix(path, 16);
  const index = await readJsonFile<CodeIndex>(path, { schemaVersion: 1, generatedAt: new Date().toISOString(), files: {} }, { maxBytes: CODE_INDEX_LIMITS.loadCeilingBytes });
  if (!index || typeof index !== "object" || !index.files || typeof index.files !== "object") {
    return { index: { schemaVersion: 1, generatedAt: new Date().toISOString(), files: {} }, maxFiles, pruned: false, legacyFormat: false, isExcluded };
  }
  const policy = enforceCodeIndexPolicy(index.files, maxFiles, new Set(), isExcluded);
  if (policy.changed) {
    perfReport("Code Index Prune", { maxFiles, droppedUnadmitted: policy.droppedUnadmitted, evicted: policy.evicted, kept: Object.keys(policy.files).length });
  }
  return { index: policy.changed ? { ...index, files: policy.files } : index, maxFiles, pruned: policy.changed, legacyFormat: /^\{\s*\n/.test(head), isExcluded };
}

/** Compact JSON: the index is machine-read only (pretty-printing added ~40 % of its size). */
async function writeCodeIndex(root: string, index: CodeIndex): Promise<void> {
  await writeTextFile(fromRoot(root, codeIndexPath), `${JSON.stringify(index)}\n`);
}

async function readFilePrefix(path: string, bytes: number): Promise<string> {
  try {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(bytes);
      const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function isIndexableSourceFile(file: string): boolean {
  if (isIgnoredWatchPath(file) || isDevguardManagedDocPath(file)) return false;
  // yml/yaml/sql/sh: CI workflows, service templates, migrations and scripts
  // are real task targets in infrastructure work; without them those files
  // could never be suggested, only discovered by the agent's own search.
  return /\.(ts|tsx|js|jsx|mjs|cjs|md|mdx|json|ya?ml|sql|sh)$/i.test(file);
}

// `isIndexableSourceFile` matches by extension only, including `.json` — a
// large generated/data JSON file (a fixture, an OpenAPI spec, a bundled
// locale file) can legitimately sit inside an indexed source directory.
// Reading and tokenizing such a file as if it were source code has no
// bounded size otherwise, so every read used for code indexing must be
// gated on actual file size, not just extension/path.
const MAX_INDEXABLE_FILE_BYTES = 1_000_000;

async function readIndexableFileContent(root: string, file: string): Promise<string | undefined> {
  try {
    const info = await stat(fromRoot(root, file));
    if (info.size > MAX_INDEXABLE_FILE_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return readTextFile(fromRoot(root, file));
}

/**
 * Conservative fallback root names (DG-01 priority 5) — kept so a plain
 * single-app repo (root-level `src`/`lib`, no nested package.json at all)
 * indexes exactly as before. For a workspace/monorepo, these are UNIONED
 * with `discoverWorkspaceSourceRoots` (DG-01 priority 1-3: reuses the same
 * real workspace-package discovery Project Knowledge already does — not a
 * second, duplicate workspace parser, and not an `apps`-only special case),
 * so `apps/admin`, `services/api`, `modules/auth`, or any other real
 * workspace package directory gets its own indexing pass regardless of
 * what its parent folder happens to be named.
 */
async function listInitialCodeIndexFiles(root: string, enumeration?: ProjectFileList, maxFiles: number = CODE_INDEX_LIMITS.defaultMaxFiles, isExcluded: (path: string) => boolean = () => false): Promise<string[]> {
  const projectFiles = enumeration ?? (await enumerateProjectFiles(root));
  const staticRoots = ["app", "pages", "components", "src", "lib", "hooks", "utils", "packages", "docs"];
  const discoveredRoots = await discoverWorkspaceSourceRoots(root, projectFiles).catch(() => [] as string[]);
  const roots = [...new Set([...staticRoots, ...discoveredRoots])];
  const rootFiles = ["README.md", "README.ko.md", "package.json", "AGENTS.md", "CLAUDE.md"];
  const files = new Set<string>();
  for (const file of rootFiles) {
    if ((await fileExists(fromRoot(root, file))) && isIndexableSourceFile(file)) files.add(file);
  }
  // Each indexable file belongs to its most specific root (a workspace
  // package before the static `packages` root). Up to 300 per root, then a
  // round-robin across roots up to the 1200 budget — every workspace
  // package is represented, not just the first few in sort order.
  const groupOf = groupByRoots(roots);
  const rootSet = new Set(roots);
  const perRoot = new Map<string, string[]>();
  for (const file of projectFiles.files) {
    if (!isIndexableSourceFile(file) || !codeIndexTier(file) || isExcluded(file)) continue;
    const group = groupOf(file);
    if (!rootSet.has(group)) continue;
    const bucket = perRoot.get(group) ?? [];
    bucket.push(file);
    perRoot.set(group, bucket);
  }
  // Within a root, spread across its subdirectories too.
  const subdirOf = (rootDir: string) => (file: string) => {
    const rest = rootDir === "." ? file : file.slice(rootDir.length + 1);
    return rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : ".";
  };
  // Source code first, then documents, then data (code-index-policy.ts), so
  // a monorepo's sources are never crowded out by its docs and evidence.
  const budget = maxFiles - files.size;
  const rootOf = new Map<string, string>();
  for (const [rootDir, bucket] of perRoot) for (const file of bucket) rootOf.set(file, rootDir);
  const candidates = [...perRoot.values()].flat();
  const subdirSpread = (list: string[], perRootLimit: number) => {
    const byRoot = new Map<string, string[]>();
    for (const file of list) {
      const rootDir = rootOf.get(file) ?? ".";
      const bucket = byRoot.get(rootDir) ?? [];
      bucket.push(file);
      byRoot.set(rootDir, bucket);
    }
    return [...byRoot.entries()].flatMap(([rootDir, bucket]) => spreadAcross(bucket, perRootLimit, subdirOf(rootDir)));
  };
  for (const file of selectInitialCodeIndexFiles(candidates, budget, groupOf, subdirSpread, spreadAcross)) files.add(file);
  return [...files].sort();
}
function hashText(content: string): string {
  return createHash("sha1").update(content).digest("hex");
}

function buildCodeIndexFile(file: string, content: string, summary?: DocumentationFileChange, precomputedHash?: string): CodeIndexFile {
  return {
    path: file,
    hash: precomputedHash ?? hashText(content),
    role: summary?.purpose ?? codeMapFilePurpose(file),
    summary: functionalCodeIndexSummary(file, summary, content),
    userImpact: summary?.userImpact ?? [],
    developerImpact: inferDeveloperImpact(file, content, summary),
    tokens: extractSearchTokens(content),
    imports: extractImports(content),
    exports: extractExports(content),
    symbols: extractCodeSymbols(content),
    blocks: extractCodeBlocks(content),
    updatedAt: new Date().toISOString()
  };
}

function functionalCodeIndexSummary(file: string, summary?: DocumentationFileChange, content = ""): string {
  // A document or data file is identified by what it IS (its title, phase,
  // declared purpose), not by how its last diff looked — diff-derived text
  // for docs is near-constant boilerplate that made every doc rank alike.
  const contentSummary = contentDerivedSummary(file, content);
  if (contentSummary) return contentSummary;
  if (!summary) return codeMapFilePurpose(file);
  const featureChanges = summary.changes
    .filter((change) => !isCodeLevelChange(change))
    .filter((change) => !/^Updates the user-facing wording from/i.test(change))
    .slice(0, 3);
  if (featureChanges.length > 0) return featureChanges.join(" ");
  if (/runtime-state\.ts$/.test(file)) return "Maintains DevGuard context generation, quality reporting, handoff, and router artifacts.";
  if (/dashboard\.ts$/.test(file)) return "Maintains Dashboard state rendering and user-facing workflow controls.";
  if (/paths\.ts$/.test(file)) return "Centralizes DevGuard managed artifact paths.";
  return summary.purpose;
}

const SUMMARY_LIMIT = 160;
const JSON_SUMMARY_KEYS = ["title", "name", "phase", "purpose", "description", "summary", "decision", "kind", "type", "status"];

/**
 * Deterministic identity line for documents and JSON artifacts, read from
 * their own content: a Markdown file's first heading (plus its first prose
 * line when the heading alone is short), or a JSON object's descriptive
 * top-level fields (falling back to its top-level keys). Undefined for any
 * other file type, or when nothing descriptive is present.
 */
export function contentDerivedSummary(file: string, content: string): string | undefined {
  if (!content.trim()) return undefined;
  if (/\.mdx?$/i.test(file)) {
    const lines = content.split(/\r?\n/).slice(0, 80);
    const heading = lines.find((line) => /^#{1,3}\s+\S/.test(line))?.replace(/^#{1,3}\s+/, "").trim();
    const prose = lines.find((line) => line.trim() && !/^(#|>|[-*|]\s|```|<!--|---)/.test(line.trim()))?.trim();
    const text = heading && heading.length >= 40 ? heading : [heading, prose].filter(Boolean).join(" — ");
    return text ? truncateSummary(text.replace(/[*_`]/g, "")) : undefined;
  }
  if (/\.json$/i.test(file) && content.length <= 2_000_000) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (/(^|\/)(package|tsconfig[\w.-]*|composer)\.json$/i.test(file)) return undefined;
    const lowerKeys = new Map(Object.keys(record).map((key) => [key.toLowerCase(), key]));
    const fields = JSON_SUMMARY_KEYS.flatMap((key) => {
      const original = lowerKeys.get(key);
      const value = original === undefined ? undefined : record[original];
      return typeof value === "string" || typeof value === "number" ? [`${original}: ${String(value).trim()}`] : [];
    }).filter((field) => !/:\s*$/.test(field));
    if (fields.length > 0) return truncateSummary(fields.slice(0, 3).join("; "));
    const keys = Object.keys(record).slice(0, 6);
    return keys.length > 0 ? truncateSummary(`JSON with ${keys.join(", ")}`) : undefined;
  }
  return undefined;
}

function truncateSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_LIMIT ? `${flat.slice(0, SUMMARY_LIMIT - 1).trimEnd()}…` : flat;
}

function inferDeveloperImpact(file: string, content: string, summary?: DocumentationFileChange): string[] {
  const impact = new Set<string>();
  const text = `${file}\n${content.slice(0, 20000)}\n${summary?.changes.join("\n") ?? ""}`;
  if (/\.(tsx|jsx)$|components\//i.test(file) && /card|section|view|screen|layout|component|className|return\s*\(/i.test(text)) {
    impact.add("Start from visible user-facing sections before opening data, auth, or routing modules.");
  }
  if (impact.size === 0) impact.add("Start from the indexed symbols and blocks before reading the full file.");
  return [...impact].slice(0, 4);
}

function extractSearchTokens(content: string): string[] {
  const tokens = new Set<string>();
  for (const match of content.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)?\b/g)) {
    addCodeToken(tokens, match[0]);
    if (match[0].includes(".")) {
      for (const part of match[0].split(".")) addCodeToken(tokens, part);
    }
  }
  for (const match of content.matchAll(/\b[A-Z][A-Z0-9_]{2,}\b/g)) addCodeToken(tokens, match[0]);
  return [...tokens].slice(0, 400);
}

function extractImports(content: string): string[] {
  const imports = new Set<string>();
  for (const match of content.matchAll(/^\s*import\s+(?:.+?\s+from\s+)?["']([^"']+)["']/gm)) imports.add(match[1]);
  for (const match of content.matchAll(/^\s*const\s+\w+\s*=\s*require\(["']([^"']+)["']\)/gm)) imports.add(match[1]);
  return [...imports].slice(0, 40);
}

function extractExports(content: string): string[] {
  const exports = new Set<string>();
  for (const match of content.matchAll(/^\s*export\s+default\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/gm)) exports.add(match[1]);
  for (const match of content.matchAll(/^\s*export\s+(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([A-Za-z0-9_]+)/gm)) exports.add(match[1]);
  for (const match of content.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
    for (const name of match[1].split(",")) exports.add(name.trim().replace(/\s+as\s+.+$/, ""));
  }
  return [...exports].filter(Boolean).slice(0, 60);
}

function extractCodeSymbols(content: string): CodeIndexSymbol[] {
  const lines = content.split(/\r?\n/);
  const symbols: CodeIndexSymbol[] = [];
  const patterns: Array<{ regex: RegExp; kind: CodeIndexSymbol["kind"] }> = [
    { regex: /^\s*(?:export\s+)?(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/, kind: "function" },
    { regex: /^\s*export\s+default\s+(?:async\s+)?function\s+([A-Z][A-Za-z0-9_]*)\b/, kind: "component" },
    { regex: /^\s*export\s+default\s+(?:async\s+)?function\s+([a-z_][A-Za-z0-9_]*)\b/, kind: "function" },
    { regex: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Z][A-Za-z0-9_]*)\b/, kind: "component" },
    { regex: /^\s*(?:export\s+)?(?:async\s+)?function\s+([a-z_][A-Za-z0-9_]*)\b/, kind: "function" },
    { regex: /^\s*(?:export\s+)?const\s+([A-Z][A-Za-z0-9_]*)\s*=\s*(?:\([^)]*\)\s*=>|function|(?:[A-Za-z0-9_]+\.)?[A-Za-z0-9_]+\()/, kind: "component" },
    { regex: /^\s*(?:export\s+)?const\s+(use[A-Z][A-Za-z0-9_]*)\s*=\s*(?:\([^)]*\)\s*=>|function|(?:[A-Za-z0-9_]+\.)?[A-Za-z0-9_]+\()/, kind: "function" },
    { regex: /^\s*(?:export\s+)?const\s+([a-z_][A-Za-z0-9_]*)\s*=/, kind: "const" },
    { regex: /^\s*(?:export\s+)?class\s+([A-Za-z0-9_]+)/, kind: "class" },
    { regex: /^\s*(?:export\s+)?interface\s+([A-Za-z0-9_]+)/, kind: "interface" },
    { regex: /^\s*(?:export\s+)?type\s+([A-Za-z0-9_]+)/, kind: "type" }
  ];
  for (let index = 0; index < lines.length; index += 1) {
    for (const pattern of patterns) {
      const match = pattern.regex.exec(lines[index]);
      if (!match) continue;
      const startLine = index + 1;
      const endLine = inferSymbolEndLine(lines, index);
      const insight = symbolInsight(match[1], pattern.kind);
      const defaultExportPriority = /^\s*export\s+default\b/.test(lines[index]) ? 1 : insight.priority;
      symbols.push({ name: match[1], kind: pattern.kind, startLine, endLine, ...insight, priority: defaultExportPriority });
      break;
    }
  }
  return symbols
    .sort((a, b) => {
      const priority = baseSymbolPriority(a) - baseSymbolPriority(b);
      return priority !== 0 ? priority : a.startLine - b.startLine;
    })
    .slice(0, 160);
}

function symbolInsight(name: string, kind: CodeIndexSymbol["kind"]): Pick<CodeIndexSymbol, "summary" | "role" | "editPoint" | "qa" | "priority"> {
  const lower = name.toLowerCase();
  if (kind === "const" && /path$/.test(lower)) {
    return {
      summary: `${name} path constant`,
      role: "Generated artifact path constant.",
      editPoint: "Modify only when the artifact path itself changes.",
      qa: "Generated command output should point to the same path.",
      priority: 6
    };
  }
  if (/^(renderreadmap|generatereadmap|readmaptargets|readmapentryfiles|readmapskips)$/.test(lower)) {
    return {
      summary: "Read Map generation and rendering",
      role: "Defines the priority order for what the next agent should read first.",
      editPoint: "Change this when read targets, skip areas, or first-file ordering are wrong.",
      qa: "Generated read-map.md should point to relevant changed files and ranges, not broad project entry points.",
      priority: 0
    };
  }
  if (/^(rendercodemap|generatecodemap|codemapreadranges|codemapsymbolpriority|extractcodesections|codemapedittargets)$/.test(lower)) {
    return {
      summary: "Code Map generation and file-internal reading plan",
      role: "Turns indexed symbols and blocks into a narrow file-internal reading plan.",
      editPoint: "Change this when Code Map lists generic symbols instead of actionable sections.",
      qa: "Generated code-map.md should show roles, edit points, QA points, and skip areas.",
      priority: 0
    };
  }
  if (/^(renderagentbrief|generateagentbrief)$/.test(lower)) {
    return {
      summary: "Agent Brief compression",
      role: "Compresses current task, read targets, skip targets, and QA cautions for the next agent.",
      editPoint: "Change this when agent-brief.md is too broad or duplicates Handoff.",
      qa: "Agent Brief should be short and should tell the next agent exactly where to start.",
      priority: 0
    };
  }
  if (/^(updatecodeindex|buildcodeindexfile|extractcodesymbols|extractcodeblocks|functionalcodeindexsummary)$/.test(lower)) {
    return {
      summary: "Code Index maintenance",
      role: "Stores file hashes, functional summaries, symbols, and block ranges without storing source code.",
      editPoint: "Change this when index entries expose diff fragments or miss relevant ranges.",
      qa: "code-index.json should contain functional summary, user impact, developer impact, and prioritized ranges.",
      priority: 0
    };
  }
  if (/appendchangelog|changelog/.test(lower)) {
    return {
      summary: "Change Log maintenance",
      role: "Appends compact done-session metadata for future context routing.",
      editPoint: "Change this when change-log.jsonl misses changed files or related files.",
      qa: "change-log.jsonl should append one compact entry per done run.",
      priority: 1
    };
  }
  if (/processdoneevent/.test(lower)) {
    return {
      summary: "done session pipeline",
      role: "Coordinates quality assessment and generated DevGuard artifacts after a session completes.",
      editPoint: "Change this only when the done pipeline order or artifact list must change.",
      qa: "done should still generate quality report, handoff, working context, read map, code map, and agent brief.",
      priority: 1
    };
  }
  if ((kind === "interface" || kind === "type") && /codeindex|changelog/.test(lower)) {
    return {
      summary: `${kind} ${name}`,
      role: "Memory schema support.",
      editPoint: "Read after generation functions unless the schema itself changes.",
      qa: "Typecheck should cover schema compatibility.",
      priority: 5
    };
  }
  if (kind === "component") {
    return {
      summary: `${name} UI component`,
      role: "Entry UI component or visible section.",
      editPoint: "Start here for user-facing layout or interaction changes.",
      qa: "Check the visible state that this component renders.",
      priority: 2
    };
  }
  if (kind === "function") {
    return {
      summary: `${name} behavior helper`,
      role: "Implementation function for current behavior.",
      editPoint: "Read this when the generated output or runtime behavior points to this function.",
      qa: "Verify its caller still receives the expected result.",
      priority: 3
    };
  }
  if (kind === "const") {
    return {
      summary: `${name} constant or local helper`,
      role: "Supporting constant/helper.",
      editPoint: "Modify only when this value participates in the target behavior.",
      qa: "Check downstream rendering or command output that consumes it.",
      priority: 5
    };
  }
  return {
    summary: `${kind} ${name}`,
    role: "Type or structural support.",
    editPoint: "Read after behavior functions unless the task changes data shape.",
    qa: "Typecheck should cover this range.",
    priority: kind === "type" || kind === "interface" ? 7 : 6
  };
}

function baseSymbolPriority(symbol: CodeIndexSymbol): number {
  if (typeof symbol.priority === "number") return symbol.priority;
  if (symbol.kind === "component") return 2;
  if (symbol.kind === "function") return 3;
  if (symbol.kind === "class") return 4;
  if (symbol.kind === "const") return 5;
  if (symbol.kind === "type" || symbol.kind === "interface") return 7;
  return 6;
}

function inferSymbolEndLine(lines: string[], startIndex: number): number {
  let braceDepth = 0;
  let sawBrace = false;
  for (let index = startIndex; index < lines.length; index += 1) {
    for (const char of lines[index]) {
      if (char === "{") {
        braceDepth += 1;
        sawBrace = true;
      } else if (char === "}") {
        braceDepth -= 1;
      }
    }
    if (sawBrace && braceDepth <= 0 && index > startIndex) return index + 1;
    if (!sawBrace && index > startIndex && /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|class|interface|type)\s+/.test(lines[index])) return index;
  }
  return Math.min(lines.length, startIndex + 20);
}

function extractCodeBlocks(content: string): CodeIndexSymbol[] {
  const lines = content.split(/\r?\n/);
  const blocks: CodeIndexSymbol[] = [];
  const markers: Array<{ name: string; regex: RegExp; role?: string; editPoint?: string; qa?: string; priority?: number; requiresJsx?: boolean }> = [
    {
      name: "Code Index",
      regex: /updateCodeIndex|buildCodeIndexFile|extractCodeSymbols|extractCodeBlocks|functionalCodeIndexSummary/i,
      role: "Keeps the local code memory current for changed files.",
      editPoint: "Use this block when summaries, user impact, developer impact, or symbol ranges are too generic.",
      qa: "code-index.json should contain functional summaries and actionable ranges.",
      priority: 0
    },
    {
      name: "Change Log",
      regex: /appendChangeLog|relatedFilesFromCodeIndex/i,
      role: "Keeps compact done-session history for future routing.",
      editPoint: "Use this block when done sessions are not recorded with changed and related files.",
      qa: "change-log.jsonl should append one compact entry after done.",
      priority: 1
    },
    {
      name: "Read Map",
      regex: /renderReadMap|generateReadMap|readMapTargets|readMapEntryFiles/i,
      role: "Builds the first-read order for the next agent.",
      editPoint: "Use this block when irrelevant files appear in read-map.md or the first range is too broad.",
      qa: "Read Map should point to changed files and actionable ranges only.",
      priority: 0
    },
    {
      name: "Code Map",
      regex: /renderCodeMap|generateCodeMap|codeMapReadRanges|extractCodeSections/i,
      role: "Builds the file-internal reading order from indexed symbols and blocks.",
      editPoint: "Use this block when Code Map lists generic function/type names instead of useful edit sections.",
      qa: "Code Map should include role, edit point, QA point, and skip areas for each important range.",
      priority: 0
    },
    {
      name: "Agent Brief",
      regex: /renderAgentBrief|generateAgentBrief/i,
      role: "Compresses the current task into a short before-agent brief.",
      editPoint: "Use this block when Agent Brief is too long, too generic, or duplicates Handoff.",
      qa: "Agent Brief should tell the next agent where to start without repository-wide discovery.",
      priority: 0
    },
    // Generic UI landmarks only. Product vocabulary from one past sample
    // app ("Front Card", "Ability", "Quick Match") and plain DevGuard words
    // ("Handoff", "Quality Report") used to label unrelated code in every
    // project — see RETIRED_BLOCK_MARKERS for the index migration.
    { name: "Footer", regex: /Footer|footer/i, requiresJsx: true },
    { name: "Theme", regex: /Theme|theme toggle|dark mode|light mode/i, requiresJsx: true },
    { name: "Status", regex: /Status|status/i, requiresJsx: true },
    { name: "Settings", regex: /Settings|settings/i, requiresJsx: true }
  ].map((marker) => ({
    role: `${marker.name} related code block.`,
    editPoint: `Read this block only when the task directly changes ${marker.name}.`,
    qa: `${marker.name} behavior should remain consistent after the change.`,
    priority: marker.name === "Read Map" || marker.name === "Code Map" || marker.name === "Agent Brief" ? 0 : 3,
    ...marker
  }));
  for (const marker of markers) {
    const index = findCodeBlockMarkerLine(lines, marker.regex, { requiresJsx: marker.requiresJsx });
    if (index >= 0) {
      const role = marker.role ?? `${marker.name} related code block.`;
      blocks.push({
        name: marker.name,
        kind: "block",
        startLine: index + 1,
        endLine: Math.min(lines.length, index + 40),
        summary: role,
        role,
        editPoint: marker.editPoint ?? `Read this block only when the task directly changes ${marker.name}.`,
        qa: marker.qa ?? `${marker.name} behavior should remain consistent after the change.`,
        priority: marker.priority ?? 3
      });
    }
  }
  blocks.push(...extractJsxReturnBlocks(lines));
  return blocks.sort((a, b) => baseSymbolPriority(a) - baseSymbolPriority(b) || a.startLine - b.startLine).slice(0, 24);
}

function findCodeBlockMarkerLine(lines: string[], regex: RegExp, options: { requiresJsx?: boolean } = {}): number {
  const matches: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (regex.test(lines[index])) matches.push(index);
  }
  if (matches.length === 0) return -1;
  const jsxMatch = matches.find((index) => hasNearbyJsx(lines, index));
  if (options.requiresJsx) return jsxMatch ?? -1;
  return jsxMatch ?? matches[0];
}

function hasNearbyJsx(lines: string[], index: number): boolean {
  const start = Math.max(0, index - 2);
  const end = Math.min(lines.length, index + 6);
  return lines.slice(start, end).some((line) => isJsxLikeLine(line));
}

function extractJsxReturnBlocks(lines: string[]): CodeIndexSymbol[] {
  const blocks: CodeIndexSymbol[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/\breturn\s*\(/.test(lines[index])) continue;
    const windowText = lines.slice(index, Math.min(lines.length, index + 25)).join("\n");
    if (!windowText.split(/\r?\n/).some((line) => isJsxLikeLine(line))) continue;
    const endLine = inferParenBlockEndLine(lines, index);
    const lineSpan = endLine - index;
    blocks.push({
      name: "JSX Return",
      kind: "block",
      startLine: index + 1,
      endLine,
      summary: "Main rendered JSX returned by this implementation.",
      role: "Primary rendered UI block.",
      editPoint: "Start here when the task changes visible layout, sections, or interactions.",
      qa: "Check the rendered UI state and interaction flow.",
      priority: lineSpan >= 40 ? 1 : 4
    });
  }
  return blocks.slice(0, 8);
}

function isJsxLikeLine(line: string): boolean {
  if (/\/.*<.*\/[a-z]*[).,;]?/.test(line)) return false;
  return /(^|[\s(=])<([A-Z][A-Za-z0-9_.]*|section|div|main|article|button|form|header|footer)(?:\s|>|\/)/.test(line) || /className=|aria-/.test(line);
}

function inferParenBlockEndLine(lines: string[], startIndex: number): number {
  let depth = 0;
  let sawParen = false;
  for (let index = startIndex; index < lines.length; index += 1) {
    for (const char of lines[index]) {
      if (char === "(") {
        depth += 1;
        sawParen = true;
      } else if (char === ")") {
        depth -= 1;
      }
    }
    if (sawParen && depth <= 0 && index > startIndex) return index + 1;
  }
  return Math.min(lines.length, startIndex + 120);
}

async function appendChangeLog(root: string, entry: ChangeLogEntry): Promise<void> {
  await appendBoundedJsonl(fromRoot(root, changeLogPath), `${JSON.stringify(redactDeep(entry, projectPrivacyOptions(root)))}\n`, CHANGE_LOG_RETENTION);
}

function relatedFilesFromCodeIndex(changedFiles: string[], index: CodeIndex): string[] {
  const changed = new Set(changedFiles);
  const imports = new Set(changedFiles.flatMap((file) => index.files[file]?.imports ?? []));
  const related = new Set<string>();
  for (const file of Object.keys(index.files)) {
    if (changed.has(file)) continue;
    const fileIndex = index.files[file];
    if (fileIndex.imports.some((specifier) => imports.has(specifier))) related.add(file);
  }
  return [...related].slice(0, 12);
}

export function hashRuntimeFiles(files: string[]): string {
  return createHash("sha1").update(files.join("\n")).digest("hex").slice(0, 12);
}

function normalizeRuntimeState(state: RuntimeState): RuntimeState {
  const now = new Date().toISOString();
  return {
    ...state,
    pendingChangedFiles: [...new Set(state.pendingChangedFiles ?? [])].filter((file) => !isIgnoredWatchPath(file)).sort(),
    revision: (state.revision ?? 0) + 1,
    updatedAt: now
  };
}

function mergeRuntimeStateForWrite(current: RuntimeState, next: RuntimeState): RuntimeState {
  const pendingChangedFiles = [...new Set([...(current.pendingChangedFiles ?? []), ...(next.pendingChangedFiles ?? [])])].sort();
  const currentLastChanged = current.lastChangedAt ? Date.parse(current.lastChangedAt) : 0;
  const nextLastChanged = next.lastChangedAt ? Date.parse(next.lastChangedAt) : 0;
  const keepCurrentActivity = currentLastChanged > nextLastChanged;
  const keepCurrentStatus =
    keepCurrentActivity ||
    (currentLastChanged === nextLastChanged && statusPriority(current.lastStatus) > statusPriority(next.lastStatus));
  return {
    ...current,
    ...next,
    pendingChangedFiles,
    firstChangedAt: earliestIso(current.firstChangedAt, next.firstChangedAt),
    lastChangedAt: keepCurrentActivity ? current.lastChangedAt : next.lastChangedAt ?? current.lastChangedAt,
    lastChangedFile: keepCurrentActivity ? current.lastChangedFile : next.lastChangedFile ?? current.lastChangedFile,
    lastActivityAt: latestIso(current.lastActivityAt, next.lastActivityAt),
    changeCountSinceIdle: Math.max(current.changeCountSinceIdle ?? 0, next.changeCountSinceIdle ?? 0),
    lastStatus: keepCurrentStatus ? current.lastStatus : next.lastStatus ?? current.lastStatus
  };
}

function statusPriority(status?: RuntimeState["lastStatus"]): number {
  switch (status) {
    case "finalizing":
      return 5;
    case "ready_for_done":
      return 4;
    case "active":
      return 3;
    case "processed":
      return 2;
    case "idle":
      return 1;
    default:
      return 0;
  }
}

function earliestIso(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

function latestIso(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function isRuntimeOlderThanProcessed(runtime: RuntimeState, lastProcessedAt?: string): boolean {
  if (!lastProcessedAt || !runtime.lastChangedAt) return false;
  return Date.parse(runtime.lastChangedAt) <= Date.parse(lastProcessedAt);
}

async function logRuntimeWriteWarning(root: string, message: string): Promise<void> {
  await appendTextFile(fromRoot(root, devguardPaths.watchLog), `timestamp=${new Date().toISOString()} ${message}\n`).catch(() => undefined);
  console.warn(`watch warning: ${message}`);
}

async function logAtomicWriteWarning(path: string, message: string): Promise<void> {
  const devguardDir = dirname(path);
  await appendTextFile(join(devguardDir, "logs", "watch.log"), `timestamp=${new Date().toISOString()} ${message}\n`).catch(() => undefined);
  console.warn(`watch warning: ${message}`);
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quoteLogValue(value: string): string {
  return JSON.stringify(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeEventPath(root: string, path: string): string {
  const relativePath = path.startsWith(root) ? relative(root, path) : path;
  return relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isDevguardManagedDocPath(path: string): boolean {
  return /^(devguard\/)(project|architecture|decisions|tasks)\.md$/.test(path.replace(/\\/g, "/"));
}

async function loadChangesWithFallback(root: string, runtime: RuntimeState): Promise<GitChanges> {
  try {
    return await getGitChanges(root);
  } catch {
    const changeFiles: ChangeFile[] = runtime.pendingChangedFiles.map((path) => ({
      path,
      status: "modified",
      source: "workingTree"
    }));
    return {
      changedFiles: runtime.pendingChangedFiles,
      changeFiles,
      diffText: runtime.pendingChangedFiles.map((path) => `Changed file: ${path}`).join("\n"),
      workingTreeDiffText: "",
      stagedDiffText: ""
    };
  }
}

function buildJudgments(input: {
  areas: string[];
  clusters: ReturnType<typeof inferDiffIntentClusters>;
  checkFindings: string[];
  architectureMarkdown: string;
  decisionsMarkdown: string;
}): string[] {
  const judgments = new Set<string>();
  if (input.areas.includes("auth")) judgments.add("인증 흐름 변경 가능성 있음");
  if (input.areas.includes("database")) judgments.add("데이터 구조 또는 저장 흐름 영향 가능성 있음");
  if (input.areas.includes("api")) judgments.add("API 동작 변경 가능성 있음");
  if (input.areas.includes("config")) judgments.add("config/runtime 설정 확인 필요");
  if (input.clusters.mixedRisk !== "low") judgments.add(`mixed drift risk: ${input.clusters.mixedRisk}`);
  for (const finding of input.checkFindings.slice(0, 3)) judgments.add(finding);
  if (!input.architectureMarkdown.trim()) judgments.add("architecture.md가 비어 있어 구조 충돌 검토가 제한됨");
  if (!input.decisionsMarkdown.trim()) judgments.add("decisions.md가 비어 있어 결정사항 충돌 검토가 제한됨");
  return [...judgments].slice(0, 8);
}

function renderLastRunReport(input: {
  timestamp: string;
  changedFiles: string[];
  areas: string[];
  judgments: string[];
  summary: string;
  drift: string;
  updateSummary: string;
  diffStat: string;
  majorChanges: string[];
  testCandidates: string[];
}): string {
  return [
    "# dev-guard Last Run",
    "",
    "## 작업 시간",
    `- ${input.timestamp}`,
    "",
    "## 변경 파일",
    ...formatBullets(input.changedFiles),
    "",
    "## 변경 영역 분류",
    ...formatBullets(input.areas),
    "",
    "## Git Diff Stat",
    "```txt",
    input.diffStat.trim() || "No git diff stat available.",
    "```",
    "",
    "## 주요 변경 추정",
    `- ${input.summary}`,
    ...formatBullets(input.majorChanges),
    "",
    "## Drift 후보",
    `- drift: ${input.drift}`,
    ...formatBullets(input.judgments),
    "",
    "## 문서 업데이트 필요 후보",
    `- ${input.updateSummary}`,
    "",
    "## 테스트 필요 후보",
    ...formatBullets(input.testCandidates)
  ].join("\n") + "\n";
}

function renderNextPrompt(input: {
  projectContext: ProjectContextSummary;
  summary: string;
  changedFiles: string[];
  areas: string[];
  judgments: string[];
  drift: string;
  testCommands: string[];
  recentHistory: HistoryRecord[];
  decisionCandidates: string[];
  riskDetails: RiskDetail[];
  nextTask: NextTaskPlan;
  qualityReport: QualityReport;
  verifiedStatus?: string;
}): string {
  const firstFiles = input.changedFiles.slice(0, 3);
  const needsQualityReview = input.qualityReport.verdict !== "PASS";
  const taskGuardrails = input.qualityReport.documentationSummary?.excludedAreas ?? [];
  return [
    "# Codex Handoff Prompt",
    "",
    "> Fallback artifact. When DevGuard MCP is available, `prepare_task_context` already returns everything below — do not read this file in addition.",
    "",
    "For a new task, call DevGuard MCP `prepare_task_context` with the current user request before broad search or unrelated source reads.",
    `Use \`${devguardPaths.agentBrief}\`, \`${devguardPaths.readMap}\`, and \`${devguardPaths.codeMap}\` only when MCP is unavailable or insufficient.`,
    `Use \`${devguardPaths.projectHandoff}\` as the authoritative next action only for explicitly resumed work.`,
    "",
    "## Next",
    "- New task: call `prepare_task_context`, then start from the returned files and line ranges.",
    `- Resumed task: read \`${devguardPaths.projectHandoff}\`, convert its next action into a concrete task, then call \`prepare_task_context\`.`,
    `- MCP fallback: use \`${devguardPaths.agentBrief}\`, \`${devguardPaths.readMap}\`, and \`${devguardPaths.codeMap}\` in that order.`,
    ...(needsQualityReview ? [`- Review \`${devguardPaths.qualityReport}\` before marking the session complete.`] : ["- Continue implementation; no extra QA review is required by the current verdict."]),
    "",
    "## State",
    `- status: ${input.verifiedStatus ?? completionStatus(input.qualityReport.verdict, input.drift)}`,
    `- quality: ${input.qualityReport.verdict}`,
    `- resumed-work source: ${devguardPaths.projectHandoff}`,
    `- verification source: ${devguardPaths.qualityReport}`,
    "",
    "## Where To Start",
    ...(firstFiles.length ? firstFiles.map((file, index) => `${index + 1}. \`${file}\``) : ["- Use Read Map to select the first file."]),
    `- file priority: \`${devguardPaths.readMap}\``,
    `- line ranges: \`${devguardPaths.codeMap}\``,
    `- structural background: \`${devguardPaths.workingContext}\``,
    "",
    "## Next Task",
    `- ${reliableNextAction(input.qualityReport)}`,
    "- Next separate or large task: start a fresh agent thread and call `prepare_task_context` there; a small follow-up of this work can continue in the same thread.",
    "",
    "## Guardrails",
    ...taskGuardrails.map((line) => `- ${line}`),
    `- ${devguardPaths.reportsDir}, ${devguardPaths.promptsDir}, ${devguardPaths.runtime} 직접 수정 금지`
  ].join("\n") + "\n";
}

/**
 * The one next action every generated artifact (Next Prompt, Next Claude
 * Prompt, prepare_task_context) uses. Built only from current-task facts:
 * unresolved recorded validation first, then concrete QA checks derived from
 * the task's own files. Never a generic guess — says so when nothing is known.
 */
export const NO_RELIABLE_NEXT_TASK = "No reliable next task inferred — start the next task with `prepare_task_context` (a separate task in a fresh agent thread).";

function reliableNextAction(report: QualityReport): string {
  const open = canonicalValidationLines(report.qaResults, 10).find((line) => /: (FAIL|UNKNOWN)\b/.test(line));
  if (open) return `Resolve recorded validation ${open.replace(/^- /, "")}`;
  const check = report.documentationSummary?.qaChecks.find((item) => !/^Use (Read|Code) Map/.test(item));
  return check ?? NO_RELIABLE_NEXT_TASK;
}

function formatBullets(items: string[]): string[] {
  return items.length > 0 ? items.map((item) => `- ${item}`) : ["- none"];
}

/**
 * The task's status as the projection knows it: the recorded outcome of the
 * latest task. The quality verdict is a change-review heuristic and only
 * speaks when the task recorded no outcome.
 */
function verifiedCompletionStatus(view: ProjectStateView | undefined): "completed" | "blocked" | "failed" | "unknown" | undefined {
  const outcome = view?.outcome;
  if (!outcome || outcome.taskId !== view?.task?.taskId) return undefined;
  if (outcome.status === "PASS") return "completed";
  if (outcome.status === "FAIL") return "failed";
  return outcome.status === "UNKNOWN" ? "unknown" : "blocked";
}

function completionStatus(verdict: string, drift?: string): string {
  if (verdict === "PASS" && drift !== "high") return "completed";
  if (verdict === "BLOCKED" || drift === "high") return "blocked";
  return "partially completed";
}

function compactFileList(files: string[], limit = 4): string {
  if (files.length === 0) return "none";
  const visible = files.slice(0, limit).join(", ");
  return files.length > limit ? `${visible}, +${files.length - limit}` : visible;
}

function compactCommandList(commands: string[], limit = 3): string {
  if (commands.length === 0) return "확인 필요";
  const visible = commands.slice(0, limit).join("; ");
  return commands.length > limit ? `${visible}; +${commands.length - limit}` : visible;
}

function handoffQualityScore(input: { missingCount: number; outstandingCount: number; lineCountEstimate: number }): string[] {
  const coverage = input.missingCount === 0 ? "Complete" : `Missing ${input.missingCount}`;
  const redundancy = input.lineCountEstimate <= 55 ? "Low" : input.lineCountEstimate <= 75 ? "Medium" : "High";
  const readability = input.outstandingCount <= 4 && input.lineCountEstimate <= 60 ? "High" : "Medium";
  return [`Coverage: ${coverage}`, `Redundancy: ${redundancy}`, `Readability: ${readability}`];
}

function parseProjectState(stateJson: string): ProjectState {
  try {
    return JSON.parse(stateJson) as ProjectState;
  } catch {
    return {};
  }
}

function lastHistoryFiles(records: HistoryRecord[]): string[] {
  const last = records.at(-1);
  if (!last) return [];
  // Task-scoped when the record has a task baseline; the full changed set
  // (including carried-over dirty work) is only the no-task fallback.
  return last.taskScopedChangedFiles ?? last.changedFiles;
}

export async function ensureDevguardDirs(root: string): Promise<void> {
  await migrateLegacyDevguardDir(root);
  await Promise.all([
    mkdir(dirname(fromRoot(root, reportPath)), { recursive: true }),
    mkdir(dirname(fromRoot(root, promptPath)), { recursive: true }),
    mkdir(fromRoot(root, devguardPaths.contextDir), { recursive: true }),
    mkdir(dirname(fromRoot(root, runtimePath)), { recursive: true }),
    mkdir(dirname(fromRoot(root, historyPath)), { recursive: true })
  ]);
}

export async function ensureDevguardWorkspace(root: string): Promise<void> {
  await ensureDevguardDirs(root);
  await Promise.all([
    writeFileIfMissing(fromRoot(root, devguardPaths.project), projectTemplate()),
    writeFileIfMissing(fromRoot(root, devguardPaths.architecture), architectureTemplate()),
    writeFileIfMissing(fromRoot(root, devguardPaths.decisions), decisionsTemplate()),
    writeFileIfMissing(fromRoot(root, devguardPaths.tasks), tasksTemplate()),
    writeFileIfMissing(fromRoot(root, statePath), "{}\n"),
    writeFileIfMissing(fromRoot(root, historyPath), ""),
    writeFileIfMissing(fromRoot(root, runtimePath), `${JSON.stringify(defaultRuntime, null, 2)}\n`)
  ]);
}

async function getGitDiffStat(root: string): Promise<string> {
  const [workingTree, staged] = await Promise.all([
    execFileAsync("git", ["diff", "--stat"], { cwd: root }).then((result) => result.stdout).catch(() => ""),
    execFileAsync("git", ["diff", "--cached", "--stat"], { cwd: root }).then((result) => result.stdout).catch(() => "")
  ]);
  return [workingTree, staged].filter((text) => text.trim()).join("\n") || "No tracked/staged diff stat.";
}

function inferMajorChanges(input: { summary: string; changedFiles: string[]; areas: string[]; diffText: string }): string[] {
  const changes = new Set<string>();
  if (input.areas.includes("ui")) changes.add("UI/component surface changed");
  if (input.areas.includes("api")) changes.add("API route or server handler changed");
  if (input.areas.includes("config")) changes.add("configuration/runtime setting changed");
  if (input.areas.includes("docs")) changes.add("documentation changed");
  if (input.diffText.includes("Untracked file:")) changes.add("new untracked files are part of the current worktree");
  if (input.changedFiles.some((file) => file.includes("watch"))) changes.add("watch/event workflow touched");
  if (input.changedFiles.some((file) => file.includes("runtime"))) changes.add("runtime state handling touched");
  if (input.summary.includes("MIXED:")) changes.add("multiple intent clusters detected");
  return [...changes].slice(0, 8);
}

async function inferTestCandidates(root: string, input: { areas: string[]; changedFiles: string[] }): Promise<string[]> {
  const [rootPackage, cliPackage] = await Promise.all([
    readJsonFile<PackageJson>(fromRoot(root, "package.json"), {}),
    readJsonFile<PackageJson>(fromRoot(root, "packages/cli/package.json"), {})
  ]);
  const rootScripts = rootPackage.scripts ?? {};
  const cliScripts = cliPackage.scripts ?? {};
  const usesPnpm = (rootPackage.packageManager ?? "").startsWith("pnpm") || Object.keys(rootScripts).some((script) => script === "cli");
  const isDevGuardRepoItself = rootPackage.name === "dev-guard";
  const tests = new Set<string>();
  const runner = usesPnpm ? "pnpm" : "npm";
  if (rootScripts.build) tests.add(`${runner} run build`);
  if (rootScripts.test) tests.add(`${runner} test`);
  if (isDevGuardRepoItself && rootScripts.cli) {
    if (input.changedFiles.some((file) => file.includes("watch"))) tests.add(`${runner} cli watch --stable-after 1 --compact`);
    if (input.changedFiles.some((file) => file.includes("runtime") || file.includes("index.ts"))) tests.add(`${runner} cli done`);
    tests.add(`${runner} cli status`);
    if (input.areas.includes("docs")) tests.add(`${runner} cli update`);
  } else if (isDevGuardRepoItself && cliScripts.cli && usesPnpm) {
    tests.add("pnpm --filter @dev-guard/cli cli status");
  } else {
    tests.add("dev-guard status");
  }
  if (tests.size === 0) tests.add("확인 필요: package.json scripts에서 검증 명령을 찾지 못함");
  return [...tests];
}

// package.json fields whose change actually requires a matching lockfile
// update. Everything else (scripts, description, version, private, engines,
// metadata, repository, license, ...) can change freely without a lockfile
// being stale — flagging those as a completion blocker was over-broad.
const DEPENDENCY_IMPACTING_PACKAGE_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "packageManager", "resolutions"];

async function hasDependencyImpactingPackageJsonChange(root: string, packageJsonFiles: string[]): Promise<boolean> {
  for (const file of packageJsonFiles) {
    const [oldContent, newContent] = await Promise.all([
      getFileContentAtRef(root, file),
      readTextFile(fromRoot(root, file))
    ]);
    if (packageJsonDependencyFieldsChanged(oldContent ?? "", newContent)) return true;
  }
  return false;
}

/**
 * Structural (not line-diff) comparison of a package.json's dependency-
 * impacting fields — including nested `pnpm.overrides`/workspace dependency
 * specifiers, which live inside `dependencies`/`devDependencies` and are
 * therefore covered by comparing those objects as a whole. Unparsable JSON
 * on either side is treated conservatively (as changed) rather than
 * silently assumed safe.
 */
function packageJsonDependencyFieldsChanged(oldContent: string, newContent: string): boolean {
  let oldJson: Record<string, unknown>;
  let newJson: Record<string, unknown>;
  try {
    oldJson = oldContent.trim() ? (JSON.parse(oldContent) as Record<string, unknown>) : {};
  } catch {
    return true;
  }
  try {
    newJson = newContent.trim() ? (JSON.parse(newContent) as Record<string, unknown>) : {};
  } catch {
    return true;
  }
  for (const field of DEPENDENCY_IMPACTING_PACKAGE_FIELDS) {
    if (JSON.stringify(oldJson[field] ?? null) !== JSON.stringify(newJson[field] ?? null)) return true;
  }
  const oldOverrides = (oldJson.pnpm as { overrides?: unknown } | undefined)?.overrides;
  const newOverrides = (newJson.pnpm as { overrides?: unknown } | undefined)?.overrides;
  return JSON.stringify(oldOverrides ?? null) !== JSON.stringify(newOverrides ?? null);
}

async function assessCompletionQuality(
  root: string,
  input: {
    changedFiles: string[];
    rawChangedFiles: string[];
    areas: string[];
    judgments: string[];
    testCandidates: string[];
    nextTaskTitle: string;
    documentationSummary: DocumentationSummary;
    qaResults?: Record<string, QAExecutionResult>;
    stateIntegrity?: "CONSISTENT" | "TASK_CHANGE_MISMATCH";
    staleGoal?: string;
    unboundEvidenceCount?: number;
  }
): Promise<QualityReport> {
  const [rootPackage, cliPackage] = await Promise.all([
    readJsonFile<PackageJson>(fromRoot(root, "package.json"), {}),
    readJsonFile<PackageJson>(fromRoot(root, "packages/cli/package.json"), {})
  ]);
  const rootScripts = rootPackage.scripts ?? {};
  const checklist: QualityCheckItem[] = [];
  const constraintFlags = taskConstraintFlags(input.documentationSummary.constraints);
  // Candidate verification commands are filtered against current-task
  // constraints once, here, before they become `requiredVerification` — every
  // downstream consumer (Quality Report Next QA, Handoff verification
  // commands/next actions, Next Prompt) reads the already-filtered list
  // instead of re-deciding per-renderer which commands are allowed.
  const testCandidates = filterCommandsByConstraints(input.testCandidates, input.documentationSummary.constraints);
  const rawGeneratedFiles = input.rawChangedFiles.filter(isGeneratedRuntimePath);
  checklist.push({
    label: "generated/runtime files",
    status: rawGeneratedFiles.length > 0 ? "BLOCKED" : "PASS",
    detail: rawGeneratedFiles.length > 0 ? `generated files in git changes: ${rawGeneratedFiles.join(", ")}` : "no generated runtime files in git changes"
  });

  const packageJsonFiles = input.changedFiles.filter((file) => /(^|\/)package\.json$/.test(file));
  const packageChanged = packageJsonFiles.length > 0;
  const lockChanged = input.rawChangedFiles.some((file) => /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)$/.test(file));
  const dependencyFieldsChanged = packageChanged && (await hasDependencyImpactingPackageJsonChange(root, packageJsonFiles));
  checklist.push({
    label: "package lock consistency",
    status: dependencyFieldsChanged && !lockChanged ? "BLOCKED" : "PASS",
    detail: dependencyFieldsChanged && !lockChanged
      ? "dependency-impacting fields (dependencies/devDependencies/optionalDependencies/peerDependencies/packageManager/pnpm.overrides/resolutions) changed in package.json but no lockfile change was detected"
      : packageChanged && !dependencyFieldsChanged
        ? "package.json changed, but only non-dependency fields (e.g. scripts/description/version) — lockfile is not required"
        : "package/lockfile state does not look inconsistent"
  });
  checklist.push({
    label: "package manifest changed",
    status: packageChanged ? "WARN" : "PASS",
    detail: packageChanged ? "package.json changed; verify scripts/dependencies and publish impact" : "package.json not changed"
  });

  const hasBuildScript = Boolean(rootScripts.build);
  const hasBuildVerification = testCandidates.some((command) => /\bbuild\b/.test(command));
  checklist.push({
    label: "build verification candidate",
    status: hasBuildScript && !hasBuildVerification && !constraintFlags.noFullRepoBuild ? "BLOCKED" : "PASS",
    detail: hasBuildScript
      ? hasBuildVerification
        ? "build verification candidate found"
        : constraintFlags.noFullRepoBuild
          ? "full repo build is out of scope for the current task (no full repo build constraint); not required as a blocker"
          : "build script exists but no build command was suggested"
      : "no build script found"
  });

  checklist.push({
    label: "change breadth",
    status: input.changedFiles.length >= 10 ? "WARN" : "PASS",
    detail: `${input.changedFiles.length} changed file(s)`
  });

  const riskyAreas = input.areas.filter((area) => ["auth", "database", "api", "config"].includes(area));
  checklist.push({
    label: "risky areas",
    status: riskyAreas.length > 0 ? "WARN" : "PASS",
    detail: riskyAreas.length > 0 ? `risky area(s): ${riskyAreas.join(", ")}` : "no auth/database/api/config area detected"
  });

  const commandRouterChanged = input.changedFiles.some((file) => /packages\/cli\/src\/index\.tsx?$/.test(file));
  checklist.push({
    label: "CLI router/help verification",
    status: commandRouterChanged ? "WARN" : "PASS",
    detail: commandRouterChanged ? "CLI command router changed; verify help/status output" : "CLI router not changed"
  });

  const watchChanged = input.changedFiles.some((file) => /watch\.[tj]sx?$/.test(file));
  checklist.push({
    label: "watch verification",
    status: watchChanged ? "WARN" : "PASS",
    detail: watchChanged ? "file-watching code changed; verify it still reacts to real file changes" : "watch implementation not changed"
  });

  const stateHistoryChanged = input.changedFiles.some((file) => /(runtime-state|history|state|prompt)\.[tj]sx?$/.test(file));
  checklist.push({
    label: "state/history verification",
    status: stateHistoryChanged ? "WARN" : "PASS",
    detail: stateHistoryChanged ? "state/history/prompt code changed; verify it still reads and writes as intended" : "state/history generation not changed"
  });

  const codeChanged = input.changedFiles.some((file) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file));
  const docsChanged = input.changedFiles.some((file) => /\.(md|mdx)$/.test(file) || file.startsWith("docs/"));
  checklist.push({
    label: "docs update candidate",
    status: "PASS",
    detail: codeChanged && !docsChanged ? "source changed without docs changes; recorded as doc update candidate only" : "docs/source balance does not require warning",
    affectsVerdict: false
  });

  const hasDrift = input.judgments.some((item) => /drift|Generated diff/i.test(item));
  checklist.push({
    label: "drift clarity",
    status: hasDrift ? "WARN" : "PASS",
    detail: hasDrift ? `drift candidate present; next task=${input.nextTaskTitle || "missing"}` : "no drift candidate"
  });

  const verdictItems = checklist.filter((item) => item.affectsVerdict !== false);
  const blocked = verdictItems.filter((item) => item.status === "BLOCKED");
  const warns = verdictItems.filter((item) => item.status === "WARN");
  const verdict: QualityVerdict = blocked.length > 0 ? "BLOCKED" : warns.length > 0 ? "NEEDS_REVIEW" : "PASS";
  const requiredVerification = testCandidates.length > 0 ? testCandidates : ["확인 필요: package.json scripts에서 검증 명령을 찾지 못함"];
  const issueItems = [...blocked, ...warns];
  const beforeCommit = [
    ...requiredVerification.map((command) => `run ${command}`),
    `review ${devguardPaths.qualityReport}`,
    `review ${devguardPaths.nextCodexPrompt}`
  ];
  const reviewItems = buildQualityReviewItems({ changedFiles: input.changedFiles, areas: input.areas, issueItems, requiredVerification });
  return {
    verdict,
    summary: buildQualitySummary({ verdict, changedFiles: input.changedFiles, areas: input.areas, issueItems, requiredVerification }),
    why: buildQualityReasons({ verdict, changedFiles: input.changedFiles, areas: input.areas, issueItems }),
    relatedFiles: relatedQualityFiles(input.changedFiles, issueItems, reviewItems),
    requiredVerification,
    checklist,
    reviewItems,
    beforeCommit,
    nextRecommendedAction: buildQualityNextAction({ verdict, changedFiles: input.changedFiles, areas: input.areas, issueItems, requiredVerification }),
    documentationSummary: input.documentationSummary,
    qaResults: input.qaResults,
    stateIntegrity: input.stateIntegrity ?? "CONSISTENT",
    staleGoal: input.staleGoal,
    unboundEvidenceCount: input.unboundEvidenceCount
  };
}

async function enhanceQualityReportWithAI(
  root: string,
  input: {
    locale: DevGuardLocale;
    report: QualityReport;
    changedFiles: string[];
    areas: string[];
    judgments: string[];
    summary: string;
    nextTaskTitle: string;
    projectContext: ProjectContextSummary;
    previousHistory: HistoryRecord[];
    documentationSummary: DocumentationSummary;
  }
): Promise<QualityReport> {
  // API-keyless default: no OpenAI call unless the user explicitly opted in
  // (see resolveAIAssistOptIn) — an ambient OPENAI_API_KEY alone never
  // sends this task's diff to OpenAI.
  const optIn = await resolveAIAssistOptIn(root);
  if (!optIn.enabled) {
    return markQualityReportAIFallback(input.report, "not_enabled");
  }
  const key = { apiKey: optIn.apiKey };
  if (!key.apiKey) {
    return markQualityReportAIFallback(input.report, "missing_key");
  }

  try {
    const [resolvedConfig, previousHandoff, projectKnowledge] = await Promise.all([
      loadConfig(root),
      readTextFile(fromRoot(root, devguardPaths.projectHandoff)),
      readTextFile(fromRoot(root, devguardPaths.projectKnowledge))
    ]);
    const ai = resolvedConfig.config.ai ?? defaultConfig.ai;
    const model = ai.model ?? defaultConfig.ai.model ?? "gpt-4o-mini";
    const provider = new OpenAIProvider({
      apiKey: key.apiKey,
      model,
      temperature: ai.temperature ?? 0.2,
      maxTokens: Math.min(ai.maxTokens ?? 1400, 1800),
      reasoningEffort: ai.reasoningEffort,
      baseURL: ai.baseURL
    });
    const text = await withTimeout(provider.generateText({
      model,
      temperature: ai.temperature ?? 0.2,
      maxTokens: Math.min(ai.maxTokens ?? 1400, 1800),
      system: qualityAISystemPrompt(input.locale),
      prompt: qualityAIUserPrompt({
        ...input,
        previousHandoff,
        projectKnowledge: projectKnowledge.slice(0, 5000)
      })
    }), 12000);
    const generated = parseAIQualityReview(text);
    if (!generated) {
      return markQualityReportAIFallback(input.report, "invalid_response");
    }
    return mergeAIQualityReview(input.report, generated, {
      changedFiles: input.changedFiles,
      historicalPhrases: input.previousHistory.map((record) => record.inferredSummary)
    });
  } catch {
    return markQualityReportAIFallback(input.report, "request_failed");
  }
}

/**
 * The one place an AI-generated review is merged into the deterministic
 * QualityReport. By construction this only ever overwrites `summary`,
 * `why`, `reviewItems`, and `nextRecommendedAction` — it never touches
 * `verdict`, `checklist`, `requiredVerification`, `qaResults`, or
 * `documentationSummary`, so AI prose can improve *how* a fact is explained
 * but can never change *what* the deterministic facts are (task goal,
 * constraints, changed files, validation results, blockers, current-vs-
 * stale distinction all stay exactly as assessCompletionQuality computed
 * them). Exported so this contract is directly unit-testable without a real
 * OpenAI call.
 */
export function mergeAIQualityReview(
  report: QualityReport,
  generated: AIQualityReview,
  options: { changedFiles: string[]; historicalPhrases?: string[] }
): QualityReport {
  const shouldKeepSeedSummary = isGenericAIQualitySummary(generated);
  // Safety net against the AI restating a previous session's description as
  // if it were part of the current change (see qualityAISystemPrompt/
  // qualityAIUserPrompt, which already instruct the model not to do this —
  // this is the deterministic backstop for when it does anyway).
  const historicalPhrases = options.historicalPhrases ?? [];
  const cleanedSummary = generated.summary.length > 0 ? stripHistoricalPhrases(generated.summary, historicalPhrases) : [];
  const cleanedWhy = generated.why.length > 0 ? stripHistoricalPhrases(generated.why, historicalPhrases) : [];
  return {
    ...report,
    summary: !shouldKeepSeedSummary && cleanedSummary.length > 0 ? cleanedSummary : report.summary,
    why: cleanedWhy.length > 0 ? cleanedWhy : report.why,
    reviewItems: mergeAIReviewItems(report.reviewItems, generated.reviewItems),
    nextRecommendedAction: generated.nextAction || report.nextRecommendedAction,
    aiSummary: {
      status: "generated",
      reason: "openai_quality_review",
      source: "openai"
    }
  };
}

/**
 * Drops any line that (after normalizing case/punctuation/whitespace)
 * verbatim-matches a known historical phrase. Deliberately exact-match only
 * — no fuzzy/substring matching — so this never strips legitimately current
 * text that happens to share a word or two with past history.
 */
export function stripHistoricalPhrases(lines: string[], historicalPhrases: string[]): string[] {
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const historicalSet = new Set(historicalPhrases.map(normalize).filter(Boolean));
  return lines.filter((line) => !historicalSet.has(normalize(line)));
}

function markQualityReportAIFallback(report: QualityReport, reason: "not_enabled" | "missing_key" | "request_failed" | "invalid_response"): QualityReport {
  return {
    ...report,
    aiSummary: {
      status: "fallback",
      reason,
      source: "rule-based"
    }
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("OpenAI quality review timed out")), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function qualityAISystemPrompt(locale: DevGuardLocale): string {
  return [
    "You are a senior software engineer reviewing the current DevGuard session.",
    "Improve the Quality Report content only. Do not invent problems.",
    "Write as a concise action guide for the user, not as a rule-engine explanation.",
    "Do not expose internal rule names such as scope drift, docs update candidate, runtime candidate, review candidate, or heuristic candidate.",
    "handoffSummary and recentSessionContext describe PREVIOUS sessions only — never the current change. Do not restate, paraphrase, or reuse their content as if it happened in this change; use them only to avoid contradicting established project context.",
    "If something is uncertain, say it needs confirmation.",
    `Write user-facing text in ${locale === "ko-KR" ? "natural Korean" : "natural English"}.`,
    "Return strict JSON only with keys: summary, why, nextAction, reviewItems.",
    "summary and why are arrays of short strings.",
    "reviewItems is an array of { title, body, files, checks } where body/files/checks are arrays.",
    "Do not make file count or generic review-needed text the main summary when a concrete change purpose is provided."
  ].join("\n");
}

function qualityAIUserPrompt(input: {
  locale: DevGuardLocale;
  report: QualityReport;
  changedFiles: string[];
  areas: string[];
  judgments: string[];
  summary: string;
  nextTaskTitle: string;
  projectContext: ProjectContextSummary;
  previousHistory: HistoryRecord[];
  previousHandoff: string;
  projectKnowledge: string;
  documentationSummary: DocumentationSummary;
}): string {
  const recent = input.previousHistory.slice(-5).map((record) => ({
    timestamp: record.timestamp,
    files: record.changedFiles.slice(0, 8),
    quality: record.qualityVerdict,
    summary: record.inferredSummary
  }));
  const checklist = input.report.checklist.map((item) => ({
    label: userFacingQualityLabel(item.label),
    status: item.status,
    detail: item.detail
  }));
  return JSON.stringify({
    locale: input.locale,
    sessionGoal: input.nextTaskTitle || "Needs confirmation",
    effectiveTask: input.summary || "Needs confirmation",
    changedFiles: input.changedFiles.map((file) => ({ path: file, purpose: fileRoleDescription(file, input.locale) })),
    documentationSummary: input.documentationSummary,
    areas: input.areas,
    qualityVerdict: input.report.verdict,
    qualityChecklist: checklist,
    verificationCommands: input.report.requiredVerification,
    currentRuleBasedSummary: input.report.summary,
    currentRuleBasedReasons: input.report.why,
    projectContext: input.projectContext,
    projectKnowledge: input.projectKnowledge,
    handoffSummary: input.previousHandoff.slice(0, 2500),
    recentSessionContext: recent,
    constraints: [
      "Focus only on this change.",
      "Explain what matters, what the user should do now, and why.",
      "Use documentationSummary as the source of truth for what actually changed.",
      "handoffSummary and recentSessionContext are historical background from previous sessions; never state their content as something that happened in this change.",
      "Do not copy generic verification commands as the main next action unless they are directly relevant.",
      "Do not list files without explaining their role."
    ]
  }, null, 2);
}

function isGenericAIQualitySummary(review: AIQualityReview): boolean {
  const text = review.summary.join("\n").toLowerCase();
  if (!text.trim()) return true;
  if (/changed files?|files? changed|review needed|검토가 필요|변경 사항.*검토|파일.*영향/.test(text) && !/label|details|working context|agent context|api key|dashboard|handoff|quality report|version|package|locale|문구|작업 구조|에이전트|인수인계|qa/.test(text)) {
    return true;
  }
  return false;
}

export interface AIQualityReview {
  summary: string[];
  why: string[];
  nextAction: string;
  reviewItems: QualityReviewItem[];
}

function parseAIQualityReview(text: string): AIQualityReview | null {
  const trimmed = text.trim();
  const jsonText = trimmed.startsWith("{") ? trimmed : trimmed.match(/\{[\s\S]*\}/)?.[0];
  if (!jsonText) return null;
  try {
    const parsed = JSON.parse(jsonText) as Partial<AIQualityReview>;
    return {
      summary: stringArray(parsed.summary).slice(0, 4),
      why: stringArray(parsed.why).slice(0, 5),
      nextAction: typeof parsed.nextAction === "string" ? parsed.nextAction.trim() : "",
      reviewItems: Array.isArray(parsed.reviewItems)
        ? parsed.reviewItems.map(normalizeAIReviewItem).filter(Boolean).slice(0, 4) as QualityReviewItem[]
        : []
    };
  } catch {
    return null;
  }
}

function normalizeAIReviewItem(item: unknown): QualityReviewItem | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const title = typeof record.title === "string" ? record.title.trim() : "";
  if (!title) return null;
  return {
    title,
    body: stringArray(record.body).slice(0, 3),
    files: stringArray(record.files).slice(0, 6),
    checks: stringArray(record.checks).slice(0, 4)
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim());
}

function mergeAIReviewItems(existing: QualityReviewItem[], generated: QualityReviewItem[]): QualityReviewItem[] {
  if (generated.length === 0) return existing;
  return dedupeReviewItems([...generated, ...existing]).slice(0, 5);
}

function userFacingQualityLabel(label: string): string {
  if (label === "generated/runtime files") return "Generated runtime files in source changes";
  if (label === "package lock consistency") return "Package and lockfile consistency";
  if (label === "package manifest changed") return "Package manifest changed";
  if (label === "build verification candidate") return "Build verification availability";
  if (label === "change breadth") return "Change breadth";
  if (label === "risky areas") return "Runtime-sensitive area changed";
  if (label === "CLI router/help verification") return "CLI command and help verification";
  if (label === "watch verification") return "Watch behavior verification";
  if (label === "state/history verification") return "State and history code verification";
  if (label === "docs update candidate") return "Documentation update need";
  if (label === "drift clarity") return "Change scope clarity";
  return label;
}

function fileRoleDescription(file: string, locale: DevGuardLocale): string {
  const role = inferFileRole(file);
  if (locale !== "ko-KR") return role;
  if (role === "script/dependency config") return "스크립트 또는 의존성 설정";
  if (role === "lockfile/dependency snapshot") return "의존성 잠금 파일";
  if (role === "generated artifacts exclusion") return "생성 산출물 제외 설정";
  if (role === "documentation") return "사용자 문서";
  if (role === "test file") return "테스트 파일";
  if (role === "API/server route") return "API 또는 서버 라우트";
  if (role === "UI/component surface") return "UI 또는 컴포넌트 영역";
  if (role === "build/runtime config") return "빌드 또는 런타임 설정";
  return "소스 파일";
}

function buildQualitySummary(input: {
  verdict: QualityVerdict;
  changedFiles: string[];
  areas: string[];
  issueItems: QualityCheckItem[];
  requiredVerification: string[];
}): string[] {
  if (input.verdict === "PASS") {
    return [
      "No blocking quality issues were detected.",
      input.changedFiles.length > 0
        ? `${input.changedFiles.length} changed file(s) are ready for final review after the listed verification commands.`
        : "No source changes are currently pending."
    ];
  }
  const impact = qualityImpactSummary(input.changedFiles, input.areas);
  const issueCount = input.issueItems.length;
  return [
    impact,
    `${input.verdict === "BLOCKED" ? "Completion is blocked" : "Review is recommended"} because ${issueCount} check item(s) need confirmation.`,
    "Use the review items below to confirm the behavior before committing or publishing."
  ];
}

function buildQualityReasons(input: {
  verdict: QualityVerdict;
  changedFiles: string[];
  areas: string[];
  issueItems: QualityCheckItem[];
}): string[] {
  if (input.verdict === "PASS") {
    return ["The change scope is small, verification commands are available, and no blocking local quality rule fired."];
  }
  const reasons = new Set<string>();
  for (const item of input.issueItems) {
    reasons.add(userFacingReason(item, input.changedFiles, input.areas));
  }
  return [...reasons].slice(0, 6);
}

function buildQualityReviewItems(input: {
  changedFiles: string[];
  areas: string[];
  issueItems: QualityCheckItem[];
  requiredVerification: string[];
}): QualityReviewItem[] {
  const items: QualityReviewItem[] = [];
  for (const issue of input.issueItems) {
    items.push(reviewItemForQualityCheck(issue, input.changedFiles, input.areas, input.requiredVerification));
  }
  if (items.length === 0 && input.changedFiles.length > 0) {
    items.push({
      title: "Final behavior check",
      body: ["Review the changed files once and confirm the implementation still matches the user request."],
      files: input.changedFiles.slice(0, 6),
      checks: input.requiredVerification.slice(0, 3)
    });
  }
  return dedupeReviewItems(items).slice(0, 5);
}

function buildQualityNextAction(input: {
  verdict: QualityVerdict;
  changedFiles: string[];
  areas: string[];
  issueItems: QualityCheckItem[];
  requiredVerification: string[];
}): string {
  if (input.verdict === "PASS") {
    return input.changedFiles.length > 0
      ? "Run the listed verification commands, then proceed with final review or commit."
      : "No project changes need review right now.";
  }
  const firstIssue = input.issueItems[0];
  if (firstIssue) {
    const review = reviewItemForQualityCheck(firstIssue, input.changedFiles, input.areas, input.requiredVerification);
    const fileText = review.files.length > 0 ? ` Focus on ${compactFileList(review.files, 3)}.` : "";
    return `${review.body[0]}${fileText} Then run the required verification commands.`;
  }
  return `Run ${input.requiredVerification[0] ?? "the required verification command"}, then review ${devguardPaths.qualityReport}.`;
}

function qualityImpactSummary(changedFiles: string[], areas: string[]): string {
  if (changedFiles.some((file) => /locale|i18n|translation/i.test(file))) {
    return "This change affects localized user-facing text.";
  }
  if (changedFiles.some((file) => /dashboard/i.test(file))) {
    return "This change affects what users see or do in a dashboard screen.";
  }
  if (changedFiles.some((file) => /auth|oauth|login|session/i.test(file)) || areas.includes("auth")) {
    return "This change affects the authentication or login flow, so the end-to-end sign-in behavior needs review.";
  }
  if (changedFiles.some((file) => /config|configure|\.devguard|package\.json|tsconfig/i.test(file)) || areas.includes("config")) {
    return "The change can affect configuration or runtime behavior.";
  }
  if (areas.includes("docs")) {
    return "The change affects documentation or user-facing guidance.";
  }
  if (areas.includes("api")) {
    return "The change can affect API behavior or external callers.";
  }
  return "The change should be reviewed against the current user request.";
}

function userFacingReason(item: QualityCheckItem, changedFiles: string[], areas: string[]): string {
  const files = relatedFilesForQualityCheck(item, changedFiles);
  const fileText = files.length > 0 ? ` Related file(s): ${compactFileList(files, 4)}.` : "";
  if (item.label === "generated/runtime files") {
    return `DevGuard-generated files appear in the project diff and should not be committed as source changes.${fileText}`;
  }
  if (item.label === "package lock consistency") {
    return `Package metadata changed without a matching lockfile update, so install/publish behavior may be inconsistent.${fileText}`;
  }
  if (item.label === "package manifest changed") {
    return `Package metadata changed. Confirm scripts, dependencies, version, and publish impact before release.${fileText}`;
  }
  if (item.label === "build verification candidate") {
    return `The project has a build script, but the quality flow could not find a build verification command. Add or run the appropriate build check before finishing.${fileText}`;
  }
  if (item.label === "change breadth") {
    return `This session changed ${changedFiles.length} file(s), so review whether the work still belongs to one coherent task.${fileText}`;
  }
  if (item.label === "risky areas") {
    return `The change touches ${areas.join(", ") || "runtime-sensitive"} area(s). Confirm the runtime behavior still matches the intended workflow.${fileText}`;
  }
  if (item.label === "CLI router/help verification") {
    return `CLI routing or help output changed. Verify that documented commands, help text, and status output still match the implementation.${fileText}`;
  }
  if (item.label === "watch verification") {
    return `File-watching code changed. Verify it still reacts to a small real file change as intended.${fileText}`;
  }
  if (item.label === "state/history verification") {
    return `State, history, or prompt code changed. Confirm the code that reads and writes that state still behaves as intended.${fileText}`;
  }
  if (item.label === "docs update candidate") {
    return `Source files changed without documentation changes. If user-facing behavior changed, update the relevant README or docs page.${fileText}`;
  }
  if (item.label === "drift clarity") {
    return `The changed files should be checked against the current task. Confirm the diff is limited to that task.${fileText}`;
  }
  return `${item.detail}${fileText}`;
}

function reviewItemForQualityCheck(item: QualityCheckItem, changedFiles: string[], areas: string[], requiredVerification: string[]): QualityReviewItem {
  const files = relatedFilesForQualityCheck(item, changedFiles);
  if (item.label === "generated/runtime files") {
    return {
      title: "Generated file commit check",
      body: ["Confirm DevGuard runtime artifacts are not included as source changes."],
      files,
      checks: ["Run git status and keep .devguard runtime outputs out of the commit."]
    };
  }
  if (item.label === "package lock consistency" || item.label === "package manifest changed") {
    return {
      title: "Package and release impact",
      body: ["Confirm package scripts, dependencies, versions, and lockfile state match the intended release impact."],
      files,
      checks: requiredVerification.slice(0, 3)
    };
  }
  if (item.label === "CLI router/help verification") {
    return {
      title: "CLI command and help consistency",
      body: ["Confirm changed CLI routing or output still matches README/docs and the commands users will run."],
      files,
      checks: requiredVerification.slice(0, 3)
    };
  }
  if (item.label === "watch verification") {
    return {
      title: "File-watching behavior check",
      body: ["Confirm the changed file-watching code still reacts to a small real file change as intended."],
      files,
      checks: requiredVerification.slice(0, 3)
    };
  }
  if (item.label === "state/history verification") {
    return {
      title: "State and history code check",
      body: ["Confirm the code that reads and writes the changed state, history, or prompt data still behaves as intended."],
      files,
      checks: requiredVerification.slice(0, 3)
    };
  }
  if (item.label === "risky areas") {
    return {
      title: "Runtime-sensitive behavior",
      body: [`Confirm the ${areas.join(", ") || "changed"} area(s) still behave as intended in the actual workflow.`],
      files,
      checks: requiredVerification.slice(0, 4)
    };
  }
  if (item.label === "change breadth") {
    return {
      title: "Change breadth review",
      body: ["Confirm the changed files still belong to one coherent task and split unrelated work if needed."],
      files,
      checks: requiredVerification.slice(0, 3)
    };
  }
  if (item.label === "docs update candidate") {
    return {
      title: "Documentation update need",
      body: ["Check whether changed source behavior affects commands, configuration, or other user-facing text."],
      files,
      checks: ["If behavior changed, update the project's README or docs pages that describe it."]
    };
  }
  if (item.label === "drift clarity") {
    return {
      title: "Change scope check",
      body: ["Confirm the diff is limited to the current task."],
      files,
      checks: ["Review git diff by file.", "Keep only changes required for the current task."]
    };
  }
  return {
    title: item.label,
    body: [item.detail],
    files,
    checks: requiredVerification.slice(0, 3)
  };
}

function relatedQualityFiles(changedFiles: string[], issueItems: QualityCheckItem[], reviewItems: QualityReviewItem[] = []): string[] {
  const files = new Set<string>();
  for (const item of reviewItems) {
    for (const file of item.files) files.add(file);
  }
  for (const item of issueItems) {
    for (const file of relatedFilesForQualityCheck(item, changedFiles)) files.add(file);
  }
  if (files.size === 0) for (const file of changedFiles.slice(0, 8)) files.add(file);
  return [...files].slice(0, 10);
}

function relatedFilesForQualityCheck(item: QualityCheckItem, changedFiles: string[]): string[] {
  if (item.label === "generated/runtime files") return changedFiles.filter(isGeneratedRuntimePath);
  if (item.label === "package lock consistency" || item.label === "package manifest changed") {
    return changedFiles.filter((file) => /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)$/.test(file));
  }
  if (item.label === "CLI router/help verification") return changedFiles.filter((file) => /packages\/cli\/src\/index\.tsx?$|docs\/commands|README/i.test(file));
  if (item.label === "watch verification") return changedFiles.filter((file) => /watch\.[tj]sx?$|docs\/watch|README/i.test(file));
  if (item.label === "state/history verification") return changedFiles.filter((file) => /(runtime-state|history|state|prompt)\.[tj]sx?$|handoff|quality|README|docs\//i.test(file));
  if (item.label === "risky areas") return changedFiles.filter((file) => /config|configure|\.devguard|package\.json|tsconfig|api|auth|database/i.test(file)).slice(0, 8);
  if (item.label === "docs update candidate") return changedFiles.filter((file) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file)).slice(0, 8);
  if (item.label === "drift clarity") return changedFiles.slice(0, 8);
  return changedFiles.slice(0, 6);
}

function dedupeReviewItems(items: QualityReviewItem[]): QualityReviewItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.title;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const reportCopy = {
  "en-US": {
    title: "Completion Quality Report",
    qaSnapshot: "1. QA Summary",
    finalVerdict: "2. Final Verdict",
    qaSummary: "3. QA Result Summary",
    impact: "4. Impact",
    changed: "5. What Changed",
    qaResult: "6. QA Checklist",
    regressionRisk: "7. Regression Risk",
    qaConfidence: "8. QA Confidence",
    why: "9. Why This Verdict",
    nextQa: "10. Next QA",
    aiSummary: "AI Summary",
    riskChecklist: "Risk Checklist",
    beforeCommit: "Before Commit",
    nextRecommendedAction: "Next Recommended Action",
    noItems: "none"
  },
  "ko-KR": {
    title: "완료 품질 보고서",
    qaSnapshot: "1. QA Summary",
    finalVerdict: "2. 최종 판정",
    qaSummary: "3. QA 결과 요약",
    impact: "4. 변경 영향",
    changed: "5. 이번 변경 내용",
    qaResult: "6. QA Checklist",
    regressionRisk: "7. 잠재 회귀 위험",
    qaConfidence: "8. QA Confidence",
    why: "9. 왜 이 판정이 나왔는가",
    nextQa: "10. 다음 QA",
    aiSummary: "AI 요약",
    riskChecklist: "위험 점검표",
    beforeCommit: "커밋 전 확인",
    nextRecommendedAction: "다음으로 진행하면 좋은 작업",
    noItems: "없음"
  }
} as const;

const handoffCopy = {
  "en-US": {
    title: "Project Handoff",
    Goal: "1. Current Work Goal",
    Changed: "2. What Changed This Session",
    Quality: "3. Quality State And Reason",
    Outstanding: "4. Remaining Review Items",
    Next: "5. Next Task",
    Verification: "6. Verification Run",
    ResumePrompt: "7. Resume Prompt",
    Project: "Project",
    Decisions: "Decisions",
    Workflow: "Workflow",
    Missing: "Missing",
    HandoffQuality: "Handoff Quality",
    noExecutedVerification: "No external verification result is recorded in DevGuard artifacts. Do not mark commands as passed until they are run in the next session."
  },
  "ko-KR": {
    title: "프로젝트 인수인계",
    Goal: "1. 현재 작업 목표",
    Changed: "2. 이번 세션에서 변경된 내용",
    Quality: "3. 품질 상태와 판단 이유",
    Outstanding: "4. 남아 있는 검토 항목",
    Next: "5. 다음 작업",
    Verification: "6. 실행한 검증",
    ResumePrompt: "7. 재개 프롬프트",
    Project: "프로젝트 정보",
    Decisions: "중요한 결정",
    Workflow: "작업 방식",
    Missing: "확인이 필요한 입력",
    HandoffQuality: "인수인계 품질",
    noExecutedVerification: "DevGuard 산출물에는 외부 검증 명령의 실행 결과가 기록되어 있지 않습니다. 다음 세션에서 직접 실행하기 전에는 pass로 표시하지 마세요."
  }
} as const;

function renderQualityReport(report: QualityReport, locale: DevGuardLocale): string {
  // Fail-Closed Policy: a state integrity failure takes priority over the
  // verdict-based rendering entirely. Task/change/evidence facts that
  // cannot be safely linked must never be blended into a normal-looking
  // Quality Report just because a verdict was still computable from the
  // (possibly mismatched) checklist — a false PASS-looking report is more
  // dangerous than an honest "cannot verify" one.
  if (report.stateIntegrity === "TASK_CHANGE_MISMATCH") return renderStateMismatchQualityReport(report, locale);
  if (report.verdict === "PASS") return renderPassQualityReport(report, locale);
  if (report.verdict === "BLOCKED") return renderBlockedQualityReport(report, locale);
  return renderNeedsReviewQualityReport(report, locale);
}

function renderStateMismatchQualityReport(report: QualityReport, locale: DevGuardLocale): string {
  const goalText = report.staleGoal;
  const unbound = report.unboundEvidenceCount ?? 0;
  if (locale === "ko-KR") {
    return [
      "# 완료 품질 보고서",
      "",
      "## 1. 판정",
      "",
      "⚠ STATE_MISMATCH",
      "",
      "현재 task 상태와 검증 evidence를 안전하게 연결할 수 없습니다.",
      "",
      "## 2. 이유",
      "",
      `- 이전에 기록된 작업 목표${goalText ? ` ("${goalText}")` : ""}는 지금 실제로 변경된 코드 상태와 일치하지 않습니다.`,
      "- 이 상태에서는 Task, Changed Files, Validation Evidence를 하나의 정상 보고서로 합치지 않습니다.",
      ...(unbound > 0 ? [`- 참고: active task 없이 기록된 검증 evidence ${unbound}건이 있습니다. 이 evidence는 현재 task의 PASS/FAIL로 사용되지 않았습니다.`] : []),
      "",
      "## 3. 권장 조치",
      "",
      "1. 현재 작업에 대해 `prepare_task_context`를 호출하세요.",
      "2. 필요하면 새 검증(record_validation_result)을 다시 기록하세요.",
      "3. 그 다음 `dev-guard done`을 실행해 다시 생성하세요.",
      "",
      "이 보고서는 의도적으로 최소한의 정보만 담고 있습니다. 서로 다른 작업의 데이터를 하나의 그럴듯한 보고서로 합치지 않기 위해서입니다."
    ].join("\n") + "\n";
  }
  return [
    "# Completion Quality Report",
    "",
    "## 1. Verdict",
    "",
    "⚠ STATE_MISMATCH",
    "",
    "Current task state and validation evidence could not be safely linked.",
    "",
    "## 2. Reason",
    "",
    `- The previously recorded task goal${goalText ? ` ("${goalText}")` : ""} does not match the code state that actually changed just now.`,
    "- In this state, Task, Changed Files, and Validation Evidence are not merged into one normal report.",
    ...(unbound > 0 ? [`- Note: ${unbound} validation result(s) were recorded with no active task. That evidence was not used as PASS/FAIL for the current task.`] : []),
    "",
    "## 3. Recommended Action",
    "",
    "1. Call `prepare_task_context` for the current task.",
    "2. Record fresh validation evidence (`record_validation_result`) if needed.",
    "3. Run `dev-guard done` to regenerate this report.",
    "",
    "This report is intentionally minimal — DevGuard does not merge different tasks' data into one plausible-looking report."
  ].join("\n") + "\n";
}

function renderPassQualityReport(report: QualityReport, locale: DevGuardLocale): string {
  const copy = reportCopy[locale];
  const aiNote = formatAIQualityNote(report, locale);
  return [
    `# ${copy.title}`,
    "",
    `## ${copy.qaSnapshot}`,
    "",
    ...formatQASnapshot(report, locale),
    "",
    `## ${copy.finalVerdict}`,
    "",
    ...formatFinalVerdict(report, locale),
    "",
    `## ${copy.qaSummary}`,
    "",
    ...formatQASummary(report, locale),
    "",
    `## ${copy.impact}`,
    "",
    ...formatQualityImpact(report, locale),
    "",
    `## ${copy.changed}`,
    "",
    ...formatQualityChangedFiles(report, locale),
    "",
    `## ${copy.qaResult}`,
    "",
    ...formatQAResults(report, locale),
    "",
    `## ${copy.regressionRisk}`,
    "",
    ...formatRegressionRisk(report, locale),
    "",
    `## ${copy.qaConfidence}`,
    "",
    ...formatQAConfidence(report, locale),
    "",
    `## ${copy.why}`,
    "",
    ...formatQualityVerdictReasons(report, locale),
    "",
    `## ${copy.nextQa}`,
    "",
    ...formatNextQAActions(report, [], locale),
    ...(aiNote.length > 0 ? ["", `## ${copy.aiSummary}`, "", ...aiNote] : [])
  ].join("\n") + "\n";
}

function renderNeedsReviewQualityReport(report: QualityReport, locale: DevGuardLocale): string {
  const copy = reportCopy[locale];
  const blocked = report.checklist.filter((item) => item.status === "BLOCKED");
  const blockedReviewItems = report.reviewItems.filter((item) => blocked.some((blockedItem) => reviewItemMatchesQualityItem(item, blockedItem)));
  const warningReviewItems = report.reviewItems.filter((item) => !blockedReviewItems.includes(item));
  return [
    `# ${copy.title}`,
    "",
    `## ${copy.qaSnapshot}`,
    "",
    ...formatQASnapshot(report, locale),
    "",
    `## ${copy.finalVerdict}`,
    "",
    ...formatFinalVerdict(report, locale),
    "",
    `## ${copy.qaSummary}`,
    "",
    ...formatQASummary(report, locale),
    "",
    `## ${copy.impact}`,
    "",
    ...formatQualityImpact(report, locale),
    "",
    `## ${copy.changed}`,
    "",
    ...formatQualityChangedFiles(report, locale),
    "",
    `## ${copy.qaResult}`,
    "",
    ...formatQAResults(report, locale),
    "",
    `## ${copy.regressionRisk}`,
    "",
    ...formatRegressionRisk(report, locale),
    "",
    `## ${copy.qaConfidence}`,
    "",
    ...formatQAConfidence(report, locale),
    "",
    `## ${copy.why}`,
    "",
    ...formatQualityVerdictReasons(report, locale),
    "",
    `## ${copy.nextQa}`,
    "",
    ...formatNextQAActions(report, warningReviewItems, locale),
    ...formatAIQualitySection(report, locale),
  ].join("\n") + "\n";
}

function renderBlockedQualityReport(report: QualityReport, locale: DevGuardLocale): string {
  const copy = reportCopy[locale];
  const blocked = report.checklist.filter((item) => item.status === "BLOCKED");
  const blockedReviewItems = report.reviewItems.filter((item) => blocked.some((blockedItem) => reviewItemMatchesQualityItem(item, blockedItem)));
  const warningReviewItems = report.reviewItems.filter((item) => !blockedReviewItems.includes(item));
  return [
    `# ${copy.title}`,
    "",
    `## ${copy.qaSnapshot}`,
    "",
    ...formatQASnapshot(report, locale),
    "",
    `## ${copy.finalVerdict}`,
    "",
    ...formatFinalVerdict(report, locale),
    "",
    `## ${copy.qaSummary}`,
    "",
    ...formatQASummary(report, locale),
    "",
    `## ${copy.impact}`,
    "",
    ...formatQualityImpact(report, locale),
    "",
    `## ${copy.changed}`,
    "",
    ...formatQualityChangedFiles(report, locale),
    "",
    `## ${copy.qaResult}`,
    "",
    ...formatQAResults(report, locale),
    "",
    `## ${copy.regressionRisk}`,
    "",
    ...formatRegressionRisk(report, locale),
    "",
    `## ${copy.qaConfidence}`,
    "",
    ...formatQAConfidence(report, locale),
    "",
    `## ${copy.why}`,
    "",
    ...formatQualityVerdictReasons(report, locale),
    "",
    `## ${copy.nextQa}`,
    "",
    ...formatNextQAActions(report, [...blockedReviewItems, ...warningReviewItems], locale),
    ...formatAIQualitySection(report, locale),
  ].join("\n") + "\n";
}

function formatAIQualitySection(report: QualityReport, locale: DevGuardLocale): string[] {
  const note = formatAIQualityNote(report, locale);
  return note.length > 0 ? ["", `## ${reportCopy[locale].aiSummary}`, "", ...note] : [];
}

function formatQASnapshot(fullReport: QualityReport, locale: DevGuardLocale): string[] {
  // `Overall` is the reconciled verdict (change set + task outcome + this
  // task's checks, quality-reconcile.ts) — the same one the header states.
  // Rows show this task's own checks; earlier tasks' checks are counted, not listed.
  const report = { ...fullReport, qaResults: ownTaskQaResults(fullReport) };
  const overall = report.verdict === "PASS" ? "🟢 PASS" : report.verdict === "BLOCKED" ? "🔴 BLOCKED" : "🟡 NEEDS_REVIEW";
  const labels = locale === "ko-KR"
    ? { overall: "Overall", build: "Build", typecheck: "Typecheck", tests: "Targeted Tests", self: "Self Check", manual: "Manual QA", regression: "Regression Risk", item: "항목", status: "상태" }
    : { overall: "Overall", build: "Build", typecheck: "Typecheck", tests: "Targeted Tests", self: "Self Check", manual: "Manual QA", regression: "Regression Risk", item: "Item", status: "Status" };
  const rows: string[][] = [
    [labels.overall, overall],
    ...formatKindRows(report, "BUILD", labels.build, locale),
    ...formatKindRows(report, "TYPECHECK", labels.typecheck, locale),
    ...formatKindRows(report, "TEST", labels.tests, locale),
    [labels.self, qaLegacyStatus(report, "CUSTOM", "self-check", locale)],
    ...formatKindRows(report, "MANUAL_QA", labels.manual, locale, () => manualQAFallback(report, locale)),
    [labels.regression, resolveRegressionRiskLevel(report)]
  ];
  if (qaEntriesByKind(report.qaResults, "RUNTIME_SMOKE").length > 0) {
    rows.push(...formatKindRows(report, "RUNTIME_SMOKE", "Runtime Smoke", locale, undefined, true));
  }
  if (report.changeSetVerdict && report.changeSetVerdict !== report.verdict) {
    rows.splice(1, 0, [locale === "ko-KR" ? "변경 검토(휴리스틱)" : "Change-set review (heuristics)", report.changeSetVerdict === "PASS" ? "🟢 PASS" : report.changeSetVerdict === "BLOCKED" ? "🔴 BLOCKED" : "🟡 NEEDS_REVIEW"]);
  }
  const earlier = fullReport.taskId && fullReport.qaResults ? Object.keys(fullReport.qaResults).length - Object.keys(report.qaResults ?? {}).length : 0;
  if (earlier > 0) {
    rows.push([locale === "ko-KR" ? "이전 작업의 검증" : "Earlier tasks' checks", locale === "ko-KR" ? `${earlier}건 (이 작업의 검증이 아님 — 판정에 쓰지 않음)` : `${earlier} (not this task's verification — not used for the verdict)`]);
  }
  return [
    `| ${labels.item} | ${labels.status} |`,
    "| --- | --- |",
    ...rows.map(([label, status]) => `| ${label} | ${status} |`)
  ];
}

function notRecordedLabel(locale: DevGuardLocale): string {
  return locale === "ko-KR" ? "⚪ DevGuard에 결과가 기록되지 않음" : "⚪ Not recorded by DevGuard";
}

/**
 * Aggregation identity: two evidence entries represent the same validation
 * scope only if they share both `kind` and `name` (e.g. BUILD/"frontend-build"
 * vs BUILD/"backend-build" are independent scopes; `name` already carries
 * this responsibility — see RUNTIME_SMOKE's per-check names — so no separate
 * `scope` field is introduced). Within one identity, the latest entry by
 * `completedAt` wins (see `latestValidationEntry`); across identities,
 * nothing is merged.
 */
function groupEntriesByName(entries: QAExecutionResult[]): Map<string, QAExecutionResult[]> {
  const groups = new Map<string, QAExecutionResult[]>();
  for (const entry of entries) {
    const list = groups.get(entry.name) ?? [];
    list.push(entry);
    groups.set(entry.name, list);
  }
  return groups;
}

/**
 * Renders one row per distinct validation identity (kind+name) found for
 * `kind`. When there is exactly one identity (the common case — a single
 * default-named check), it renders as a single unqualified row for
 * backward-compatible output. When multiple distinctly-named scopes exist
 * (e.g. BUILD "frontend-build" and BUILD "backend-build"), each is rendered
 * as its own row, qualified by name, so they are never blended together.
 */
function formatKindRows(
  report: QualityReport,
  kind: ValidationEvidenceKind,
  label: string,
  locale: DevGuardLocale,
  onNotRecorded?: () => string,
  alwaysQualifyByName = false
): string[][] {
  const groups = groupEntriesByName(qaEntriesByKind(report.qaResults, kind));
  if (groups.size === 0) {
    return [[label, onNotRecorded ? onNotRecorded() : notRecordedLabel(locale)]];
  }
  if (groups.size === 1 && !alwaysQualifyByName) {
    const [[, entries]] = groups;
    return [[label, formatQAStatus(latestValidationEntry(entries)!, locale)]];
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, entries]) => [`${label}: ${name}`, formatQAStatus(latestValidationEntry(entries)!, locale)]);
}

function latestStatusesByName(qaResults: Record<string, QAExecutionResult> | undefined, kind: ValidationEvidenceKind): AggregatedValidationStatus[] {
  const groups = groupEntriesByName(qaEntriesByKind(qaResults, kind));
  return [...groups.values()].map((entries) => latestValidationEntry(entries)?.status ?? "NOT_RECORDED");
}

/**
 * Combines multiple independent validation identities of the same kind
 * (e.g. BUILD "frontend-build" and BUILD "backend-build") into one signal
 * for prose that talks about the kind as a whole (confidence, remaining-work
 * bullets): any recorded failure wins, then "all passed", else UNKNOWN, else
 * NOT_RECORDED. This is only a combinator for narrative text — it never
 * feeds back into the per-identity table rows, which always stay separate.
 */
function worstStatusAcrossNames(statuses: AggregatedValidationStatus[]): AggregatedValidationStatus {
  if (statuses.length === 0) return "NOT_RECORDED";
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.every((status) => status === "PASS")) return "PASS";
  return "UNKNOWN";
}

function qaLegacyStatus(report: QualityReport, kind: ValidationEvidenceKind, name: string, locale: DevGuardLocale): string {
  const result = findQAEntry(report.qaResults, kind, name);
  if (result) return formatQAStatus(result, locale);
  return notRecordedLabel(locale);
}

function manualQAFallback(report: QualityReport, locale: DevGuardLocale): string {
  if (report.verdict === "PASS") return locale === "ko-KR" ? "현재 규칙상 추가 요구 없음" : "Not required by current rules";
  return notRecordedLabel(locale);
}

function formatQAStatus(result: QAExecutionResult, locale: DevGuardLocale): string {
  const icon = result.status === "PASS" ? "✅" : result.status === "UNKNOWN" ? "🟡" : "❌";
  // Duration only when one was measured: agent-reported checks carry none, and "0s" read as a real timing.
  const seconds = Number.isFinite(result.durationMs) && result.durationMs > 0 ? `${Math.max(1, Math.round(result.durationMs / 1000))}s, ` : "";
  const time = new Date(result.completedAt).toLocaleString(locale === "ko-KR" ? "ko-KR" : "en-US", {
    dateStyle: "short",
    timeStyle: "short"
  });
  const detail = result.summary || result.reason;
  const suffix = detail ? `, ${detail}` : "";
  return `${icon} ${result.status} (${seconds}${time}${suffix})`;
}

function formatFinalVerdict(report: QualityReport, locale: DevGuardLocale): string[] {
  const icon = report.verdict === "PASS" ? "🟢" : report.verdict === "BLOCKED" ? "🔴" : "🟡";
  const summary = verdictOneLine(report, locale);
  return [`${icon} ${report.verdict}`, "", summary];
}

function verdictOneLine(report: QualityReport, locale: DevGuardLocale): string {
  if (locale === "ko-KR") {
    if (report.verdict === "PASS") return "현재 품질 규칙에서 차단 항목이 발견되지 않았고, 추가 QA 요구가 없습니다.";
    if (report.verdict === "BLOCKED") return "완료를 막는 항목이 있어 먼저 수정해야 합니다.";
    return "자동 품질 규칙은 실행됐지만 생성물 또는 실제 동작 확인이 남아 있습니다.";
  }
  if (report.verdict === "PASS") return "No blocking item was found by the current quality rules.";
  if (report.verdict === "BLOCKED") return "A blocking item must be fixed before this can be considered complete.";
  return "Local checks ran, but generated output or runtime behavior still needs direct QA.";
}

function formatQASummary(report: QualityReport, locale: DevGuardLocale): string[] {
  const source = report.documentationSummary?.overview?.length ? report.documentationSummary.overview : report.summary;
  const lines = source.map(sanitizeQualitySentence).filter(isUsefulQualityLine).slice(0, 5);
  if (lines.length === 0) {
    return locale === "ko-KR"
      ? ["이번 변경의 의미를 자동으로 충분히 요약하지 못했습니다.", "아래 변경 파일과 QA 결과를 기준으로 실제 동작을 확인해야 합니다."]
      : ["DevGuard could not produce a detailed change summary automatically.", "Use the changed files and QA result sections below to verify behavior."];
  }
  return lines.map((line) => localizeSentence(line, locale));
}

function formatQualityImpact(report: QualityReport, locale: DevGuardLocale): string[] {
  if (report.documentationSummary) {
    const lines = locale === "ko-KR" ? ["영향 있음"] : ["Affected"];
    for (const item of report.documentationSummary.impact.affected) lines.push(`- ${localizeSentence(item, locale)}`);
    if (report.documentationSummary.impact.unaffected.length > 0) {
      lines.push("");
      lines.push(locale === "ko-KR" ? "영향 없음 또는 변경 없음" : "No direct change detected");
      for (const item of report.documentationSummary.impact.unaffected.slice(0, 8)) lines.push(`- ${localizeSentence(item, locale)}`);
    }
    return lines;
  }
  const files = new Set(report.relatedFiles);
  const affected = new Set<string>();
  const notAffected = new Set<string>(["Watch", "Hooks", "Release"]);
  if ([...files].some((file) => /runtime-state\.ts$/.test(file))) {
    affected.add("Quality Report");
    affected.add("Generated reports");
    notAffected.add("Dashboard");
    notAffected.add("Hooks");
    notAffected.add("Watch");
  }
  if ([...files].some((file) => /dashboard/i.test(file))) affected.add("Dashboard");
  if ([...files].some((file) => /packages\/cli\/src\/self\.ts$/.test(file))) affected.add("Self Check");
  if ([...files].some((file) => /locale|dashboard-i18n/i.test(file))) affected.add("Locale");
  if ([...files].some((file) => /handoff|prompt/i.test(file))) affected.add("Handoff");
  if ([...files].some((file) => /index\.tsx?$|configure|config/i.test(file))) affected.add("CLI");
  if (affected.size === 0) affected.add(locale === "ko-KR" ? "확인 필요" : "Needs confirmation");
  for (const item of affected) notAffected.delete(item);
  const lines = locale === "ko-KR" ? ["영향 있음"] : ["Affected"];
  for (const item of affected) lines.push(`- ${item}`);
  lines.push("");
  lines.push(locale === "ko-KR" ? "영향 없음 또는 변경 없음" : "No direct change detected");
  for (const item of [...notAffected].slice(0, 6)) lines.push(`- ${item}`);
  return lines;
}

/**
 * "What Changed" must reflect only the current round's actual changed
 * files — never AI historical context. `documentationSummary` is the
 * authoritative current-round change record built directly from this
 * round's diff (see `buildDocumentationSummary` in processDoneEvent); AI
 * enhancement never touches it. When it reports zero files, that IS the
 * authoritative fact for this round, so we render "no changed files"
 * directly instead of falling through to `reviewItems`/`relatedFiles` —
 * `reviewItems` can be replaced by `mergeAIReviewItems` with AI-generated
 * items whose `files` may reference a previous round's context (the
 * confirmed stale-file bug). The `relatedFiles`/`reviewItems` fallback below
 * is kept only for the defensive case where `documentationSummary` itself
 * is entirely absent (a caller outside the standard done pipeline).
 */
export function formatQualityChangedFiles(report: QualityReport, locale: DevGuardLocale): string[] {
  if (report.documentationSummary) {
    if (report.documentationSummary.fileChanges.length === 0) {
      return [locale === "ko-KR" ? "- 변경 파일 없음" : "- No changed files recorded."];
    }
    const lines: string[] = [];
    for (const file of report.documentationSummary.fileChanges.slice(0, 10)) {
      lines.push(`- \`${file.file}\``);
      lines.push(`  - ${locale === "ko-KR" ? "역할" : "Role"}: ${localizeSentence(file.purpose, locale)}`);
      lines.push(`  - ${locale === "ko-KR" ? "주요 변경" : "Main changes"}:`);
      for (const change of file.changes.slice(0, 4)) lines.push(`    - ${localizeSentence(change, locale)}`);
      if (file.userImpact.length > 0) {
        lines.push(`  - ${locale === "ko-KR" ? "사용자/AI 영향" : "User/AI impact"}:`);
        for (const impact of file.userImpact.slice(0, 3)) lines.push(`    - ${localizeSentence(impact, locale)}`);
      }
      if (file.qa.length > 0) {
        lines.push(`  - ${locale === "ko-KR" ? "QA 포인트" : "QA points"}:`);
        for (const qa of file.qa.slice(0, 3)) lines.push(`    - ${localizeSentence(qa, locale)}`);
      }
    }
    return lines;
  }
  const files = report.relatedFiles.length > 0 ? report.relatedFiles : report.reviewItems.flatMap((item) => item.files);
  const unique = [...new Set(files)].slice(0, 10);
  if (unique.length === 0) {
    return [locale === "ko-KR" ? "- 변경 파일 없음" : "- No changed files recorded."];
  }
  const lines: string[] = [];
  for (const file of unique) {
    lines.push(`- \`${file}\``);
    lines.push(`  - ${locale === "ko-KR" ? "무엇을 변경했는가" : "What changed"}: ${qualityFileChangeDescription(file, locale)}`);
    lines.push(`  - ${locale === "ko-KR" ? "왜 변경했는가" : "Why it changed"}: ${qualityFileReason(file, report, locale)}`);
  }
  return lines;
}

function qualityFileChangeDescription(file: string, locale: DevGuardLocale): string {
  if (/runtime-state\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "Quality Report의 판정, QA 요약, 변경 파일 설명, 다음 QA 문구를 생성하는 흐름을 조정합니다."
      : "Adjusts the flow that generates Quality Report verdicts, QA summaries, file explanations, and next-QA guidance.";
  }
  if (/packages\/cli\/src\/self\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "self-check가 실행한 build, local check, heuristic review, doctor 결과를 runtime state에 기록합니다."
      : "Records build, local check, heuristic review, and doctor results from self-check into runtime state.";
  }
  if (/dashboard\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "Dashboard 표시나 사용자 상호작용 동작을 조정합니다."
      : "Adjusts Dashboard display or user interaction behavior.";
  }
  if (/dashboard-i18n\.ts$/.test(file)) {
    return locale === "ko-KR" ? "Dashboard의 사용자-facing 문구와 번역을 조정합니다." : "Adjusts Dashboard user-facing copy and translations.";
  }
  if (/README|docs\//i.test(file)) return locale === "ko-KR" ? "사용자 문서와 명령 안내를 조정합니다." : "Adjusts user documentation and command guidance.";
  if (/package\.json|pnpm-lock\.yaml/i.test(file)) return locale === "ko-KR" ? "패키지 설정이나 의존성 상태를 조정합니다." : "Adjusts package metadata or dependency state.";
  return locale === "ko-KR" ? "변경 내용 확인 필요" : "Change detail needs confirmation";
}

function qualityFileReason(file: string, report: QualityReport, locale: DevGuardLocale): string {
  if (/runtime-state\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "생성되는 Quality Report가 단순 체크리스트가 아니라 이번 변경의 QA 결과를 설명하도록 하기 위해 변경되었습니다."
      : "Changed so generated Quality Reports explain the QA result for this session instead of acting like a generic checklist.";
  }
  if (/packages\/cli\/src\/self\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "Quality Report가 실제 자동 검증 결과를 사용할 수 있도록 self-check 실행 결과를 저장하기 위해 변경되었습니다."
      : "Changed so Quality Report can use actual automatic verification results recorded by self-check.";
  }
  const item = report.reviewItems.find((reviewItem) => reviewItem.files.includes(file));
  if (item?.body[0]) return localizeSentence(sanitizeQualitySentence(item.body[0]), locale);
  if (report.verdict === "NEEDS_REVIEW") return locale === "ko-KR" ? "이 파일이 현재 검토 대상에 포함되어 있어 실제 영향 확인이 필요합니다." : "This file is part of the current review surface and needs impact verification.";
  return locale === "ko-KR" ? "현재 변경 범위에 포함된 파일입니다." : "This file is part of the current change scope.";
}

function formatQAResults(report: QualityReport, locale: DevGuardLocale): string[] {
  const passed = report.checklist.filter((item) => item.status === "PASS" && item.affectsVerdict !== false);
  const blocked = report.checklist.filter((item) => item.status === "BLOCKED");
  const warnings = report.checklist.filter((item) => item.status === "WARN");
  const lines: string[] = [];
  lines.push(locale === "ko-KR" ? "✅ 확인 완료" : "✅ Completed");
  for (const result of orderedQAResults(report)) {
    if (result.status === "PASS") lines.push(`- ${qaResultLine(result, locale)}`);
  }
  if (passed.length > 0) {
    for (const item of passed.slice(0, 5)) lines.push(`- ${qualityCheckOutcome(item, locale)}`);
  } else if (!orderedQAResults(report).some((result) => result.status === "PASS")) {
    lines.push(locale === "ko-KR" ? "- 완료로 기록된 품질 항목이 없습니다." : "- No quality item is recorded as completed.");
  }
  lines.push("");
  lines.push(locale === "ko-KR" ? "⚠ 추가 확인 필요" : "⚠ Needs Additional QA");
  const pending = [...blocked, ...warnings];
  for (const result of orderedQAResults(report)) {
    if (result.status === "FAIL") lines.push(`- ${qaResultLine(result, locale)}`);
  }
  if (pending.length > 0) {
    for (const item of pending.slice(0, 6)) lines.push(`- ${qualityCheckOutcome(item, locale)}`);
  } else {
    lines.push(locale === "ko-KR" ? "- 추가 확인이 필요한 품질 항목은 없습니다." : "- No additional quality item needs review.");
  }
  lines.push(...unrecordedVerificationLines(report, locale));
  return lines;
}

const SELF_CHECK_PIPELINE_NAMES: Array<{ name: string; kind: ValidationEvidenceKind }> = [
  { name: "build", kind: "BUILD" },
  { name: "self-check", kind: "CUSTOM" },
  { name: "check-local", kind: "CUSTOM" },
  { name: "review-heuristic", kind: "CUSTOM" },
  { name: "doctor", kind: "CUSTOM" }
];

function orderedQAResults(report: QualityReport): QAExecutionResult[] {
  return SELF_CHECK_PIPELINE_NAMES
    .map(({ name, kind }) => findQAEntry(report.qaResults, kind, name))
    .filter((result): result is QAExecutionResult => Boolean(result));
}

function qaResultLine(result: QAExecutionResult, locale: DevGuardLocale): string {
  const label = qaResultLabel(result.name, locale);
  const seconds = Math.max(0, Math.round(result.durationMs / 1000));
  const detail = result.status === "PASS"
    ? (locale === "ko-KR" ? `${seconds}s 동안 실행되어 통과했습니다.` : `passed in ${seconds}s.`)
    : (locale === "ko-KR" ? `${seconds}s 후 실패했습니다${result.reason ? `: ${result.reason}` : "."}` : `failed after ${seconds}s${result.reason ? `: ${result.reason}` : "."}`);
  return `${label}: ${result.status} - ${detail}`;
}

function qaResultLabel(name: string, locale: DevGuardLocale): string {
  const labels: Record<string, { ko: string; en: string }> = {
    build: { ko: "Build", en: "Build" },
    "self-check": { ko: "Self Check", en: "Self Check" },
    "check-local": { ko: "Local Check", en: "Local Check" },
    "review-heuristic": { ko: "Heuristic Review", en: "Heuristic Review" },
    doctor: { ko: "Doctor", en: "Doctor" }
  };
  const label = labels[name];
  return label ? (locale === "ko-KR" ? label.ko : label.en) : name;
}

function qualityCheckOutcome(item: QualityCheckItem, locale: DevGuardLocale): string {
  const label = qualityLabel(item.label, locale);
  const detail = qualityDetail(item, locale);
  if (locale === "ko-KR") {
    if (item.status === "PASS") return `${label}: ${detail}`;
    if (item.status === "BLOCKED") return `${label}: 완료를 막는 항목입니다. ${detail}`;
    return `${label}: 추가 확인이 필요합니다. ${detail}`;
  }
  if (item.status === "PASS") return `${label}: ${detail}`;
  if (item.status === "BLOCKED") return `${label}: blocking item. ${detail}`;
  return `${label}: needs additional QA. ${detail}`;
}

function unrecordedVerificationLines(report: QualityReport, locale: DevGuardLocale): string[] {
  const commands = report.requiredVerification;
  if (commands.length === 0) return [];
  return commands.filter((command) => !hasRecordedCommand(report, command)).slice(0, 5).map((command) =>
    locale === "ko-KR"
      ? `- 실행 결과 미기록: \`${command}\`는 Quality Report 생성 시점에 통과 여부가 기록되어 있지 않습니다.`
      : `- Not recorded: \`${command}\` has no pass/fail result recorded at Quality Report generation time.`
  );
}

function hasRecordedCommand(report: QualityReport, command: string): boolean {
  if (/\bbuild\b/i.test(command) && findQAEntry(report.qaResults, "BUILD", "build")) return true;
  if (/self-check/i.test(command) && findQAEntry(report.qaResults, "CUSTOM", "self-check")) return true;
  if (/check --local/i.test(command) && findQAEntry(report.qaResults, "CUSTOM", "check-local")) return true;
  if (/review --heuristic/i.test(command) && findQAEntry(report.qaResults, "CUSTOM", "review-heuristic")) return true;
  if (/doctor/i.test(command) && findQAEntry(report.qaResults, "CUSTOM", "doctor")) return true;
  return false;
}

function formatRegressionRisk(report: QualityReport, locale: DevGuardLocale): string[] {
  if (report.documentationSummary) {
    return [
      `Regression Risk: ${report.documentationSummary.impact.risk}`,
      "",
      localizeSentence(report.documentationSummary.impact.riskReason, locale),
      ...(report.documentationSummary.impact.affected.length > 0
        ? ["", locale === "ko-KR" ? "잠재 영향" : "Potential impact", ...report.documentationSummary.impact.affected.slice(0, 5).map((item) => `- ${localizeSentence(item, locale)}`)]
        : [])
    ];
  }
  const risks = report.checklist.filter((item) => item.status !== "PASS" && item.affectsVerdict !== false);
  if (risks.length === 0) {
    return locale === "ko-KR"
      ? ["Regression Risk: None", "", "현재 품질 규칙에서 회귀 위험을 높이는 항목은 발견되지 않았습니다."]
      : ["Regression Risk: None", "", "No current quality rule increased regression risk."];
  }
  const level = regressionRiskLevel(report);
  const lines = [locale === "ko-KR" ? `Regression Risk: ${level}` : `Regression Risk: ${level}`, ""];
  lines.push(locale === "ko-KR" ? "잠재 영향" : "Potential impact");
  for (const item of risks.slice(0, 4)) {
    const reason = userFacingReason(item, report.relatedFiles, []);
    lines.push(`- ${localizeSentence(sanitizeQualitySentence(reason), locale)}`);
  }
  return lines;
}

/**
 * Single source of truth for "Regression Risk" — every place that shows
 * this concept (the QA Summary table, the detailed Regression Risk section,
 * Handoff) must read from here so they can never disagree, as they
 * previously could: the table used a checklist-derived heuristic while the
 * detailed section used documentationSummary's diff-classification-derived
 * risk, independently, with no shared value. `documentationSummary.impact.risk`
 * is preferred because it is the richer, diff-specific classification (with
 * a stated reason and affected areas); the checklist-only heuristic is kept
 * strictly as a fallback for callers that never had a documentationSummary.
 */
function resolveRegressionRiskLevel(report: QualityReport): "None" | "Low" | "Medium" | "High" {
  if (report.documentationSummary) return report.documentationSummary.impact.risk;
  return regressionRiskLevel(report);
}

function regressionRiskLevel(report: QualityReport): "None" | "Low" | "Medium" | "High" {
  if (report.verdict === "BLOCKED") return "High";
  const warnings = report.checklist.filter((item) => item.status === "WARN" && item.affectsVerdict !== false);
  if (warnings.some((item) => /risky areas|package|CLI|watch/i.test(item.label))) return "Medium";
  if (warnings.length > 0) return "Low";
  return "None";
}

/**
 * Builds the QA Confidence line strictly from the structured, per-kind QA
 * state — never a blanket "Build/Typecheck/Test" claim. Two bugs this
 * fixes: (1) a kind that was never recorded (e.g. Build) could still be
 * named as "recorded as PASS" because it was filtered out of the pass/fail
 * check before the label was built from a fixed string; (2) Runtime Smoke/
 * Manual QA were reported as "still remains" based on the overall verdict
 * (which WARN-level checklist items unrelated to QA — e.g. change breadth,
 * risky areas — can also drive to NEEDS_REVIEW), not on whether they were
 * actually outstanding.
 */
function formatQAConfidence(report: QualityReport, locale: DevGuardLocale): string[] {
  const coreKinds: Array<{ label: string; status: AggregatedValidationStatus }> = [
    { label: "Build", status: worstStatusAcrossNames(latestStatusesByName(report.qaResults, "BUILD")) },
    { label: "Typecheck", status: worstStatusAcrossNames(latestStatusesByName(report.qaResults, "TYPECHECK")) },
    { label: "Tests", status: worstStatusAcrossNames(latestStatusesByName(report.qaResults, "TEST")) },
    { label: "Self Check", status: findQAEntry(report.qaResults, "CUSTOM", "self-check")?.status ?? "NOT_RECORDED" }
  ];
  const recordedCore = coreKinds.filter((kind) => kind.status !== "NOT_RECORDED");
  const passedCore = recordedCore.filter((kind) => kind.status === "PASS");
  const failedCore = recordedCore.filter((kind) => kind.status === "FAIL");
  const corePassed = recordedCore.length > 0 && recordedCore.every((kind) => kind.status === "PASS");
  const anyRecorded = hasAnyRecordedValidationEvidence(report.qaResults);

  const runtimeSmokeStatus = worstStatusAcrossNames(latestStatusesByName(report.qaResults, "RUNTIME_SMOKE"));
  const manualQaRequired = report.documentationSummary?.changeTypes.includes("UI") ?? false;
  const manualQaStatus = worstStatusAcrossNames(latestStatusesByName(report.qaResults, "MANUAL_QA"));
  const runtimeSmokeFailed = runtimeSmokeStatus === "FAIL";
  const manualQaFailed = manualQaRequired && manualQaStatus === "FAIL";
  const outstanding: string[] = [];
  if (runtimeSmokeStatus !== "PASS" && !runtimeSmokeFailed) outstanding.push("Runtime Smoke");
  if (manualQaRequired && manualQaStatus !== "PASS" && !manualQaFailed) outstanding.push("Manual QA");

  const labelList = (kinds: Array<{ label: string }>) => kinds.map((kind) => kind.label).join("/");
  const failedLabels = [...failedCore.map((kind) => kind.label), ...(runtimeSmokeFailed ? ["Runtime Smoke"] : []), ...(manualQaFailed ? ["Manual QA"] : [])];

  if (failedLabels.length > 0) {
    return locale === "ko-KR"
      ? ["Low", "", `${failedLabels.join("/")}에 기록된 실패 evidence가 있어 QA 신뢰도가 낮습니다.`]
      : ["Low", "", `A recorded failure exists for ${failedLabels.join("/")}, so QA confidence is low.`];
  }
  if (corePassed && outstanding.length === 0) {
    return locale === "ko-KR"
      ? ["High", "", `${labelList(passedCore)}가 통과로 기록되었고 현재 남은 필수 QA가 없습니다.`]
      : ["High", "", `${labelList(passedCore)} are recorded as PASS, and no required QA remains outstanding.`];
  }
  if (corePassed) {
    return locale === "ko-KR"
      ? ["Medium", "", `${labelList(passedCore)}는 통과로 기록되었지만 ${outstanding.join(", ")} 확인이 남아 있습니다.`]
      : ["Medium", "", `${labelList(passedCore)} ${passedCore.length === 1 ? "is" : "are"} recorded as PASS, but ${outstanding.join(" and ")} evidence still remains.`];
  }
  if (!anyRecorded) {
    return locale === "ko-KR"
      ? ["Unknown", "", "DevGuard에 기록된 검증 evidence가 없어 QA 신뢰도를 판단할 수 없습니다. 실행하지 않았다는 뜻이 아니라 결과가 기록되지 않았다는 뜻입니다."]
      : ["Unknown", "", "No validation evidence is recorded in DevGuard, so QA confidence cannot be judged. This does not mean the work was not run — only that no result was recorded."];
  }
  return locale === "ko-KR"
    ? ["Unknown", "", "일부 검증 evidence만 기록되어 있어 Build/Typecheck/Test 전체 결과를 판단할 수 없습니다."]
    : ["Unknown", "", "Only partial validation evidence is recorded, so the full Build/Typecheck/Test result cannot be judged."];
}

function formatQualityVerdictReasons(report: QualityReport, locale: DevGuardLocale): string[] {
  const reasons = report.why.map(sanitizeQualitySentence).filter(isUsefulQualityLine).slice(0, 5);
  if (reasons.length > 0) return reasons.map((reason) => `- ${localizeSentence(reason, locale)}`);
  if (report.verdict === "PASS") {
    return [locale === "ko-KR" ? "- 차단 항목이 없고 현재 품질 규칙에서 추가 QA가 요구되지 않습니다." : "- No blocking item was found and the current quality rules do not require more QA."];
  }
  if (report.verdict === "BLOCKED") {
    return [locale === "ko-KR" ? "- 완료를 막는 항목이 있어 먼저 수정해야 합니다." : "- A blocking item exists and must be fixed first."];
  }
  return [locale === "ko-KR" ? "- 자동 점검만으로 충분하지 않아 실제 생성물 또는 동작 확인이 필요합니다." : "- Automated checks are not enough; generated output or runtime behavior needs direct QA."];
}

function formatNextQAActions(report: QualityReport, items: QualityReviewItem[], locale: DevGuardLocale): string[] {
  if (report.documentationSummary?.qaChecks.length) {
    return report.documentationSummary.qaChecks.slice(0, 8).map((check, index) => `${index + 1}. ${localizeSentence(check, locale)}`);
  }
  const primaryItems = items.length > 0 ? items : report.reviewItems;
  const actions: string[] = [];
  const first = primaryItems[0];
  if (first) {
    actions.push(`1. ${localizeReviewTitle(first.title, locale)}: ${localizeSentence(sanitizeQualitySentence(first.body[0] ?? report.nextRecommendedAction), locale)}`);
    const files = first.files.length > 0 ? first.files : report.relatedFiles;
    if (files.length > 0) {
      actions.push(`2. ${locale === "ko-KR" ? `${compactFileList(files, 3)}에서 위 QA 기준이 실제 변경과 맞는지 확인합니다.` : `Check ${compactFileList(files, 3)} against the QA criterion above.`}`);
    }
  } else {
    actions.push(`1. ${localizeSentence(sanitizeQualitySentence(report.nextRecommendedAction), locale)}`);
  }
  const commands = report.requiredVerification.slice(0, 4);
  const start = actions.length + 1;
  commands.forEach((command, index) => {
    actions.push(`${start + index}. ${locale === "ko-KR" ? `${formatCommandObject(command)} 실행 결과를 이 보고서의 QA 상태와 비교합니다.` : `Run \`${command}\` and compare the result with this QA status.`}`);
  });
  if (report.verdict !== "PASS" && !taskConstraintFlags(report.documentationSummary?.constraints).noDevGuardCli) {
    actions.push(`${actions.length + 1}. ${locale === "ko-KR" ? "필요한 QA가 끝나면 `dev-guard done`으로 보고서를 다시 생성해 판정이 바뀌는지 확인합니다." : "After QA is complete, run `dev-guard done` again and confirm whether the verdict changes."}`);
  }
  return actions.slice(0, 7);
}

function sanitizeQualitySentence(value: string): string {
  return humanizeInternalSentence(value)
    .replace(/INTENT:\s*[^;\n]+;?\s*/gi, "")
    .replace(/SCOPE:\s*[^;\n]+;?\s*/gi, "")
    .replace(/confidence=\w+;?\s*/gi, "")
    .replace(/FLAGS:\s*[^;\n]+;?\s*/gi, "")
    .replace(/DRIFT:\s*\w+;?\s*/gi, "")
    .replace(/scope drift|docs update candidate|runtime candidate|review candidate|heuristic candidate/gi, "")
    .replace(/related file\(s\):/gi, "관련 파일:")
    .replace(/files:/gi, "관련 파일:")
    .replace(/\s{2,}/g, " ")
    .replace(/^[;,\s-]+|[;,\s-]+$/g, "");
}

function formatCommandObject(command: string): string {
  return `\`${command}\``;
}

function isUsefulQualityLine(value: string): boolean {
  const clean = value.trim();
  return clean.length > 0 && !/^(none|없음|확인 필요)$/i.test(clean) && !/^(INTENT|SCOPE|DRIFT):/i.test(clean);
}

function formatAIQualityNote(report: QualityReport, locale: DevGuardLocale): string[] {
  if (!report.aiSummary) return [];
  if (report.aiSummary.status === "generated") {
    return [
      locale === "ko-KR"
        ? "- OpenAI 기반 검토 요약을 반영했습니다."
        : "- OpenAI-assisted review summary was applied."
    ];
  }
  // The deterministic report is the default product, not a degraded one:
  // say nothing about AI unless the user opted in and it did not run.
  if (report.aiSummary.reason === "not_enabled") return [];
  if (report.aiSummary.reason === "missing_key") {
    return [
      locale === "ko-KR"
        ? "- AI 요약이 켜져 있지만 OpenAI API Key가 없어 기본 품질 규칙으로 보고서를 생성했습니다."
        : "- AI summary is enabled but no OpenAI API key is configured, so this report was created with local quality rules."
    ];
  }
  return [
    locale === "ko-KR"
      ? "- AI 기반 요약을 사용할 수 없어 기본 품질 규칙으로 보고서를 생성했습니다."
      : "- AI summary was unavailable, so this report was created with local quality rules."
  ];
}

function reviewItemMatchesQualityItem(reviewItem: QualityReviewItem, item: QualityCheckItem): boolean {
  const title = reviewItem.title.toLowerCase();
  if (item.label === "generated/runtime files") return title.includes("generated") || title.includes("생성");
  if (item.label === "package lock consistency" || item.label === "package manifest changed") return title.includes("package") || title.includes("패키지");
  if (item.label === "CLI router/help verification") return title.includes("cli");
  if (item.label === "watch verification") return title.includes("watch");
  if (item.label === "state/history verification") return title.includes("state") || title.includes("상태");
  if (item.label === "risky areas") return title.includes("runtime") || title.includes("런타임");
  if (item.label === "docs update candidate") return title.includes("documentation") || title.includes("문서");
  if (item.label === "drift clarity") return title.includes("scope") || title.includes("범위");
  return false;
}

function localizeReviewTitle(value: string, locale: DevGuardLocale): string {
  if (locale === "en-US") return value;
  const titles: Record<string, string> = {
    "Generated file commit check": "생성 파일 커밋 여부 확인",
    "Package and release impact": "패키지와 배포 영향 확인",
    "CLI command and help consistency": "CLI 명령과 도움말 일치 여부",
    "File-watching behavior check": "파일 감시 동작 확인",
    "State and history code check": "상태와 히스토리 코드 확인",
    "Runtime-sensitive behavior": "런타임 영향 확인",
    "Change breadth review": "변경 범위 확인",
    "Documentation update need": "문서 업데이트 필요 여부",
    "Change scope check": "변경 범위 확인",
    "Final behavior check": "최종 동작 확인"
  };
  return titles[value] ?? value;
}

function formatLocalizedBullets(items: string[], locale: DevGuardLocale): string[] {
  const filtered = items.filter((item) => item && item !== "none" && item !== "확인 필요");
  if (filtered.length === 0) return [`- ${reportCopy[locale].noItems}`];
  return filtered.map((item) => `- ${localizeSentence(item, locale)}`);
}

function qualityLabel(label: string, locale: DevGuardLocale): string {
  const labels: Record<string, { en: string; ko: string }> = {
    "generated/runtime files": { en: "Generated files", ko: "생성 파일 포함 여부" },
    "package lock consistency": { en: "Package lock consistency", ko: "패키지 잠금 파일 일치 여부" },
    "package manifest changed": { en: "Package metadata", ko: "패키지 설정 변경" },
    "build verification candidate": { en: "Build verification", ko: "빌드 검증 명령" },
    "change breadth": { en: "Change breadth", ko: "변경 범위" },
    "risky areas": { en: "Runtime-sensitive areas", ko: "주의가 필요한 영역" },
    "CLI router/help verification": { en: "CLI command and help consistency", ko: "CLI 라우터와 도움말 검증" },
    "watch verification": { en: "Watch behavior", ko: "watch 동작 검증" },
    "state/history verification": { en: "State and history code", ko: "상태와 히스토리 코드 검증" },
    "docs update candidate": { en: "Documentation update need", ko: "문서 업데이트 후보" },
    "drift clarity": { en: "Change scope clarity", ko: "작업 범위 명확성" }
  };
  const entry = labels[label];
  if (!entry) return label;
  return locale === "ko-KR" ? entry.ko : entry.en;
}

function qualityDetail(item: QualityCheckItem, locale: DevGuardLocale): string {
  const detail = item.detail;
  if (item.label === "drift clarity" && /drift candidate present/i.test(detail)) {
    return locale === "ko-KR"
      ? "변경 범위 이탈 가능성이 있습니다. 관련 파일이 모두 같은 작업 목표에 속하는지 확인하세요."
      : "A scope mismatch is possible. Confirm the changed files all belong to the same user request.";
  }
  if (item.label === "CLI router/help verification" && item.status !== "PASS" && /changed/i.test(detail)) {
    return locale === "ko-KR"
      ? "CLI 라우팅 또는 도움말 출력이 바뀌었습니다. README/docs와 실제 help/status 출력이 일치하는지 확인하세요."
      : "CLI routing or help output changed. Confirm README/docs match the actual help and status output.";
  }
  if (item.label === "docs update candidate" && /source changed without docs/i.test(detail)) {
    return locale === "ko-KR"
      ? "소스 변경이 사용자 동작에 영향을 준다면 관련 문서 업데이트가 필요합니다."
      : "If the source change affects user-facing behavior, update the relevant docs.";
  }
  if (item.label === "state/history verification" && item.status !== "PASS" && /changed/i.test(detail)) {
    return locale === "ko-KR"
      ? "상태, 히스토리 또는 프롬프트 코드가 바뀌었습니다. 그 데이터를 읽고 쓰는 코드가 의도대로 동작하는지 확인하세요."
      : "State, history, or prompt code changed. Confirm the code that reads and writes that data still behaves as intended.";
  }
  return locale === "ko-KR" ? localizeSentence(detail, locale) : humanizeInternalSentence(detail);
}

function humanizeInternalSentence(value: string): string {
  return value
    .replace(/risky area\(s\): /g, "runtime-sensitive area(s): ")
    .replace(/drift candidate present; next task=.*/gi, "scope mismatch needs review")
    .replace(/source changed without docs changes; recorded as doc update candidate only/gi, "source changed; confirm whether docs need an update");
}

function localizeSentence(value: string, locale: DevGuardLocale): string {
  if (locale === "en-US") return value;
  const exact: Record<string, string> = {
    "Confirm the diff is limited to the current task.": "diff가 현재 작업 범위에만 한정되는지 확인하세요.",
    "Check whether changed source behavior affects commands, configuration, or other user-facing text.": "변경된 소스 동작이 명령어, 설정, 기타 사용자 문구에 영향을 주는지 확인하세요.",
    "If behavior changed, update the project's README or docs pages that describe it.": "동작이 바뀌었다면 이를 설명하는 프로젝트 README나 문서 페이지를 갱신하세요.",
    "Confirm the changed file-watching code still reacts to a small real file change as intended.": "변경된 파일 감시 코드가 실제 작은 파일 변경에 의도대로 반응하는지 확인하세요.",
    "Confirm the code that reads and writes the changed state, history, or prompt data still behaves as intended.": "변경된 상태, 히스토리, 프롬프트 데이터를 읽고 쓰는 코드가 의도대로 동작하는지 확인하세요.",
    "Regenerate the affected reports or outputs and read them.": "영향받는 보고서나 출력물을 다시 생성한 뒤 직접 읽어 확인하세요.",
    "Read changed docs and confirm examples match current behavior.": "변경된 문서를 읽고 예시가 현재 동작과 일치하는지 확인하세요.",
    "Read the regenerated output and confirm it describes the actual change.": "재생성된 출력물이 실제 변경 내용을 설명하는지 확인하세요.",
    "Report or QA generation code changed; review the generated output, not just the build result.": "보고서 또는 QA 생성 코드가 바뀌었습니다. 빌드 결과만이 아니라 생성된 출력물을 확인하세요.",
    "Reports/generated output": "보고서/생성 출력물",
    "Generated reports should be reviewed as the behavior under test.": "생성된 보고서 자체를 검증 대상 동작으로 검토해야 합니다.",
    "Updates agent startup instructions.": "에이전트 시작 지침을 갱신합니다.",
    "agent startup instructions": "에이전트 시작 지침",
    "This change affects localized user-facing text.": "이번 변경은 다국어 사용자 문구에 영향을 줍니다.",
    "This change affects what users see or do in a dashboard screen.": "이번 변경은 사용자가 대시보드 화면에서 보거나 하는 동작에 영향을 줍니다.",
    "none": "없음",
    "no generated runtime files in git changes": "git 변경 목록에 DevGuard 생성 파일이 포함되지 않았습니다.",
    "package/lockfile state does not look inconsistent": "package 파일과 lockfile 상태가 어긋나 보이지 않습니다.",
    "package.json not changed": "package.json은 변경되지 않았습니다.",
    "build verification candidate found": "빌드 검증 명령을 찾았습니다.",
    "no auth/database/api/config area detected": "인증, 데이터베이스, API, 설정 영역 변경은 감지되지 않았습니다.",
    "CLI router not changed": "CLI 라우터는 변경되지 않았습니다.",
    "watch implementation not changed": "watch 구현은 변경되지 않았습니다.",
    "state/history generation not changed": "상태와 히스토리 생성 로직은 변경되지 않았습니다.",
    "docs/source balance does not require warning": "문서와 소스 변경의 균형에 추가 경고는 필요하지 않습니다.",
    "no drift candidate": "작업 범위 이탈 후보는 없습니다.",
    "change scope is small, verification exists, and no blocking local quality rule fired": "변경 범위가 작고 검증 후보가 있으며, 차단 수준의 로컬 품질 규칙은 감지되지 않았습니다.",
    "ready for final review or commit": "최종 검토 또는 커밋을 진행할 수 있습니다.",
    "fix BLOCKED items before commit": "커밋 전에 차단 항목을 먼저 해결하세요.",
    "Coverage: Complete": "포함 범위: 충분함",
    "Redundancy: Low": "중복도: 낮음",
    "Redundancy: Medium": "중복도: 보통",
    "Readability: High": "가독성: 높음",
    "Readability: Medium": "가독성: 보통",
    "No blocking quality issues were detected.": "차단 수준의 품질 문제는 감지되지 않았습니다.",
    "No source changes are currently pending.": "현재 대기 중인 소스 변경은 없습니다.",
    "Use the review items below to confirm the behavior before committing or publishing.": "커밋 또는 배포 전에 아래 검토 항목으로 실제 동작을 확인하세요.",
    "DevGuard should resolve keys in this order: .devguard/config.json, DEV_GUARD_OPENAI_API_KEY, then OPENAI_API_KEY.": "DevGuard는 .devguard/config.json, DEV_GUARD_OPENAI_API_KEY, OPENAI_API_KEY 순서로 key를 읽어야 합니다.",
    "Raw key values must stay hidden while the Dashboard API reports only configured/source.": "Dashboard API는 configured/source만 반환하고 raw key 값은 숨겨야 합니다.",
    "Confirm key resolution follows config, DEV_GUARD_OPENAI_API_KEY, then OPENAI_API_KEY.": "key 읽기 순서가 config, DEV_GUARD_OPENAI_API_KEY, OPENAI_API_KEY 순서인지 확인하세요.",
    "Verify that config/env key priority works, raw key values are not exposed, and missing or invalid keys still fall back to rule-based Quality Report and Handoff generation.": "config/env key 우선순위, raw key 미노출, key 없음/오류 시 rule-based Quality Report와 Handoff fallback이 모두 동작하는지 확인하세요.",
    "The change can affect what users see in the Dashboard.": "이번 변경은 사용자가 Dashboard에서 보는 내용에 영향을 줄 수 있습니다.",
    "The change can affect generated reports, handoff files, or next-session context.": "이번 변경은 생성 보고서, 인수인계 파일, 다음 세션 컨텍스트에 영향을 줄 수 있습니다.",
    "The report should explain the verdict, summarize the change, describe what changed per file, and separate completed QA from missing QA.": "보고서는 판정 이유, 변경 요약, 파일별 변경 내용, 완료된 QA와 남은 QA를 구분해서 설명해야 합니다.",
    "Because the report generation logic changed, the regenerated markdown must be read directly after `dev-guard done`.": "보고서 생성 로직이 바뀌었으므로 `dev-guard done` 후 재생성된 markdown을 직접 읽어야 합니다.",
    "Build success alone cannot prove the generated QA wording is specific, natural, and free of internal rule labels.": "빌드 통과만으로는 생성된 QA 문구가 구체적이고 자연스러우며 내부 rule label을 노출하지 않는지 보장할 수 없습니다.",
    "The report must show what changed, why the verdict was chosen, what QA is complete, and what QA remains.": "보고서는 무엇이 바뀌었는지, 왜 이 판정이 나왔는지, 어떤 QA가 끝났고 무엇이 남았는지 보여줘야 합니다.",
    "The implementation should not expose internal analysis labels or replace QA reasoning with generic commands.": "구현은 내부 분석 label을 노출하거나 QA 이유를 일반 명령 목록으로 대체하면 안 됩니다.",
    "This change affects what users see or do in the Dashboard.": "이번 변경은 사용자가 Dashboard에서 보고 실행하는 흐름에 영향을 줍니다.",
    "This change affects the authentication or login flow, so the end-to-end sign-in behavior needs review.": "이번 변경은 인증 또는 로그인 흐름에 영향을 주므로 실제 로그인 동작 검토가 필요합니다.",
    "This change affects generated reports, handoff files, or next-session context.": "이번 변경은 생성 보고서, 인수인계 파일, 다음 세션 컨텍스트에 영향을 줍니다.",
    "The change can affect configuration or runtime behavior.": "이번 변경은 설정 또는 런타임 동작에 영향을 줄 수 있습니다.",
    "The change affects documentation or user-facing guidance.": "이번 변경은 문서 또는 사용자 안내에 영향을 줍니다.",
    "The change can affect API behavior or external callers.": "이번 변경은 API 동작 또는 외부 호출자에 영향을 줄 수 있습니다.",
    "The change should be reviewed against the current user request.": "이번 변경이 현재 사용자 요청과 맞는지 확인해야 합니다.",
    "The change scope is small, verification commands are available, and no blocking local quality rule fired.": "변경 범위가 작고 검증 명령이 있으며, 차단 수준의 로컬 품질 규칙은 감지되지 않았습니다.",
    "Confirm DevGuard runtime artifacts are not included as source changes.": "DevGuard 런타임 산출물이 소스 변경으로 포함되지 않았는지 확인하세요.",
    "Confirm package scripts, dependencies, versions, and lockfile state match the intended release impact.": "package scripts, dependencies, version, lockfile 상태가 의도한 배포 영향과 맞는지 확인하세요.",
    "Confirm changed CLI routing or output still matches README/docs and the commands users will run.": "변경된 CLI 라우팅 또는 출력이 README/docs와 사용자가 실행할 명령과 일치하는지 확인하세요.",
    "CLI routing or help output changed. Verify that documented commands, help text, and status output still match the implementation.": "CLI 라우팅 또는 도움말 출력이 바뀌었습니다. 문서의 명령 설명과 실제 help/status 출력이 일치하는지 확인하세요.",
    "Quality Report or handoff generation changed. Confirm the regenerated report tells the user what to do first, names the relevant file role, and does not expose internal rule names.": "Quality Report 또는 인수인계 생성 흐름이 바뀌었습니다. 재생성된 보고서가 사용자가 먼저 할 일을 알려주고, 관련 파일의 역할을 설명하며, 내부 규칙 이름을 노출하지 않는지 확인하세요.",
    "The changed files should be checked against the current task, not against a generic rule. Confirm the diff is only improving the Quality Report review experience.": "변경 파일은 일반 규칙이 아니라 현재 작업 목표를 기준으로 확인해야 합니다. diff가 Quality Report 리뷰 경험 개선에만 집중되어 있는지 확인하세요.",
    "Confirm no internal rule names appear in the main sections.": "주요 섹션에 내부 규칙 이름이 그대로 노출되지 않는지 확인하세요.",
    "Confirm docs describe commands and artifacts that actually exist.": "문서가 실제 존재하는 명령과 산출물을 설명하는지 확인하세요.",
    "Confirm the changed files all support the current request and remove or split unrelated work before finishing.": "변경된 파일이 모두 현재 요청을 뒷받침하는지 확인하고, 관련 없는 작업은 제거하거나 분리하세요.",
    "Confirm the changed files still belong to one coherent task and split unrelated work if needed.": "변경 파일이 하나의 작업 목표에 속하는지 확인하고, 관련 없는 작업은 필요하면 분리하세요.",
    "Review the changed files once and confirm the implementation still matches the user request.": "변경 파일을 한 번 검토하고 구현이 여전히 사용자 요청과 일치하는지 확인하세요.",
    "Run git status and keep .devguard runtime outputs out of the commit.": "git status를 실행하고 .devguard 런타임 산출물이 커밋에 포함되지 않게 하세요.",
    "Review git diff by file.": "파일별 git diff를 검토하세요.",
    "Keep only changes required for the current task.": "현재 작업에 필요한 변경만 남기세요.",
    "Run the listed verification commands, then proceed with final review or commit.": "나열된 검증 명령을 실행한 뒤 최종 검토 또는 커밋을 진행하세요.",
    "No project changes need review right now.": "지금 검토할 프로젝트 변경은 없습니다.",
    "The changed files may include work outside the current request. Confirm each changed file supports the same task before finishing.": "변경 파일에 현재 요청 밖의 작업이 섞였을 수 있습니다. 마무리 전에 각 파일이 같은 작업 목표를 뒷받침하는지 확인하세요.",
    "Update QA/test-related files and verify the associated behavior still passes.": "QA/테스트 관련 파일을 업데이트하고 관련 동작이 여전히 통과하는지 확인하세요.",
    "Adds a shared Documentation Summary generated from git diff before artifacts render.": "문서 산출물을 렌더링하기 전에 git diff 기반 공통 Documentation Summary를 생성합니다.",
    "Adds file-level user and AI impact so generated documents explain why each change matters.": "파일별 사용자/AI 영향을 추가해 각 변경이 왜 중요한지 생성 문서가 설명하도록 합니다.",
    "generated documentation intelligence and DevGuard artifact generation": "DevGuard 문서 지능과 산출물 생성 로직",
    "Run `dev-guard done` and verify generated artifacts use concrete diff-based changes.": "`dev-guard done`을 실행하고 생성 산출물이 구체적인 diff 기반 변경 내용을 사용하는지 확인하세요.",
    "Read regenerated artifacts and confirm they describe concrete diff-based changes.": "재생성된 산출물을 읽고 실제 diff 기반 변경 내용을 설명하는지 확인하세요.",
    "AI and human readers can resume from feature meaning instead of re-reading raw diffs.": "AI와 사람 모두 raw diff를 다시 읽지 않고 기능 의미를 기준으로 이어서 작업할 수 있습니다.",
    "Generated QA and handoff documents should be reviewed as the behavior under test.": "생성된 QA와 인수인계 문서 자체가 이번 테스트 대상입니다.",
    "Readers get guidance that better matches the current workflow.": "독자는 현재 워크플로우에 더 맞는 안내를 받습니다.",
    "Long secondary content stays available without overwhelming the main screen.": "긴 보조 내용은 유지하되 메인 화면을 과하게 차지하지 않습니다.",
    "Users can switch visual theme from the visible UI control.": "사용자는 화면의 Theme Toggle로 테마를 전환할 수 있습니다.",
    "The page has clearer bottom navigation or product framing.": "페이지 하단의 탐색 또는 제품 맥락이 더 명확해집니다.",
    "Moves long secondary content into collapsible details sections.": "긴 보조 내용을 접을 수 있는 details 영역으로 이동합니다.",
    "Adds or adjusts the Theme Toggle.": "Theme Toggle을 추가하거나 조정합니다.",
    "Adds or adjusts the Footer.": "Footer를 추가하거나 조정합니다.",
    "Prioritizes completion report, user goal, diff, changed files, and QA results when generating document context.": "문서 컨텍스트 생성 시 완료 보고, 사용자 목표, diff, 변경 파일, QA 결과를 우선 반영합니다."
    ,
    "Tells agents to open only targeted entry files after reading DevGuard context.": "DevGuard 컨텍스트를 읽은 뒤 필요한 진입 파일만 열도록 안내합니다.",
    "Agents can start from a smaller reading plan before opening source files.": "에이전트는 소스 파일을 열기 전에 더 작은 읽기 계획에서 시작할 수 있습니다.",
    "Expensive agents are less likely to spend tokens rediscovering the repository.": "비싼 에이전트가 저장소를 다시 파악하는 데 쓰는 토큰을 줄일 수 있습니다.",
    "The new pipeline files are addressed through shared DevGuard path constants.": "새 파이프라인 파일은 공통 DevGuard 경로 상수로 관리됩니다.",
  };
  if (exact[value]) return exact[value];
  return value
    .replace(/^(\d+) changed file\(s\)$/, "$1개 파일 변경")
    .replace(/^Review is recommended because (\d+) check item\(s\) need confirmation\.$/, "확인이 필요한 항목이 $1개 있어 검토를 권장합니다.")
    .replace(/^Completion is blocked because (\d+) check item\(s\) need confirmation\.$/, "확인이 필요한 항목이 $1개 있어 완료가 차단되었습니다.")
    .replace(/^(\d+) changed file\(s\) are ready for final review after the listed verification commands\.$/, "$1개 변경 파일은 나열된 검증 명령 실행 후 최종 검토할 수 있습니다.")
    .replace(/^This session changed (\d+) file\(s\), so review whether the work still belongs to one coherent task\./, "이번 세션에서 $1개 파일이 변경되었습니다. 변경 범위가 하나의 작업 목표로 설명되는지 확인하세요.")
    .replace(/^The change touches (.+) area\(s\)\. Confirm the runtime behavior still matches the intended workflow\./, "이번 변경은 $1 영역에 닿아 있습니다. 런타임 동작이 의도한 흐름과 일치하는지 확인하세요.")
    .replace(/^CLI routing or help output changed\. Verify that documented commands, help text, and status output still match the implementation\./, "CLI 라우팅 또는 도움말 출력이 바뀌었습니다. 문서의 명령 설명과 실제 help/status 출력이 일치하는지 확인하세요.")
    .replace(/^Confirm the (.+) area\(s\) still behave as intended in the actual workflow\.$/, "$1 영역이 실제 워크플로우에서 의도대로 동작하는지 확인하세요.")
    .replace(/^The changed files may include work outside the current request\. Confirm each changed file supports the same task before finishing\./, "변경 파일에 현재 요청 밖의 작업이 섞였을 수 있습니다. 마무리 전에 각 파일이 같은 작업 목표를 뒷받침하는지 확인하세요.")
    .replace(/^The changed files should be checked against the current task\. Confirm the diff is limited to that task\./, "변경 파일을 현재 작업 기준으로 확인해야 합니다. diff가 그 작업 범위에만 한정되는지 확인하세요.")
    .replace(/^File-watching code changed\. Verify it still reacts to a small real file change as intended\./, "파일 감시 코드가 바뀌었습니다. 실제 작은 파일 변경에 여전히 의도대로 반응하는지 확인하세요.")
    .replace(/^State, history, or prompt code changed\. Confirm the code that reads and writes that state still behaves as intended\./, "상태, 히스토리 또는 프롬프트 코드가 바뀌었습니다. 그 상태를 읽고 쓰는 코드가 의도대로 동작하는지 확인하세요.")
    .replace(/^(.+) Focus on (.+)\. Then run the required verification commands\.$/, "$1 관련 파일: $2. 그런 다음 필요한 검증 명령을 실행하세요.")
    .replace(/^Change types: /, "변경 유형: ")
    .replace(/^Run `pnpm run build`\.$/, "`pnpm run build`를 실행하세요.")
    .replace(/^Run `dev-guard self-check`\.$/, "`dev-guard self-check`를 실행하세요.")
    .replace(/^Run `dev-guard done`\.$/, "`dev-guard done`을 실행하세요.")
    .replace(/\bRefactor\b/g, "리팩터링")
    .replace(/\bLogic\b/g, "로직")
    .replace(/\bData\b/g, "데이터")
    .replace(/\bBuild\b/g, "빌드")
    .replace(/\bConfig\b/g, "설정")
    .replace(/\bRelease\b/g, "릴리즈")
    .replace(/\bDocs\b/g, "문서")
    .replace(/\bi18n\b/g, "다국어 문구")
    .replace(/ Related file\(s\): /g, " 관련 파일: ")
    .replace(/^run /, "실행: ")
    .replace(/^review /, "확인: ")
    .replace(/^Continue: /, "계속 진행: ")
    .replace(/^Run: /, "실행: ")
    .replace(/^Review: /, "확인: ")
    .replace(/^BLOCKED: /, "차단: ")
    .replace(/^WARN: /, "검토 권장: ")
    .replace(/risky areas -/g, "주의가 필요한 영역 -")
    .replace(/watch verification -/g, "watch 동작 검증 -")
    .replace(/state\/history verification -/g, "상태와 히스토리 생성 검증 -")
    .replace(/drift clarity -/g, "작업 범위 명확성 -")
    .replace(/package manifest changed -/g, "패키지 설정 변경 -")
    .replace(/package lock consistency -/g, "패키지 잠금 파일 일치 여부 -")
    .replace(/, then review /g, " 실행 후 확인: ")
    .replace(/; verify: /g, "; 검증: ")
    .replace(/package\.json changed but no lockfile change detected/g, "package.json은 변경되었지만 lockfile 변경이 감지되지 않았습니다")
    .replace(/package\.json changed; verify scripts\/dependencies and publish impact/g, "package.json이 변경되었습니다. scripts, dependencies, 배포 영향을 확인하세요")
    .replace(/risky area\(s\): ([\w, ]+)/g, "주의가 필요한 영역: $1")
    .replace(/state\/history\/prompt code changed; verify it still reads and writes as intended/g, "상태, 히스토리, 프롬프트 코드가 변경되었습니다. 여전히 의도대로 읽고 쓰는지 확인하세요")
    .replace(/file-watching code changed; verify it still reacts to real file changes/g, "파일 감시 코드가 변경되었습니다. 실제 파일 변경에 여전히 반응하는지 확인하세요")
    .replace(/source changed without docs changes; recorded as doc update candidate only/g, "소스 변경이 있지만 문서 변경은 없습니다. 문서 업데이트 후보로만 기록합니다")
    .replace(/drift candidate present; next task=/g, "작업 범위 이탈 후보가 있습니다. 다음 작업: ")
    .replace(/changed file\(s\)/g, "개 파일 변경");
}

interface RequiredText {
  path: string;
  content: string;
  missing: boolean;
}

function renderProjectHandoff(input: {
  verifiedStatus?: string;
  project: RequiredText;
  architecture: RequiredText;
  decisions: RequiredText;
  tasks: RequiredText;
  records: HistoryRecord[];
  historySummary: RequiredText;
  decisionCandidates: RequiredText;
  qualityReport: RequiredText;
  /**
   * The structured QualityReport object, when available (see
   * devguardPaths.qualityReportState). When present, this is the
   * authoritative QA source — Handoff no longer re-derives QA facts by
   * regex-parsing the rendered Quality Report markdown, which is how the
   * two documents could silently disagree. Absent on `.devguard` state
   * written before this field existed, in which case parseQuality's
   * markdown-parsing fallback is used, preserving compatibility with older
   * projects.
   */
  qualityReportState?: QualityReport;
  nextPrompt: RequiredText;
  hookStatus: RequiredText;
  state: string;
  projectKnowledge: RequiredText;
  locale: DevGuardLocale;
  runtimeSessionId?: string;
  currentTaskText?: string;
  /**
   * Set only when this Handoff is being (re)generated as the direct result
   * of a real completion event in this call (i.e. from inside
   * processDoneEvent) — see CompletionSource. `dev-guard handoff`/
   * `prepare_task_context` regenerate Handoff from already-recorded state
   * without a completion event, so Handoff must not claim any command or
   * event "executed" in that case — no evidence, no execution claim.
   */
  completionSource?: CompletionSource;
}): string {
  // Fail-Closed Policy: if the structured QA state (written once, in
  // processDoneEvent) already determined the task/change state cannot be
  // safely linked, Handoff reads that SAME decision rather than
  // re-deriving its own — it must never render a normal-looking resume
  // document blending a stale task label with unrelated fresh evidence.
  if (input.qualityReportState?.stateIntegrity === "TASK_CHANGE_MISMATCH") {
    return renderHandoffUnavailable(input.qualityReportState, input.locale);
  }
  const copy = handoffCopy[input.locale];
  const quality = input.qualityReportState ? parsedQualityFromReport(input.qualityReportState) : parseQuality(input.qualityReport.content);
  const nextTask = extractNextTask(input.nextPrompt.content, input.tasks.content, input.state);
  const state = parseProjectState(input.state);
  const changedFiles = state.lastChangedFiles ?? lastHistoryFiles(input.records);
  const documentationSummary = state.lastDocumentationSummary;
  const resolvedGoal = resolveSessionTaskGoal({
    currentTaskText: input.currentTaskText,
    runtimeSessionId: input.runtimeSessionId,
    previousGoal: state.lastTaskGoal,
    previousGoalSessionId: state.lastTaskGoalSessionId
  });
  const goal = handoffGoal(nextTask, changedFiles, quality, input.locale, documentationSummary, resolvedGoal.goal, input.verifiedStatus);
  const fileChanges = handoffFileChanges(changedFiles, quality, input.locale, documentationSummary);
  const qualityLines = handoffQualityLines(quality, changedFiles, input.locale, documentationSummary);
  const outstanding = handoffOutstandingItems(quality, changedFiles, input.locale, documentationSummary);
  const nextSteps = handoffNextActions(quality, nextTask, changedFiles, input.locale, documentationSummary);
  const verification = handoffVerificationLines(quality, input.locale, changedFiles, documentationSummary?.constraints, input.completionSource, input.qualityReportState?.qaResults);
  const resumePrompt = handoffResumePrompt(goal, nextSteps, changedFiles, input.locale, documentationSummary?.constraints);
  const carriedOverCount = input.records.at(-1)?.carriedDirtyCount ?? input.records.at(-1)?.carriedOverChangedFiles?.length ?? 0;
  if (carriedOverCount > 0) {
    fileChanges.push(
      input.locale === "ko-KR"
        ? `- 참고: 이 작업 이전부터 dirty 상태였고 이번 작업이 수정하지 않은 파일 ${carriedOverCount}개는 이전 작업분이라 위 목록에서 제외했습니다.`
        : `- Note: ${carriedOverCount} file(s) were already dirty before this task and were not edited by it; they are earlier work and are excluded above.`
    );
  }
  const missing = missingInputs([input.project, input.architecture, input.tasks, input.qualityReport, input.projectKnowledge, input.historySummary]);
  const body: string[] = [`# ${copy.title}`, ""];
  body.push(
    input.locale === "ko-KR"
      ? "> 이 문서는 이전 DevGuard 세션을 재개하기 위한 인수인계입니다. 새 작업은 DevGuard MCP `prepare_task_context`를 먼저 호출하세요."
      : "> This report is for resuming the previous DevGuard session. For a new task, call DevGuard MCP `prepare_task_context` first.",
    ""
  );
  body.push(`## ${copy.Goal}`, "", ...goal, "");
  body.push(`## ${copy.Changed}`, "", ...fileChanges, "");
  body.push(`## ${copy.Quality}`, "", ...qualityLines, "");
  body.push(`## ${copy.Outstanding}`, "", ...outstanding, "");
  body.push(`## ${copy.Next}`, "", ...nextSteps, "");
  body.push(`## ${copy.Verification}`, "", ...verification, "");
  if (missing.length > 0) body.push(`## ${copy.Missing}`, ...missing, "");
  body.push(`## ${copy.ResumePrompt}`, "", resumePrompt);
  const score = handoffQualityScore({
    missingCount: missing.length,
    outstandingCount: outstanding.filter((item) => !/없음|none/i.test(item)).length,
    lineCountEstimate: body.length
  });
  body.push(
    "",
    `## ${copy.HandoffQuality}`,
    ...formatLocalizedBullets(score, input.locale)
  );
  return body.join("\n") + "\n";
}

/**
 * Fail-Closed Handoff: rendered instead of the normal 7-section Handoff
 * whenever task/change/evidence state could not be safely linked (see
 * QualityReport.stateIntegrity). Deliberately does NOT restate the stale
 * goal, the possibly-unrelated changed files, or any evidence — those are
 * exactly the facts that cannot be trusted to describe the same work, so
 * this only reports the mismatch and the one safe recovery action.
 */
function renderHandoffUnavailable(report: QualityReport, locale: DevGuardLocale): string {
  const goalText = report.staleGoal;
  const unbound = report.unboundEvidenceCount ?? 0;
  if (locale === "ko-KR") {
    return [
      "# 프로젝트 인수인계",
      "",
      "## 현재 상태에서는 인수인계를 생성할 수 없습니다.",
      "",
      "### 이유",
      "",
      `이전에 기록된 작업 목표${goalText ? ` ("${goalText}")` : ""}가 지금 실제로 변경된 코드 상태와 일치하지 않습니다.`,
      "검증 evidence가 서로 다른(또는 연결되지 않은) 작업 lineage에 속해 있을 수 있습니다.",
      ...(unbound > 0 ? [`\nactive task 없이 기록된 검증 evidence ${unbound}건이 있습니다. 안전하게 attribution할 수 없어 이 인수인계에 포함하지 않았습니다.`] : []),
      "",
      "### 권장 조치",
      "",
      "1. 현재 작업으로 `prepare_task_context`를 호출하세요.",
      "2. 필요하면 검증(record_validation_result)을 다시 기록하세요.",
      "3. 그 다음 `dev-guard done`을 실행해 인수인계를 다시 생성하세요.",
      "",
      "이 문서는 의도적으로 서로 다른 작업의 데이터를 하나의 그럴듯한 인수인계로 합치지 않습니다."
    ].join("\n") + "\n";
  }
  return [
    "# Project Handoff",
    "",
    "## Handoff unavailable for current state.",
    "",
    "### Reason",
    "",
    `The previously recorded task goal${goalText ? ` ("${goalText}")` : ""} does not match the code state that actually changed just now.`,
    "Validation evidence may belong to a different, or unbound, task lineage.",
    ...(unbound > 0 ? [`\n${unbound} validation result(s) were recorded with no active task. They could not be safely attributed, so they are not included in this handoff.`] : []),
    "",
    "### Recommended action",
    "",
    "1. Start/restore the task using `prepare_task_context`.",
    "2. Record fresh validation evidence (`record_validation_result`) if needed.",
    "3. Run `dev-guard done` to regenerate this handoff.",
    "",
    "This document deliberately does not merge different tasks' data into one plausible-looking handoff."
  ].join("\n") + "\n";
}

function handoffGoal(nextTask: string, changedFiles: string[], quality: ParsedQuality, locale: DevGuardLocale, documentationSummary?: DocumentationSummary, canonicalTaskGoal?: string, verifiedStatus?: string): string[] {
  const cleanTask = sanitizeHandoffText(nextTask);
  const inferred = inferGoalFromFiles(changedFiles, locale);
  const canonicalGoal = canonicalTaskGoal?.trim();
  const summaryGoal = documentationSummary?.goal ? localizeSentence(documentationSummary.goal, locale) : undefined;
  const isCanonical = Boolean(canonicalGoal && isUsefulHandoffText(canonicalGoal));
  const goal = isCanonical
    ? canonicalGoal!
    : summaryGoal && isUsefulHandoffText(summaryGoal)
      ? summaryGoal
      : isUsefulHandoffText(cleanTask) && !looksStaleHandoffTask(cleanTask, changedFiles)
        ? cleanTask
        : inferred;
  const status = verifiedStatus ?? completionStatus(quality.verdict);
  // Confidence Contract: only a canonicalGoal (an explicit prepare_task_context
  // task, or a same-session carryover that already passed the codeStateHash
  // freshness check in resolveSessionTaskGoal) is presented as settled fact.
  // Every other source here — the diff-type heuristic in documentationGoal,
  // the next-task text, or the bare file-list fallback — is a GUESS, and a
  // confident-sounding guess is exactly how a real PartnerFlow Handoff ended
  // up presenting an unrelated, DevGuard-specific sentence as this session's
  // goal next to 100+ files of unrelated work. Every non-canonical goal gets
  // the same "needs confirmation" qualifier, not just the fully-unknown
  // literal fallback, so a confident-sounding inferred sentence can never be
  // mistaken for a real declared task.
  const basisLine = isCanonical
    ? []
    : locale === "ko-KR"
      ? ["- 근거: 이 목표는 추론된 값입니다(명시적으로 선언된 task 아님). 변경 파일과 Quality Report만으로 추정했으니 사용 전에 확인하세요."]
      : ["- Basis: inferred, not an explicitly declared task — guessed from changed files and Quality Report only. Confirm before treating this as the real goal."];
  // Constraints are part of "what the current task is" — they must survive
  // into Handoff (and, via handoffVerificationCommands/handoffNextActions/
  // handoffResumePrompt, filter what gets recommended next) rather than
  // being dropped once the task text is reduced to a goal string.
  const constraintLines = (documentationSummary?.constraints ?? [])
    .map((constraint) => constraint.text)
    .filter(Boolean);
  if (locale === "ko-KR") {
    return [
      `- ${goal}`,
      `- 현재 상태: ${status === "completed" ? "완료" : status === "blocked" ? "차단됨" : status === "failed" ? "실패" : status === "unknown" ? "알 수 없음" : "일부 완료"}`,
      ...basisLine,
      ...(constraintLines.length > 0 ? [`- 제약: ${constraintLines.join(", ")}`] : [])
    ];
  }
  return [
    `- ${goal}`,
    `- Current status: ${status}`,
    ...basisLine,
    ...(constraintLines.length > 0 ? [`- Constraints: ${constraintLines.join(", ")}`] : [])
  ];
}

/**
 * Last-resort goal guess when there is no canonical task, no documentation-
 * summary goal, and no usable next-task text — just the bare changed-file
 * list. This used to special-case file names from DevGuard's OWN source
 * tree ("runtime-state.ts" -> "Improve Smart Handoff...", "dashboard" ->
 * "Fix Dashboard UI QA issues around spacing...") as if those patterns were
 * universal. They are not: PartnerFlow's own admin routes live under
 * `apps/admin/app/(dashboard)/...`, so the "dashboard" branch would have
 * confidently mis-described an unrelated admin page change as a DevGuard
 * Dashboard spacing/PASS-Next-Action fix. Kept intentionally generic — see
 * handoffGoal's basisLine, which marks every result from this function as
 * an unconfirmed guess regardless of wording.
 */
function inferGoalFromFiles(files: string[], locale: DevGuardLocale): string {
  if (files.length === 0) {
    return locale === "ko-KR" ? "목표 확인 필요" : "Goal needs confirmation";
  }
  const shown = files.slice(0, 3).map((file) => `\`${file}\``).join(", ");
  const more = files.length > 3 ? (locale === "ko-KR" ? ` 외 ${files.length - 3}개` : ` and ${files.length - 3} more`) : "";
  return locale === "ko-KR" ? `${shown}${more} 파일 변경에 대응하는 작업으로 추정됩니다.` : `Likely addresses changes in ${shown}${more}.`;
}

function handoffFileChanges(files: string[], quality: ParsedQuality, locale: DevGuardLocale, documentationSummary?: DocumentationSummary): string[] {
  if (documentationSummary?.fileChanges.length) {
    const lines: string[] = [];
    for (const file of documentationSummary.fileChanges.slice(0, 8)) {
      lines.push(`- \`${file.file}\``);
      lines.push(`  - ${locale === "ko-KR" ? "변경 이유" : "Reason"}: ${localizeSentence(file.purpose, locale)}`);
      lines.push(`  - ${locale === "ko-KR" ? "주요 변경" : "Main change"}: ${localizeSentence(file.changes[0] ?? "Diff detail needs confirmation.", locale)}`);
      if (file.userImpact[0]) lines.push(`  - ${locale === "ko-KR" ? "사용자/AI 영향" : "User/AI impact"}: ${localizeSentence(file.userImpact[0], locale)}`);
      lines.push(`  - ${locale === "ko-KR" ? "확인 필요" : "Needs check"}: ${localizeSentence(file.qa[0] ?? "No specific QA point was inferred from the diff.", locale)}`);
    }
    if (documentationSummary.fileChanges.length > 8) lines.push(locale === "ko-KR" ? `- 그 외 ${documentationSummary.fileChanges.length - 8}개 파일은 Quality Report의 관련 파일 목록을 확인하세요.` : `- ${documentationSummary.fileChanges.length - 8} more files are listed in the Quality Report related files section.`);
    return lines;
  }
  if (files.length === 0) {
    return [locale === "ko-KR" ? "- 변경 파일 없음" : "- No changed files recorded."];
  }
  const lines: string[] = [];
  for (const file of files.slice(0, 8)) {
    const role = handoffFileRole(file, locale);
    const reason = handoffFileReason(file, locale);
    const change = handoffFileMajorChange(file, locale);
    const review = handoffFileReviewNeed(file, quality, locale);
    lines.push(`- \`${file}\``);
    lines.push(`  - ${locale === "ko-KR" ? "변경 이유" : "Reason"}: ${reason}`);
    lines.push(`  - ${locale === "ko-KR" ? "주요 변경" : "Main change"}: ${change || role}`);
    lines.push(`  - ${locale === "ko-KR" ? "확인 필요" : "Needs check"}: ${review}`);
  }
  if (files.length > 8) {
    lines.push(locale === "ko-KR" ? `- 그 외 ${files.length - 8}개 파일은 Quality Report의 관련 파일 목록을 확인하세요.` : `- ${files.length - 8} more files are listed in the Quality Report related files section.`);
  }
  return lines;
}

function handoffFileRole(file: string, locale: DevGuardLocale): string {
  if (/runtime-state\.ts$/.test(file)) {
    return locale === "ko-KR" ? "Quality Report, Handoff, Next Prompt 생성 로직" : "Quality Report, Handoff, and Next Prompt generation logic";
  }
  if (/dashboard-i18n\.ts$/.test(file)) return locale === "ko-KR" ? "Dashboard 사용자 문구와 locale dictionary" : "Dashboard user copy and locale dictionary";
  if (/dashboard\.ts$/.test(file)) return locale === "ko-KR" ? "Dashboard 렌더링과 사용자 상호작용" : "Dashboard rendering and user interaction";
  if (/configure|config/i.test(file)) return locale === "ko-KR" ? "설정 저장과 CLI 설정 흐름" : "Configuration persistence and CLI config flow";
  if (/README|docs\//i.test(file)) return locale === "ko-KR" ? "사용자 문서와 명령 안내" : "User documentation and command guidance";
  if (/package\.json|pnpm-lock\.yaml/i.test(file)) return locale === "ko-KR" ? "패키지와 배포 설정" : "Package and release configuration";
  return locale === "ko-KR" ? "변경 파일 역할 확인 필요" : "File role needs confirmation";
}

function handoffFileReason(file: string, locale: DevGuardLocale): string {
  if (/runtime-state\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "생성되는 인수인계가 내부 분석 로그를 노출하지 않고 다음 작업 지시서처럼 읽히도록 하기 위해 수정되었습니다."
      : "Updated so generated handoffs read like next-session instructions and do not expose internal analysis logs.";
  }
  if (/dashboard\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "Dashboard QA에서 발견된 layout 또는 interaction 문제를 해결하기 위해 수정되었습니다."
      : "Updated to address layout or interaction issues found during Dashboard QA.";
  }
  if (/dashboard-i18n\.ts$/.test(file)) return locale === "ko-KR" ? "Dashboard 문구를 자연스럽게 조정하기 위해 수정되었습니다." : "Updated to refine Dashboard wording.";
  if (/README|docs\//i.test(file)) return locale === "ko-KR" ? "문서가 실제 사용 흐름과 맞도록 수정되었습니다." : "Updated so docs match the actual workflow.";
  return locale === "ko-KR" ? "이번 작업 범위에 포함된 변경인지 확인이 필요합니다." : "Confirm this file belongs to the current task scope.";
}

function handoffFileMajorChange(file: string, locale: DevGuardLocale): string {
  if (/runtime-state\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "Handoff 섹션을 목표, 파일별 변경 이유, 품질 판단, 행동 단위 다음 작업 중심으로 재구성합니다."
      : "Reworks Handoff sections around goal, per-file rationale, quality reasoning, and action-oriented next steps.";
  }
  if (/dashboard\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "Dashboard 렌더링 또는 details open state 같은 사용자 상호작용을 조정합니다."
      : "Adjusts Dashboard rendering or user interaction such as details open state.";
  }
  if (/dashboard-i18n\.ts$/.test(file)) return locale === "ko-KR" ? "사용자에게 보이는 Dashboard 문구를 조정합니다." : "Adjusts user-facing Dashboard copy.";
  if (/README|docs\//i.test(file)) return locale === "ko-KR" ? "사용자 안내 문구를 최신 동작에 맞춥니다." : "Aligns user guidance with current behavior.";
  return locale === "ko-KR" ? "주요 변경 내용 확인 필요" : "Main change needs confirmation";
}

function handoffFileReviewNeed(file: string, quality: ParsedQuality, locale: DevGuardLocale): string {
  if (/runtime-state\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "재생성된 Handoff에 내부 분석값이나 rule id가 그대로 노출되지 않는지 확인합니다."
      : "Confirm the regenerated Handoff does not expose internal analysis values or rule identifiers.";
  }
  if (/dashboard\.ts$/.test(file)) {
    return locale === "ko-KR"
      ? "실제 브라우저에서 변경된 interaction이 의도대로 동작하는지 확인합니다."
      : "Confirm the changed interaction works in a real browser.";
  }
  if (quality.verdict === "NEEDS_REVIEW") {
    return locale === "ko-KR" ? "Quality Report의 검토 항목이 이 파일과 직접 관련되는지 확인합니다." : "Confirm Quality Report review items are directly related to this file.";
  }
  return locale === "ko-KR" ? "추가 확인 없음" : "No extra check identified";
}

function handoffQualityLines(quality: ParsedQuality, files: string[], locale: DevGuardLocale, documentationSummary?: DocumentationSummary): string[] {
  if (documentationSummary) {
    const reasons = [
      ...documentationSummary.overview.slice(0, 3),
      locale === "ko-KR"
        ? `회귀 위험: ${documentationSummary.impact.risk}. ${localizeSentence(documentationSummary.impact.riskReason, locale)}`
        : `Regression risk: ${documentationSummary.impact.risk}. ${documentationSummary.impact.riskReason}`
    ];
    return locale === "ko-KR"
      ? [`- 상태: ${quality.verdict}`, "- 이유:", ...reasons.map((reason) => `  - ${localizeSentence(reason, locale)}`)]
      : [`- Status: ${quality.verdict}`, "- Reason:", ...reasons.map((reason) => `  - ${reason}`)];
  }
  const generatedReasons = files.some((file) => /runtime-state\.ts$/.test(file))
    ? locale === "ko-KR"
      ? [
          "인수인계 생성 로직이 바뀌었으므로 재생성된 문서가 실제 다음 작업 지시서처럼 읽히는지 확인해야 합니다.",
          "내부 분석값이나 rule id가 사용자-facing 본문에 그대로 노출되면 안 됩니다."
        ]
      : [
          "Handoff generation changed, so the regenerated document must be checked as a real next-session instruction.",
          "Internal analysis values or rule identifiers must not appear in the user-facing body."
        ]
    : [];
  const reasons = (generatedReasons.length > 0 ? generatedReasons : quality.why.map(sanitizeHandoffText).filter(isUsefulHandoffText)).slice(0, 4);
  if (locale === "ko-KR") {
    return [
      `- 상태: ${quality.verdict}`,
      "- 이유:",
      ...(reasons.length > 0 ? reasons.map((reason) => `  - ${localizeSentence(reason, locale)}`) : [`  - ${quality.verdict === "PASS" ? "필수 검증 기준에서 차단 항목이 없습니다." : "Quality Report에서 구체적인 이유를 읽지 못했습니다. 생성 로직과 관련 파일을 확인해야 합니다."}`]),
      ...(quality.verdict === "NEEDS_REVIEW" && files.some((file) => /runtime-state\.ts$/.test(file)) ? ["  - 빌드 통과만으로 문서 내용의 자연스러움과 구체성을 보장할 수 없으므로 직접 읽어서 확인해야 합니다."] : [])
    ];
  }
  return [
    `- Status: ${quality.verdict}`,
    "- Reason:",
    ...(reasons.length > 0 ? reasons.map((reason) => `  - ${reason}`) : [`  - ${quality.verdict === "PASS" ? "No blocking quality item was found." : "Quality Report did not provide a specific reason; inspect generated output and related files."}`]),
    ...(quality.verdict === "NEEDS_REVIEW" && files.some((file) => /runtime-state\.ts$/.test(file)) ? ["  - Build success cannot prove the generated document is concrete and natural, so read it directly."] : [])
  ];
}

function handoffOutstandingItems(quality: ParsedQuality, files: string[], locale: DevGuardLocale, documentationSummary?: DocumentationSummary): string[] {
  if (documentationSummary?.remainingWork.length) {
    return documentationSummary.remainingWork.map((item) => `- ${localizeSentence(item, locale)}`);
  }
  if (quality.verdict === "PASS") return [locale === "ko-KR" ? "- 없음" : "- none"];
  if (files.some((file) => /runtime-state\.ts$/.test(file))) {
    return locale === "ko-KR"
      ? [
          "- 재생성된 `.devguard/reports/project-handoff.md`에서 내부 분석값이나 rule id가 노출되지 않는지 확인",
          "- 변경 파일별로 변경 이유, 주요 변경, 확인 필요 항목이 모두 채워져 있는지 확인",
          "- NEEDS_REVIEW 이유가 Handoff 생성물 직접 확인 필요성으로 설명되는지 확인",
          "- 재개 프롬프트가 다음 작업자가 바로 실행할 수 있는 행동 단위인지 확인"
        ]
      : [
          "- Confirm `.devguard/reports/project-handoff.md` does not expose internal analysis values or rule identifiers after regeneration",
          "- Confirm each changed file includes reason, main change, and check needed fields",
          "- Confirm NEEDS_REVIEW is explained as a need to inspect the generated Handoff directly",
          "- Confirm the resume prompt gives action-level instructions the next worker can run immediately"
        ];
  }
  const items = quality.reviewItems
    .map(sanitizeHandoffText)
    .filter((item) => isUsefulHandoffText(item) && isRelevantHandoffReviewItem(item, files))
    .slice(0, 5);
  const generated = files.some((file) => /runtime-state\.ts$/.test(file))
    ? locale === "ko-KR"
      ? "재생성된 `.devguard/reports/project-handoff.md`에서 내부 분석값이나 rule id가 노출되지 않는지 확인"
      : "Confirm `.devguard/reports/project-handoff.md` does not expose internal analysis values or rule identifiers after regeneration"
    : undefined;
  const concrete = [...(generated ? [generated] : []), ...items].slice(0, 5);
  if (concrete.length === 0) {
    return [locale === "ko-KR" ? "- Quality Report가 왜 검토를 요구하는지 구체 항목을 확인해야 합니다." : "- Confirm the concrete reason Quality Report asks for review."];
  }
  return concrete.map((item) => `- ${localizeSentence(item, locale)}`);
}

function handoffNextActions(quality: ParsedQuality, nextTask: string, files: string[], locale: DevGuardLocale, documentationSummary?: DocumentationSummary): string[] {
  const constraints = documentationSummary?.constraints;
  const noDevGuardCli = taskConstraintFlags(constraints).noDevGuardCli;
  if (documentationSummary?.qaChecks.length) {
    return documentationSummary.qaChecks.slice(0, 5).map((check, index) => `${index + 1}. ${localizeSentence(check, locale)}`);
  }
  if (files.length === 0) {
    return locale === "ko-KR"
      ? ["1. 이 작업에서 추론할 수 있는 다음 작업이 없습니다 (작업 범위 변경 파일 없음).", "2. 다음 작업은 새 agent thread에서 `prepare_task_context`로 시작하세요."]
      : [`1. ${NO_RELIABLE_NEXT_TASK}`];
  }
  const targetFile = files.find((file) => /runtime-state\.ts$|dashboard\.ts$|dashboard-i18n\.ts$/.test(file)) ?? files[0];
  const verificationCommands = handoffVerificationCommands(quality, files, constraints);
  if (locale === "ko-KR") {
    const actions = [
      targetFile ? `1. 먼저 \`${targetFile}\` 변경이 현재 요청 범위에만 해당하는지 확인합니다.` : "1. 먼저 변경 파일 목록을 확인하고 현재 요청과 직접 관련된 파일만 남깁니다.",
      quality.verdict === "BLOCKED"
        ? "2. BLOCKED 이유에 해당하는 파일과 실패 원인을 먼저 수정합니다."
        : "2. Quality Report의 검토 항목 중 이 파일과 직접 관련된 것만 처리합니다.",
      ...(verificationCommands.length > 0 ? [`3. 수정 후 ${formatCommandRunList(verificationCommands)}을 실행합니다.`] : []),
      ...(noDevGuardCli ? [] : ["4. 끝나면 `dev-guard done`으로 작업을 마감합니다."])
    ];
    return actions;
  }
  return [
    targetFile ? `1. First confirm \`${targetFile}\` is scoped to the current request.` : "1. First review changed files and keep only files directly tied to the current request.",
    quality.verdict === "BLOCKED" ? "2. Fix the file and cause named by the BLOCKED reason first." : "2. Address only the Quality Report review items that concern this file.",
    ...(verificationCommands.length > 0 ? [`3. Run ${compactCommandList(verificationCommands)} after changes.`] : []),
    ...(noDevGuardCli ? [] : ["4. Finish with `dev-guard done`."])
  ];
}

function hookTriggerLabel(source: "hook-claude-stop" | "hook-codex-stop" | "hook-codex-notify", locale: DevGuardLocale): string {
  if (source === "hook-claude-stop") return locale === "ko-KR" ? "Claude Code Stop hook" : "the Claude Code Stop hook";
  if (source === "hook-codex-stop") return locale === "ko-KR" ? "Codex CLI Stop hook" : "the Codex CLI Stop hook";
  return locale === "ko-KR" ? "Codex notify hook" : "the Codex notify hook";
}

function handoffVerificationLines(
  quality: ParsedQuality,
  locale: DevGuardLocale,
  files: string[] = [],
  constraints?: TaskConstraint[],
  completionSource?: CompletionSource,
  qaResults?: Record<string, QAExecutionResult>
): string[] {
  const planned = handoffVerificationCommands(quality, files, constraints);
  const recorded = canonicalValidationLines(qaResults, 6);
  // Completion Provenance: report exactly which real trigger produced this
  // Handoff, not an unconditional "dev-guard done: pass" — `dev-guard
  // handoff`/`prepare_task_context` regenerate Handoff from already-
  // recorded state with no completion event at all, and `dev-guard watch`'s
  // idle-based auto-finalization completes the session without the `done`
  // CLI command ever running, so claiming "command executed" there would
  // misreport what actually happened (see CompletionSource).
  const doneLine =
    completionSource === "cli-done"
      ? locale === "ko-KR"
        ? "- `dev-guard done`: pass. 현재 인수인계 파일이 생성되었습니다."
        : "- `dev-guard done`: pass. The current Handoff file was generated."
      : completionSource === "agent-finish"
      ? locale === "ko-KR"
        ? "- `dev-guard agent finish`: 에이전트가 작업 종료를 명시적으로 기록했습니다. 현재 인수인계 파일이 생성되었습니다."
        : "- `dev-guard agent finish`: the agent explicitly ended its task. The current Handoff file was generated."
      : completionSource === "hook-claude-stop" || completionSource === "hook-codex-stop" || completionSource === "hook-codex-notify"
        ? locale === "ko-KR"
          ? `- \`dev-guard done\`: pass (${hookTriggerLabel(completionSource, locale)}가 자동으로 실행함). 현재 인수인계 파일이 생성되었습니다.`
          : `- \`dev-guard done\`: pass (triggered automatically by ${hookTriggerLabel(completionSource, locale)}). The current Handoff file was generated.`
        : completionSource === "watch-auto-finalize"
        ? locale === "ko-KR"
          ? "- 완료 이벤트가 `dev-guard watch`에 의해 자동으로 처리되었습니다 (`dev-guard done` CLI 명령이 실행된 것은 아닙니다)."
          : "- Completion event processed automatically by `dev-guard watch` (the `dev-guard done` CLI command itself was not run)."
        : completionSource === "dashboard-review-complete"
          ? locale === "ko-KR"
            ? "- 완료 이벤트가 Dashboard에서 자동으로 처리되었습니다 (`dev-guard done` CLI 명령이 실행된 것은 아닙니다)."
            : "- Completion event processed automatically from the Dashboard (the `dev-guard done` CLI command itself was not run)."
          : locale === "ko-KR"
            ? "- `dev-guard done`: 이번 세션에서 실행되지 않음. 기존에 기록된 상태에서 Handoff만 다시 생성했습니다."
            : "- `dev-guard done`: not run in this session. Handoff was regenerated from already-recorded state.";
  if (locale === "ko-KR") {
    return [
      doneLine,
      ...(recorded.length > 0 ? ["- 기록된 검증 결과 (Quality Report와 동일한 source):", ...recorded.map((line) => `  ${line}`)] : [`- 외부 검증 결과: ${handoffCopy[locale].noExecutedVerification}`]),
      ...planned.map((command) => `- 다음 세션에서 실행할 검증: \`${command}\``)
    ];
  }
  return [
    doneLine,
    ...(recorded.length > 0 ? ["- Recorded validation results (same source as the Quality Report):", ...recorded.map((line) => `  ${line}`)] : [`- External verification result: ${handoffCopy[locale].noExecutedVerification}`]),
    ...planned.map((command) => `- Verification to run next: \`${command}\``)
  ];
}

// Rollover-first: the resume prompt no longer tells the agent to re-run
// commands and re-open this handoff (that made agents re-read generated
// markdown after every turn); it points at a fresh thread + prepare_task_context.
function handoffResumePrompt(goal: string[], nextSteps: string[], files: string[], locale: DevGuardLocale, _constraints?: TaskConstraint[]): string {
  const cleanGoal = goal.map((line) => line.replace(/^- /, "")).find(isUsefulHandoffText) ?? (locale === "ko-KR" ? "목표 확인 필요" : "Goal needs confirmation");
  const fileText = files.slice(0, 3).map((file) => `\`${file}\``).join(", ") || (locale === "ko-KR" ? "변경 파일" : "changed files");
  const firstStep = nextSteps[0]?.replace(/^\d+\.\s*/, "").replace(/^먼저\s+/, "") ?? (locale === "ko-KR" ? "현재 Handoff를 확인합니다." : "Review the current Handoff.");
  if (locale === "ko-KR") {
    return [
      `이번 세션의 목표는 ${cleanGoal}`,
      ...(files.length > 0 ? [`이 작업의 변경 파일: ${fileText}`] : []),
      `다음 행동: ${firstStep}`,
      "이어서 작업하려면 새 agent thread에서 위 내용을 구체적인 task로 바꿔 `prepare_task_context`를 호출하고, 반환된 파일/range부터 읽으세요."
    ].join("\n");
  }
  return [
    `The current goal is: ${cleanGoal}`,
    ...(files.length > 0 ? [`Files changed by this task: ${fileText}`] : []),
    `Next action: ${firstStep}`,
    "To continue, open a fresh agent thread, turn this into a concrete task, call `prepare_task_context`, and start from the returned files/ranges."
  ].join("\n");
}

/**
 * Canonical one-line-per-result validation summary. Handoff, the
 * prepare_task_context result and the Next Prompt all render recorded
 * evidence through this one function (from the same qaResults object the
 * Quality Report rendered), so no document can claim "nothing recorded"
 * while another lists real results. FAIL/UNKNOWN first.
 */
export function canonicalValidationLines(qaResults: Record<string, QAExecutionResult> | undefined, limit: number): string[] {
  const rank = (status: string) => (status === "FAIL" ? 0 : status === "UNKNOWN" ? 1 : 2);
  return Object.values(qaResults ?? {})
    .sort((a, b) => rank(a.status) - rank(b.status) || Date.parse(b.completedAt) - Date.parse(a.completedAt))
    .slice(0, limit)
    .map((entry) => {
      const detail = entry.status === "PASS" ? entry.summary : entry.reason ?? entry.summary;
      return `- ${entry.kind ?? "CUSTOM"} ${entry.name}: ${entry.status}${detail ? ` — ${truncateLine(detail, 140)}` : ""}`;
    });
}

function formatCommandRunList(commands: string[]): string {
  return commands.map((command) => `\`${command}\``).join(", ");
}

function handoffVerificationCommands(quality: ParsedQuality, files: string[], constraints?: TaskConstraint[]): string[] {
  // Nothing task-scoped changed: recommending a full build/test is filler.
  if (files.length === 0) return [];
  const commands = new Set<string>();
  if (files.some((file) => /runtime-state\.ts$/.test(file))) {
    commands.add("pnpm run build");
    commands.add("dev-guard self-check");
    commands.add("dev-guard done");
    return filterCommandsByConstraints([...commands], constraints);
  }
  for (const command of quality.requiredVerification) commands.add(command);
  const filtered = filterCommandsByConstraints([...commands], constraints);
  if (filtered.length === 0 && !taskConstraintFlags(constraints).noFullRepoBuild) filtered.push("pnpm run build");
  return filtered;
}

function isRelevantHandoffReviewItem(item: string, files: string[]): boolean {
  if (files.some((file) => /runtime-state\.ts$/.test(file))) {
    return /handoff|quality report|보고서|인수|변경 범위|scope|문서|document/i.test(item) && !/api key|openai key|raw value|configured\/source/i.test(item);
  }
  return true;
}

function sanitizeHandoffText(value: string): string {
  return humanizeInternalSentence(value)
    .replace(/INTENT:\s*[^;\n]+;?\s*/gi, "")
    .replace(/SCOPE:\s*[^;\n]+;?\s*/gi, "")
    .replace(/confidence=\w+;?\s*/gi, "")
    .replace(/FLAGS:\s*[^;\n]+;?\s*/gi, "")
    .replace(/DRIFT:\s*\w+;?\s*/gi, "")
    .replace(/severity=\w+,?\s*/gi, "")
    .replace(/score=\d+,?\s*/gi, "")
    .replace(/alignment=\d+,?\s*/gi, "")
    .replace(/driftRisk=\d+,?\s*/gi, "")
    .replace(/semantic zone mismatch:[^;.\n]+;?\s*/gi, "")
    .replace(/low requirement similarity:[^;.\n]+;?\s*/gi, "")
    .replace(/conflicting domain:[^;.\n]+;?\s*/gi, "")
    .replace(/missing primary requirement domain;?\s*/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[;,\s-]+|[;,\s-]+$/g, "");
}

function isUsefulHandoffText(value: string): boolean {
  const clean = value.trim();
  return clean.length > 0
    && !/^(none|확인 필요|low|medium|high)$/i.test(clean)
    && !/^(INTENT|SCOPE|DRIFT):/i.test(clean)
    && !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z:?$/.test(clean);
}

function looksStaleHandoffTask(value: string, files: string[]): boolean {
  if (files.some((file) => /runtime-state\.ts$/.test(file)) && /api key|openai|raw key|configured\/source|config\/env key|missing or invalid keys|rule-based quality report|fallback/i.test(value)) {
    return true;
  }
  if (files.some((file) => /runtime-state\.ts$/.test(file)) && /regenerate the quality report|quality report.*first screen|what changed, what to do now/i.test(value) && !/handoff|인수/i.test(value)) {
    return true;
  }
  if (files.some((file) => /dashboard\.ts$/.test(file)) && /quality report intelligence|openai|api key/i.test(value)) {
    return true;
  }
  return false;
}

async function readRequiredText(root: string, path: string): Promise<RequiredText> {
  const content = await readTextFile(fromRoot(root, path));
  const missing = !content.trim();
  return {
    path,
    content: missing ? "확인 필요" : content,
    missing
  };
}

function parseQuality(markdown: string): ParsedQuality {
  return {
    verdict: firstSectionBulletAny(markdown, ["Verdict", "판정", "Final Verdict", "최종 판정"]) ?? extractQualityVerdict(markdown) ?? "확인 필요",
    why: extractSectionBulletsAny(markdown, ["Why", "판단 이유", "Why Review Is Needed", "왜 검토가 필요한가", "Why This Verdict", "왜 이 판정이 나왔는가"], 4),
    requiredVerification: extractSectionBulletsAny(markdown, ["Required Verification", "필요한 검증", "Verification To Run", "실행할 검증", "Next QA", "다음 QA"], 5),
    reviewItems: extractSectionBulletsAny(markdown, ["Additional Checks", "Review Items", "검토 권장 항목", "추가로 검토하면 좋은 점"], 6),
    blockedItems: extractSectionBulletsAny(markdown, ["Blocked Items", "먼저 해결해야 할 항목"], 6)
  };
}

/**
 * Builds the same ParsedQuality shape Handoff consumes, but directly from
 * the structured QualityReport object instead of re-parsing rendered
 * markdown prose. This is the authoritative path — Quality Report and
 * Handoff read the same QA facts from the same object, so they cannot
 * disagree the way a "render to text, then regex the text back out" round
 * trip could silently lose or reword facts. `parseQuality` (text parsing)
 * remains only as a backward-compatible fallback for a `.devguard/reports/`
 * state that predates the structured sidecar file.
 */
function parsedQualityFromReport(report: QualityReport): ParsedQuality {
  return {
    verdict: report.verdict,
    why: report.why,
    requiredVerification: report.requiredVerification,
    reviewItems: report.reviewItems.map((item) => item.title),
    blockedItems: report.checklist.filter((item) => item.status === "BLOCKED").map((item) => item.detail || item.label)
  };
}

function extractQualityVerdict(markdown: string): string | undefined {
  const match = markdown.match(/\b(PASS|NEEDS_REVIEW|BLOCKED)\b/);
  return match?.[1];
}

function extractNextTask(nextPrompt: string, tasks: string, state: string): string {
  const priority = firstSectionBullet(nextPrompt, "Next Task")?.replace(/^priority:\s*/i, "");
  if (priority && priority !== "none") return priority;
  const fromTasks = firstSectionBullet(tasks, "다음 작업") ?? firstSectionBullet(tasks, "진행 중");
  if (fromTasks && !/TODO|확인 필요/i.test(fromTasks)) return fromTasks;
  return summarizeFromState(state, "lastQualityNextAction") ?? "확인 필요";
}

function importantDecisions(decisions: string, candidates: string): string[] {
  const merged = [...extractDecisionLines(decisions), ...extractSectionBullets(candidates, "기록 후보", 5)];
  return [...new Set(merged.filter(isUsefulText))].slice(0, 6);
}

function summarizeFromState(stateJson: string, key: keyof ProjectState): string | undefined {
  try {
    const state = JSON.parse(stateJson) as ProjectState;
    const value = state[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

function extractSectionBullets(markdown: string, heading: string, limit: number): string[] {
  return extractSectionBulletsAny(markdown, [heading], limit);
}

function extractSectionBulletsAny(markdown: string, headings: string[], limit: number): string[] {
  const bulletPattern = /^(?:[-*]|\d+\.)\s+/;
  const bullets = sectionLinesAny(markdown, headings)
    .map((line) => line.trim())
    .filter((line) => bulletPattern.test(line))
    .map((line) => line.replace(bulletPattern, "").trim())
    .filter(isUsefulText);
  return bullets.length > 0 ? bullets.slice(0, limit) : ["확인 필요"];
}

function missingInputs(inputs: RequiredText[]): string[] {
  return inputs.filter((input) => input.missing).map((input) => `- ${input.path}: 확인 필요`);
}

function isUsefulText(value: string | undefined): value is string {
  return Boolean(value && value.trim() && value.trim() !== "none");
}

function isGeneratedRuntimePath(file: string): boolean {
  return (
    file === devguardPaths.runtime ||
    file === devguardPaths.state ||
    file === devguardPaths.history ||
    file.startsWith(`${devguardPaths.reportsDir}/`) ||
    file.startsWith(`${devguardPaths.promptsDir}/`) ||
    file.startsWith(`${devguardPaths.contextDir}/`) ||
    file.startsWith(`${devguardPaths.memoryDir}/`) ||
    file.startsWith(`${devguardPaths.logsDir}/`) ||
    file.startsWith(`${devguardPaths.hooksDir}/`) ||
    file.startsWith(".devguard/runs/") ||
    file === ".devguard/project-index.json" ||
    file === ".devguard/file-summaries.json" ||
    file === ".devguard/code-graph.json"
  );
}

function inferDecisionCandidates(input: { areas: string[]; changedFiles: string[]; judgments: string[]; summary: string }): string[] {
  const candidates = new Set<string>();
  if (input.changedFiles.some((file) => file.includes("watch"))) {
    candidates.add("watch는 파일 시스템 안정 후 자동 완료 처리를 수행하며, Stop Hook도 함께 지원한다.");
    candidates.add("watch는 polling fallback과 depth 제한을 지원한다.");
  }
  if (input.changedFiles.some((file) => file.includes("runtime-state"))) {
    candidates.add(".devguard/ runtime 문서는 자동 생성하되 기존 파일은 덮어쓰지 않는다.");
    candidates.add("done은 last-run뿐 아니라 history/report/prompt 산출물을 함께 생성한다.");
  }
  if (input.summary.includes("MIXED:")) {
    candidates.add("mixed intent는 즉시 실패가 아니라 drift 후보로 기록하고 다음 작업에서 확인한다.");
  }
  if (input.areas.includes("config")) {
    candidates.add("config/runtime 변경은 완료 전 build와 status 확인을 기본 검증으로 둔다.");
  }
  for (const judgment of input.judgments) {
    if (/auth|database|API|config/.test(judgment)) {
      candidates.add(`${judgment} 변경 시 architecture/decisions 문서 확인이 필요하다.`);
    }
  }
  return [...candidates].slice(0, 8);
}

function renderHistorySummary(records: HistoryRecord[]): string {
  const recent = records.slice(-5).reverse();
  const areaCounts = countItems(records.flatMap((record) => record.areas));
  const driftCounts = countItems(records.flatMap((record) => record.driftCandidates.filter((item) => item.toLowerCase().includes("drift"))));
  const testCounts = countItems(records.flatMap((record) => record.testCandidates));
  return [
    "# dev-guard History Summary",
    "",
    "## 최근 변경 흐름",
    ...formatBullets(recent.map((record) => `${record.timestamp} - ${record.inferredSummary}`)),
    "",
    "## 반복적으로 수정된 영역",
    ...formatBullets(formatCounts(areaCounts).slice(0, 8)),
    "",
    "## 누적 drift 후보",
    ...formatBullets(formatCounts(driftCounts).slice(0, 8)),
    "",
    "## 아직 테스트가 필요한 영역",
    ...formatBullets(formatCounts(testCounts).slice(0, 8)),
    "",
    "## 다음 작업 전 확인할 점",
    ...formatBullets(inferNextHistoryChecks(records))
  ].join("\n") + "\n";
}

function renderDecisionCandidates(input: { timestamp: string; summary: string; candidates: string[]; changedFiles: string[] }): string {
  return [
    "# Decision Candidates",
    "",
    `- generatedAt: ${input.timestamp}`,
    `- source: ${input.summary}`,
    "",
    "## 기록 후보",
    ...formatBullets(input.candidates.length > 0 ? input.candidates : ["이번 done 결과에서 새 결정 후보를 찾지 못함"]),
    "",
    "## 근거 파일",
    ...formatBullets(input.changedFiles.slice(0, 12))
  ].join("\n") + "\n";
}

function summarizeProjectContext(input: { projectMarkdown: string; architectureMarkdown: string; decisionsMarkdown: string }): ProjectContextSummary {
  return {
    projectPurpose: firstSectionBullet(input.projectMarkdown, "프로젝트 목적") ?? "확인 필요",
    currentGoal: firstSectionBullet(input.projectMarkdown, "현재 목표") ?? "확인 필요",
    notDoing: firstSectionBullet(input.projectMarkdown, "하지 않을 것") ?? "확인 필요",
    techStack: firstSectionBullet(input.architectureMarkdown, "기술 스택") ?? "확인 필요",
    structure: firstSectionBullet(input.architectureMarkdown, "주요 디렉토리") ?? "확인 필요",
    decisions: extractDecisionLines(input.decisionsMarkdown)
  };
}

function firstSectionBullet(markdown: string, heading: string): string | undefined {
  return firstSectionBulletAny(markdown, [heading]);
}

function firstSectionBulletAny(markdown: string, headings: string[]): string | undefined {
  const lines = sectionLinesAny(markdown, headings);
  const bullet = lines.map((line) => line.trim()).find((line) => /^[-*]\s+/.test(line) && !/TODO|확인 필요/i.test(line));
  return bullet?.replace(/^[-*]\s+/, "").trim();
}

function sectionLinesAny(markdown: string, headings: string[]): string[] {
  const lines = markdown.split(/\r?\n/);
  const headingSet = new Set(headings);
  const start = lines.findIndex((line) => headingSet.has(line.replace(/^#+\s*/, "").replace(/^\d+\.\s*/, "").trim()));
  if (start < 0) return [];
  const result: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3}\s+/.test(line)) break;
    result.push(line);
  }
  return result;
}

function extractDecisionLines(markdown: string): string[] {
  const lines = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^#|^\| --- |TODO/.test(line) && !/^\|\s*날짜\s*\|/.test(line));
  const meaningful = lines.filter((line) => /\|/.test(line) || /^[-*]\s+/.test(line)).slice(0, 5);
  return meaningful.length > 0 ? meaningful.map((line) => line.replace(/^[-*]\s+/, "")) : ["확인 필요"];
}

function inferFileRole(file: string): string {
  if (file.endsWith("package.json")) return "script/dependency config";
  if (file.endsWith("pnpm-lock.yaml") || file.endsWith("package-lock.json") || file.endsWith("yarn.lock")) return "lockfile/dependency snapshot";
  if (file === ".gitignore") return "generated artifacts exclusion";
  if (/\.mdx?$/.test(file)) return "documentation";
  if (/(\.test|\.spec)\.[tj]sx?$/.test(file)) return "test file";
  if (/app\/api|pages\/api|route\.[tj]s$/.test(file)) return "API/server route";
  if (/components|app|pages/.test(file)) return "UI/component surface";
  if (/config|tsconfig|vite|next\.config/.test(file)) return "build/runtime config";
  return "source file";
}

function buildRiskDetails(input: { judgments: string[]; changedFiles: string[]; areas: string[] }): RiskDetail[] {
  const relatedFiles = input.changedFiles.slice(0, 6);
  const risks = input.judgments.slice(0, 5).map((judgment) => ({
    content: judgment,
    relatedFiles,
    reason: riskReason(judgment, input.areas),
    checkMethod: riskCheckMethod(judgment, input.areas),
    decisionRule: riskDecisionRule(judgment)
  }));
  return risks.length > 0
    ? risks
    : [
        {
          content: "명시적 drift 후보 없음",
          relatedFiles,
          reason: "local heuristic에서 blocking 후보를 찾지 못함",
          checkMethod: "변경 파일을 직접 확인하고 검증 명령 실행",
          decisionRule: "검증 통과 시 추가 수정 없이 종료"
        }
      ];
}

function riskReason(judgment: string, areas: string[]): string {
  if (/mixed|drift/i.test(judgment)) return "여러 변경 의도가 섞였거나 현재 task와 다른 방향일 수 있음";
  if (/auth|database|API|config/.test(judgment)) return `${areas.join(", ")} 영역은 런타임 동작 영향이 클 수 있음`;
  if (/docs|문서/i.test(judgment)) return "코드 변경과 문서 상태가 어긋날 수 있음";
  return "rule-based check에서 확인 후보로 분류됨";
}

function riskCheckMethod(judgment: string, areas: string[]): string {
  if (/mixed|drift/i.test(judgment)) return "변경 파일이 하나의 작업 목표로 설명되는지 확인";
  if (areas.includes("config")) return "빌드와 CLI status를 실행해 설정 영향 확인";
  if (areas.includes("api")) return "API route 변경 diff와 호출 파일 확인";
  return "관련 파일 diff를 읽고 package scripts 기반 검증 명령 실행";
}

function riskDecisionRule(judgment: string): string {
  if (/high|drift/i.test(judgment)) return "현재 작업 목표와 직접 관련 없으면 수정/분리 후보";
  if (/docs|문서/i.test(judgment)) return "코드 동작 변경이면 update 후보 생성, 직접 원본 문서 수정 금지";
  return "검증 명령 통과와 관련 파일 일치 여부로 판단";
}

function chooseNextTask(input: {
  drift: "low" | "medium" | "high";
  judgments: string[];
  areas: string[];
  changedFiles: string[];
  testCandidates: string[];
}): NextTaskPlan {
  if (input.changedFiles.some((file) => file.includes("watch")) && input.judgments.some((item) => /EMFILE|watch|mixed/i.test(item))) {
    return nextTask("watch stability verification", "watch가 안정적으로 변경을 감지하고 EMFILE fallback 안내를 유지하는지 확인한다.", input);
  }
  if (input.changedFiles.some((file) => file.includes("runtime-state") || file.includes("prompt")) || input.judgments.some((item) => /prompt|history/i.test(item))) {
    return nextTask("handoff prompt quality", "next-codex-prompt.md가 다음 에이전트가 바로 작업할 수 있는 인수인계 문서인지 확인한다.", input);
  }
  if (input.testCandidates.length > 0 && input.drift !== "low") {
    return nextTask("verification before commit", "현재 변경을 추가 수정하기 전에 검증 명령을 실행하고 drift 후보를 정리한다.", input);
  }
  if (input.judgments.some((item) => /docs|문서/i.test(item))) {
    return nextTask("docs update candidate review", "문서 원본을 직접 수정하지 않고 update 후보가 필요한지 확인한다.", input);
  }
  return nextTask("final review", "변경 파일을 확인하고 빌드/status 결과 기준으로 커밋 가능 여부를 판단한다.", input);
}

function nextTask(title: string, goal: string, input: { changedFiles: string[]; areas: string[]; testCandidates: string[] }): NextTaskPlan {
  const likelyFiles = input.changedFiles.slice(0, 8);
  return {
    title,
    goal,
    scope: [`areas: ${input.areas.join(", ")}`, "현재 changed files 안에서만 최소 수정"],
    likelyFiles: likelyFiles.length > 0 ? likelyFiles : ["확인 필요"],
    doNotEdit: [`${devguardPaths.reportsDir}/*`, `${devguardPaths.promptsDir}/*`, devguardPaths.runtime, "관련 없는 product/source files"],
    success: ["검증 명령 통과", "drift 후보가 설명되거나 해소됨", "next-codex-prompt가 현재 변경과 일치"]
  };
}

function countItems(items: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items.filter(Boolean)) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  return counts;
}

function formatCounts(counts: Map<string, number>): string[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([item, count]) => `${item} (${count})`);
}

function inferNextHistoryChecks(records: HistoryRecord[]): string[] {
  const recent = records.slice(-5);
  const checks = new Set<string>();
  if (recent.some((record) => record.areas.includes("auth") || record.areas.includes("database") || record.areas.includes("api"))) {
    checks.add("auth/database/api 관련 변경은 architecture.md와 decisions.md 반영 여부 확인");
  }
  if (recent.some((record) => record.inferredSummary.includes("MIXED:"))) {
    checks.add("mixed intent가 누적되어 다음 작업 전 변경 범위 분리 여부 확인");
  }
  if (recent.some((record) => record.testCandidates.length > 0)) {
    checks.add("최근 작업의 테스트 후보 명령 실행 여부 확인");
  }
  checks.add(`다음 Codex 작업 전 ${devguardPaths.nextCodexPrompt} 확인`);
  return [...checks];
}

function projectTemplate(): string {
  return [
    "# Project",
    "",
    "## 프로젝트 목적",
    "- TODO",
    "",
    "## 핵심 사용자",
    "- TODO",
    "",
    "## 현재 목표",
    "- TODO",
    "",
    "## 하지 않을 것",
    "- TODO"
  ].join("\n") + "\n";
}

function architectureTemplate(): string {
  return [
    "# Architecture",
    "",
    "## 기술 스택",
    "- TODO",
    "",
    "## 주요 디렉토리",
    "- TODO",
    "",
    "## 인증/DB/API 구조",
    "- TODO",
    "",
    "## 외부 서비스",
    "- TODO"
  ].join("\n") + "\n";
}

function decisionsTemplate(): string {
  return [
    "# Decisions",
    "",
    "| 날짜 | 결정 | 이유 | 영향 |",
    "| --- | --- | --- | --- |",
    "| TODO | TODO | TODO | TODO |"
  ].join("\n") + "\n";
}

function tasksTemplate(): string {
  return [
    "# Tasks",
    "",
    "## 진행 중",
    "- TODO",
    "",
    "## 다음 작업",
    "- TODO",
    "",
    "## 보류",
    "- TODO",
    "",
    "## 완료",
    "- TODO"
  ].join("\n") + "\n";
}
