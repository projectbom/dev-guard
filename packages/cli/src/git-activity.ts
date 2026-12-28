/**
 * Git activity in the project ledger (pure: types + reducer, no I/O).
 *
 * `GIT_ACTIVITY_OBSERVED` events record what Git itself shows happened in the
 * repository and its worktrees — whoever did it (Claude, Codex, ChatGPT web,
 * a person). They are an independent fact stream: the fold keeps them in
 * `FoldedState.git` and they never create, close, pass or link a task.
 *
 *   LIVE      the change happened while this observer was running and was
 *             seen by its next poll.
 *   BACKFILL  reconstructed afterwards from Git's own records (reflog) — the
 *             first poll of an observer, or catch-up after DevGuard was down.
 *
 * Identity never depends on when DevGuard looked: a reflog-derived activity
 * is named by its reflog entry (worktree, old, new, Git timestamp, message,
 * same-tuple ordinal); a worktree state change by the state it left. The
 * per-worktree read-through cursor travels inside the events themselves, so
 * it only advances when the append that carries it succeeded, and every
 * checkpoint carries it forward.
 */

export const GIT_ACTIVITY_KINDS = [
  "WORKTREE_DISCOVERED",
  "COMMITS_ADDED",
  "BRANCH_SWITCHED",
  "HEAD_DETACHED",
  "HEAD_REWRITTEN",
  "WORKTREE_MOVED",
  "WORKTREE_MISSING",
  "WORKTREE_RESTORED",
  "WORKTREE_INACCESSIBLE",
  "WORKTREE_DIRTY",
  "WORKTREE_CLEAN"
] as const;
export type GitActivityKind = (typeof GIT_ACTIVITY_KINDS)[number];
export type GitObservationMode = "LIVE" | "BACKFILL";
export type GitWorktreeKind = "MAIN" | "LINKED" | "CLONE";
export type GitWorktreeStatus = "PRESENT" | "MISSING" | "INACCESSIBLE";
/**
 * Where the observation came from. HEAD_COMPARE = no usable reflog: only the
 * before/after HEAD is known. GIT_STATUS = `git status` of a separate
 * worktree: uncommitted changes as Git sees them at that moment.
 */
export type GitActivitySource = "REFLOG" | "HEAD_COMPARE" | "WORKTREE_LIST" | "FILESYSTEM" | "GIT_STATUS";

/** Bounds: the fold (and therefore every checkpoint) stays small. */
export const GIT_LIMITS = {
  /**
   * Worktrees whose read-through cursor is kept. It must hold every
   * registered worktree: one that is dropped is "discovered" again at the
   * next poll and its cursor is lost (before 0.17.1 this was 64).
   */
  worktrees: 2000,
  /** Of those, removed / pruned ones kept for the record. */
  missingWorktrees: 128,
  seenCommits: 1000,
  recent: 50,
  checkpointRecent: 20,
  /** Activity ids of reflog-derived events remembered per worktree (duplicate guard for same-second entries). */
  recentIds: 16,
  commitDetails: 50,
  commitCount: 500,
  subject: 100,
  branch: 120,
  path: 160,
  reason: 160,
  operation: 40,
  /** Paths named per uncommitted-changes observation (the counts stay exact). */
  uncommittedSample: 8
} as const;

/**
 * Uncommitted changes of one separate worktree, as `git status` showed them.
 * An observation only: never a task, a completion or a validation. `digest`
 * names the set of changed paths and their status codes (not file contents),
 * so the same edits seen twice — by a restarted watch, or a second look —
 * are one observation.
 */
export interface GitUncommittedSummary {
  state: "DIRTY" | "CLEAN";
  /** Changed paths (staged ∪ unstaged ∪ untracked ∪ conflicted). */
  files: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  /** A few of the changed paths, relative to that worktree. */
  sample?: string[];
  digest: string;
  /** `git status` output exceeded its bound: changes exist, counts are unknown (0). */
  truncated?: boolean;
}

export interface GitCommitRef {
  sha: string;
  subject?: string;
  /** Git's time for the entry that added it (reflog time), ISO. */
  at?: string;
}

/** Read-through position in one worktree's HEAD reflog. */
export interface GitReflogCursor {
  entryId: string;
  /** The entry's own Git timestamp (ISO, second resolution). */
  at: string;
}

export interface GitWorktreeRef {
  /** `${repo}/${admin}` — stable across moves (admin = "main" or the .git/worktrees/<name> entry). */
  key: string;
  /** Repository id: hash of the common git dir (project-relative when inside the project). */
  repo: string;
  kind: GitWorktreeKind;
  /** Display path: project-relative, or `<outside>/<basename>` — never an absolute external path. */
  path: string;
  /**
   * Project lineage for commit de-duplication (0.15): an independent clone of
   * the same project carries the primary repository's id, so a commit made
   * in the clone and later fetched or pulled into the main checkout is
   * counted once. Absent = `repo` (main, linked worktrees, older events).
   */
  lineage?: string;
}

export interface GitBackfillSummary {
  /** The time range actually examined (window ∩ available reflog). */
  window: { since: string; until: string };
  /** REFLOG: entries read; NO_REFLOG: nothing to reconstruct from. */
  coverage: "REFLOG" | "NO_REFLOG";
  reflogEntries: number;
  /** Oldest reflog entry still on disk: anything before it cannot be known. */
  reflogOldest?: string;
  /** Only the tail of a very large reflog was read. */
  reflogTruncated?: boolean;
  commits: number;
  transitions: number;
  /** Transitions beyond the per-run cap: counted, not recorded one by one. */
  transitionsOmitted?: number;
  /** Entries older than the window: not reconstructed. */
  beforeWindow: number;
}

export interface GitActivityPayload {
  activity: GitActivityKind;
  mode: GitObservationMode;
  /** Deterministic identity of the Git activity (never the observation time). */
  activityId: string;
  worktree: GitWorktreeRef;
  /** When DevGuard recorded it. */
  observedAt: string;
  /** When Git says it happened (reflog time); absent when unknown. */
  occurredAt?: string;
  source: GitActivitySource;
  /** Worktree state after this activity, when known. */
  head?: string;
  branch?: string;
  detached?: boolean;
  locked?: boolean;
  status?: GitWorktreeStatus;
  /** Branch / ref names for a switch; paths for a move. */
  from?: string;
  to?: string;
  oldHead?: string;
  newHead?: string;
  /** Reflog operation (commit, merge, pull, reset, rebase, cherry-pick, amend…). */
  operation?: string;
  commits?: GitCommitRef[];
  /** Short SHAs of counted commits without detail (dedupe only). */
  more?: string[];
  /** Commits counted for this activity (details + more). */
  count?: number;
  /** The count hit its cap: there were more. */
  truncated?: boolean;
  window?: { since: string; until: string };
  backfill?: GitBackfillSummary;
  reason?: string;
  /** Ancestry could not be checked (an object is gone): a rewrite is likely, not proven. */
  unverified?: boolean;
  cursor?: GitReflogCursor;
  /** WORKTREE_DIRTY / WORKTREE_CLEAN: what `git status` showed. */
  uncommitted?: GitUncommittedSummary;
}

export interface FoldedGitWorktree extends GitWorktreeRef {
  status: GitWorktreeStatus;
  head?: string;
  branch?: string;
  detached?: boolean;
  locked?: boolean;
  cursor?: GitReflogCursor;
  /** Activity ids of the latest reflog-derived events (several can share one cursor). */
  recentIds: string[];
  /** The last activity applied to this worktree: what a non-reflog activity's identity chains to. */
  lastActivityId?: string;
  firstSeenAt: string;
  lastActivityAt?: string;
  /** The latest uncommitted-changes observation of this worktree (absent: never seen dirty). */
  uncommitted?: GitUncommittedSummary & { observedAt: string };
}

export interface FoldedGitActivity {
  eventId: string;
  activityId: string;
  activity: GitActivityKind;
  mode: GitObservationMode;
  worktree: string;
  path: string;
  observedAt: string;
  occurredAt?: string;
  from?: string;
  to?: string;
  head?: string;
  count?: number;
  operation?: string;
}

export interface FoldedGitState {
  worktrees: FoldedGitWorktree[];
  /** `${repo}:${sha12}` of commits already recorded (oldest first, bounded). */
  seenCommits: string[];
  recent: FoldedGitActivity[];
  /** `uncommitted`: WORKTREE_DIRTY observations (absent in folds written before it existed). */
  counts: { live: number; backfill: number; commits: number; branchSwitches: number; rewrites: number; uncommitted?: number };
  lastObservedAt?: string;
}

export function emptyGitState(): FoldedGitState {
  return { worktrees: [], seenCommits: [], recent: [], counts: { live: 0, backfill: 0, commits: 0, branchSwitches: 0, rewrites: 0 } };
}

export function seenCommitKey(repo: string, sha: string): string {
  return `${repo}:${sha.slice(0, 12)}`;
}

/**
 * Applies one Git activity. Duplicates (same activity seen twice, by two
 * observers, after a restart or a checkpoint) leave the state unchanged:
 *  - reflog-derived: the same activity id was applied, or its cursor lies
 *    before the worktree's read-through position;
 *  - COMMITS_ADDED: every commit it names is already seen;
 *  - without a reflog: the same activity id (chained to the previous one);
 *  - state changes: the worktree is already in that state.
 * Mutates and returns `current` (callers pass their own copy).
 */
export function applyGitActivity(current: FoldedGitState | undefined, payload: GitActivityPayload, eventId: string): FoldedGitState {
  const git = current ?? emptyGitState();
  const ref = payload.worktree;
  let worktree = git.worktrees.find((entry) => entry.key === ref.key);
  if (isDuplicate(git, worktree, payload)) return git;

  if (!worktree) {
    worktree = { key: ref.key, repo: ref.repo, kind: ref.kind, path: ref.path, status: "PRESENT", recentIds: [], firstSeenAt: payload.observedAt };
    git.worktrees.push(worktree);
  }
  switch (payload.activity) {
    case "WORKTREE_DISCOVERED":
      worktree.status = payload.status ?? "PRESENT";
      break;
    case "WORKTREE_MOVED":
      worktree.path = ref.path;
      break;
    case "WORKTREE_MISSING":
      worktree.status = "MISSING";
      break;
    case "WORKTREE_INACCESSIBLE":
      worktree.status = "INACCESSIBLE";
      break;
    case "WORKTREE_RESTORED":
      worktree.status = "PRESENT";
      worktree.path = ref.path;
      break;
    case "COMMITS_ADDED": {
      const keys = [...(payload.commits ?? []).map((commit) => commit.sha), ...(payload.more ?? [])].map((sha) => seenCommitKey(ref.lineage ?? ref.repo, sha));
      const seen = new Set(git.seenCommits);
      for (const key of keys) {
        if (seen.has(key)) continue;
        seen.add(key);
        git.seenCommits.push(key);
      }
      if (git.seenCommits.length > GIT_LIMITS.seenCommits) git.seenCommits = git.seenCommits.slice(-GIT_LIMITS.seenCommits);
      git.counts.commits += payload.count ?? keys.length;
      break;
    }
    case "BRANCH_SWITCHED":
    case "HEAD_DETACHED":
      git.counts.branchSwitches += 1;
      break;
    case "HEAD_REWRITTEN":
      git.counts.rewrites += 1;
      break;
    case "WORKTREE_DIRTY":
    case "WORKTREE_CLEAN":
      if (payload.uncommitted) worktree.uncommitted = { ...payload.uncommitted, ...(payload.uncommitted.sample ? { sample: [...payload.uncommitted.sample] } : {}), observedAt: payload.observedAt };
      if (payload.activity === "WORKTREE_DIRTY") git.counts.uncommitted = (git.counts.uncommitted ?? 0) + 1;
      break;
  }
  if (payload.head) worktree.head = payload.head;
  if (payload.branch !== undefined || payload.detached !== undefined) {
    if (payload.detached) delete worktree.branch;
    else if (payload.branch) worktree.branch = payload.branch;
    worktree.detached = Boolean(payload.detached);
  }
  if (payload.locked !== undefined) worktree.locked = payload.locked;
  if (payload.cursor) {
    worktree.cursor = payload.cursor;
    worktree.recentIds = [...worktree.recentIds, payload.activityId].slice(-GIT_LIMITS.recentIds);
  }
  // When Git did it: the entry's own time, or for a backfilled batch the
  // newest commit's reflog time. Finding a worktree is not Git activity.
  // Uncommitted changes found by a first look (BACKFILL) were there already:
  // when they were made is unknown, so they do not date the worktree.
  const occurredAt = payload.occurredAt ?? newestCommitAt(payload.commits);
  const undated = payload.activity === "WORKTREE_DISCOVERED" || (payload.source === "GIT_STATUS" && payload.mode === "BACKFILL");
  if (occurredAt) worktree.lastActivityAt = occurredAt;
  else if (!undated) worktree.lastActivityAt = payload.observedAt;
  worktree.lastActivityId = payload.activityId;
  if (payload.mode === "LIVE") git.counts.live += 1;
  else git.counts.backfill += 1;
  if (!git.lastObservedAt || payload.observedAt > git.lastObservedAt) git.lastObservedAt = payload.observedAt;

  git.recent.push({
    eventId,
    activityId: payload.activityId,
    activity: payload.activity,
    mode: payload.mode,
    worktree: ref.key,
    path: worktree.path,
    observedAt: payload.observedAt,
    ...(occurredAt ? { occurredAt } : {}),
    ...(payload.from ? { from: payload.from } : {}),
    ...(payload.to ? { to: payload.to } : {}),
    ...(payload.head ? { head: payload.head.slice(0, 12) } : {}),
    ...(payload.count !== undefined ? { count: payload.count } : {}),
    ...(payload.operation ? { operation: payload.operation } : {})
  });
  if (git.recent.length > GIT_LIMITS.recent) git.recent = git.recent.slice(-GIT_LIMITS.recent);
  pruneWorktrees(git);
  return git;
}

function newestCommitAt(commits: readonly GitCommitRef[] | undefined): string | undefined {
  let newest: string | undefined;
  for (const commit of commits ?? []) if (commit.at && (!newest || commit.at > newest)) newest = commit.at;
  return newest;
}

function isDuplicate(git: FoldedGitState, worktree: FoldedGitWorktree | undefined, payload: GitActivityPayload): boolean {
  if (git.recent.some((entry) => entry.activityId === payload.activityId)) return true;
  if (worktree?.recentIds.includes(payload.activityId)) return true;
  // Behind the worktree's read-through position: already covered.
  if (payload.cursor && worktree?.cursor && payload.cursor.at < worktree.cursor.at) return true;
  switch (payload.activity) {
    case "WORKTREE_DISCOVERED":
      return Boolean(worktree);
    case "WORKTREE_MISSING":
      return !worktree || worktree.status === "MISSING";
    case "WORKTREE_INACCESSIBLE":
      return !worktree || worktree.status === "INACCESSIBLE";
    case "WORKTREE_RESTORED":
      return !worktree || worktree.status === "PRESENT";
    case "WORKTREE_MOVED":
      return !worktree || worktree.path === payload.worktree.path;
    case "WORKTREE_DIRTY":
      // The same set of changed paths already observed (restart, second look).
      return !payload.uncommitted || (worktree?.uncommitted?.state === "DIRTY" && worktree.uncommitted.digest === payload.uncommitted.digest);
    case "WORKTREE_CLEAN":
      // Only the end of an observed dirty state is news.
      return !worktree?.uncommitted || worktree.uncommitted.state === "CLEAN";
    case "COMMITS_ADDED": {
      const shas = [...(payload.commits ?? []).map((commit) => commit.sha), ...(payload.more ?? [])];
      if (shas.length === 0) return true;
      const seen = new Set(git.seenCommits);
      return shas.every((sha) => seen.has(seenCommitKey(payload.worktree.lineage ?? payload.worktree.repo, sha)));
    }
    default:
      // Switches/rewrites: the reflog cursor (above) or, without a reflog,
      // the activity id chained to the worktree's previous activity.
      return false;
  }
}

/** Keeps ≤ GIT_LIMITS.worktrees (≤ missingWorktrees of them missing): missing ones go first, then the least recently active. */
function pruneWorktrees(git: FoldedGitState): void {
  const missing = git.worktrees.filter((entry) => entry.status === "MISSING");
  if (missing.length > GIT_LIMITS.missingWorktrees) {
    const at = (entry: FoldedGitWorktree) => entry.lastActivityAt ?? entry.firstSeenAt;
    const drop = new Set(missing.sort((a, b) => at(a).localeCompare(at(b))).slice(0, missing.length - GIT_LIMITS.missingWorktrees));
    git.worktrees = git.worktrees.filter((entry) => !drop.has(entry));
  }
  if (git.worktrees.length <= GIT_LIMITS.worktrees) return;
  const rank = (entry: FoldedGitWorktree) => `${entry.status === "PRESENT" ? 1 : 0}:${entry.lastActivityAt ?? entry.firstSeenAt}`;
  const drop = new Set([...git.worktrees].sort((a, b) => rank(a).localeCompare(rank(b))).slice(0, git.worktrees.length - GIT_LIMITS.worktrees));
  git.worktrees = git.worktrees.filter((entry) => !drop.has(entry));
}

/** What a checkpoint carries: every cursor and the dedupe set; only the newest recent activities. */
export function compactGitForCheckpoint(git: FoldedGitState): FoldedGitState {
  if (git.recent.length <= GIT_LIMITS.checkpointRecent) return { ...git };
  // The entries the view ranks first (by Git time, not by insertion) always
  // stay, so a rotation never changes what Git activity is shown; the rest of
  // the budget goes to the newest insertions. Order is kept.
  const shown = new Set(viewRanked(git.recent).slice(0, VIEW_LIMITS.recent));
  const keep = new Set(shown);
  for (let index = git.recent.length - 1; index >= 0 && keep.size < GIT_LIMITS.checkpointRecent; index -= 1) keep.add(git.recent[index]);
  return { ...git, recent: git.recent.filter((entry) => keep.has(entry)) };
}

/** A LIVE entry was recorded within one poll of happening; a BACKFILL one without a Git time is never ranked as recent. */
function gitTimeOf(entry: FoldedGitActivity): string | undefined {
  return entry.occurredAt ?? (entry.mode === "LIVE" ? entry.observedAt : undefined);
}

function viewRanked(recent: readonly FoldedGitActivity[]): FoldedGitActivity[] {
  return recent
    .filter((entry) => entry.activity !== "WORKTREE_DISCOVERED")
    .map((entry) => ({ entry, key: gitTimeOf(entry) ?? "" }))
    .sort((a, b) => b.key.localeCompare(a.key) || b.entry.observedAt.localeCompare(a.entry.observedAt))
    .map(({ entry }) => entry);
}

// --- projection (what every surface shows) ------------------------------------------

/** Fixed wording: Git observations are never task facts. */
export const GIT_ACTIVITY_NOTE = "Git observations only: task owner UNKNOWN, never linked to a DevGuard task, not a task completion, validation or deployment.";
/** Uncommitted changes are work in progress as Git shows it, nothing more. */
export const GIT_UNCOMMITTED_NOTE = "Uncommitted changes seen by `git status` in a separate worktree: work in progress, not committed, not a task completion and not a validation.";

export interface GitUncommittedView {
  path: string;
  kind: GitWorktreeKind;
  files: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  sample?: string[];
  truncated?: boolean;
  /** When `git status` showed it. */
  observedAt: string;
}

export interface GitActivityView {
  source: "GIT";
  /** Observed Activity (files, Git state, commits), never Verified Activity (a Hook/MCP-reported task or validation). */
  evidence: "OBSERVED";
  /** Git events carry no task: who did the work is not known. */
  taskAssociation: "UNKNOWN";
  /** BACKFILL = everything shown was reconstructed from Git's records afterwards; LIVE = at least one change was seen while it happened. */
  observationMode: "BACKFILL" | "LIVE";
  note: string;
  worktrees: {
    total: number;
    present: number;
    missing: number;
    inaccessible: number;
    byKind: Record<GitWorktreeKind, number>;
    /** MAIN first, then the most recently active (bounded). */
    list: Array<{ path: string; kind: GitWorktreeKind; status: GitWorktreeStatus; branch?: string; detached?: boolean; head?: string; lastActivityAt?: string }>;
  };
  counts: { events: number; live: number; backfill: number; commits: number; branchSwitches: number; rewrites: number; uncommitted: number };
  /** Separate worktrees whose latest `git status` showed uncommitted changes (bounded). */
  uncommitted: GitUncommittedView[];
  /** Commits + branch switches/detaches + rewrites: Git work, as opposed to "a worktree exists". */
  activityCount: number;
  /** Every Git activity is unbound to a task. */
  unboundActivityCount: number;
  /** When DevGuard last recorded a Git event. */
  lastObservedAt?: string;
  /** When Git says the newest recorded activity happened (else when it was recorded). */
  latestActivityAt?: string;
  /**
   * Git work, newest first (bounded; from the fold's bounded recent list — no
   * Git query). Worktree discoveries are in `worktrees`, not here. `at` is
   * when Git did it; `timeKnown: false` = a backfilled entry whose Git time
   * is unknown (`at` is then only when DevGuard recorded it).
   */
  recent: Array<{ activity: GitActivityKind; mode: GitObservationMode; path: string; at: string; timeKnown: boolean; observedAt: string; from?: string; to?: string; head?: string; count?: number; operation?: string }>;
}

const VIEW_LIMITS = { worktrees: 8, recent: 5 } as const;

export function projectGitActivity(git: FoldedGitState | undefined): GitActivityView | undefined {
  if (!git || (git.worktrees.length === 0 && git.recent.length === 0)) return undefined;
  const byKind: Record<GitWorktreeKind, number> = { MAIN: 0, LINKED: 0, CLONE: 0 };
  for (const worktree of git.worktrees) byKind[worktree.kind] += 1;
  const rank = (kind: GitWorktreeKind) => (kind === "MAIN" ? 0 : kind === "LINKED" ? 1 : 2);
  const list = [...git.worktrees]
    .sort((a, b) => rank(a.kind) - rank(b.kind) || (b.lastActivityAt ?? b.firstSeenAt).localeCompare(a.lastActivityAt ?? a.firstSeenAt) || a.path.localeCompare(b.path))
    .slice(0, VIEW_LIMITS.worktrees)
    .map((worktree) => ({
      path: worktree.path,
      kind: worktree.kind,
      status: worktree.status,
      ...(worktree.branch ? { branch: worktree.branch } : {}),
      ...(worktree.detached ? { detached: true } : {}),
      ...(worktree.head ? { head: worktree.head.slice(0, 12) } : {}),
      ...(worktree.lastActivityAt ? { lastActivityAt: worktree.lastActivityAt } : {})
    }));
  const recent = viewRanked(git.recent)
    .slice(0, VIEW_LIMITS.recent)
    .map((entry) => ({ entry, key: gitTimeOf(entry) ?? "" }))
    .map(({ entry, key }) => ({
      activity: entry.activity,
      mode: entry.mode,
      path: entry.path,
      at: key || entry.observedAt,
      timeKnown: Boolean(key),
      observedAt: entry.observedAt,
      ...(entry.from ? { from: entry.from } : {}),
      ...(entry.to ? { to: entry.to } : {}),
      ...(entry.head ? { head: entry.head } : {}),
      ...(entry.count !== undefined ? { count: entry.count } : {}),
      ...(entry.operation ? { operation: entry.operation } : {})
    }));
  const latestActivityAt = recent.filter((entry) => entry.timeKnown).map((entry) => entry.at).sort().at(-1);
  const events = git.counts.live + git.counts.backfill;
  const uncommitted = git.worktrees
    .filter((worktree) => worktree.status === "PRESENT" && worktree.uncommitted?.state === "DIRTY")
    .sort((a, b) => (b.uncommitted?.observedAt ?? "").localeCompare(a.uncommitted?.observedAt ?? "") || a.path.localeCompare(b.path))
    .slice(0, VIEW_LIMITS.worktrees)
    .map((worktree) => {
      const seen = worktree.uncommitted as NonNullable<FoldedGitWorktree["uncommitted"]>;
      return {
        path: worktree.path,
        kind: worktree.kind,
        files: seen.files,
        staged: seen.staged,
        unstaged: seen.unstaged,
        untracked: seen.untracked,
        conflicted: seen.conflicted,
        ...(seen.sample?.length ? { sample: [...seen.sample] } : {}),
        ...(seen.truncated ? { truncated: true } : {}),
        observedAt: seen.observedAt
      };
    });
  return {
    source: "GIT",
    evidence: "OBSERVED",
    taskAssociation: "UNKNOWN",
    observationMode: git.counts.live > 0 ? "LIVE" : "BACKFILL",
    note: GIT_ACTIVITY_NOTE,
    worktrees: {
      total: git.worktrees.length,
      present: git.worktrees.filter((worktree) => worktree.status === "PRESENT").length,
      missing: git.worktrees.filter((worktree) => worktree.status === "MISSING").length,
      inaccessible: git.worktrees.filter((worktree) => worktree.status === "INACCESSIBLE").length,
      byKind,
      list
    },
    counts: { events, live: git.counts.live, backfill: git.counts.backfill, commits: git.counts.commits, branchSwitches: git.counts.branchSwitches, rewrites: git.counts.rewrites, uncommitted: git.counts.uncommitted ?? 0 },
    uncommitted,
    activityCount: git.counts.commits + git.counts.branchSwitches + git.counts.rewrites,
    unboundActivityCount: events,
    ...(git.lastObservedAt ? { lastObservedAt: git.lastObservedAt } : {}),
    ...(latestActivityAt ? { latestActivityAt } : {}),
    recent
  };
}
