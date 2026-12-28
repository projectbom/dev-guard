/**
 * Git Activity visibility (P0-1 / U3): one reading of
 *   - the watch's process record + heartbeat  → Watcher / Git Observer state
 *   - the ledger's Git fold (FoldedState.git) → Git Activity
 *   - the current-state projection             → Current DevGuard Task
 * formatted for `dev-guard status`, the dashboard and prepare_task_context.
 * All three use the same functions on the same sources, so they cannot
 * disagree; none of them queries Git.
 *
 * External Git activity is never a DevGuard task fact: these surfaces show
 * it beside the task, never as its progress, completion or QA result.
 */
import { fromRoot, readTextFilePrefix } from "./fs.js";
import { GIT_UNCOMMITTED_NOTE, projectGitActivity, type GitActivityView, type GitUncommittedView } from "./git-activity.js";
import { GitLedgerTail } from "./git-watch.js";
import { HOOK_SCRIPT_VERSION } from "./hooks.js";
import { devguardPaths } from "./paths.js";
import type { ProjectStateView } from "./project-state.js";
import { readRuntimeState } from "./runtime-state.js";
import { assessGitObserver, installedBuild, readWatchProcessRecord, type GitObserverAssessment } from "./watch-process.js";

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Hook script marker of the installed scripts (the lowest one when they differ). Undefined when no script is installed. */
export async function readHookScriptVersion(root: string): Promise<{ installed: string; expected: string } | undefined> {
  const versions: number[] = [];
  for (const path of [devguardPaths.claudeHook, devguardPaths.codexHook]) {
    const prefix = await readTextFilePrefix(fromRoot(root, path), 2048).catch(() => undefined);
    if (prefix === undefined) continue;
    const match = /dev-guard-hook-script: v(\d+)/.exec(prefix);
    versions.push(match ? Number(match[1]) : 0);
  }
  if (versions.length === 0) return undefined;
  const lowest = Math.min(...versions);
  return { installed: lowest > 0 ? `v${lowest}` : "unmarked (pre-v1)", expected: `v${HOOK_SCRIPT_VERSION}` };
}

export async function readGitObserverAssessment(root: string, now = Date.now()): Promise<GitObserverAssessment> {
  const [runtime, record, hookScript] = await Promise.all([readRuntimeState(root), readWatchProcessRecord(root), readHookScriptVersion(root)]);
  return assessGitObserver({ now, runtime, ...(record ? { record } : {}), installed: installedBuild(), ...(hookScript ? { hookScript } : {}) });
}

/**
 * The live Git activity view: the ledger's Git fold right now (the watch
 * appends between task events, so current.json can lag), projected by the
 * same function that fills current.json's `gitActivity`. Pass a long-lived
 * tail (dashboard) to read only appended bytes.
 */
export async function readLiveGitActivity(root: string, tail: GitLedgerTail = new GitLedgerTail(root)): Promise<GitActivityView | undefined> {
  return projectGitActivity(await tail.sync());
}

// --- shared wording -----------------------------------------------------------------

export function ago(iso: string | undefined, now: number): string {
  if (!iso) return "never";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown";
  if (ms < 0) return iso;
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function worktreeSummary(view: GitActivityView | undefined): string {
  if (!view) return "none recorded";
  const kinds = (["MAIN", "LINKED", "CLONE"] as const).filter((kind) => view.worktrees.byKind[kind]).map((kind) => `${kind} ${view.worktrees.byKind[kind]}`);
  const lost = [view.worktrees.missing ? `${view.worktrees.missing} missing` : "", view.worktrees.inaccessible ? `${view.worktrees.inaccessible} inaccessible` : ""].filter(Boolean);
  return `${view.worktrees.total} (${kinds.join(", ")}${lost.length ? `; ${lost.join(", ")}` : ""})`;
}

function latestLine(view: GitActivityView): string | undefined {
  const top = view.recent[0];
  if (!top) return view.latestActivityAt;
  return `${top.timeKnown ? top.at : `time unknown (recorded ${top.observedAt})`} — ${top.activity}${top.count !== undefined ? ` ×${top.count}` : ""} in ${top.path} (${top.mode})`;
}

/** Why an empty Git Activity section is not proof that nothing happened. */
function absenceQualifier(assessment: GitObserverAssessment): string {
  switch (assessment.observer.state) {
    case "RUNNING":
      return "";
    case "DISABLED":
      return " — the Git Observer is DISABLED, so this does not mean there was no Git activity";
    default:
      return ` — the Git Observer is ${assessment.observer.state}, so this does not mean there was no Git activity`;
  }
}

// --- what can be seen at all ----------------------------------------------------------

export type ScopeState = "OBSERVED" | "DEGRADED" | "DISABLED" | "STOPPED" | "UNKNOWN" | "NOT_OBSERVABLE" | "VERIFIED_ONLY";

export interface ObservationScopeEntry {
  scope: string;
  state: ScopeState;
  detail: string;
}

/**
 * What this machine's DevGuard can see, whoever does the work (Claude, Codex,
 * ChatGPT web, a person — never guessed). Observed Activity = file edits, Git
 * state, commits; Verified Activity = what a Hook / MCP call reported (task,
 * validation). Work that never reaches a local Git worktree or the watched
 * files is NOT_OBSERVABLE: absence there is not evidence of anything.
 */
export function observationScope(assessment: GitObserverAssessment): ObservationScopeEntry[] {
  const { watcher, fileWatcher, observer } = assessment;
  const off = (state: ScopeState): boolean => state !== "OBSERVED";
  const fileState: ScopeState = watcher.state !== "RUNNING" ? (watcher.state === "STOPPED" ? "STOPPED" : "UNKNOWN") : fileWatcher.state === "READY" ? "OBSERVED" : fileWatcher.state === "DEGRADED" ? "DEGRADED" : "UNKNOWN";
  const gitState: ScopeState = observer.state === "RUNNING" || observer.state === "ENABLED" ? "OBSERVED" : observer.state === "DEGRADED" ? "DEGRADED" : observer.state === "DISABLED" ? "DISABLED" : observer.state === "STOPPED" ? "STOPPED" : "UNKNOWN";
  const uncommitted = observer.uncommitted;
  const unchecked = observer.coverage?.uncommittedNeverChecked ?? 0;
  const dirtyState: ScopeState = gitState !== "OBSERVED" ? gitState : !uncommitted ? "UNKNOWN" : unchecked > 0 ? "DEGRADED" : "OBSERVED";
  return [
    {
      scope: "Main worktree edits (file watcher)",
      state: fileState,
      detail: off(fileState) ? fileWatcher.reason : "pending files of the current task; auto-finalize only from these"
    },
    {
      scope: "Main + linked worktrees: commits, branch switches, HEAD rewrites (Git Observer)",
      state: gitState,
      detail: off(gitState) ? observer.reason : "from Git's reflogs and worktree list"
    },
    {
      scope: "Separate worktrees: uncommitted changes (git status)",
      state: dirtyState,
      detail: dirtyState === "OBSERVED" && uncommitted
        ? uncommitted.mode === "fs-events"
          ? `checked when an edit is signalled (${uncommitted.signalWatches} worktree watch(es)); ${uncommitted.checks} check(s) so far`
          : `checked on a slow periodic cadence (no edit signal here); ${uncommitted.checks} check(s) so far`
        : dirtyState === "UNKNOWN" && gitState === "OBSERVED"
          ? "the running watch does not report it (it predates this build)"
          : gitState === "OBSERVED"
            ? `${unchecked} separate worktree(s) not checked yet; they are checked in turn`
            : observer.reason
    },
    {
      scope: "Plain copies without Git inside the project",
      state: fileState === "OBSERVED" ? "OBSERVED" : fileState,
      detail: "only inside the file watcher's scope (not watch.exclude, not verified caches), as main-worktree edits"
    },
    {
      scope: "Cloud-only work (ChatGPT web / Codex cloud, a remote branch not on this Mac)",
      state: "NOT_OBSERVABLE",
      detail: "seen only once it lands in a local Git worktree or a watched file; until then nothing is recorded and nothing is inferred"
    },
    {
      scope: "Task owner, QA PASS, deployment",
      state: "VERIFIED_ONLY",
      detail: "only from Hook / MCP reports (prepare_task_context, record_validation_result, done) — never from observed activity"
    }
  ];
}

function uncommittedLine(entry: GitUncommittedView, now: number): string {
  const parts = entry.truncated
    ? ["more changes than git status output could hold"]
    : [`${entry.files} file(s)`, [entry.staged ? `${entry.staged} staged` : "", entry.unstaged ? `${entry.unstaged} unstaged` : "", entry.untracked ? `${entry.untracked} untracked` : "", entry.conflicted ? `${entry.conflicted} conflicted` : ""].filter(Boolean).join(", ")].filter(Boolean);
  return `${entry.kind} ${entry.path}: ${parts.join(" — ")}${entry.sample?.length ? ` (${clip(entry.sample.slice(0, 3).join(", "), 120)}${entry.files > 3 ? ", …" : ""})` : ""}, seen ${ago(entry.observedAt, now)}`;
}

export type DevGuardTaskState = { state: "OPEN" | "NONE"; task?: string; startedAt?: string; lastClosedAt?: string };

export function devguardTaskState(view: ProjectStateView | undefined): DevGuardTaskState {
  const task = view?.task;
  if (task && !task.closedAt) return { state: "OPEN", task: clip(task.task, 160), startedAt: task.startedAt };
  return { state: "NONE", ...(task?.closedAt ? { lastClosedAt: task.closedAt } : {}) };
}

// --- dev-guard status ------------------------------------------------------------------

export function gitStatusLines(assessment: GitObserverAssessment, view: GitActivityView | undefined, task: DevGuardTaskState, now = Date.now()): string[] {
  const { watcher, observer, versions } = assessment;
  const lines: string[] = ["Watcher", `  State: ${watcher.state}${watcher.state === "RUNNING" ? "" : ` — ${watcher.reason}`}`];
  lines.push(`  Last heartbeat: ${watcher.heartbeatAt ? ago(watcher.heartbeatAt, now) : "never"}`);
  if (watcher.pid) lines.push(`  PID: ${watcher.pid}${watcher.startedAt ? ` (started ${watcher.startedAt})` : ""}`);
  const { fileWatcher } = assessment;
  if (watcher.state === "RUNNING") {
    lines.push(`  File watcher: ${fileWatcher.state} — ${fileWatcher.reason}`);
    if (fileWatcher.cacheExclusions || fileWatcher.separateTrees) {
      lines.push(`  Not entered: ${[fileWatcher.cacheExclusions ? `${fileWatcher.cacheExclusions} verified cache dir(s)` : "", fileWatcher.separateTrees ? `${fileWatcher.separateTrees} separate Git tree(s)` : ""].filter(Boolean).join(", ")}`);
    }
    if (fileWatcher.excludedPaths?.length) {
      lines.push(`  Not watched (watch.exclude): ${fileWatcher.excludedPaths.join(", ")} — the watch does not see edits there; the Git observer records only commits of Git worktrees`);
    }
  }
  lines.push(`  Installed CLI version: ${versions.installed}${versions.installedBuiltAt ? ` (built ${versions.installedBuiltAt})` : ""}`);
  if (watcher.state === "RUNNING") {
    lines.push(`  Running Watch version: ${versions.running}${versions.runningBuiltAt ? ` (built ${versions.runningBuiltAt})` : ""}`);
    lines.push(`  Watch build current: ${versions.outdated === "NO" ? "YES" : versions.outdated === "YES" ? "NO" : "UNKNOWN"} — ${versions.reason}`);
  }
  if (versions.hookScript) lines.push(`  Hook version: ${versions.hookScript.installed} (this build writes ${versions.hookScript.expected})`);
  for (const notice of assessment.notices) lines.push(`  ! ${notice}`);

  lines.push("", "Git Observer", `  State: ${observer.state} — ${observer.reason}`);
  if (observer.state !== "DISABLED" && observer.state !== "UNKNOWN" && observer.state !== "STOPPED") {
    lines.push(`  Last successful poll: ${ago(observer.lastPollAt, now)}${observer.lastCheckAt && observer.lastCheckAt !== observer.lastPollAt ? ` (last check ${ago(observer.lastCheckAt, now)})` : ""}`);
    if (observer.intervalMs) lines.push(`  Poll interval: ${observer.intervalMs >= 1000 ? `${Math.round(observer.intervalMs / 1000)}s` : `${observer.intervalMs}ms`}`);
    if (observer.lastFailureAt) lines.push(`  Last failure: ${ago(observer.lastFailureAt, now)}${observer.lastError ? ` — ${clip(observer.lastError, 160)}` : ""}`);
    if (observer.lastWarning) lines.push(`  Warning: ${clip(observer.lastWarning, 160)}`);
    if (observer.uncommitted) {
      lines.push(`  Uncommitted checks: ${observer.uncommitted.mode === "fs-events" ? `on edit signals (${observer.uncommitted.signalWatches} worktree watch(es))` : "periodic fallback"}; ${observer.uncommitted.checks} check(s)${observer.uncommitted.lastCheckAt ? `, last ${ago(observer.uncommitted.lastCheckAt, now)}` : ""}`);
    }
  }
  const { coverage } = observer;
  if (coverage) {
    lines.push(`  Coverage: ${coverage.observed} of ${coverage.registered} registered worktree(s) read by this watch; never read ${coverage.neverObserved}, waiting ${coverage.waiting}, failing ${coverage.failing}${coverage.inaccessible ? `, not readable ${coverage.inaccessible}` : ""}${coverage.omitted ? `, past the bound ${coverage.omitted}` : ""}`);
    if (coverage.newestObservedAt) lines.push(`  History last read: newest ${ago(coverage.newestObservedAt, now)}, oldest ${ago(coverage.oldestObservedAt, now)} (unchanged worktrees are checked by file stats at every poll)`);
    if (coverage.waitingPaths.length) lines.push(`  Waiting: ${coverage.waitingPaths.join(", ")}${coverage.waiting > coverage.waitingPaths.length ? `, … (+${coverage.waiting - coverage.waitingPaths.length})` : ""}`);
    for (const entry of coverage.errors) lines.push(`  Failed: ${entry.path} — ${clip(entry.error, 140)} (${ago(entry.at, now)})`);
    if (observer.uncommitted) lines.push(`  Uncommitted checks: never checked ${coverage.uncommittedNeverChecked} separate worktree(s)${coverage.oldestUncommittedCheckAt ? `; oldest check ${ago(coverage.oldestUncommittedCheckAt, now)}` : ""}`);
  } else if (observer.state === "RUNNING" || observer.state === "DEGRADED") {
    lines.push("  Coverage: UNKNOWN — the running watch does not report it (it predates this build)");
  }
  lines.push(`  Registered worktrees: ${worktreeSummary(view)}`);

  lines.push("", "Observation scope");
  for (const entry of observationScope(assessment)) lines.push(`  ${entry.state}: ${entry.scope} — ${entry.detail}`);

  lines.push("", "Git Activity");
  if (!view || (view.activityCount === 0 && (view.uncommitted ?? []).length === 0)) {
    lines.push(`  Latest activity: none recorded${absenceQualifier(assessment)}`);
  } else {
    lines.push(`  Latest activity: ${latestLine(view) ?? "unknown"}`);
  }
  if (view) {
    lines.push(`  Uncommitted changes: ${(view.uncommitted ?? []).length === 0 ? "none seen in separate worktrees" : `${(view.uncommitted ?? []).length} separate worktree(s)`}`);
    for (const entry of view.uncommitted ?? []) lines.push(`    - ${uncommittedLine(entry, now)}`);
    if ((view.uncommitted ?? []).length) lines.push(`    ${GIT_UNCOMMITTED_NOTE}`);
    lines.push(`  Commits observed: ${view.counts.commits}`);
    lines.push(`  Branch switches: ${view.counts.branchSwitches}`);
    if (view.counts.rewrites) lines.push(`  History rewrites: ${view.counts.rewrites}`);
    lines.push(`  Last recorded: ${view.lastObservedAt ? `${view.lastObservedAt} (${ago(view.lastObservedAt, now)})` : "never"}`);
    lines.push("  Source: GIT");
    lines.push(`  Evidence: ${view.evidence} (observed activity, not verified activity)`);
    lines.push(`  Task association: ${view.taskAssociation}`);
    lines.push(`  Observation mode: ${view.observationMode}${view.observationMode === "BACKFILL" ? " (reconstructed from Git's records afterwards — not seen live)" : ` (${view.counts.live} live, ${view.counts.backfill} backfilled)`}`);
    for (const worktree of view.worktrees.list) {
      lines.push(`  - ${worktree.kind} ${worktree.path}: ${worktree.status === "PRESENT" ? "" : `${worktree.status}, `}${worktree.detached ? "detached HEAD" : worktree.branch ? worktree.branch.replace(/^refs\/heads\//, "") : "branch unknown"}${worktree.head ? ` @ ${worktree.head.slice(0, 9)}` : ""}${worktree.lastActivityAt ? `, last ${worktree.lastActivityAt}` : ""}`);
    }
    lines.push(`  Note: ${view.note}`);
  }

  lines.push("", "Current DevGuard Task", `  State: ${task.state}${task.state === "OPEN" && task.task ? ` — ${task.task}` : ""}`);
  if (task.state === "NONE" && task.lastClosedAt) lines.push(`  Last task closed: ${task.lastClosedAt}`);
  if (view?.activityCount || (view?.uncommitted ?? []).length) lines.push("  Git activity above is not part of this task's progress, completion or validation.");
  return lines;
}

// --- prepare_task_context ---------------------------------------------------------------

export interface AgentGitActivity {
  note: string;
  worktrees: string;
  commits: number;
  branchSwitches: number;
  rewrites?: number;
  latest?: string;
  /** Separate worktrees with uncommitted changes (work in progress — not committed, not a completion). */
  uncommitted?: string[];
  observationMode: "BACKFILL" | "LIVE";
  evidence: "OBSERVED";
  taskAssociation: "UNKNOWN";
  observer: string;
}

/** The prepare_task_context `gitActivity` block: only when Git work was actually recorded. Never linked to the new task. */
export function agentGitActivity(view: GitActivityView | undefined, assessment: GitObserverAssessment | undefined, now = Date.now()): AgentGitActivity | undefined {
  if (!view || (view.activityCount === 0 && (view.uncommitted ?? []).length === 0)) return undefined;
  const latest = latestLine(view);
  return {
    note: `Git activity observed outside DevGuard tasks. ${view.note}${view.observationMode === "BACKFILL" ? " Reconstructed afterwards (BACKFILL), not seen live." : ""}`,
    worktrees: worktreeSummary(view),
    commits: view.counts.commits,
    branchSwitches: view.counts.branchSwitches,
    ...(view.counts.rewrites ? { rewrites: view.counts.rewrites } : {}),
    ...(latest ? { latest: clip(latest, 200) } : {}),
    ...((view.uncommitted ?? []).length ? { uncommitted: (view.uncommitted ?? []).slice(0, 4).map((entry) => clip(uncommittedLine(entry, now), 200)) } : {}),
    observationMode: view.observationMode,
    evidence: "OBSERVED",
    taskAssociation: "UNKNOWN",
    observer: assessment ? `${assessment.observer.state}${assessment.observer.state === "RUNNING" ? "" : ` — ${clip(assessment.observer.reason, 140)}`}` : "UNKNOWN"
  };
}

// --- dashboard ---------------------------------------------------------------------------

export interface DashboardGitActivity {
  watcher: GitObserverAssessment["watcher"]["state"];
  fileWatcher: GitObserverAssessment["fileWatcher"]["state"];
  fileWatcherReason: string;
  excludedPaths?: string[];
  observer: GitObserverAssessment["observer"]["state"];
  observerReason: string;
  lastPollAt?: string;
  lastFailureAt?: string;
  lastError?: string;
  lastWarning?: string;
  versions: { installed: string; running: string; outdated: GitObserverAssessment["versions"]["outdated"] };
  notices: string[];
  worktrees: string;
  activity?: GitActivityView;
  /** One line per separate worktree with uncommitted changes (same wording as status). */
  uncommitted: string[];
  /** What can be seen at all (same entries as status). */
  scope: ObservationScopeEntry[];
  /** Same sentence as status when nothing is recorded. */
  absence?: string;
  /** How much of what is registered the running watch has observed. */
  coverage?: GitObserverAssessment["observer"]["coverage"];
}

export function dashboardGitActivity(view: GitActivityView | undefined, assessment: GitObserverAssessment, now = Date.now()): DashboardGitActivity {
  const { observer } = assessment;
  return {
    watcher: assessment.watcher.state,
    fileWatcher: assessment.fileWatcher.state,
    fileWatcherReason: assessment.fileWatcher.reason,
    ...(assessment.fileWatcher.excludedPaths?.length ? { excludedPaths: assessment.fileWatcher.excludedPaths } : {}),
    observer: observer.state,
    observerReason: observer.reason,
    ...(observer.coverage ? { coverage: observer.coverage } : {}),
    ...(observer.lastPollAt ? { lastPollAt: observer.lastPollAt } : {}),
    ...(observer.lastFailureAt ? { lastFailureAt: observer.lastFailureAt } : {}),
    ...(observer.lastError ? { lastError: clip(observer.lastError, 200) } : {}),
    ...(observer.lastWarning ? { lastWarning: clip(observer.lastWarning, 200) } : {}),
    versions: { installed: assessment.versions.installed, running: assessment.versions.running, outdated: assessment.versions.outdated },
    notices: assessment.notices,
    worktrees: worktreeSummary(view),
    ...(view ? { activity: view } : {}),
    uncommitted: (view?.uncommitted ?? []).map((entry) => uncommittedLine(entry, now)),
    scope: observationScope(assessment),
    ...(!view || (view.activityCount === 0 && (view.uncommitted ?? []).length === 0) ? { absence: `none recorded${absenceQualifier(assessment)}` } : {})
  };
}
