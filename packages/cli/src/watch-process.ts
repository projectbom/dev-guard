/**
 * Watch process record and Git Observer health (P0-1 / U3).
 *
 * `.devguard/state/watch-process.json` has ONE writer: the running
 * `dev-guard watch`. It says which build is running and how its Git
 * Observer is doing — process facts the ledger cannot carry (an observer
 * that is off, or failing, appends nothing). It is never Git state: what Git
 * did lives only in the ledger (GIT_ACTIVITY_OBSERVED → FoldedState.git).
 *
 * `assessGitObserver` turns that record, the shared runtime heartbeat and
 * the installed build into the states every surface shows. Anything it
 * cannot establish is UNKNOWN — a watch build older than this record writes
 * a heartbeat but no record, so its version and observer are UNKNOWN, never
 * guessed.
 *
 * Low-Overhead Watch: this record IS the watch's liveness heartbeat (a few
 * hundred bytes, rewritten every WATCH_RECORD_REFRESH_MS). A watch of this
 * build no longer rewrites the whole runtime.json just to move
 * `watchHeartbeatAt` — on a long-lived project that file carries every
 * recorded validation (a large project: 1.8 MB) and was rewritten every ~5 s.
 * runtime.json's heartbeat is still read, for watches older than the record.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fromRoot } from "./fs.js";
import type { GitObservationCoverage } from "./git-observer.js";
import { coverageGap, type GitWatchStats } from "./git-watch.js";
import { devguardPaths } from "./paths.js";
import { writeAtomicTextFile, type AtomicWriteOptions } from "./runtime-state.js";

export const WATCH_PROCESS_SCHEMA_VERSION = 1 as const;
/** The watch rewrites its record (its heartbeat) at least this often while it runs. */
export const WATCH_RECORD_REFRESH_MS = 5_000;
/** A record not refreshed for this long belongs to a watch that is gone. */
export const WATCH_RECORD_FRESH_MS = 30_000;
/** runtime.json heartbeat (watch builds before the process record: every ~4 s; ~5 s back-off while writes fail). */
export const WATCH_HEARTBEAT_FRESH_MS = 15_000;

export interface InstalledBuild {
  version: string;
  /** This build's module file — identifies the installation. */
  module: string;
  /** Build time of the installation (newest dist module mtime, ISO); absent when it cannot be read. */
  builtAt?: string;
}

export interface GitObserverHealthRecord {
  enabled: boolean;
  intervalMs?: number;
  startedAt?: string;
  lastPollAt?: string;
  lastCheckAt?: string;
  lastFailureAt?: string;
  lastError?: string;
  lastWarning?: string;
  lastIncomplete?: boolean;
  consecutiveFailures: number;
  failures: number;
  polls: number;
  eventsWritten: number;
  /** How much of what is registered was observed (absent: a build before 0.17.1 — then completeness is unknown). */
  coverage?: GitObservationCoverage;
  /** Uncommitted changes in separate worktrees (absent: a build before it, or turned off). */
  uncommitted?: {
    /** fs-events: a recursive watch per separate worktree signals edits; periodic: a slow fallback cadence only. */
    mode: "fs-events" | "periodic";
    signalWatches: number;
    checks: number;
    lastCheckAt?: string;
    dirtyWorktrees: number;
  };
}

/**
 * The file watcher's own account (Low-Overhead Watch phase 2). Facts only;
 * fileWatcherState derives READY / DEGRADED / STARTING from them. Optional
 * in the record: a watch of an older build does not write it (UNKNOWN).
 */
export interface FileWatcherHealthRecord {
  /** fs.watch-recursive: one recursive watch of the project root (macOS), used past the directory-watch cap. */
  backend: "chokidar" | "fs.watch-fallback" | "fs.watch-recursive";
  startedAt: string;
  /** End of the initial traversal. */
  readyAt?: string;
  readyMs?: number;
  /** Directories the watcher holds after the initial traversal. */
  directories?: number;
  /** Watch registration errors by code (EMFILE, ENOSPC, …) — every one is a path that is not watched. */
  errors: Record<string, number>;
  lastError?: string;
  excluded: {
    /** Verified tool caches kept out (watch-scope.ts). */
    caches: number;
    /** `watch.exclude` entries in force. */
    userPaths: string[];
    /** Separate Git trees kept out (worktree-boundary.ts). */
    separateTrees: number;
  };
  rejectedExcludes?: string[];
  /** Per-process directory-watch cap of this platform (macOS: 4,096), when there is one. */
  dirWatchLimit?: number;
}

/** From this share of the directory-watch cap on, the watch and status warn before the cliff. */
export const NEAR_LIMIT_RATIO = 0.85;

export type FileWatcherState = "STARTING" | "READY" | "DEGRADED";

/**
 * A watcher is READY only when its initial traversal finished and not one
 * path failed to register. Any registration error (EMFILE above all) means
 * some path is not watched — DEGRADED, however long the process keeps
 * running. The top-level-only fs.watch fallback is DEGRADED by construction.
 */
export function fileWatcherState(health: Pick<FileWatcherHealthRecord, "backend" | "readyAt" | "errors">): FileWatcherState {
  if (health.backend === "fs.watch-fallback") return "DEGRADED";
  if (Object.values(health.errors ?? {}).some((count) => count > 0)) return "DEGRADED";
  return health.readyAt ? "READY" : "STARTING";
}

export function fileWatcherErrorSummary(errors: Record<string, number> | undefined): string {
  return Object.entries(errors ?? {})
    .filter(([, count]) => count > 0)
    .map(([code, count]) => `${count} ${code}`)
    .join(", ");
}

export interface WatchProcessRecord {
  schemaVersion: typeof WATCH_PROCESS_SCHEMA_VERSION;
  pid: number;
  cliVersion: string;
  /** The build this process loaded at start. */
  build: { module: string; builtAt?: string };
  startedAt: string;
  heartbeatAt: string;
  stoppedAt?: string;
  gitObserver: GitObserverHealthRecord;
  fileWatcher?: FileWatcherHealthRecord;
}

const MODULE_PATH = fileURLToPath(import.meta.url);

function readVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

const BUILD_DIR = dirname(MODULE_PATH);

/**
 * Build time of the installation: the newest top-level `.js` in its dist
 * directory (an incremental build rewrites only the files that changed, so
 * one module's own mtime would miss a rebuild). Stat calls only.
 */
function moduleBuiltAt(): string | undefined {
  try {
    let newest = 0;
    for (const name of readdirSync(BUILD_DIR)) {
      if (!name.endsWith(".js")) continue;
      const mtime = statSync(join(BUILD_DIR, name)).mtimeMs;
      if (mtime > newest) newest = mtime;
    }
    return newest > 0 ? new Date(newest).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/** Captured when this module loads: what this process actually runs. */
const LOADED_BUILT_AT = moduleBuiltAt();
const LOADED_BUILD: InstalledBuild = { version: readVersion(), module: MODULE_PATH, ...(LOADED_BUILT_AT ? { builtAt: LOADED_BUILT_AT } : {}) };

/** The build this process loaded (a long-running watch keeps it after a rebuild). */
export function loadedBuild(): InstalledBuild {
  return { ...LOADED_BUILD };
}

/** The build on disk right now (re-read: a rebuild after this process started shows up here). */
let installedCache: { at: number; build: InstalledBuild } | undefined;
export function installedBuild(now = Date.now()): InstalledBuild {
  // Dashboard polls: re-stat the installation at most every 5 s.
  if (installedCache && now - installedCache.at < 5_000 && now >= installedCache.at) return { ...installedCache.build };
  const builtAt = moduleBuiltAt();
  const build: InstalledBuild = { version: readVersion(), module: MODULE_PATH, ...(builtAt ? { builtAt } : {}) };
  installedCache = { at: now, build };
  return { ...build };
}

export function observerHealthFromStats(enabled: boolean, intervalMs: number, stats: GitWatchStats | undefined): GitObserverHealthRecord {
  if (!enabled || !stats) return { enabled, ...(enabled ? { intervalMs } : {}), consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 };
  return {
    enabled,
    intervalMs,
    ...(stats.startedAt ? { startedAt: stats.startedAt } : {}),
    ...(stats.lastPollAt ? { lastPollAt: stats.lastPollAt } : {}),
    ...(stats.lastCheckAt ? { lastCheckAt: stats.lastCheckAt } : {}),
    ...(stats.lastFailureAt ? { lastFailureAt: stats.lastFailureAt } : {}),
    ...(stats.lastError ? { lastError: stats.lastError } : {}),
    ...(stats.lastWarning ? { lastWarning: stats.lastWarning } : {}),
    ...(stats.lastIncomplete ? { lastIncomplete: true } : {}),
    ...(stats.coverage ? { coverage: stats.coverage } : {}),
    consecutiveFailures: stats.consecutiveFailures,
    failures: stats.failures,
    polls: stats.polls,
    eventsWritten: stats.eventsWritten,
    ...(stats.signals
      ? {
          uncommitted: {
            // Signals on, but none could be started (headroom, errors): only the fallback cadence works.
            mode: stats.signals.mode === "fs-events" && (stats.signals.watches > 0 || stats.signals.skipped === 0) ? "fs-events" : "periodic",
            signalWatches: stats.signals.watches,
            checks: stats.uncommittedChecks,
            ...(stats.lastUncommittedCheckAt ? { lastCheckAt: stats.lastUncommittedCheckAt } : {}),
            dirtyWorktrees: stats.dirtyWorktrees
          }
        }
      : {})
  };
}

export async function writeWatchProcessRecord(root: string, record: WatchProcessRecord, options: AtomicWriteOptions = {}): Promise<void> {
  await writeAtomicTextFile(fromRoot(root, devguardPaths.watchProcess), `${JSON.stringify(record)}\n`, options);
}

export async function readWatchProcessRecord(root: string): Promise<WatchProcessRecord | undefined> {
  try {
    const parsed = JSON.parse(await readFile(fromRoot(root, devguardPaths.watchProcess), "utf8")) as WatchProcessRecord;
    if (parsed?.schemaVersion !== WATCH_PROCESS_SCHEMA_VERSION || typeof parsed.pid !== "number" || typeof parsed.heartbeatAt !== "string" || !parsed.gitObserver) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM" ? true : (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
  }
}

// --- assessment -----------------------------------------------------------------------

export type WatcherState = "RUNNING" | "STOPPED" | "UNKNOWN";
export type GitObserverState = "ENABLED" | "DISABLED" | "RUNNING" | "DEGRADED" | "STOPPED" | "UNKNOWN";
export type WatchOutdated = "YES" | "NO" | "UNKNOWN";

export interface FileWatcherAssessment {
  state: FileWatcherState | "STOPPED" | "UNKNOWN";
  reason: string;
  directories?: number;
  dirWatchLimit?: number;
  readyMs?: number;
  errors?: Record<string, number>;
  /** `watch.exclude` entries in force — edits there are not seen. */
  excludedPaths?: string[];
  cacheExclusions?: number;
  separateTrees?: number;
}

export interface GitObserverAssessment {
  watcher: { state: WatcherState; reason: string; heartbeatAt?: string; heartbeatAgeMs?: number; pid?: number; startedAt?: string };
  fileWatcher: FileWatcherAssessment;
  observer: {
    state: GitObserverState;
    reason: string;
    intervalMs?: number;
    lastPollAt?: string;
    lastCheckAt?: string;
    lastFailureAt?: string;
    lastError?: string;
    lastWarning?: string;
    consecutiveFailures?: number;
    uncommitted?: GitObserverHealthRecord["uncommitted"];
    coverage?: GitObservationCoverage;
  };
  versions: {
    installed: string;
    installedBuiltAt?: string;
    /** The running watch's version, or UNKNOWN when it does not report one. */
    running: string;
    runningBuiltAt?: string;
    outdated: WatchOutdated;
    reason: string;
    hookScript?: { installed: string; expected: string };
  };
  /** One-line notices for the user (outdated watch, restart needed). Empty when nothing needs saying. */
  notices: string[];
}

export interface AssessInput {
  now: number;
  runtime: { watchHeartbeatAt?: string; watchStartedAt?: string };
  record?: WatchProcessRecord;
  installed: InstalledBuild;
  isAlive?: (pid: number) => boolean | undefined;
  hookScript?: { installed: string; expected: string };
}

const ageOf = (iso: string | undefined, now: number): number | undefined => {
  if (!iso) return undefined;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, now - at) : undefined;
};

/** How long an enabled observer may go without a settled tick before it counts as DEGRADED. */
export function observerStaleAfterMs(intervalMs: number | undefined): number {
  return Math.max(3 * (intervalMs ?? 30_000), 60_000) + 30_000;
}

export const OUTDATED_NOTICE = "Watch integration may be outdated. Restart required to activate the installed Git Observer (stop the running watch and start `dev-guard watch` again; DevGuard never restarts it for you).";

interface WatcherInput {
  now: number;
  runtime: { watchHeartbeatAt?: string };
  record?: WatchProcessRecord;
  isAlive?: (pid: number) => boolean | undefined;
}

/**
 * Is a watch running here? One rule for status, doctor, the dashboard and
 * prepare: a fresh process record (whose pid is not gone), or — for a watch
 * older than the record — a fresh runtime.json heartbeat that did not come
 * from a watch that has since ended. The heartbeat shown is the newer of the
 * two.
 */
export function assessWatcher(input: WatcherInput): { assessment: GitObserverAssessment["watcher"]; recordFresh: boolean } {
  const { now, runtime, record } = input;
  const runtimeAgeMs = ageOf(runtime.watchHeartbeatAt, now);
  const runtimeFresh = runtimeAgeMs !== undefined && runtimeAgeMs < WATCH_HEARTBEAT_FRESH_MS;
  const recordAgeMs = ageOf(record?.heartbeatAt, now);
  const alive = record ? (input.isAlive ?? pidAlive)(record.pid) : undefined;
  const recordFresh = Boolean(record && !record.stoppedAt && recordAgeMs !== undefined && recordAgeMs < WATCH_RECORD_FRESH_MS && alive !== false);
  // The last heartbeat came from the recorded process, which has since
  // stopped (cleanly, or its pid is gone): the heartbeat is only recent, not live.
  const heartbeatMs = runtime.watchHeartbeatAt ? Date.parse(runtime.watchHeartbeatAt) : NaN;
  const endedAt = record?.stoppedAt ? Date.parse(record.stoppedAt) : record && alive === false ? Date.parse(record.heartbeatAt) + WATCH_RECORD_REFRESH_MS + 5_000 : NaN;
  const heartbeatFromEndedWatch = Number.isFinite(endedAt) && (!Number.isFinite(heartbeatMs) || heartbeatMs <= endedAt + 1_000);
  // Newest heartbeat either source reports (a stopped record's last beat still counts as "last seen").
  const recordBeat = record?.heartbeatAt && Number.isFinite(Date.parse(record.heartbeatAt)) ? record.heartbeatAt : undefined;
  const heartbeatAt = recordBeat && (!runtime.watchHeartbeatAt || !(Date.parse(runtime.watchHeartbeatAt) > Date.parse(recordBeat))) ? recordBeat : runtime.watchHeartbeatAt;
  const heartbeatAgeMs = ageOf(heartbeatAt, now);
  const beat = { ...(heartbeatAt ? { heartbeatAt } : {}), ...(heartbeatAgeMs !== undefined ? { heartbeatAgeMs } : {}) };

  if ((runtimeFresh && !heartbeatFromEndedWatch) || recordFresh) {
    return {
      recordFresh,
      assessment: {
        state: "RUNNING",
        reason: recordFresh ? "watch process record is fresh" : "watch heartbeat is fresh",
        ...beat,
        ...(recordFresh && record ? { pid: record.pid, startedAt: record.startedAt } : {})
      }
    };
  }
  if (runtime.watchHeartbeatAt || record) {
    const why = record?.stoppedAt ? `watch stopped at ${record.stoppedAt}` : record && alive === false ? `watch process ${record.pid} is gone` : "no watch heartbeat for a while";
    return { recordFresh, assessment: { state: "STOPPED", reason: why, ...beat } };
  }
  return { recordFresh, assessment: { state: "UNKNOWN", reason: "no watch heartbeat has ever been recorded here" } };
}

export function assessGitObserver(input: AssessInput): GitObserverAssessment {
  const { now, runtime, record, installed } = input;
  // --- watcher
  const { assessment: watcher, recordFresh } = assessWatcher(input);

  // --- observer
  let observer: GitObserverAssessment["observer"];
  const health = record?.gitObserver;
  if (watcher.state === "UNKNOWN") {
    observer = { state: "UNKNOWN", reason: "no watch has reported here" };
  } else if (watcher.state === "STOPPED") {
    observer = { state: "STOPPED", reason: health ? `the watch is not running (its last run had the Git Observer ${health.enabled ? "on" : "off"})` : "the watch is not running" };
  } else if (!recordFresh || !health) {
    observer = { state: "UNKNOWN", reason: "the running watch does not report Git Observer status (it predates this build)" };
  } else if (!health.enabled) {
    observer = { state: "DISABLED", reason: "turned off for this watch (--no-git-observer, DEV_GUARD_GIT_OBSERVER=0 or watch.gitObserver=false): Git activity is not being observed" };
  } else {
    const detail = {
      ...(health.intervalMs ? { intervalMs: health.intervalMs } : {}),
      ...(health.lastPollAt ? { lastPollAt: health.lastPollAt } : {}),
      ...(health.lastCheckAt ? { lastCheckAt: health.lastCheckAt } : {}),
      ...(health.lastFailureAt ? { lastFailureAt: health.lastFailureAt } : {}),
      ...(health.lastError ? { lastError: health.lastError } : {}),
      ...(health.lastWarning ? { lastWarning: health.lastWarning } : {}),
      consecutiveFailures: health.consecutiveFailures,
      ...(health.uncommitted ? { uncommitted: { ...health.uncommitted } } : {}),
      ...(health.coverage ? { coverage: health.coverage } : {})
    };
    const checkAge = ageOf(health.lastCheckAt, now);
    const startAge = ageOf(health.startedAt ?? record?.startedAt, now);
    const staleAfter = observerStaleAfterMs(health.intervalMs);
    if (health.consecutiveFailures >= 2) {
      observer = { state: "DEGRADED", reason: `${health.consecutiveFailures} polls in a row failed${health.lastError ? `: ${health.lastError}` : ""}`, ...detail };
    } else if (health.coverage && coverageGap(health.coverage)) {
      const { registered, observed, waiting } = health.coverage;
      observer = { state: "DEGRADED", reason: `observation is not complete — ${observed} of ${registered} registered worktree(s) read, ${waiting} waiting: ${coverageGap(health.coverage)}`, ...detail };
    } else if (health.lastIncomplete) {
      observer = { state: "DEGRADED", reason: `the last poll left a worktree unchecked${health.lastWarning ? `: ${health.lastWarning}` : ""}`, ...detail };
    } else if (checkAge === undefined) {
      observer = startAge !== undefined && startAge > staleAfter
        ? { state: "DEGRADED", reason: "enabled, but no poll has completed since the watch started", ...detail }
        : { state: "ENABLED", reason: "enabled; the first poll has not completed yet", ...detail };
    } else if (checkAge > staleAfter) {
      observer = { state: "DEGRADED", reason: `no completed poll for ${Math.round(checkAge / 1000)}s (watch heartbeat is fine)`, ...detail };
    } else {
      observer = { state: "RUNNING", reason: health.consecutiveFailures ? `polling; the last poll failed once${health.lastError ? `: ${health.lastError}` : ""}` : "polling normally", ...detail };
    }
  }

  const fileWatcher = assessFileWatcher(watcher.state, recordFresh ? record?.fileWatcher : undefined, now);

  // --- versions
  let running = "UNKNOWN";
  let runningBuiltAt: string | undefined;
  let outdated: WatchOutdated = "UNKNOWN";
  let reason: string;
  if (watcher.state !== "RUNNING") {
    reason = "no watch is running";
  } else if (recordFresh && record) {
    running = record.cliVersion;
    runningBuiltAt = record.build.builtAt;
    const sameModule = record.build.module === installed.module;
    if (record.cliVersion !== installed.version) {
      outdated = "YES";
      reason = `running ${record.cliVersion}, installed ${installed.version}`;
    } else if (sameModule && record.build.builtAt && installed.builtAt && record.build.builtAt !== installed.builtAt) {
      outdated = "YES";
      reason = `same version, but the installed build (${installed.builtAt}) is newer than the one the watch loaded (${record.build.builtAt})`;
    } else if (sameModule && record.build.builtAt && installed.builtAt) {
      outdated = "NO";
      reason = "the watch runs the installed build";
    } else {
      outdated = "UNKNOWN";
      reason = sameModule ? "build time unavailable" : "the watch runs another installation of the same version";
    }
  } else {
    // A watch that writes no record predates it. Its session start is at or
    // after its process start, so a session that began before the installed
    // build proves the process runs older code.
    const started = runtime.watchStartedAt ? Date.parse(runtime.watchStartedAt) : NaN;
    const built = installed.builtAt ? Date.parse(installed.builtAt) : NaN;
    if (Number.isFinite(started) && Number.isFinite(built) && started < built) {
      outdated = "YES";
      reason = `the running watch reports no version (it predates version reporting) and its session started ${runtime.watchStartedAt}, before the installed build ${installed.builtAt}`;
    } else {
      reason = "the running watch reports no version (it predates version reporting)";
    }
  }

  const notices: string[] = [];
  if (fileWatcher.state === "DEGRADED") notices.push(`File watcher DEGRADED — ${fileWatcher.reason}. List large non-source directories in watch.exclude (.devguard/config.json) and restart \`dev-guard watch\`.`);
  if (outdated === "YES") notices.push(OUTDATED_NOTICE);
  else if (watcher.state === "RUNNING" && running === "UNKNOWN") notices.push("Running watch version: UNKNOWN — restart `dev-guard watch` to get version and Git Observer status.");
  if (input.hookScript && input.hookScript.installed !== input.hookScript.expected) notices.push(`Hook scripts are ${input.hookScript.installed}, this build writes ${input.hookScript.expected}: the next \`dev-guard watch\` or \`dev-guard setup\` regenerates them.`);

  return {
    watcher,
    fileWatcher,
    observer,
    versions: {
      installed: installed.version,
      ...(installed.builtAt ? { installedBuiltAt: installed.builtAt } : {}),
      running,
      ...(runningBuiltAt ? { runningBuiltAt } : {}),
      outdated,
      reason,
      ...(input.hookScript ? { hookScript: input.hookScript } : {})
    },
    notices
  };
}

function assessFileWatcher(watcherState: WatcherState, health: FileWatcherHealthRecord | undefined, now: number): FileWatcherAssessment {
  if (watcherState === "UNKNOWN") return { state: "UNKNOWN", reason: "no watch has reported here" };
  if (watcherState === "STOPPED") return { state: "STOPPED", reason: "the watch is not running" };
  if (!health) return { state: "UNKNOWN", reason: "the running watch does not report file watcher health (it predates this build)" };
  const state = fileWatcherState(health);
  const scope = {
    ...(health.directories !== undefined ? { directories: health.directories } : {}),
    ...(health.dirWatchLimit ? { dirWatchLimit: health.dirWatchLimit } : {}),
    ...(health.readyMs !== undefined ? { readyMs: health.readyMs } : {}),
    ...(fileWatcherErrorSummary(health.errors) ? { errors: { ...health.errors } } : {}),
    ...(health.excluded?.userPaths?.length ? { excludedPaths: [...health.excluded.userPaths] } : {}),
    ...(health.excluded?.caches ? { cacheExclusions: health.excluded.caches } : {}),
    ...(health.excluded?.separateTrees ? { separateTrees: health.excluded.separateTrees } : {})
  };
  const scan = health.readyMs !== undefined ? ` (initial scan ${(health.readyMs / 1000).toFixed(1)}s)` : "";
  if (state === "DEGRADED") {
    const errors = fileWatcherErrorSummary(health.errors);
    const why = health.backend === "fs.watch-fallback"
      ? health.lastError ?? "fs.watch fallback watches the top level only"
      : `${errors} watch registration error(s): some project paths are not watched, so edits there go unseen`;
    return { state, reason: `${why}${health.directories !== undefined ? `; ${health.directories} directories traversed` : ""}${scan}`, ...scope };
  }
  if (state === "STARTING") {
    const age = ageOf(health.startedAt, now);
    return { state, reason: `initial scan in progress${age !== undefined ? ` (${Math.round(age / 1000)}s)` : ""}`, ...scope };
  }
  if (health.backend === "fs.watch-recursive") {
    return { state, reason: "every path in scope is watched — one recursive watch of the project root (no per-directory limit)", ...scope };
  }
  const ofLimit = health.dirWatchLimit && health.directories !== undefined ? ` of the ${health.dirWatchLimit} directory watches this platform allows a process` : "";
  const near = health.dirWatchLimit && health.directories !== undefined && health.directories >= Math.floor(health.dirWatchLimit * NEAR_LIMIT_RATIO)
    ? " — close to the limit: past it EVERY directory watch fails; consider watch.exclude"
    : "";
  return { state, reason: `every directory in scope is watched${health.directories !== undefined ? ` — ${health.directories} directories${ofLimit}` : ""}${scan}${near}`, ...scope };
}

// --- one watch per project ----------------------------------------------------------

export interface WatchLockHolder {
  pid: number;
  startedAt?: string;
  /** Why it counts as running. */
  reason: string;
}

export type WatchLockResult = { acquired: true; release: () => Promise<void>; tookOver?: string } | { acquired: false; holder: WatchLockHolder };

/** A lock younger than this belongs to a watch still starting up (it writes its first record within seconds). */
const LOCK_STARTUP_GRACE_MS = 60_000;
/** A live pid whose record has not moved for this long is silent: kept only while it is provably the lock's own process. */
const LOCK_SILENT_MS = 2 * WATCH_RECORD_FRESH_MS;
/** `ps -o lstart` has one-second resolution (truncated); a process this much later than the lock is another process. */
const PID_REUSE_SLACK_MS = 2_000;

/**
 * When a live process started (ms since epoch), from `ps -o lstart=`;
 * undefined when it cannot be read (no `ps`, Windows, a gone pid). Used
 * only to prove a pid was reused — never to decide that one is a watch.
 */
export function processStartedAt(pid: number): number | undefined {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", LANG: "C" }
    }).trim();
    const at = Date.parse(out);
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

interface LockBody {
  pid: number;
  startedAt: string;
}

async function readLock(path: string): Promise<LockBody | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<LockBody>;
    return typeof parsed.pid === "number" && typeof parsed.startedAt === "string" ? { pid: parsed.pid, startedAt: parsed.startedAt } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One `dev-guard watch` per project. The lock is created exclusively (no
 * two starts can both win). A lock whose process is gone is taken over. A
 * lock whose process is ALIVE is kept, even when it has been silent for
 * LOCK_SILENT_MS (a hung or suspended watch) — unless that pid provably
 * belongs to a process started after the lock (a reused pid, e.g. after a
 * reboot). No process is ever signalled or stopped. A watch of an older
 * build holds no lock but writes a heartbeat: a fresh one also counts as
 * running. DevGuard never stops a running watch for the user.
 */
export async function acquireWatchLock(
  root: string,
  input: { now?: () => number; isAlive?: (pid: number) => boolean | undefined; pid?: number; processStartedAt?: (pid: number) => number | undefined } = {}
): Promise<WatchLockResult> {
  const now = input.now ?? Date.now;
  const alive = input.isAlive ?? pidAlive;
  const startedAtOf = input.processStartedAt ?? processStartedAt;
  const self = input.pid ?? process.pid;
  const path = fromRoot(root, devguardPaths.watchLock);
  await mkdir(dirname(path), { recursive: true });
  const [record, runtime] = await Promise.all([readWatchProcessRecord(root), readRuntimeHeartbeat(root)]);

  // A watch that predates the lock (or runs while the lock file was removed by hand).
  const { assessment } = assessWatcher({ now: now(), runtime, ...(record ? { record } : {}), isAlive: alive });
  // RUNNING = a fresh record of a live pid, or a fresh runtime.json heartbeat
  // (only a watch writes it) that did not come from a watch that has ended.
  if (assessment.state === "RUNNING" && assessment.pid !== self) {
    const pid = assessment.pid;
    return {
      acquired: false,
      holder: {
        pid: pid ?? 0,
        ...(assessment.startedAt ? { startedAt: assessment.startedAt } : {}),
        reason: pid === undefined ? `a watch of an older build is running (heartbeat ${Math.round((assessment.heartbeatAgeMs ?? 0) / 1000)}s ago; it reports no pid)` : `its heartbeat is ${Math.round((assessment.heartbeatAgeMs ?? 0) / 1000)}s old`
      }
    };
  }

  let tookOver: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(`${JSON.stringify({ pid: self, startedAt: new Date(now()).toISOString() })}\n`);
      } finally {
        await handle.close();
      }
      let released = false;
      const releaseSync = () => {
        if (released) return;
        released = true;
        try {
          const body = JSON.parse(readFileSync(path, "utf8")) as Partial<LockBody>;
          if (body.pid === self) unlinkSync(path);
        } catch {
          // gone already, or not ours
        }
      };
      // A crash path that still runs exit handlers releases too.
      process.once("exit", releaseSync);
      return {
        acquired: true,
        ...(tookOver ? { tookOver } : {}),
        release: async () => {
          process.removeListener("exit", releaseSync);
          releaseSync();
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const held = await readLock(path);
    if (held && held.pid !== self) {
      const lockAge = now() - Date.parse(held.startedAt);
      const heldAlive = alive(held.pid);
      const recordAge = record && record.pid === held.pid && !record.stoppedAt ? now() - Date.parse(record.heartbeatAt) : Number.POSITIVE_INFINITY;
      if (heldAlive !== false && (lockAge < LOCK_STARTUP_GRACE_MS || recordAge < LOCK_SILENT_MS)) {
        return { acquired: false, holder: { pid: held.pid, startedAt: held.startedAt, reason: recordAge < LOCK_SILENT_MS ? `its heartbeat is ${Math.round(recordAge / 1000)}s old` : "it is still starting up" } };
      }
      if (heldAlive !== false) {
        // Alive but silent: a hung (or suspended) watch still owns the
        // project — a second one would run beside it. Only a pid PROVABLY
        // reused (its process started after the lock was written, e.g.
        // after a reboot) is released; unknown identity keeps the lock.
        const processStart = startedAtOf(held.pid);
        const silentFor = Math.round(Math.min(lockAge, recordAge) / 1000);
        if (processStart === undefined || !(processStart > Date.parse(held.startedAt) + PID_REUSE_SLACK_MS)) {
          return {
            acquired: false,
            holder: {
              pid: held.pid,
              startedAt: held.startedAt,
              reason: `pid ${held.pid} is alive but has not reported for ${silentFor}s — it may be hung or suspended; DevGuard never stops it. If it is not a dev-guard watch, remove ${devguardPaths.watchLock}`
            }
          };
        }
        tookOver = `pid ${held.pid} now belongs to a process started ${new Date(processStart).toISOString()}, after the lock (${held.startedAt}) — a reused pid, not the watch (it is not signalled)`;
      } else {
        tookOver = `the previous watch (pid ${held.pid}) is gone`;
      }
    } else {
      tookOver = held ? undefined : "an unreadable lock file was replaced";
    }
    await unlink(path).catch(() => undefined);
  }
  throw new Error(`could not take ${devguardPaths.watchLock}`);
}

async function readRuntimeHeartbeat(root: string): Promise<{ watchHeartbeatAt?: string }> {
  try {
    const parsed = JSON.parse(await readFile(fromRoot(root, devguardPaths.runtime), "utf8")) as { watchHeartbeatAt?: unknown };
    return typeof parsed.watchHeartbeatAt === "string" ? { watchHeartbeatAt: parsed.watchHeartbeatAt } : {};
  } catch {
    return {};
  }
}
