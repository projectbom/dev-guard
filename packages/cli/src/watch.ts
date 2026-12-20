import { existsSync, lstatSync, readdirSync, watch as fsWatch } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  ensureDevguardWorkspace,
  hashRuntimeFiles,
  isIgnoredWatchPath,
  markRuntimeStable,
  processDoneEvent,
  readProjectState,
  readRuntimeState,
  recordRuntimeChange,
  resetRuntimeState,
  refreshRuntimeLocale,
  writeRuntimeState
} from "./runtime-state.js";
import { DEVGUARD_DIR, devguardPaths } from "./paths.js";
import { getAgentStrategyReport } from "./agent-strategies.js";
import { formatWatchDashboard, formatWatchDashboardKey } from "./watch-format.js";
import { openDashboardBrowser, startDashboardServer, type DashboardServerHandle } from "./dashboard.js";
import { defaultWatchConfig, loadWatchConfig, type WatchConfig } from "./config.js";
import { formatPreparation, prepareWatchProject, validateProjectRoot } from "./prepare.js";
import { sweepStaleArtifacts } from "./storage-hygiene.js";
import { ensureProjectKnowledge } from "./knowledge.js";

import { logMemSnapshot, logTopReads, memDebugEnabled } from "./mem-debug.js";
import { isWriteBackingOff } from "./write-health.js";
import { GIT_WATCH_DEFAULTS, startGitWatch, type GitWatchLoop } from "./git-watch.js";
import { WorktreeBoundaryFilter, classifyGitEntry, type WorktreeBoundaryKind } from "./worktree-boundary.js";
import { NEAR_LIMIT_RATIO, WATCH_PROCESS_SCHEMA_VERSION, acquireWatchLock, WATCH_RECORD_REFRESH_MS, fileWatcherErrorSummary, fileWatcherState, loadedBuild, observerHealthFromStats, writeWatchProcessRecord, type FileWatcherHealthRecord } from "./watch-process.js";
import { CacheDirFilter, compileWatchExclude, matchWatchExclude, type CacheEvidence, type WatchExcludeSet } from "./watch-scope.js";
import { installSpawnFdReserve } from "./spawn-fd-reserve.js";

/** How often the Git observer searches the project for independent clones on its own. */
const GIT_CLONE_SCAN_MS = 10 * 60_000;

/** What the Git observer does with a separate tree — stated exactly, never more than it does. */
function separateTreeObserverNote(kind: WorktreeBoundaryKind, observerOn: boolean): string {
  if (!observerOn) return " (Git observer off: not observed)";
  return kind === "LINKED"
    ? " (the Git observer records its commits)"
    : " (the Git observer records its commits only if it is a clone of this project — same origin or shared history; another repository is skipped)";
}

const HEARTBEAT_FAILURE_BACKOFF_MS = 5_000;
/** Test/diagnostic hook (like DEV_GUARD_GIT_POLL_MS): a shorter interval, never below 100 ms. */
const intervalFromEnv = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 100 ? value : fallback;
};
/** How often separate Git trees kept out of the file watcher are re-checked (a `.git` removed in place). */
const SEPARATE_TREE_RECHECK_MS = intervalFromEnv("DEV_GUARD_SEPARATE_TREE_RECHECK_MS", 30_000);
// A persistent (launchd) watch runs for days: Project Knowledge is re-checked
// against its fingerprint while idle, not only at watch start.
const KNOWLEDGE_RECHECK_MS = intervalFromEnv("DEV_GUARD_KNOWLEDGE_RECHECK_MS", 30 * 60_000);
/** A watcher rebuild (new tree found while watching, or one became a plain directory) at most this often. */
const WATCHER_REBUILD_MIN_INTERVAL_MS = intervalFromEnv("DEV_GUARD_WATCHER_REBUILD_MIN_MS", 30_000);
const WATCHER_REBUILD_DEBOUNCE_MS = Math.min(2_000, WATCHER_REBUILD_MIN_INTERVAL_MS);
const MAX_TRACKED_SEPARATE_TREES = 256;
const MAX_TRACKED_EXCLUDED_DIRS = 1_024;
/**
 * macOS: libuv keeps every directory watch of a process in ONE FSEvents
 * stream, which takes at most 4,096 paths. Past that, the stream cannot
 * start and EVERY directory watch of the process gets EMFILE — not just the
 * excess (measured: 4,096 empty directories watch fine, 4,100 fail all
 * 4,100). Elsewhere: no such per-process cap (Linux has inotify's own,
 * system-wide limit).
 */
const DIR_WATCH_LIMIT: number | undefined = process.platform === "darwin" ? intervalFromEnv("DEV_GUARD_DIR_WATCH_LIMIT", 4_096) : undefined;

/**
 * File-watcher backends.
 * - `chokidar`: one fs.watch per directory. On macOS they all share the one
 *   FSEvents stream capped at DIR_WATCH_LIMIT paths.
 * - `fs-recursive` (macOS only): ONE recursive fs.watch of the project root —
 *   one FSEvents path, so no per-directory cap. DevGuard's ignore rule is
 *   applied to every event instead of before a directory is read.
 *
 * `auto` (default) keeps chokidar, and uses `fs-recursive` when the scope
 * would not fit under the cap: at start (a bounded count of the directories
 * chokidar would watch), or later, on the first EMFILE (a rebuild switches
 * the backend). Override: DEV_GUARD_WATCH_BACKEND=chokidar|fs-recursive|auto.
 */
type WatcherBackend = "chokidar" | "fs-recursive";
const RECURSIVE_BACKEND_SUPPORTED = process.platform === "darwin";
function requestedWatcherBackend(): WatcherBackend | "auto" {
  const value = process.env.DEV_GUARD_WATCH_BACKEND?.trim();
  if (value === "chokidar") return "chokidar";
  if (value === "fs-recursive" && RECURSIVE_BACKEND_SUPPORTED) return "fs-recursive";
  return "auto";
}

/**
 * Directories chokidar would watch, counted with the same ignore rule and
 * depth, stopping at `stopAt` (a lower bound past that). Synchronous and
 * read-only: one readdir per directory.
 */
export function countWatchedDirectories(
  root: string,
  ignored: (path: string, stats?: { isDirectory(): boolean; ino?: number }) => boolean,
  depth: number,
  stopAt: number
): number {
  let count = 0;
  const stack: Array<{ abs: string; level: number }> = [{ abs: root, level: 0 }];
  while (stack.length > 0 && count < stopAt) {
    const { abs, level } = stack.pop()!;
    count += 1;
    if (level >= depth) continue;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = join(abs, entry.name);
      let stats;
      try {
        stats = lstatSync(child);
      } catch {
        continue;
      }
      if (ignored(child, stats)) continue;
      stack.push({ abs: child, level: level + 1 });
    }
  }
  return count;
}

type WatchStatus = "idle" | "active" | "ready_for_done" | "finalizing" | "processed";

interface WatchOptions {
  stableAfterMs: number;
  compact: boolean;
  depth: number;
  poll: boolean;
  includeLockfiles: boolean;
  manual: boolean;
  dashboard: boolean;
  autoCompleteDelayMs: number;
  /**
   * Git Observer (P0-1): on by default — commits, branch switches, HEAD
   * rewrites and uncommitted changes of separate worktrees. Off only by
   * --no-git-observer, DEV_GUARD_GIT_OBSERVER=0 or watch.gitObserver=false.
   */
  gitObserver: boolean;
  /** Where the on/off came from (shown at start, so an opt-out is never silent). */
  gitObserverSource: "default" | "flag" | "env" | "config";
  gitPollMs: number;
  /** `watch.exclude`: project-relative paths the file watcher never enters (watch-scope.ts). */
  exclude: WatchExcludeSet;
}

const watchRoots = [".", "app", "components", "lib", "hooks", "utils", "constants", "styles", "supabase", "src", "packages", "docs", DEVGUARD_DIR];
const excludedSummary = `node_modules/**, .git/**, dist/**, build/**, .next/**, coverage/**, ${DEVGUARD_DIR}/**`;

export async function runWatch(root: string, args: string[]): Promise<void> {
  logMemSnapshot("runWatch:start");
  // Checked before the dashboard server starts — an open server would keep
  // a failed process alive.
  const invalidRoot = await validateProjectRoot(root);
  if (invalidRoot) {
    console.error(`dev-guard watch: ${invalidRoot}`);
    process.exitCode = 1;
    return;
  }
  const watchConfig = await loadWatchConfig(root);
  const options = parseWatchOptions(args, watchConfig);
  // One watch per project, decided before anything starts (dashboard port,
  // hooks, the file watcher). A running watch is never stopped for the user.
  const lockAttempt = acquireWatchLock(root).catch((error: unknown) => {
    console.error(`dev-guard watch: could not check for another watch (${errorMessage(error)}); starting anyway`);
    return undefined;
  });
  // Ctrl+C while still starting (prepare can take a while on a large
  // project): release the lock and leave, instead of dying with it held.
  // Installed before the lock is taken: the lock file exists as soon as
  // acquireWatchLock writes it, and a Ctrl+C in that turn used to kill the
  // watch by the default signal action with the lock still held.
  const earlyStop = () => {
    void lockAttempt.then((taken) => (taken?.acquired ? taken.release() : undefined)).finally(() => process.exit(130));
  };
  // ONE listener per signal for the whole run; only its target changes once
  // startup is done. Swapping listeners (remove earlyStop, then add
  // shutdown) dropped a Ctrl+C that arrived in that turn: Node closes the
  // signal handle when the listener count reaches 0, and a signal libuv had
  // already caught for the closed handle is never delivered to the new one.
  // The watch then kept running after Ctrl+C.
  let onStopSignal: () => void = earlyStop;
  const stopSignal = () => onStopSignal();
  process.on("SIGINT", stopSignal);
  process.on("SIGTERM", stopSignal);
  const lock = await lockAttempt;
  if (lock && !lock.acquired) {
    const { holder } = lock;
    console.error(`dev-guard watch: another watch is already running for this project${holder.pid ? ` (pid ${holder.pid}${holder.startedAt ? `, started ${holder.startedAt}` : ""})` : ""} — ${holder.reason}.`);
    console.error("  Nothing was started. That watch keeps running; DevGuard never stops it for you. To restart, stop it first (Ctrl+C in its terminal), then run `dev-guard watch` again.");
    process.exitCode = 1;
    return;
  }
  if (lock?.acquired && lock.tookOver) console.log(`watch: took over a stale watch lock — ${lock.tookOver}`);
  // Before the file watcher takes thousands of fds: keep a few low fd numbers
  // for child processes (macOS posix_spawn refuses pipe fds >= 10,240 — see
  // spawn-fd-reserve.ts). Without it every `git` of the watch failed with
  // `spawn EBADF` on a large project.
  installSpawnFdReserve();
  const locale = await refreshRuntimeLocale(root);
  let dashboard: DashboardServerHandle | undefined;
  let dashboardOpenFailed = false;
  let dashboardWarning: string | undefined;
  if (options.dashboard) {
    try {
      dashboard = await startDashboardServer(root);
      dashboardOpenFailed = !(await openDashboardBrowser(dashboard.url));
    } catch (error) {
      dashboardWarning = errorMessage(error);
    }
  }
  logMemSnapshot("runWatch:after-dashboard-start");

  console.log("DevGuard");
  console.log("");
  // Same engine as `dev-guard setup`: a first watch prepares the project
  // itself; later watches find everything fresh and skip straight to watching.
  const prepareResult = await prepareWatchProject(root, {
    dashboardEnabled: options.dashboard,
    dashboardReady: Boolean(dashboard),
    onProgress: (line) => console.log(line)
  });
  printStartup({
    prepareResult,
    locale,
    dashboard,
    dashboardOpenFailed,
    dashboardWarning,
    dashboardEnabled: options.dashboard
  });

  logMemSnapshot("runWatch:after-prepare-and-printStartup");
  await ensureDevguardWorkspace(root);
  // Leftovers no process will use again (storage-hygiene.ts). Silent unless something was removed.
  const hygiene = await sweepStaleArtifacts(root).catch(() => undefined);
  if (hygiene && hygiene.tempFilesRemoved + hygiene.rotatedLogsRemoved > 0 && !options.compact) {
    console.log(`storage: removed ${hygiene.tempFilesRemoved} orphaned temp file(s) and ${hygiene.rotatedLogsRemoved} rotated log(s) older than 30 days (${(hygiene.bytesFreed / 1024 / 1024).toFixed(1)} MB) — no record was touched.`);
  }
  const strategyReport = await getAgentStrategyReport(root);
  logMemSnapshot("runWatch:after-getAgentStrategyReport");
  const runtimeVerified = strategyReport.strategies.some((strategy) => strategy.name !== "manual" && strategy.runtimeVerified);
  const autoStrategyInstalled = strategyReport.strategies.some((strategy) => strategy.name !== "manual" && strategy.installed);
  const autoMode = !options.manual && autoStrategyInstalled;
  await startWatchSession(root);

  // Completion Ownership: when a Claude/Codex Stop hook has PROVEN it
  // actually fires in this project (runtimeVerified — the hook's own log
  // shows a past successful run, not just that it's configured), that hook
  // is the authoritative completion signal. It reflects the agent's own
  // belief that a turn/task really ended; watch's file-inactivity timer is
  // only ever a guess about that ("20s stable + 8s delay" means "nothing
  // changed for a while", not "the AI is done" — see the hardening task
  // this implements). The inactivity-based auto-complete below is the
  // FALLBACK used only while no verified hook exists yet (a pure
  // manual-editing workflow has no better signal), so a brand-new project
  // keeps today's zero-flag automatic behavior until a hook proves itself,
  // and a project with a working hook stops double-guessing completion.
  // An explicit --manual/--no-auto-complete/config override still always
  // wins over both of these (checked below via options.autoCompleteDelayMs,
  // which parseWatchOptions already zeroed out for those cases).
  const completionOwner: "hook" | "inactivity-fallback" = runtimeVerified ? "hook" : "inactivity-fallback";
  const autoCompleteEnabled = completionOwner === "inactivity-fallback" && options.autoCompleteDelayMs > 0;
  if (!options.compact) {
    console.log("");
    console.log(
      completionOwner === "hook"
        ? "Completion owner: verified Claude/Codex Stop hook — file-inactivity auto-finalize is disabled; the hook finalizes each turn."
        : options.autoCompleteDelayMs > 0
          ? "Completion owner: file-inactivity fallback (no verified Claude/Codex hook yet) — install one for turn-accurate completion, or run `dev-guard done` yourself anytime."
          : "Completion owner: manual — run `dev-guard done` when a task finishes."
    );
  }

  let status: WatchStatus = "idle";
  let stableTimer: NodeJS.Timeout | undefined;
  let autoCompleteTimer: NodeJS.Timeout | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  let isAutoFinalizing = false;
  let pendingDuringFinalize: string[] = [];
  let lastPrintedKey = "";
  let lastTransitionKey = "";
  let lastSeenProcessedAt = (await readProjectState(root)).lastProcessedAt;
  const worktreeBoundaries = new WorktreeBoundaryFilter(root);
  const reportedBoundaries = new Set<string>();
  const cacheDirs = new CacheDirFilter(root);
  /**
   * Directories kept out of the file watcher by watch.exclude or as a
   * verified cache (bounded). An event from one of them — a cache that
   * appeared while the watcher was already inside, the removal of an
   * excluded directory — is never a project change.
   */
  const excludedDirs = new Map<string, WatchExclusion>();
  const excludedAncestor = (path: string): string | undefined => {
    if (excludedDirs.size === 0) return undefined;
    let index = path.indexOf("/");
    for (;;) {
      const dir = index < 0 ? path : path.slice(0, index);
      if (excludedDirs.has(dir)) return dir;
      if (index < 0) return undefined;
      index = path.indexOf("/", index + 1);
    }
  };
  /** The active file watcher (replaced by a rebuild). */
  let currentWatcher: unknown;

  const printState = async (nextStatus: WatchStatus) => {
    const runtime = await readRuntimeState(root);
    const projectState = await readProjectState(root);
    const dashboard = formatWatchDashboard(runtime, {
      autoMode,
      manual: options.manual,
      runtimeVerified
    });
    const key = `${nextStatus}:${formatWatchDashboardKey(runtime, {
      autoMode,
      manual: options.manual,
      runtimeVerified
    })}:${projectState.lastProcessedAt ?? "none"}:${projectState.lastQualityVerdict ?? "unknown"}`;
    if (key === lastPrintedKey) {
      return;
    }
    lastPrintedKey = key;
    status = nextStatus;
    if (options.dashboard) {
      const transitionKey = `${dashboard.transition}:${runtime.changeCountSinceIdle ?? 0}:${runtime.pendingChangedFiles.length}`;
      if (transitionKey !== lastTransitionKey) {
        console.log(`\n${dashboard.transition}`);
        lastTransitionKey = transitionKey;
      }
      return;
    }
    console.log("");
    const transitionKey = `${dashboard.transition}:${runtime.changeCountSinceIdle ?? 0}:${runtime.pendingChangedFiles.length}`;
    if (transitionKey !== lastTransitionKey) {
      console.log(dashboard.transition);
      console.log("");
      lastTransitionKey = transitionKey;
    }
    console.log(dashboard.lines.join("\n"));
  };

  const refreshExternalDoneState = async () => {
    const projectState = await readProjectState(root);
    const processedAt = projectState.lastProcessedAt;
    if (!processedAt || processedAt === lastSeenProcessedAt) {
      return;
    }
    const runtime = await readRuntimeState(root);
    const pendingIsStale = runtime.pendingChangedFiles.length === 0 || (await allPendingFilesAtOrBefore(root, runtime.pendingChangedFiles, processedAt));
    if (pendingIsStale) {
      lastSeenProcessedAt = processedAt;
      clearTimeout(stableTimer);
      clearTimeout(autoCompleteTimer);
      autoCompleteTimer = undefined;
      if (runtime.pendingChangedFiles.length > 0 || (runtime.lastStatus ?? "idle") !== "idle") {
        await resetRuntimeState(root);
      }
      await startWatchSession(root);
      lastPrintedKey = "";
      status = "processed";
      if (options.dashboard) {
        console.log("");
        console.log(`Completion processed. Quality: ${projectState.lastQualityVerdict ?? "unknown"}`);
      } else {
        console.log("");
        console.log(`done: quality=${projectState.lastQualityVerdict ?? "unknown"}; ${projectState.lastQualityVerdict && projectState.lastQualityVerdict !== "PASS" ? `review ${devguardPaths.qualityReport}` : "keep editing"}`);
      }
      await printState("idle");
    }
  };

  const runAutoComplete = async () => {
    if (isAutoFinalizing) {
      return;
    }
    isAutoFinalizing = true;
    pendingDuringFinalize = [];

    try {
      const current = await readRuntimeState(root);
      await writeRuntimeState(root, { ...current, lastStatus: "finalizing" });
    } catch {
      // Non-fatal: dashboard may briefly show wrong state
    }
    await printState("finalizing");

    if (!options.compact) {
      console.log("auto: finalizing session...");
    }

    let finalizeError: unknown;
    try {
      const result = await processDoneEvent(root, { completionSource: "watch-auto-finalize" });
      if (!options.compact) {
        console.log(`auto: done — ${result.changedFiles.length} file(s); quality=${result.qualityVerdict}`);
        if (result.qualityVerdict !== "PASS") {
          console.log(`review: ${devguardPaths.qualityReport}`);
        }
      }
    } catch (error) {
      finalizeError = error;
      console.error(`auto: finalization failed — ${errorMessage(error)}`);
      console.error("recovery: run dev-guard done");
    }

    isAutoFinalizing = false;

    if (finalizeError) {
      lastPrintedKey = "";
      await printState("idle");
      return;
    }

    if (pendingDuringFinalize.length > 0) {
      const deferred = pendingDuringFinalize.filter((path) => !isIgnoredWatchPath(path) && !isLockfilePath(path, options));
      pendingDuringFinalize = [];
      lastSeenProcessedAt = (await readProjectState(root)).lastProcessedAt;
      lastPrintedKey = "";
      await startWatchSession(root);
      if (deferred.length > 0) {
        await handleChanges([...new Set(deferred)]);
      } else {
        await printState("idle");
      }
    } else {
      lastSeenProcessedAt = (await readProjectState(root)).lastProcessedAt;
      lastPrintedKey = "";
      await startWatchSession(root);
      await printState("idle");
    }
  };

  /** Whether one watcher event is a change of this project's task (the per-path rules). */
  const isProjectChange = async (path: string): Promise<boolean> => {
    if (!path) {
      return false;
    }
    if (isWatchUiRefreshPath(path)) {
      await refreshExternalDoneState();
      return false;
    }
    if (isIgnoredWatchPath(path) || isLockfilePath(path, options)) {
      return false;
    }
    // watch.exclude and verified caches: never a project change (the
    // fs.watch fallback and a watcher that entered a directory before it
    // became a cache still deliver events from there).
    const normalizedPath = path.replace(/\\/g, "/");
    if (matchWatchExclude(options.exclude, normalizedPath)) return false;
    const cache = cacheDirs.cacheAncestorSync(normalizedPath);
    if (cache) {
      // Once per directory (getWatched() walks every watched path).
      if (!excludedDirs.has(cache.dir) && watcherIsInside(currentWatcher, join(root, cache.dir))) {
        onExcluded(cache.dir, { source: "cache", evidence: cache.evidence });
        scheduleWatcherRebuild(`${cache.dir}/ is a verified cache (${cache.evidence.evidence})`);
      }
      return false;
    }
    const formerCache = excludedAncestor(normalizedPath);
    if (formerCache) {
      // No longer a cache: removed (its removal is no project change), or
      // recreated as a plain directory (watched again from now on).
      excludedDirs.delete(formerCache);
      reportedExclusions.delete(formerCache);
      cacheDirs.forget(formerCache);
      if (!(await stat(join(root, formerCache)).then(() => true).catch(() => false))) return false;
    }
    // A separate Git working tree inside the project (a linked worktree under
    // .local/, a nested clone): never a change of the main task. The Git
    // Observer records what happens there; the file watcher stays out of it.
    const boundary = await worktreeBoundaries.boundaryFor(path).catch(() => undefined);
    if (boundary) {
      if (!options.compact && !reportedBoundaries.has(boundary.dir)) {
        if (reportedBoundaries.size >= 256) reportedBoundaries.clear();
        reportedBoundaries.add(boundary.dir);
        console.log(`change ignored: ${boundary.dir}/ is a separate Git ${boundary.kind === "LINKED" ? "worktree" : "repository"} — not a change of this project's task${separateTreeObserverNote(boundary.kind, options.gitObserver)}`);
      }
      // Found only now (it appeared while the watch was already inside it):
      // rebuild the file watcher so the tree stops being watched at all.
      if (watcherIsInside(currentWatcher, join(root, boundary.dir))) {
        trackSeparateTree(boundary.dir, boundary.kind);
        scheduleWatcherRebuild(`${boundary.dir}/ became a separate Git ${boundary.kind === "LINKED" ? "worktree" : "repository"}`);
      }
      return false;
    }
    return true;
  };

  /**
   * A batch of watcher events (everything that queued while the previous
   * batch was handled): the per-path rules for each, then ONE runtime write
   * and ONE dashboard render for all of them. A burst such as a copied
   * source tree used to cost a full read and rewrite of runtime.json per
   * event.
   */
  const MAX_CHANGE_LINES_PER_BATCH = 50;
  const handleChanges = async (paths: string[]) => {
    const changed: string[] = [];
    for (const path of paths) {
      if (await isProjectChange(path)) changed.push(path);
    }
    if (changed.length === 0) {
      return;
    }

    // If auto-finalization is actively running, buffer the changes for replay afterwards
    if (isAutoFinalizing) {
      pendingDuringFinalize.push(...changed);
      return;
    }

    try {
      const projectState = await readProjectState(root);
      let fresh = changed;
      if (projectState.lastProcessedAt) {
        // A file written no later than the last completion is that
        // completion's own write, not new work (a path that no longer
        // exists counts as such: atomic-write and editor temp files).
        const processedAt = projectState.lastProcessedAt;
        fresh = [];
        for (const path of changed) {
          if (!(await pathMtimeAtOrBefore(root, path, processedAt))) fresh.push(path);
        }
        if (fresh.length < changed.length) await refreshExternalDoneState();
        // Not new work: the auto-finalize grace timer keeps running. (It
        // used to be cancelled before this check and never re-armed, so a
        // temp file vanishing in the grace window left the watch waiting
        // in ready_for_done until the next real edit.)
        if (fresh.length === 0) return;
      }
      // New work arrived: cancel the pending auto-finalize grace timer.
      if (autoCompleteTimer !== undefined) {
        clearTimeout(autoCompleteTimer);
        autoCompleteTimer = undefined;
      }
      clearTimeout(stableTimer);
      await recordRuntimeChange(root, fresh, { idleAfterMs: options.stableAfterMs });
      await printState("active");
      stableTimer = setTimeout(async () => {
        try {
          const latest = await readRuntimeState(root);
          const projectState = await readProjectState(root);
          if (projectState.lastProcessedAt && latest.lastChangedAt && Date.parse(latest.lastChangedAt) <= Date.parse(projectState.lastProcessedAt)) {
            console.warn("watch warning: stale stable write skipped after external done");
            await resetRuntimeState(root);
            await refreshExternalDoneState();
            return;
          }
          await markRuntimeStable(root, hashRuntimeFiles(latest.pendingChangedFiles));
          const afterStable = await readRuntimeState(root);
          if (afterStable.pendingChangedFiles.length > 0 && autoCompleteEnabled) {
            await printState("ready_for_done");
            if (!options.compact) {
              console.log(`auto: settling done; finalizing in ${options.autoCompleteDelayMs / 1000}s...`);
            }
            autoCompleteTimer = setTimeout(() => {
              void runAutoComplete();
            }, options.autoCompleteDelayMs);
          } else {
            await printState(afterStable.pendingChangedFiles.length > 0 ? "ready_for_done" : "idle");
          }
        } catch (error) {
          console.error(`watch warning: ${errorMessage(error)}`);
        }
      }, options.stableAfterMs);
      if (!options.compact) {
        for (const path of fresh.slice(0, MAX_CHANGE_LINES_PER_BATCH)) console.log(`change: ${path}`);
        if (fresh.length > MAX_CHANGE_LINES_PER_BATCH) console.log(`change: … and ${fresh.length - MAX_CHANGE_LINES_PER_BATCH} more in this burst`);
      }
    } catch (error) {
      console.error(`watch warning: ${errorMessage(error)}`);
      console.error("recovery: fix the file issue or run dev-guard reset");
    }
  };

  // Events queue up while a batch is handled; the next batch takes all of
  // them. One drain loop at a time, so batches keep their order.
  let eventQueue = Promise.resolve();
  let queuedPaths: string[] = [];
  let draining = false;
  let watcherEventCount = 0;
  const eventCountByPath = new Map<string, number>();
  const enqueueChange = (path: string) => {
    watcherEventCount += 1;
    if (memDebugEnabled()) eventCountByPath.set(path, (eventCountByPath.get(path) ?? 0) + 1);
    queuedPaths.push(path);
    if (draining) return;
    draining = true;
    eventQueue = eventQueue.then(async () => {
      try {
        while (queuedPaths.length > 0) {
          const batch = [...new Set(queuedPaths)];
          queuedPaths = [];
          try {
            await handleChanges(batch);
          } catch (error) {
            console.error(`watch warning: ${errorMessage(error)}`);
          }
        }
      } finally {
        draining = false;
      }
    });
  };

  // Separate Git trees (linked worktrees, nested clones) are kept out of the
  // file watcher from the first traversal on: chokidar never enters them.
  // Tracked (bounded) so a tree that later becomes a plain directory is
  // watched again.
  const separateTrees = new Map<string, WorktreeBoundaryKind>();
  const trackSeparateTree = (dir: string, kind: WorktreeBoundaryKind): boolean => {
    if (separateTrees.has(dir)) return false;
    if (separateTrees.size >= MAX_TRACKED_SEPARATE_TREES) separateTrees.delete(separateTrees.keys().next().value as string);
    separateTrees.set(dir, kind);
    return true;
  };
  const onSeparateTree = (dir: string, kind: WorktreeBoundaryKind) => {
    if (!trackSeparateTree(dir, kind) || options.compact) return;
    console.log(`not watched: ${dir}/ is a separate Git ${kind === "LINKED" ? "worktree" : "repository"} — its edits are not this project's task${separateTreeObserverNote(kind, options.gitObserver)}`);
  };
  const reportedExclusions = new Set<string>();
  const onExcluded = (dir: string, why: WatchExclusion) => {
    if (!excludedDirs.has(dir)) {
      if (excludedDirs.size >= MAX_TRACKED_EXCLUDED_DIRS) excludedDirs.delete(excludedDirs.keys().next().value as string);
      excludedDirs.set(dir, why);
    }
    if (why.source !== "cache" || options.compact || reportedExclusions.has(dir)) return;
    reportedExclusions.add(dir);
    console.log(`not watched: ${dir}/ is a verified cache — ${why.evidence.evidence}`);
  };
  const ignored = createWatchIgnored(root, options, worktreeBoundaries, onSeparateTree, { caches: cacheDirs, exclude: options.exclude, onExcluded });
  const requestedBackend = requestedWatcherBackend();
  let backend: WatcherBackend = requestedBackend === "auto" ? "chokidar" : requestedBackend;
  if (requestedBackend === "auto" && RECURSIVE_BACKEND_SUPPORTED && DIR_WATCH_LIMIT !== undefined && !options.poll) {
    // At the cap chokidar's every directory watch would fail; below it (the
    // 85 % band included) it works, with the near-limit warning, and a later
    // EMFILE still switches (onWatchLimit).
    const counted = countWatchedDirectories(root, ignored, options.depth, DIR_WATCH_LIMIT);
    if (counted >= DIR_WATCH_LIMIT) {
      backend = "fs-recursive";
      console.log(`file watcher: at least ${counted} directories in scope — the ${DIR_WATCH_LIMIT} directory watches macOS allows a process would all fail (EMFILE), so the project is watched with ONE recursive watch instead (no per-directory limit).`);
    }
  }
  // Shown always (compact too): these are the user's own decisions, and
  // what they cost must be visible.
  for (const rejected of options.exclude.rejected) console.error(`watch warning: watch.exclude entry "${rejected.entry}" ignored — ${rejected.reason}`);
  for (const entry of options.exclude.paths) {
    const exists = await stat(join(root, entry)).then(() => true).catch(() => false);
    console.log(`not watched (watch.exclude): ${entry}${exists ? "/" : " — not found (entries match exact, case-sensitive project-relative paths)"}`);
  }
  if (options.exclude.paths.length > 0) {
    console.log("  The file watcher does not see edits there: they are never pending and never auto-finalize. `dev-guard done` still lists those that are in the project's own `git status`; the Git observer covers only separate Git worktrees (their commits and uncommitted changes), never a plain excluded directory.");
  }

  // Rebuild = a fresh watcher with the current exclusions; the old one is
  // closed only once the new one is ready, so no project edit goes unseen
  // in between (a duplicate event in the overlap is harmless).
  let rebuildTimer: NodeJS.Timeout | undefined;
  let rebuilding = false;
  let lastRebuildAt = 0;
  let shuttingDown = false;
  const scheduleWatcherRebuild = (why: string) => {
    if (rebuildTimer || rebuilding || shuttingDown) return;
    const wait = Math.max(WATCHER_REBUILD_DEBOUNCE_MS, lastRebuildAt + WATCHER_REBUILD_MIN_INTERVAL_MS - Date.now());
    rebuildTimer = setTimeout(() => {
      rebuildTimer = undefined;
      void rebuildWatcher(why);
    }, wait);
  };
  // The directory-watch cap was hit (EMFILE): every directory watch of the
  // process may be failing now. Switch to one recursive watch (macOS), unless
  // the backend was pinned.
  const onWatchLimit = () => {
    if (backend === "fs-recursive" || requestedBackend !== "auto" || !RECURSIVE_BACKEND_SUPPORTED || options.poll) return;
    backend = "fs-recursive";
    console.error("watch warning: the directory-watch limit was reached (EMFILE) — switching the file watcher to one recursive watch of the project");
    scheduleWatcherRebuild("switched to one recursive watch after EMFILE");
  };
  const rebuildWatcher = async (why: string) => {
    if (rebuilding || shuttingDown) return;
    rebuilding = true;
    lastRebuildAt = Date.now();
    try {
      // The overlap does not double the directory watches: chokidar shares
      // one fs.watch per path between the watchers of a process (measured
      // on a 3,000-directory tree next to macOS's 4,096 cap: no EMFILE).
      const next = await createWatcher(root, enqueueChange, options, ignored, backend, onWatchLimit);
      await watcherReady(next);
      if (shuttingDown) {
        await closeWatcher(next).catch(() => undefined);
        return;
      }
      const previous = currentWatcher;
      currentWatcher = next;
      await closeWatcher(previous).catch(() => undefined);
      if (!options.compact) console.log(`file watcher refreshed: ${why}`);
    } catch (error) {
      console.error(`watch warning: file watcher refresh failed (${errorMessage(error)}); the previous watcher stays active`);
    } finally {
      rebuilding = false;
    }
  };
  const dropVanishedExclusions = async () => {
    for (const [dir, why] of [...excludedDirs]) {
      if (why.source !== "cache") continue;
      const exists = await stat(join(root, dir)).then((info) => info.isDirectory()).catch(() => false);
      if (!exists) {
        excludedDirs.delete(dir);
        reportedExclusions.delete(dir);
        cacheDirs.forget(dir);
      }
    }
  };
  let lastSeparateTreeCheckAt = Date.now();
  let lastKnowledgeCheckAt = Date.now();
  let knowledgeCheckRunning = false;
  const recheckSeparateTrees = async () => {
    lastSeparateTreeCheckAt = Date.now();
    for (const dir of [...separateTrees.keys()]) {
      const abs = join(root, dir);
      const exists = await stat(abs).then((info) => info.isDirectory()).catch(() => false);
      // Gone: chokidar's parent directory sees a re-creation and classifies it afresh.
      if (!exists) {
        separateTrees.delete(dir);
        worktreeBoundaries.forget(dir);
        continue;
      }
      if ((await classifyGitEntry(abs).catch(() => "CLONE" as const)) === null) {
        separateTrees.delete(dir);
        worktreeBoundaries.forget(dir);
        reportedBoundaries.delete(dir);
        scheduleWatcherRebuild(`${dir}/ is no longer a separate Git tree — watched again`);
      }
    }
  };
  currentWatcher = await createWatcher(root, enqueueChange, options, ignored, backend, onWatchLimit);
  logMemSnapshot("runWatch:after-createWatcher");
  if (memDebugEnabled()) void watcherReady(currentWatcher).then(() => logMemSnapshot("runWatch:watcher-ready", { separateTrees: separateTrees.size }));
  // Independent of the file watcher above: it only appends Git activity to
  // the ledger. No processDoneEvent, no runtime.json, no task/validation.
  let gitWatch: GitWatchLoop | undefined;
  if (options.gitObserver) {
    const signalsEnv = process.env.DEV_GUARD_UNCOMMITTED_SIGNALS;
    const fallbackMs = Number(process.env.DEV_GUARD_UNCOMMITTED_FALLBACK_MS);
    gitWatch = startGitWatch(root, {
      intervalMs: options.gitPollMs,
      // Independent clones in the project: the separate Git trees the file
      // watcher already found (immediately), plus the observer's own bounded
      // search every few minutes. Only clones of THIS project are observed.
      observerOptions: {
        cloneDirsProvider: () => [...separateTrees.entries()].filter(([, kind]) => kind === "CLONE").map(([dir]) => dir),
        cloneScanMs: GIT_CLONE_SCAN_MS
      },
      log: options.compact ? undefined : (line) => console.log(line),
      warn: (line) => console.error(`watch warning: ${line}`),
      uncommitted: {
        ...(signalsEnv === "fs-events" ? { signals: true } : signalsEnv === "periodic" ? { signals: false } : {}),
        ...(Number.isFinite(fallbackMs) && fallbackMs >= 100 ? { fallbackMs } : {}),
        // One recursive watch per separate worktree is one more path in the
        // process's FSEvents stream: started only while the file watcher's
        // directory count leaves headroom under the cap (never the cause of an EMFILE).
        canAddSignalWatch: (current) => {
          if (DIR_WATCH_LIMIT === undefined) return true;
          const health = watcherHealth(currentWatcher);
          if (!health?.readyAt || health.directories === undefined || fileWatcherState(health) === "DEGRADED") return false;
          return health.directories + current + 1 <= Math.floor(DIR_WATCH_LIMIT * NEAR_LIMIT_RATIO);
        }
      }
    });
    if (!options.compact) {
      const signals = gitWatch.signals?.enabled ? "edit signals (one watch per separate worktree)" : "a slow periodic check";
      console.log(`Git observer: on — every ${options.gitPollMs / 1000}s: main + linked worktrees and independent clones of this project inside it (same origin or shared history), commits, branch switches, HEAD rewrites; uncommitted changes of separate worktrees via \`git status\` on ${signals}. Observations only — never a task, completion or validation.`);
    }
  } else {
    console.log(`Git observer: off (${options.gitObserverSource === "flag" ? "--no-git-observer" : options.gitObserverSource === "env" ? "DEV_GUARD_GIT_OBSERVER=0" : "watch.gitObserver=false"}) — commits and edits in separate worktrees are not observed.`);
  }
  // This process's own record (pid, build, Git Observer health) for status /
  // dashboard / prepare — and the watch's liveness heartbeat (a few hundred
  // bytes every WATCH_RECORD_REFRESH_MS, instead of rewriting runtime.json).
  // Single writer; never Git state (that is the ledger).
  const build = loadedBuild();
  const processStartedAt = new Date().toISOString();
  const recordPath = join(root, devguardPaths.watchProcess);
  let lastRecordBody = "";
  let lastRecordWriteAt = 0;
  const fileWatcherRecord = (): FileWatcherHealthRecord | undefined => {
    const health = watcherHealth(currentWatcher);
    if (!health) return undefined;
    let caches = 0;
    for (const why of excludedDirs.values()) if (why.source === "cache") caches += 1;
    return {
      ...health,
      errors: { ...health.errors },
      excluded: { caches, userPaths: [...options.exclude.paths], separateTrees: separateTrees.size },
      ...(DIR_WATCH_LIMIT !== undefined ? { dirWatchLimit: DIR_WATCH_LIMIT } : {}),
      ...(options.exclude.rejected.length > 0 ? { rejectedExcludes: options.exclude.rejected.map((rejected) => rejected.entry) } : {})
    };
  };
  // One line when a watcher finishes its initial traversal, and one more if
  // it degrades later (a directory added afterwards that cannot be watched).
  let readinessReportedFor: unknown;
  let degradedReportedFor: unknown;
  const reportWatcherReadiness = () => {
    const health = fileWatcherRecord();
    if (!health?.readyAt) return;
    const state = fileWatcherState(health);
    const scope = [
      health.excluded.caches ? `${health.excluded.caches} verified cache dir(s)` : "",
      health.excluded.userPaths.length ? `${health.excluded.userPaths.length} watch.exclude path(s)` : "",
      health.excluded.separateTrees ? `${health.excluded.separateTrees} separate Git tree(s)` : ""
    ].filter(Boolean);
    const summary = health.backend === "fs.watch-recursive" ? `one recursive watch of the project root (no per-directory limit)${scope.length ? `; not entered: ${scope.join(", ")}` : ""}` : `${health.directories ?? "?"} directories, initial scan ${((health.readyMs ?? 0) / 1000).toFixed(1)}s${scope.length ? `; not entered: ${scope.join(", ")}` : ""}`;
    if (state === "DEGRADED") {
      if (degradedReportedFor === currentWatcher) return;
      degradedReportedFor = currentWatcher;
      readinessReportedFor = currentWatcher;
      console.error(`file watcher: DEGRADED — ${health.backend === "fs.watch-fallback" ? health.lastError : `${fileWatcherErrorSummary(health.errors)} watch registration error(s): some project paths are not watched, so edits there go unseen`} (${summary})`);
      console.error("  recovery: list large non-source directories (copies, data) in watch.exclude in .devguard/config.json, then restart dev-guard watch");
      return;
    }
    if (readinessReportedFor === currentWatcher) return;
    readinessReportedFor = currentWatcher;
    if (!options.compact) console.log(`file watcher: ${state} — ${summary}`);
    if (health.dirWatchLimit && health.directories !== undefined && health.directories >= Math.floor(health.dirWatchLimit * NEAR_LIMIT_RATIO)) {
      console.error(`watch warning: ${health.directories} of the ${health.dirWatchLimit} directory watches macOS allows a process — past the limit EVERY directory watch fails (EMFILE). List large non-source directories in watch.exclude in .devguard/config.json.`);
    }
  };
  const writeProcessRecord = async (stoppedAt?: string): Promise<void> => {
    const health = observerHealthFromStats(options.gitObserver, options.gitPollMs, gitWatch?.stats);
    const fileWatcher = fileWatcherRecord();
    const body = JSON.stringify([health, fileWatcher]);
    const now = Date.now();
    // Once shutdown began, only its own "stopped" write lands: a heartbeat
    // still in flight from startup or the tick must not overwrite it.
    if (!stoppedAt && shuttingDown) return;
    if (!stoppedAt && body === lastRecordBody && now - lastRecordWriteAt < WATCH_RECORD_REFRESH_MS) return;
    if (!stoppedAt && isWriteBackingOff(recordPath, HEARTBEAT_FAILURE_BACKOFF_MS, now)) return;
    lastRecordBody = body;
    lastRecordWriteAt = now;
    await writeWatchProcessRecord(root, {
      schemaVersion: WATCH_PROCESS_SCHEMA_VERSION,
      pid: process.pid,
      cliVersion: build.version,
      build: { module: build.module, ...(build.builtAt ? { builtAt: build.builtAt } : {}) },
      startedAt: processStartedAt,
      heartbeatAt: new Date(now).toISOString(),
      ...(stoppedAt ? { stoppedAt } : {}),
      gitObserver: health,
      ...(fileWatcher ? { fileWatcher } : {})
    }).catch(() => undefined);
  };
  // Hand Ctrl+C over to the real shutdown BEFORE this process can say it is
  // running: the record (and its fileWatcher.readyAt) is first written below,
  // and printState awaits file reads after it. Handing over only at the end
  // of startup left a window in which the record already said READY while a
  // Ctrl+C still took the startup-cancel path (exit 130): the Git observer
  // was not stopped and the record never got its stoppedAt. Up to here no
  // await has run since the file watcher and the Git observer started, so
  // no signal can have been dispatched in between. From here on a stop is
  // always shutdown() (exit 0); 130 means "cancelled before it was running".
  let debugTimer: NodeJS.Timeout | undefined;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Cleanup is attempted first; if anything hangs (an open dashboard
    // socket, a watcher backend that never settles), this fallback still
    // guarantees the process exits instead of leaving the terminal stuck
    // after Ctrl+C. unref() so it never itself keeps the process alive.
    const forceExit = setTimeout(() => process.exit(1), 3000);
    forceExit.unref();
    clearTimeout(stableTimer);
    clearTimeout(autoCompleteTimer);
    clearTimeout(rebuildTimer);
    clearInterval(refreshTimer);
    if (debugTimer) clearInterval(debugTimer);
    try {
      await gitWatch?.stop();
    } catch (error) {
      console.error(`watch warning: failed to stop the Git observer cleanly: ${errorMessage(error)}`);
    }
    await writeProcessRecord(new Date().toISOString()).catch(() => undefined);
    if (lock?.acquired) await lock.release().catch(() => undefined);
    // The file watcher is not closed handle by handle: process.exit below
    // releases every watch at once, while closing them one by one blocks
    // for O(n²) on macOS (~45 s for 3,000 directories — Ctrl+C would hang).
    // The fs.watch fallback (one handle) is closed as before.
    if (Array.isArray(currentWatcher)) {
      try {
        await closeWatcher(currentWatcher);
      } catch (error) {
        console.error(`watch warning: failed to close file watcher cleanly: ${errorMessage(error)}`);
      }
    }
    try {
      await dashboard?.close();
    } catch (error) {
      console.error(`watch warning: failed to close dashboard server cleanly: ${errorMessage(error)}`);
    }
    console.log("\ndev-guard watch stopped");
    clearTimeout(forceExit);
    process.exit(0);
  };

  onStopSignal = () => void shutdown();

  await writeProcessRecord();
  void watcherReady(currentWatcher).then(() => {
    reportWatcherReadiness();
    return writeProcessRecord();
  });
  if (!options.dashboard) {
    await printState(status);
  }
  let debugTickCount = 0;
  debugTimer = memDebugEnabled()
    ? setInterval(() => {
        debugTickCount += 1;
        logMemSnapshot(`runWatch:tick#${debugTickCount}`, { watcherEventCount, isAutoFinalizing, status });
        if (debugTickCount % 5 === 0) {
          const top = [...eventCountByPath.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
          console.error(`[mem-debug] top event paths: ${JSON.stringify(top)}`);
          logTopReads();
        }
      }, 2000)
    : undefined;
  // The 1 s tick reads runtime.json / state.json only when one of them
  // changed (inode/size/mtime): an idle watch no longer parses a multi-MB
  // runtime.json every second, and no longer rewrites it every ~5 s for a
  // heartbeat — the process record above carries that.
  const runtimeAbs = join(root, devguardPaths.runtime);
  const stateAbs = join(root, devguardPaths.state);
  let lastExternalKey = "";
  let runtimeStatusCache: { sig: string; status: string } = { sig: "", status: "idle" };
  refreshTimer = setInterval(() => {
    // A stop that arrived while startup was still printing ran shutdown()
    // before this timer existed; it does nothing until process.exit.
    if (shuttingDown) return;
    void (async () => {
      const [runtimeSig, stateSig] = await Promise.all([fileSignature(runtimeAbs), fileSignature(stateAbs)]);
      if (!isAutoFinalizing) {
        const key = `${runtimeSig}|${stateSig}|${lastSeenProcessedAt ?? ""}`;
        if (key !== lastExternalKey) {
          await refreshExternalDoneState();
          lastExternalKey = `${await fileSignature(runtimeAbs)}|${await fileSignature(stateAbs)}|${lastSeenProcessedAt ?? ""}`;
        }
      }
      await writeProcessRecord();
      if (runtimeStatusCache.sig !== runtimeSig) {
        runtimeStatusCache = { sig: runtimeSig, status: (await readRuntimeState(root)).lastStatus ?? "idle" };
      }
      if (runtimeStatusCache.status === "active") {
        await printState("active");
      }
      if (!isAutoFinalizing && !knowledgeCheckRunning && runtimeStatusCache.status !== "active" && Date.now() - lastKnowledgeCheckAt >= KNOWLEDGE_RECHECK_MS) {
        lastKnowledgeCheckAt = Date.now();
        knowledgeCheckRunning = true;
        // Only DevGuard's own generated file is replaced; a failed refresh keeps the previous Knowledge.
        void ensureProjectKnowledge(root)
          .then((result) => {
            if (result.generated) console.log(`Project Knowledge refreshed (${result.status.staleFiles.slice(0, 3).join(", ") || "project files changed"}).`);
            else if (result.warning) console.error(`watch warning: Project Knowledge not refreshed: ${result.warning}; the previous Knowledge stays in use.`);
          })
          .catch((error) => console.error(`watch warning: Project Knowledge check failed: ${errorMessage(error)}`))
          .finally(() => {
            knowledgeCheckRunning = false;
          });
      }
      if ((separateTrees.size > 0 || excludedDirs.size > 0) && Date.now() - lastSeparateTreeCheckAt >= SEPARATE_TREE_RECHECK_MS) {
        await recheckSeparateTrees();
        await dropVanishedExclusions();
      }
      reportWatcherReadiness();
    })().catch((error) => {
      console.error(`watch warning: ${errorMessage(error)}`);
    });
  }, 1000);

  await new Promise<void>(() => {
    // Keep process alive until SIGINT/SIGTERM.
  });
}

function printStartup(input: {
  prepareResult: Awaited<ReturnType<typeof prepareWatchProject>>;
  locale: string;
  dashboard?: DashboardServerHandle;
  dashboardOpenFailed: boolean;
  dashboardWarning?: string;
  dashboardEnabled: boolean;
}): void {
  const { headline, lines } = formatPreparation(input.prepareResult);
  console.log(headline);
  if (lines.length > 0) {
    console.log("");
    for (const line of lines) console.log(line);
  }
  console.log("");
  if (!input.dashboardEnabled) {
    console.log("Dashboard: disabled (--no-dashboard)");
  } else if (input.dashboard) {
    console.log(`Dashboard: ${input.dashboard.url}${input.dashboardOpenFailed ? " (open it in your browser)" : ""}`);
  } else {
    console.log(`! Dashboard could not start: ${input.dashboardWarning ?? "unknown error"}. Watching continues without it; try \`dev-guard dashboard --port <port>\`.`);
  }
  console.log(`Locale: ${input.locale}`);
  console.log("");
  console.log("Watching project...");
}

/**
 * Resolve WatchOptions by merging config file defaults with explicit CLI flag overrides.
 * A CLI flag only overrides config when it is explicitly present in args.
 */
function parseWatchOptions(args: string[], config: WatchConfig): WatchOptions {
  // Number options: CLI overrides config only when flag is explicitly present
  const stableAfterSec = args.includes("--stable-after")
    ? readNumberOption(args, "--stable-after", defaultWatchConfig.stableAfter)
    : (config.stableAfter ?? defaultWatchConfig.stableAfter);

  const autoCompleteDelaySec = args.includes("--auto-complete-delay")
    ? readNumberOption(args, "--auto-complete-delay", defaultWatchConfig.autoCompleteDelay)
    : (config.autoCompleteDelay ?? defaultWatchConfig.autoCompleteDelay);

  const depth = args.includes("--depth")
    ? readNumberOption(args, "--depth", defaultWatchConfig.depth)
    : (config.depth ?? defaultWatchConfig.depth);

  if (stableAfterSec <= 0) {
    throw new Error("watch.stableAfter / --stable-after must be positive.");
  }
  if (autoCompleteDelaySec <= 0) {
    throw new Error("watch.autoCompleteDelay / --auto-complete-delay must be positive.");
  }
  if (depth < 1) {
    throw new Error("watch.depth / --depth must be 1 or greater.");
  }

  // Boolean options: CLI flag takes explicit precedence over config
  const manual = args.includes("--manual") || args.includes("--no-auto");

  const poll = args.includes("--poll") ? true : (config.poll ?? defaultWatchConfig.poll);
  const compact = (args.includes("--compact") || args.includes("--ultra")) ? true : (config.compact ?? defaultWatchConfig.compact);
  const includeLockfiles = args.includes("--include-lockfiles") ? true : (config.includeLockfiles ?? defaultWatchConfig.includeLockfiles);
  const dashboard = args.includes("--no-dashboard") ? false : (config.dashboard ?? defaultWatchConfig.dashboard);

  // Auto-complete: disabled by --manual, --no-auto-complete, or config.autoComplete=false
  const autoCompleteEnabled = !manual && !args.includes("--no-auto-complete") && (config.autoComplete ?? defaultWatchConfig.autoComplete);

  // Git Observer: on by default. --no-git-observer / --git-observer, then
  // DEV_GUARD_GIT_OBSERVER (0/false/off or 1/true/on), then watch.gitObserver.
  const envObserver = (process.env.DEV_GUARD_GIT_OBSERVER ?? "").trim().toLowerCase();
  let gitObserver = true;
  let gitObserverSource: WatchOptions["gitObserverSource"] = "default";
  if (args.includes("--no-git-observer")) {
    gitObserver = false;
    gitObserverSource = "flag";
  } else if (args.includes("--git-observer")) {
    gitObserverSource = "flag";
  } else if (["0", "false", "off", "no"].includes(envObserver)) {
    gitObserver = false;
    gitObserverSource = "env";
  } else if (["1", "true", "on", "yes"].includes(envObserver)) {
    gitObserverSource = "env";
  } else if (config.gitObserver === false) {
    gitObserver = false;
    gitObserverSource = "config";
  }
  let gitPollMs: number = GIT_WATCH_DEFAULTS.intervalMs;
  if (args.includes("--git-poll-interval")) {
    const seconds = readNumberOption(args, "--git-poll-interval", GIT_WATCH_DEFAULTS.intervalMs / 1000);
    if (seconds < 1) throw new Error("--git-poll-interval must be at least 1 (seconds).");
    gitPollMs = seconds * 1000;
  } else if (process.env.DEV_GUARD_GIT_POLL_MS) {
    // Test/diagnostic hook: sub-second polling for lifecycle tests.
    const ms = Number(process.env.DEV_GUARD_GIT_POLL_MS);
    if (Number.isFinite(ms) && ms >= 20) gitPollMs = ms;
  }

  return {
    stableAfterMs: stableAfterSec * 1000,
    compact,
    depth,
    poll,
    includeLockfiles,
    manual,
    dashboard,
    autoCompleteDelayMs: autoCompleteEnabled ? autoCompleteDelaySec * 1000 : 0,
    gitObserver,
    gitObserverSource,
    gitPollMs,
    exclude: compileWatchExclude(config.exclude)
  };
}

/** Why the file watcher keeps out of a directory (beyond the fixed ignore rule and separate Git trees). */
export type WatchExclusion = { source: "watch.exclude"; entry: string } | { source: "cache"; evidence: CacheEvidence };

export interface WatchScopeOptions {
  /** Verified caches (watch-scope.ts): never traversed. */
  caches?: CacheDirFilter;
  /** `watch.exclude`: never traversed. */
  exclude?: WatchExcludeSet;
  onExcluded?: (dir: string, why: WatchExclusion) => void;
}

/**
 * The file watcher's ignore rule. Besides DevGuard's own artifacts, generated
 * output and lockfiles, a directory that is the root of a separate Git tree
 * (linked worktree, nested clone — not a submodule; see worktree-boundary.ts)
 * is ignored, so chokidar never traverses or watches inside it. So are a
 * path listed in `watch.exclude` and a directory proven to be a tool cache
 * (watch-scope.ts) — decided before chokidar reads the directory, so no
 * fs.watch handle is ever opened inside. Only directories are classified,
 * one cached lstat each; a failed check never excludes a directory.
 */
export function createWatchIgnored(
  root: string,
  options: { includeLockfiles: boolean },
  gate: WorktreeBoundaryFilter,
  onSeparateTree?: (dir: string, kind: WorktreeBoundaryKind) => void,
  scope: WatchScopeOptions = {}
): (path: string, stats?: { isDirectory(): boolean; ino?: number }) => boolean {
  return (path, stats) => {
    // relative(root, path), not a string-prefix replace: chokidar calls
    // `ignored` for the watch ROOT itself too (and that path has no
    // trailing "root/" to strip), so a naive `path.replace(\`${root}/\`,
    // "")` leaves the FULL ABSOLUTE path — including every ancestor
    // directory segment OUTSIDE the project — unstripped. isIgnoredWatchPath
    // matches by path SEGMENT, so an ancestor directory that happens to
    // start with "devguard-" (a sibling checkout, a parent folder named
    // after a generated-dir pattern, etc.) silently classified the ROOT
    // itself as an ignored DevGuard artifact, which made chokidar watch
    // nothing at all — no files, no changes, ever, with zero error
    // output. Reproduced directly: a project at
    // /tmp/devguard-whatever-test/ never saw a single file change.
    // relative() always returns "" for the root itself (never matches
    // any ignore pattern) and the correct project-relative path for
    // everything else, regardless of trailing slashes.
    const normalized = relative(root, path);
    // A `.git` entry seen inside a watched directory (`git init`, `git clone`,
    // `git worktree add` there): that directory's cached "not a separate
    // tree" answer is void now. Without this, an edit made within the
    // negative TTL was still a project change and the watcher was not
    // rebuilt until a later event happened to re-classify the directory.
    // (`.git` itself stays ignored: chokidar never emits an event for it.)
    if (basename(normalized) === ".git") {
      const parentDir = dirname(normalized);
      if (parentDir && parentDir !== "." && !parentDir.startsWith("..")) gate.forget(parentDir);
    }
    if ((!isWatchUiRefreshPath(normalized) && isIgnoredWatchPath(normalized)) || isLockfilePath(normalized, options)) return true;
    if (!normalized || normalized.startsWith("..")) return false;
    const rel = sep === "/" ? normalized : normalized.split(sep).join("/");
    if (scope.exclude) {
      const entry = matchWatchExclude(scope.exclude, rel);
      if (entry) {
        if (entry === rel) scope.onExcluded?.(entry, { source: "watch.exclude", entry });
        return true;
      }
    }
    if (stats && !stats.isDirectory()) return false;
    try {
      const kind = gate.separateTreeSync(normalized, stats?.ino);
      if (kind) {
        onSeparateTree?.(rel, kind);
        return true;
      }
    } catch {
      // never excludes on a failed check
    }
    if (!scope.caches) return false;
    try {
      const evidence = scope.caches.cacheDirSync(rel, stats?.ino);
      if (!evidence) return false;
      scope.onExcluded?.(rel, { source: "cache", evidence });
      return true;
    } catch {
      return false;
    }
  };
}

async function createWatcher(
  root: string,
  onChange: (path: string) => Promise<void> | void,
  options: WatchOptions,
  ignored: (path: string, stats?: { isDirectory(): boolean; ino?: number }) => boolean,
  backend: WatcherBackend = "chokidar",
  onWatchLimit?: () => void
): Promise<unknown> {
  if (backend === "fs-recursive") return createRecursiveWatcher(root, onChange, options, ignored);
  const existingRoots = watchRoots.map((path) => join(root, path)).filter((path) => existsSync(path));
  const rootWatchPath = join(root, ".");
  const paths = existingRoots.includes(rootWatchPath) ? [rootWatchPath] : existingRoots.length > 0 ? existingRoots : [root];
  const chokidar = await loadChokidar();
  if (chokidar?.watch) {
    const watcher = chokidar.watch(paths, {
      ignoreInitial: true,
      ignored,
      depth: options.depth,
      usePolling: options.poll,
      interval: options.poll ? 500 : undefined,
      binaryInterval: options.poll ? 1000 : undefined,
      awaitWriteFinish: { stabilityThreshold: 800, pollInterval: 100 }
    });
    // A watch error is per path (macOS, for one, refuses directory watches
    // past a few thousand with EMFILE): the watcher keeps every path it did
    // watch. Closing it on the first error — as it used to — silently
    // stopped ALL change detection, project sources included. Reported once
    // per error code, with a count once the initial traversal is done.
    //
    // Every such error is also counted in the watcher's health: a watcher
    // that could not watch every path it was meant to is DEGRADED, not
    // READY — "the process is alive" says nothing about whether an edit is
    // seen (watch-process.ts fileWatcherState).
    const startedAtMs = Date.now();
    const health: FileWatcherHealth = { backend: "chokidar", startedAt: new Date(startedAtMs).toISOString(), errors: {} };
    healthByWatcher.set(watcher, health);
    const errorCounts = new Map<string, number>();
    const ready = new Promise<void>((resolve) => watcher.on("ready", () => resolve()));
    readyByWatcher.set(watcher, ready);
    void ready.then(() => {
      health.readyAt = new Date().toISOString();
      health.readyMs = Date.now() - startedAtMs;
      try {
        health.directories = Object.keys((watcher as ChokidarLike).getWatched?.() ?? {}).length;
      } catch {
        // count unavailable: left out, never guessed
      }
      for (const [code, count] of errorCounts) {
        if (count > 1) console.error(`watch warning: ${count} ${code} errors while setting up the file watcher — the paths they hit are not watched; everything else is.`);
      }
    });
    watcher.on("all", (_event: string, path: string) => {
      void onChange(relative(root, path));
    });
    watcher.on("error", (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code ?? "ERROR";
      const seen = errorCounts.get(code) ?? 0;
      errorCounts.set(code, seen + 1);
      health.errors[code] = seen + 1;
      health.lastError = clipText(error.message, 200);
      if (code === "EMFILE") onWatchLimit?.();
      if (seen > 0) return;
      console.error(`watch warning: ${error.message} — watching continues for every path that could be watched`);
      console.error("recovery:");
      console.error("- retry with dev-guard watch --poll");
      console.error("- lower depth: dev-guard watch --depth 4  (or set watch.depth in .devguard/config.json)");
      console.error("- increase the OS file descriptor limit");
      if (code === "EMFILE") console.error("- macOS allows only a few thousand directory watches per process: list large non-source directories (copies, data) in watch.exclude in .devguard/config.json, or keep them outside the project");
      console.error("- run dev-guard done manually");
    });
    return watcher;
  }

  console.log("watch backend: node fs.watch fallback (top-level only; install dependencies for recursive watching)");
  const watcher = fsWatch(root, { recursive: false }, (_event, filename) => {
    if (filename) {
      void onChange(filename.toString());
    }
  });
  // Top level only: edits below it are never seen — DEGRADED by construction.
  const fallbackHealth: FileWatcherHealth = { backend: "fs.watch-fallback", startedAt: new Date().toISOString(), readyAt: new Date().toISOString(), readyMs: 0, directories: 1, errors: {}, lastError: "fs.watch fallback watches the project's top level only" };
  let fallbackErrored = false;
  watcher.on("error", (error) => {
    if (fallbackErrored) {
      return;
    }
    fallbackErrored = true;
    const code = (error as NodeJS.ErrnoException).code ?? "ERROR";
    fallbackHealth.errors[code] = (fallbackHealth.errors[code] ?? 0) + 1;
    fallbackHealth.lastError = clipText(error.message, 200);
    console.error(`watch warning: ${error.message}`);
    console.error("recovery: retry with --poll, reduce --depth, or run dev-guard done manually");
    watcher.close();
  });
  const handle = [watcher];
  healthByWatcher.set(handle, fallbackHealth);
  return handle;
}

/**
 * ONE recursive fs.watch of the project root (macOS: one FSEvents path).
 * Every event is checked against the same ignore rule chokidar uses: its
 * ancestor directories first (cached briefly, so a new separate Git tree or
 * cache is noticed within seconds), then the path itself, and the same depth.
 */
function createRecursiveWatcher(
  root: string,
  onChange: (path: string) => Promise<void> | void,
  options: WatchOptions,
  ignored: (path: string, stats?: { isDirectory(): boolean; ino?: number }) => boolean
): unknown {
  const startedAt = new Date().toISOString();
  const health: FileWatcherHealth = { backend: "fs.watch-recursive", startedAt, readyAt: startedAt, readyMs: 0, directories: 1, errors: {} };
  const decisions = new Map<string, { ignored: boolean; at: number }>();
  const DECISION_TTL_MS = 2_000;
  const statsOf = (abs: string) => {
    try {
      return lstatSync(abs);
    } catch {
      return undefined;
    }
  };
  const dirIgnored = (rel: string, now: number): boolean => {
    const cached = decisions.get(rel);
    if (cached && now - cached.at < DECISION_TTL_MS) return cached.ignored;
    const abs = join(root, rel);
    const stats = statsOf(abs);
    const verdict = ignored(abs, stats ?? { isDirectory: () => true });
    if (decisions.size >= 8_192) decisions.clear();
    decisions.set(rel, { ignored: verdict, at: now });
    return verdict;
  };
  const pathIgnored = (rel: string): boolean => {
    const segments = rel.split(sep).filter(Boolean);
    if (segments.length === 0) return true;
    if (segments.length - 1 > options.depth) return true;
    const now = Date.now();
    for (let index = 1; index < segments.length; index += 1) {
      if (dirIgnored(segments.slice(0, index).join(sep), now)) return true;
    }
    const abs = join(root, rel);
    return ignored(abs, statsOf(abs) ?? { isDirectory: () => false });
  };
  const watcher = fsWatch(root, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const rel = filename.toString();
    if (pathIgnored(rel)) return;
    void onChange(rel);
  });
  watcher.on("error", (error) => {
    const code = (error as NodeJS.ErrnoException).code ?? "ERROR";
    health.errors[code] = (health.errors[code] ?? 0) + 1;
    health.lastError = clipText(error.message, 200);
    console.error(`watch warning: ${error.message} (recursive file watcher)`);
  });
  healthByWatcher.set(watcher, health);
  return watcher;
}

function isWatchUiRefreshPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized === devguardPaths.runtime || normalized === devguardPaths.state || normalized === devguardPaths.history;
}

async function startWatchSession(root: string): Promise<void> {
  const current = await readRuntimeState(root);
  await writeRuntimeState(root, {
    ...current,
    watchStartedAt: new Date().toISOString(),
    watchHeartbeatAt: new Date().toISOString()
  });
}

async function allPendingFilesAtOrBefore(root: string, paths: string[], timestamp: string): Promise<boolean> {
  for (const path of paths) {
    if (!(await pathMtimeAtOrBefore(root, path, timestamp))) {
      return false;
    }
  }
  return true;
}

async function pathMtimeAtOrBefore(root: string, path: string, timestamp: string): Promise<boolean> {
  const processedMs = Date.parse(timestamp);
  if (!Number.isFinite(processedMs)) {
    return false;
  }
  try {
    const metadata = await stat(join(root, path));
    return metadata.mtimeMs <= processedMs;
  } catch {
    return true;
  }
}

/** inode:size:mtime of a file, or "missing" — a cheap "did it change" key. */
async function fileSignature(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

type ChokidarLike = { on?: (event: string, listener: (...args: unknown[]) => void) => unknown; getWatched?: () => Record<string, string[]> };

const readyByWatcher = new WeakMap<object, Promise<void>>();

/** What a file watcher knows about itself; the watch adds its exclusions and publishes it in the process record. */
type FileWatcherHealth = Omit<FileWatcherHealthRecord, "excluded" | "rejectedExcludes">;
const healthByWatcher = new WeakMap<object, FileWatcherHealth>();
function watcherHealth(watcher: unknown): FileWatcherHealth | undefined {
  return watcher && typeof watcher === "object" ? healthByWatcher.get(watcher) : undefined;
}
const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Resolves once a chokidar watcher finished its initial traversal (immediately for the fs.watch fallback). */
function watcherReady(watcher: unknown): Promise<void> {
  const ready = watcher && typeof watcher === "object" ? readyByWatcher.get(watcher) : undefined;
  return ready ?? Promise.resolve();
}

/** Is the watcher currently watching `absDir` or anything below it? */
function watcherIsInside(watcher: unknown, absDir: string): boolean {
  const w = watcher as ChokidarLike;
  if (Array.isArray(watcher) || !w?.getWatched) return false;
  const prefix = `${absDir}${sep}`;
  return Object.keys(w.getWatched()).some((dir) => dir === absDir || dir.startsWith(prefix));
}

async function closeWatcher(watcher: unknown): Promise<void> {
  if (Array.isArray(watcher)) {
    for (const item of watcher) {
      item.close();
    }
    return;
  }
  const maybe = watcher as { close?: () => Promise<void> | void };
  await maybe.close?.();
}

async function loadChokidar(): Promise<{ watch?: (...args: unknown[]) => { on: (...args: unknown[]) => unknown; close?: () => Promise<void> | void } } | undefined> {
  try {
    const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
    return (await dynamicImport("chokidar")) as { watch?: (...args: unknown[]) => { on: (...args: unknown[]) => unknown; close?: () => Promise<void> | void } };
  } catch {
    return undefined;
  }
}

function readNumberOption(args: string[], name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index < 0) {
    return fallback;
  }
  const value = Number(args[index + 1]);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} requires a number.`);
  }
  return value;
}

function isLockfilePath(path: string, options: { includeLockfiles: boolean }): boolean {
  if (options.includeLockfiles) {
    return false;
  }
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)$/.test(normalized);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
