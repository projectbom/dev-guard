/**
 * Git Observer inside `dev-guard watch` (P0-1 / U2).
 *
 *   GitLedgerTail  the Git fold as the shared ledger has it — read
 *                  incrementally (only bytes appended since the last look),
 *                  re-read whole after a rotation. Watch, hooks, the CLI and
 *                  MCP all append to that file, so this is what the observer
 *                  trusts, never an old in-memory copy.
 *   GitWatchLoop   one poll at a time on a setTimeout chain (the next poll
 *                  is scheduled only after the previous one settled), with
 *                  failure backoff, change-skip and a bounded stop that
 *                  aborts an in-flight git subprocess.
 *
 *   UncommittedPlanner  decides when a separate worktree's `git status` is
 *                  worth running: once at start (what is already there),
 *                  then only on a change signal — its index file moved, or
 *                  (macOS / Windows) its one recursive fs.watch saw an edit —
 *                  and otherwise only on a slow fallback cadence. Never a scan
 *                  of every worktree on every tick.
 *   WorktreeChangeSignals  those recursive watches: ONE handle per separate
 *                  worktree (FSEvents / ReadDirectoryChangesW watch a whole
 *                  tree with one), at most MAX_SIGNAL_WATCHES, started only
 *                  while the caller confirms headroom under the platform's
 *                  directory-watch cap. Linux has no such single-handle
 *                  recursive watch (Node walks the tree), so there the
 *                  fallback cadence is all there is.
 *
 * It records GIT_ACTIVITY_OBSERVED events only. It never calls
 * processDoneEvent, never touches runtime.json and never creates, closes or
 * validates a task: Git activity and DevGuard tasks stay separate facts.
 */
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import { ROTATED_SUFFIX } from "./artifact-retention.js";
import { fromRoot } from "./fs.js";
import { applyGitActivity, type FoldedGitState } from "./git-activity.js";
import { GitObserver, type DiscoveredWorktree, type GitLedgerSource, type GitObservationCoverage, type GitObserverOptions, type GitPollResult } from "./git-observer.js";
import { devguardPaths } from "./paths.js";
import { parseLedgerText, resolveLedgerTexts, type ProjectEvent } from "./project-state.js";

const NEWLINE = 0x0a;
/** More new bytes than this since the last look: re-read whole instead (the live file rotates at 2 MiB anyway). */
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

async function readComplete(path: string, from: number): Promise<{ text: string; consumed: number; ino: number; size: number } | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    const length = Math.max(0, info.size - from);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, from + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    // Only whole lines: a line another process is still writing waits for the next look.
    const end = buffer.subarray(0, read).lastIndexOf(NEWLINE) + 1;
    return { text: buffer.subarray(0, end).toString("utf8"), consumed: end, ino: info.ino, size: info.size };
  } finally {
    await handle.close();
  }
}

/** The Git part of foldEvents over the same ordered events (no task state built). */
export function foldGitEvents(events: readonly ProjectEvent[], start?: FoldedGitState): FoldedGitState | undefined {
  let git = start;
  for (const event of events) {
    if (event.type === "STATE_CHECKPOINT") git = event.payload.folded.git ? structuredClone(event.payload.folded.git) : undefined;
    else if (event.type === "GIT_ACTIVITY_OBSERVED") git = applyGitActivity(git, event.payload, event.eventId);
  }
  return git;
}

export interface GitLedgerTailStats {
  fullReads: number;
  tailReads: number;
  tailBytes: number;
}

export class GitLedgerTail implements GitLedgerSource {
  private ino: number | undefined;
  private offset = 0;
  private state: FoldedGitState | undefined;
  private valid = false;
  readonly stats: GitLedgerTailStats = { fullReads: 0, tailReads: 0, tailBytes: 0 };

  constructor(readonly root: string) {}

  private get path(): string {
    return fromRoot(this.root, devguardPaths.projectEvents);
  }

  invalidate(): void {
    this.valid = false;
  }

  async sync(): Promise<FoldedGitState | undefined> {
    const info = await stat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    // First look, a rotation (new file), a truncation or a huge gap: whole re-read.
    if (!this.valid || !info || info.ino !== this.ino || info.size < this.offset || info.size - this.offset > MAX_TAIL_BYTES) return this.full();
    if (info.size === this.offset) return this.copy();
    const chunk = await readComplete(this.path, this.offset);
    if (!chunk || chunk.ino !== this.ino) return this.full();
    if (chunk.consumed === 0) return this.copy();
    const events = parseLedgerText(chunk.text);
    // A checkpoint is written just before a rotation (or by a repair); the
    // order rules of readProjectEvents then apply, so take the whole-file path.
    if (events.some((event) => event.type === "STATE_CHECKPOINT")) return this.full();
    this.state = foldGitEvents(events, this.state);
    this.offset += chunk.consumed;
    this.stats.tailReads += 1;
    this.stats.tailBytes += chunk.consumed;
    return this.copy();
  }

  /** Same events, same order as readProjectEvents — then only the Git fold. */
  private async full(): Promise<FoldedGitState | undefined> {
    this.valid = false;
    const live = await readComplete(this.path, 0);
    const rotated = await readComplete(`${this.path}${ROTATED_SUFFIX}`, 0);
    this.state = foldGitEvents(resolveLedgerTexts(rotated?.text ?? "", live?.text ?? ""));
    this.ino = live?.ino;
    this.offset = live?.consumed ?? 0;
    this.valid = Boolean(live);
    this.stats.fullReads += 1;
    return this.copy();
  }

  private copy(): FoldedGitState | undefined {
    return this.state ? structuredClone(this.state) : undefined;
  }
}

// --- uncommitted changes: when to look ---------------------------------------------

export type UncommittedSignalMode = "fs-events" | "periodic";

/** Directories whose churn says nothing about source edits (and `.git` itself). */
const SIGNAL_NOISE = new Set([".git", "node_modules", ".devguard", "dist", "build", ".next", ".turbo", "coverage", ".venv", "venv", "__pycache__", ".cache", "_cacache", ".pnpm-store"]);

export function isSignalNoise(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((segment) => SIGNAL_NOISE.has(segment));
}

/** Platforms where one recursive fs.watch handle covers a whole tree (no per-directory watch). */
export function singleHandleRecursiveWatch(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

export const MAX_SIGNAL_WATCHES = 16;

export interface WorktreeChangeSignalStats {
  mode: UncommittedSignalMode;
  watches: number;
  signals: number;
  errors: number;
  /** Not started: no headroom under the directory-watch cap, the cap of MAX_SIGNAL_WATCHES, or an error. */
  skipped: number;
}

/**
 * One recursive fs.watch per separate worktree (bounded). An event only marks
 * the worktree "maybe changed"; nothing is read or recorded from it. A watch
 * that errors is closed and its worktree falls back to the periodic check.
 */
export class WorktreeChangeSignals {
  private readonly watches = new Map<string, { path: string; watcher: FSWatcher }>();
  private readonly failed = new Set<string>();
  private readonly marked = new Map<string, number>();
  /** Worktrees whose signal watch could not start yet (no headroom / cap). */
  private readonly postponed = new Set<string>();
  readonly stats: WorktreeChangeSignalStats;
  private closed = false;

  constructor(private readonly options: { enabled: boolean; canAdd?: (current: number) => boolean; watch?: typeof fsWatch; now?: () => number }) {
    this.stats = { mode: options.enabled ? "fs-events" : "periodic", watches: 0, signals: 0, errors: 0, skipped: 0 };
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** Has a live watch: changes there are signalled, not polled for. */
  covers(key: string): boolean {
    return this.watches.has(key);
  }

  /** Signal time (ms) for `key`, cleared. */
  take(key: string): number | undefined {
    const at = this.marked.get(key);
    this.marked.delete(key);
    return at;
  }

  peek(key: string): number | undefined {
    return this.marked.get(key);
  }

  sync(worktrees: readonly Pick<DiscoveredWorktree, "key" | "kind" | "status" | "absPath">[]): void {
    if (!this.options.enabled || this.closed) return;
    const wanted = new Map(worktrees.filter((worktree) => worktree.kind !== "MAIN" && worktree.status === "PRESENT").map((worktree) => [worktree.key, worktree.absPath]));
    for (const [key, entry] of [...this.watches]) {
      if (wanted.get(key) === entry.path) continue;
      this.drop(key);
    }
    for (const key of [...this.postponed]) if (!wanted.has(key)) this.postponed.delete(key);
    let skipped = 0;
    for (const [key, path] of wanted) {
      if (this.watches.has(key) || this.failed.has(key)) continue;
      if (this.watches.size >= MAX_SIGNAL_WATCHES || (this.options.canAdd && !this.options.canAdd(this.watches.size))) {
        skipped += 1;
        this.postponed.add(key);
        continue;
      }
      try {
        const watcher = (this.options.watch ?? fsWatch)(path, { recursive: true, persistent: false }, (_event, filename) => {
          const name = filename ? filename.toString() : "";
          if (name && isSignalNoise(name)) return;
          this.stats.signals += 1;
          this.marked.set(key, (this.options.now ?? Date.now)());
        });
        watcher.on("error", () => {
          this.stats.errors += 1;
          this.failed.add(key);
          this.drop(key);
        });
        this.watches.set(key, { path, watcher });
        // A watch whose start was postponed (no headroom yet — the file
        // watcher was still scanning) did not see edits made since the first
        // look: look once more on the next tick instead of after fallbackMs.
        if (this.postponed.delete(key)) this.marked.set(key, (this.options.now ?? Date.now)());
      } catch {
        this.stats.errors += 1;
        this.failed.add(key);
      }
    }
    this.stats.skipped = skipped + this.failed.size;
    this.stats.watches = this.watches.size;
  }

  private drop(key: string): void {
    const entry = this.watches.get(key);
    this.watches.delete(key);
    this.marked.delete(key);
    try {
      entry?.watcher.close();
    } catch {
      // already closed
    }
    this.stats.watches = this.watches.size;
  }

  close(): void {
    this.closed = true;
    for (const key of [...this.watches.keys()]) this.drop(key);
  }
}

export const UNCOMMITTED_DEFAULTS = {
  /** Without a change signal for a worktree: one `git status` per this long, at most. */
  fallbackMs: 5 * 60_000,
  /** With a live signal watch: a safety re-check this rarely (a dropped event never hides changes for long). */
  safetyMs: 30 * 60_000
} as const;

/**
 * Per separate worktree: due once at start, then on a signal (its index file
 * moved, or its watch saw an edit), else on the fallback cadence. A due
 * worktree is probed by the next tick's poll; at most
 * MAX_STATUS_PROBES_PER_POLL per poll (git-observer.ts), the rest next tick.
 */
export class UncommittedPlanner {
  private readonly entries = new Map<string, { lastProbeAt: number; indexSig: string }>();
  /** Index signatures read by the last due() — before the poll, so a `git add` during it still counts as new. */
  private readonly sigsBeforePoll = new Map<string, string>();

  constructor(private readonly signals: WorktreeChangeSignals | undefined, private readonly options: { fallbackMs?: number; safetyMs?: number; now?: () => number } = {}) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Keys due now; `worktrees` = the observer's last discovery (unknown worktrees are due: first look). */
  async due(worktrees: readonly DiscoveredWorktree[]): Promise<Set<string>> {
    const due = new Set<string>();
    const now = this.now;
    this.sigsBeforePoll.clear();
    for (const worktree of worktrees) {
      if (worktree.kind === "MAIN" || worktree.status !== "PRESENT") continue;
      const sig = await indexSignature(worktree.indexPath);
      this.sigsBeforePoll.set(worktree.key, sig);
      const entry = this.entries.get(worktree.key);
      if (!entry) {
        due.add(worktree.key);
        continue;
      }
      if (this.signals?.peek(worktree.key) !== undefined) {
        due.add(worktree.key);
        continue;
      }
      if (sig !== entry.indexSig) {
        due.add(worktree.key);
        continue;
      }
      const every = this.signals?.covers(worktree.key) ? (this.options.safetyMs ?? UNCOMMITTED_DEFAULTS.safetyMs) : (this.options.fallbackMs ?? UNCOMMITTED_DEFAULTS.fallbackMs);
      if (now - entry.lastProbeAt >= every) due.add(worktree.key);
    }
    return due;
  }

  /**
   * After a poll: what was actually checked (a failed check stays due).
   * `startedAt`: when the poll began — a signal that arrived while `git
   * status` ran is kept, so that edit is looked at next tick.
   */
  async probed(worktrees: readonly DiscoveredWorktree[], keys: Iterable<string>, startedAt: number): Promise<void> {
    const byKey = new Map(worktrees.map((worktree) => [worktree.key, worktree]));
    for (const key of keys) {
      const worktree = byKey.get(key);
      if (!worktree) continue;
      const signalled = this.signals?.peek(key);
      if (signalled !== undefined && signalled <= startedAt) this.signals?.take(key);
      // A worktree first seen by this poll has no earlier reading: take one now.
      this.entries.set(key, { lastProbeAt: startedAt, indexSig: this.sigsBeforePoll.get(key) ?? (await indexSignature(worktree.indexPath)) });
    }
  }

  forgetMissing(worktrees: readonly DiscoveredWorktree[]): void {
    const present = new Set(worktrees.map((worktree) => worktree.key));
    for (const key of [...this.entries.keys()]) if (!present.has(key)) this.entries.delete(key);
  }
}

async function indexSignature(path: string): Promise<string> {
  const info = await stat(path).catch(() => undefined);
  return info ? `${info.ino}:${info.size}:${info.mtimeMs}` : "none";
}

// --- loop -------------------------------------------------------------------------

export const GIT_WATCH_DEFAULTS = {
  intervalMs: 30_000,
  /** Every Nth tick polls even when the fingerprint says nothing changed (safety net). */
  fullPollEvery: 10,
  maxBackoffMs: 5 * 60_000,
  stopTimeoutMs: 1_500
} as const;

export interface GitWatchOptions {
  intervalMs?: number;
  fullPollEvery?: number;
  maxBackoffMs?: number;
  stopTimeoutMs?: number;
  observer?: GitObserver;
  observerOptions?: Omit<GitObserverOptions, "ledger">;
  /** One line per poll that recorded something. */
  log?: (line: string) => void;
  /** Failures; the same message is not repeated until something else happened. */
  warn?: (line: string) => void;
  onPoll?: (result: GitPollResult) => void;
  /** Uncommitted changes in separate worktrees (default on). */
  uncommitted?: {
    enabled?: boolean;
    /** Use recursive fs.watch change signals (default: where one handle covers a tree — macOS, Windows). */
    signals?: boolean;
    /** Asked before each signal watch: is there headroom under the directory-watch cap? */
    canAddSignalWatch?: (current: number) => boolean;
    fallbackMs?: number;
    safetyMs?: number;
  };
}

export interface GitWatchStats {
  ticks: number;
  polls: number;
  skippedUnchanged: number;
  failures: number;
  consecutiveFailures: number;
  eventsWritten: number;
  gitCalls: number;
  incompletePolls: number;
  overlapsPrevented: number;
  maxConcurrentPolls: number;
  startedAt?: string;
  /** Last completed poll (git was read). */
  lastPollAt?: string;
  /** Last tick that settled without an error — a poll, or a fingerprint check that found nothing changed. */
  lastCheckAt?: string;
  lastFailureAt?: string;
  lastError?: string;
  /** The last poll deferred a worktree (budget, timeout, discovery error), or not everything registered is observed yet. */
  lastIncomplete?: boolean;
  /** How much of what is registered the last poll had observed. */
  coverage?: GitObservationCoverage;
  lastWarning?: string;
  /** `git status` runs in separate worktrees, and the latest one's time. */
  uncommittedChecks: number;
  lastUncommittedCheckAt?: string;
  /** Separate worktrees whose latest check showed uncommitted changes. */
  dirtyWorktrees: number;
  /** Independent clones of this project observed by the last poll, and other repositories skipped. */
  clones?: number;
  foreignClones?: number;
  signals?: WorktreeChangeSignalStats;
}

/** Why the observation is not complete, or undefined when it is (no counts that change every poll: the warning is not repeated). */
export function coverageGap(coverage: GitObservationCoverage): string | undefined {
  const parts = [
    coverage.omitted ? `${coverage.omitted} registered worktree(s) are past the bound and not observed` : "",
    coverage.unlistedRepos ? `the worktree list of ${coverage.unlistedRepos} repositor${coverage.unlistedRepos === 1 ? "y" : "ies"} could not be read` : "",
    coverage.inaccessible ? `${coverage.inaccessible} worktree(s) are not readable` : "",
    coverage.clonesTruncated ? "the search for independent clones hit its bound (there may be more)" : "",
    coverage.failing ? `${coverage.failing} worktree(s) failed and wait for a retry` : "",
    coverage.waiting ? "some worktrees are still waiting for their turn (commits there are recorded later, none is skipped)" : ""
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : undefined;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

export class GitWatchLoop {
  readonly observer: GitObserver;
  readonly ledger: GitLedgerTail | undefined;
  readonly stats: GitWatchStats = { ticks: 0, polls: 0, skippedUnchanged: 0, failures: 0, consecutiveFailures: 0, eventsWritten: 0, gitCalls: 0, incompletePolls: 0, overlapsPrevented: 0, maxConcurrentPolls: 0, uncommittedChecks: 0, dirtyWorktrees: 0 };
  readonly signals: WorktreeChangeSignals | undefined;
  private readonly planner: UncommittedPlanner | undefined;
  private readonly dirty = new Map<string, boolean>();
  /** Worktrees whose last `git status` failed (path, error): their uncommitted state is unknown until a check succeeds. */
  private readonly failedChecks = new Map<string, { path: string; error: string }>();
  private readonly intervalMs: number;
  private readonly fullPollEvery: number;
  private timer: NodeJS.Timeout | undefined;
  private controller: AbortController | undefined;
  private inflight: Promise<void> | undefined;
  private running = 0;
  private started = false;
  private stopped = false;
  private sinceFullPoll = 0;
  private lastWarning: string | undefined;
  private readonly reportedClones = new Set<string>();

  constructor(readonly root: string, private readonly options: GitWatchOptions = {}) {
    this.intervalMs = Math.max(1, options.intervalMs ?? GIT_WATCH_DEFAULTS.intervalMs);
    this.fullPollEvery = Math.max(1, options.fullPollEvery ?? GIT_WATCH_DEFAULTS.fullPollEvery);
    if (options.observer) {
      this.observer = options.observer;
    } else {
      this.ledger = new GitLedgerTail(root);
      this.observer = new GitObserver(root, { ...options.observerOptions, ledger: this.ledger });
    }
    const uncommitted = options.uncommitted ?? {};
    if (uncommitted.enabled !== false) {
      this.signals = new WorktreeChangeSignals({ enabled: uncommitted.signals ?? singleHandleRecursiveWatch(), ...(uncommitted.canAddSignalWatch ? { canAdd: uncommitted.canAddSignalWatch } : {}) });
      this.planner = new UncommittedPlanner(this.signals, { ...(uncommitted.fallbackMs !== undefined ? { fallbackMs: uncommitted.fallbackMs } : {}), ...(uncommitted.safetyMs !== undefined ? { safetyMs: uncommitted.safetyMs } : {}) });
      this.stats.signals = this.signals.stats;
    }
  }

  get isRunning(): boolean {
    return this.running > 0;
  }

  get isScheduled(): boolean {
    return this.timer !== undefined;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** First poll right away (BACKFILL), then one per interval. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.stats.startedAt = new Date().toISOString();
    this.schedule(0);
  }

  /** Clears the timer, aborts an in-flight poll (killing its git subprocess) and waits for it, bounded. */
  async stop(): Promise<void> {
    if (this.stopped) {
      await this.inflight?.catch(() => undefined);
      return;
    }
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.signals?.close();
    this.controller?.abort();
    const pending = this.inflight;
    if (!pending) return;
    let guard: NodeJS.Timeout | undefined;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        guard = setTimeout(resolve, this.options.stopTimeoutMs ?? GIT_WATCH_DEFAULTS.stopTimeoutMs);
        guard.unref?.();
      })
    ]);
    clearTimeout(guard);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delayMs);
    // The file watcher keeps watch alive; this timer never does on its own.
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.inflight) {
      // Unreachable with the setTimeout chain; kept as a hard guarantee.
      this.stats.overlapsPrevented += 1;
      return;
    }
    this.stats.ticks += 1;
    const controller = new AbortController();
    this.controller = controller;
    const run = this.runOnce(controller.signal);
    this.inflight = run;
    try {
      await run;
    } finally {
      this.inflight = undefined;
      this.controller = undefined;
    }
    this.schedule(this.nextDelay());
  }

  private nextDelay(): number {
    if (this.stats.consecutiveFailures === 0) return this.intervalMs;
    const backoff = this.intervalMs * 2 ** Math.min(this.stats.consecutiveFailures, 6);
    return Math.min(backoff, Math.max(this.intervalMs, this.options.maxBackoffMs ?? GIT_WATCH_DEFAULTS.maxBackoffMs));
  }

  private warnOnce(line: string): void {
    this.stats.lastWarning = line.slice(0, 300);
    if (line === this.lastWarning) return;
    this.lastWarning = line;
    this.options.warn?.(line);
  }

  private async runOnce(signal: AbortSignal): Promise<void> {
    this.running += 1;
    this.stats.maxConcurrentPolls = Math.max(this.stats.maxConcurrentPolls, this.running);
    try {
      const due = this.planner ? await this.planner.due(this.observer.worktrees) : new Set<string>();
      const firstLook = this.planner !== undefined && this.stats.polls === 0;
      if (due.size === 0 && !firstLook && this.sinceFullPoll + 1 < this.fullPollEvery && (await this.observer.unchanged())) {
        this.sinceFullPoll += 1;
        this.stats.skippedUnchanged += 1;
        this.stats.lastCheckAt = new Date().toISOString();
        // Headroom may have appeared since (the file watcher finished its scan).
        this.signals?.sync(this.observer.worktrees);
        return;
      }
      if (signal.aborted || this.stopped) return;
      const known = new Set(this.observer.worktrees.map((worktree) => worktree.key));
      const pollStartedAt = Date.now();
      // Due, or not seen by any poll yet (first look: what is already there).
      const result = await this.observer.poll({ signal, ...(this.planner ? { probe: (worktree: DiscoveredWorktree) => (this.signals?.peek(worktree.key) !== undefined ? "signalled" : due.has(worktree.key) || !known.has(worktree.key)) } : {}) });
      if (this.planner) {
        const checked = result.uncommitted.filter((entry) => !entry.error);
        // A timeout / budget / abort is retried next tick; any other failure (a
        // broken worktree) waits for the next signal or the fallback cadence.
        const settled = result.uncommitted.filter((entry) => !entry.error || !/^(?:ETIMEDOUT|BUDGET|ABORT_ERR)/.test(entry.error));
        await this.planner.probed(this.observer.worktrees, settled.map((entry) => entry.key), pollStartedAt);
        this.planner.forgetMissing(this.observer.worktrees);
        if (checked.length > 0) {
          this.stats.uncommittedChecks += checked.length;
          this.stats.lastUncommittedCheckAt = new Date().toISOString();
        }
        for (const entry of checked) {
          this.dirty.set(entry.key, entry.state === "DIRTY");
          this.failedChecks.delete(entry.key);
        }
        for (const entry of result.uncommitted) if (entry.error) this.failedChecks.set(entry.key, { path: entry.path, error: entry.error });
        const present = new Set(this.observer.worktrees.map((worktree) => worktree.key));
        for (const key of [...this.dirty.keys()]) if (!present.has(key)) this.dirty.delete(key);
        for (const key of [...this.failedChecks.keys()]) if (!present.has(key)) this.failedChecks.delete(key);
        this.stats.dirtyWorktrees = [...this.dirty.values()].filter(Boolean).length;
        this.signals?.sync(this.observer.worktrees);
      }
      this.sinceFullPoll = 0;
      this.stats.polls += 1;
      this.stats.gitCalls += result.gitCalls;
      this.stats.lastPollAt = new Date().toISOString();
      this.stats.lastCheckAt = this.stats.lastPollAt;
      this.stats.consecutiveFailures = 0;
      // A failed `git status` is not a deferred worktree (the poll is
      // "complete"), but that worktree's uncommitted state is unknown until a
      // check succeeds: DEGRADED with the reason, never the last state as current.
      const failedChecks = [...this.failedChecks.values()];
      this.stats.coverage = result.coverage;
      this.stats.lastIncomplete = !result.complete || failedChecks.length > 0;
      delete this.stats.lastError;
      // Independent clones: one line per clone the first time it is seen,
      // observed (same project) or skipped (another repository).
      for (const clone of result.discovery.clones ?? []) {
        if (this.reportedClones.has(clone.path)) continue;
        this.reportedClones.add(clone.path);
        this.options.log?.(`git: independent clone ${clone.path}/ observed as this project (${clone.evidence === "origin" ? "same origin" : clone.evidence === "local-origin" ? "cloned from this project" : "shared history"}) — its commits are recorded once, never twice with the main checkout`);
      }
      for (const foreign of result.discovery.foreign ?? []) {
        if (this.reportedClones.has(foreign.path)) continue;
        this.reportedClones.add(foreign.path);
        this.options.log?.(`git: ${foreign.path}/ is another repository (${foreign.reason}) — not observed, nothing of it is recorded`);
      }
      this.stats.clones = (result.discovery.clones ?? []).length;
      this.stats.foreignClones = (result.discovery.foreign ?? []).length;
      if (result.written) {
        this.stats.eventsWritten += result.applied;
        this.options.log?.(`git: ${result.applied} activity event(s) recorded (${[...new Set(result.events.map((event) => event.payload.mode))].join("/")})`);
      }
      if (this.stats.lastIncomplete) {
        this.stats.incompletePolls += 1;
        const gap = result.incomplete.length === 0 ? coverageGap(result.coverage) : undefined;
        this.warnOnce(
          gap
            ? `git observer: ${gap}`
            : result.complete || (result.incomplete.length === 0 && failedChecks.length > 0)
            ? `git observer: uncommitted-changes check failed in ${failedChecks.map((entry) => entry.path).slice(0, 2).join(", ")} (${failedChecks[0]?.error ?? "error"}); nothing recorded — its uncommitted state is unknown until a check succeeds`
            : `git observer: ${result.incomplete.length} worktree(s) deferred to the next poll${result.discovery.errors.length ? ` (${result.discovery.errors.slice(0, 2).join("; ")})` : ""}`
        );
      } else {
        this.lastWarning = undefined;
        delete this.stats.lastWarning;
      }
      this.options.onPoll?.(result);
    } catch (error) {
      if (signal.aborted || this.stopped) return;
      this.stats.failures += 1;
      this.stats.consecutiveFailures += 1;
      this.stats.lastError = errorText(error);
      this.stats.lastFailureAt = new Date().toISOString();
      this.warnOnce(`git observer: poll failed — ${this.stats.lastError}; nothing recorded, retrying later`);
    } finally {
      this.running -= 1;
    }
  }
}

/** `dev-guard watch` wiring: on by default (`--no-git-observer`, DEV_GUARD_GIT_OBSERVER=0 or watch.gitObserver=false turn it off). */
export function startGitWatch(root: string, options: GitWatchOptions = {}): GitWatchLoop {
  const loop = new GitWatchLoop(root, options);
  loop.start();
  return loop;
}
