/**
 * Which Git work was done inside a DevGuard task, and which was not.
 *
 * Git activity stays an independent fact stream (git-activity.ts: never a
 * task, outcome or validation). This projection only answers, for the agent
 * starting the next task, "was there Git work no DevGuard task accounts
 * for?" — e.g. a ChatGPT web "Local Work" session that committed in a
 * linked worktree without ever calling DevGuard.
 *
 * A Git change belongs to a task only by observation, never by time alone:
 * it happened while the task was open AND (for a linked worktree) the task's
 * own commands ran in that worktree (TASK_CLOSED.observedWorktrees, read
 * from the task's transcript). Main-tree changes during a main-tree task are
 * the task's. A change while a task was open in a worktree its commands did
 * not touch is someone else's work. A change while a task was open whose
 * commands could not be observed is UNKNOWN, never claimed either way.
 */
import type { FoldedGitActivity, FoldedGitState, GitActivityKind } from "./git-activity.js";

/** The task facts this needs (structural: FoldedTask satisfies it). */
export interface AttributionTask {
  taskId: string;
  startedAt: string;
  closedAt?: string;
  /** Execution worktree key; absent = the main working tree. */
  worktree?: string;
  closed?: { observedWorktrees?: ReadonlyArray<{ worktree: string }> };
}

export type GitAttribution = "TASK" | "UNTASKED" | "UNKNOWN";

/** Git work (not discoveries, moves or clean-ups). */
const WORK_KINDS: ReadonlySet<GitActivityKind> = new Set<GitActivityKind>(["COMMITS_ADDED", "BRANCH_SWITCHED", "HEAD_DETACHED", "HEAD_REWRITTEN", "WORKTREE_DIRTY"]);

/** Hook/finalization lag: a commit seconds after `done` still belongs to the task that made it. */
const CLOSE_SLACK_MS = 2 * 60_000;
const LIMITS = { worktrees: 4 } as const;

export interface UntaskedWorktreeWork {
  path: string;
  commits: number;
  branchSwitches: number;
  /** Uncommitted-changes observations (`git status` showed edits). */
  edits: number;
  firstAt: string;
  lastAt: string;
  /** The branch the worktree is on now (when known). */
  branch?: string;
}

export interface UntaskedGitWork {
  /** Activity at/after this instant was considered. */
  since: string;
  worktrees: UntaskedWorktreeWork[];
  /** Worktrees beyond the listed ones. */
  more?: number;
  /** Activity during a task whose own commands could not be observed: not claimed either way. */
  unknown?: number;
  note: string;
}

export const UNTASKED_GIT_WORK_NOTE =
  "Git work in separate worktrees that no DevGuard task accounts for (no task was open, or the open task's own commands never ran in that worktree) — e.g. an agent that never called DevGuard. Observed by Git only: who did it and whether it was checked is unknown. Inspect it before building on it.";

function gitTime(entry: FoldedGitActivity): string | undefined {
  return entry.occurredAt ?? (entry.mode === "LIVE" ? entry.observedAt : undefined);
}

/** How one Git activity relates to the tasks. */
export function attributeGitEntry(entry: FoldedGitActivity, tasks: readonly AttributionTask[], mainKeys: ReadonlySet<string>, now = Date.now()): GitAttribution {
  const at = gitTime(entry);
  if (!at) return "UNKNOWN";
  const atMs = Date.parse(at);
  let unknown = false;
  for (const task of tasks) {
    const start = Date.parse(task.startedAt);
    const end = task.closedAt ? Date.parse(task.closedAt) + CLOSE_SLACK_MS : now;
    if (!(atMs >= start && atMs <= end)) continue;
    const taskTree = task.worktree ?? "";
    if (taskTree ? taskTree === entry.worktree : mainKeys.has(entry.worktree)) return "TASK";
    const observed = task.closed?.observedWorktrees;
    if (observed?.some((worktree) => worktree.worktree === entry.worktree)) return "TASK";
    // Still open, or closed without an observable transcript: cannot say.
    if (!task.closedAt || observed === undefined) unknown = true;
  }
  if (unknown) return "UNKNOWN";
  return "UNTASKED";
}

/**
 * Git work since `since` that no DevGuard task accounts for, grouped by
 * worktree (newest first, bounded). Undefined when there is none — the
 * prepare payload then says nothing.
 */
export function untaskedGitWork(git: FoldedGitState | undefined, tasks: readonly AttributionTask[], since: string, now = Date.now()): UntaskedGitWork | undefined {
  if (!git?.recent.length) return undefined;
  const mainKeys = new Set(git.worktrees.filter((worktree) => worktree.kind === "MAIN").map((worktree) => worktree.key));
  const branches = new Map(git.worktrees.map((worktree) => [worktree.key, worktree.branch]));
  const groups = new Map<string, UntaskedWorktreeWork>();
  let unknown = 0;
  for (const entry of git.recent) {
    // Separate worktrees only: main-tree commits between tasks are the
    // person's own everyday Git use, not work an agent left unaccounted.
    if (!WORK_KINDS.has(entry.activity) || mainKeys.has(entry.worktree)) continue;
    const at = gitTime(entry);
    if (!at || at < since) continue;
    const attribution = attributeGitEntry(entry, tasks, mainKeys, now);
    if (attribution === "TASK") continue;
    if (attribution === "UNKNOWN") {
      unknown += 1;
      continue;
    }
    const group = groups.get(entry.worktree) ?? { path: entry.path, commits: 0, branchSwitches: 0, edits: 0, firstAt: at, lastAt: at, ...(branches.get(entry.worktree) ? { branch: branches.get(entry.worktree) } : {}) };
    if (entry.activity === "COMMITS_ADDED") group.commits += entry.count ?? 1;
    else if (entry.activity === "WORKTREE_DIRTY") group.edits += 1;
    else group.branchSwitches += 1;
    if (at < group.firstAt) group.firstAt = at;
    if (at > group.lastAt) group.lastAt = at;
    groups.set(entry.worktree, group);
  }
  if (groups.size === 0) return undefined;
  const sorted = [...groups.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return {
    since,
    worktrees: sorted.slice(0, LIMITS.worktrees),
    ...(sorted.length > LIMITS.worktrees ? { more: sorted.length - LIMITS.worktrees } : {}),
    ...(unknown ? { unknown } : {}),
    note: UNTASKED_GIT_WORK_NOTE
  };
}
