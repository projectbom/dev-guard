/**
 * Git Observer: discovers the project's repository, its registered linked
 * worktrees (including ones under gitignored folders such as `.local/`) and,
 * only when asked, independent clones under explicit discovery roots — then
 * turns what Git's own records show (HEAD reflogs, worktree list) into
 * `GIT_ACTIVITY_OBSERVED` ledger events. See git-activity.ts for the event
 * semantics and the duplicate rules.
 *
 * Safety: read-only Git only (an allowlist of subcommands, argument arrays,
 * no shell), 5 s timeout, 1 MiB output, no optional locks, no prompts. Reflog
 * files are read directly (bounded tail); author names/emails are dropped at
 * parse time. Absolute paths outside the project never reach the ledger.
 *
 * Uncommitted changes: only for separate worktrees (LINKED / CLONE — the main
 * worktree is the file watcher's), only when the caller says one is due
 * (`probe`), at most MAX_STATUS_PROBES_PER_POLL per poll, under the same call
 * budget: `git status --porcelain` with GIT_OPTIONAL_LOCKS=0, so it never
 * rewrites the index. What it shows is recorded as WORKTREE_DIRTY /
 * WORKTREE_CLEAN — work in progress, never a commit, completion or validation.
 *
 * Nothing here touches tasks, validations or handoffs.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  GIT_LIMITS,
  applyGitActivity,
  seenCommitKey,
  type FoldedGitState,
  type FoldedGitWorktree,
  type GitActivityKind,
  type GitActivityPayload,
  type GitBackfillSummary,
  type GitCommitRef,
  type GitObservationMode,
  type GitReflogCursor,
  type GitWorktreeKind,
  type GitWorktreeRef,
  type GitUncommittedSummary,
  type GitWorktreeStatus
} from "./git-activity.js";
import { appendProjectEvents, foldEvents, readProjectEvents, type ProjectEvent } from "./project-state.js";

// --- read-only git ------------------------------------------------------------

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 1024 * 1024;
const READ_ONLY_SUBCOMMANDS = new Set(["rev-parse", "worktree", "log", "merge-base", "for-each-ref", "cat-file", "status", "config", "rev-list"]);
const WRITE_FLAGS = /^--(?:delete|force|prune|move|remove|repair|add|lock|unlock|output|write)/;

/** Throws unless `args` is a read-only query this module is allowed to run. */
export function assertReadOnlyGitArgs(args: readonly string[]): void {
  const [sub, next] = args;
  if (!sub || !READ_ONLY_SUBCOMMANDS.has(sub)) throw new Error(`git-observer: refusing non-read-only git command "${sub ?? ""}"`);
  if (sub === "worktree" && next !== "list") throw new Error(`git-observer: refusing "git worktree ${next ?? ""}"`);
  if (sub === "merge-base" && next !== "--is-ancestor") throw new Error("git-observer: merge-base is only used as --is-ancestor");
  // Machine-readable status only (with GIT_OPTIONAL_LOCKS=0 it never refreshes the index).
  if (sub === "status" && !args.some((arg) => arg.startsWith("--porcelain"))) throw new Error("git-observer: status is only used as --porcelain");
  // Project identity of a clone: its origin URL and its root commits, nothing else.
  if (sub === "config" && !(next === "--get" && args.length === 3 && /^remote\.[\w.-]+\.url$/.test(args[2] ?? ""))) throw new Error("git-observer: config is only used as --get remote.<name>.url");
  if (sub === "rev-list" && !(next === "--max-parents=0" && args.length === 3 && args[2] === "HEAD")) throw new Error("git-observer: rev-list is only used as --max-parents=0 HEAD");
  if (args.some((arg) => WRITE_FLAGS.test(arg))) throw new Error("git-observer: refusing a write flag");
}

type GitResult = { ok: true; stdout: string } | { ok: false; code?: number | string; stderr: string };

/** Environment for every git call: no optional locks, no prompts, no inherited repository overrides. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", LC_ALL: "C" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES"]) delete env[name];
  return env;
}

/**
 * Limits every git call of one poll obeys. Carried by AsyncLocalStorage so
 * the discovery/observation helpers need no extra parameter. A call that is
 * denied (cap, deadline), killed by its timeout or aborted is an
 * infrastructure failure, not a fact about the repository: the worktree it
 * belonged to is deferred to the next poll instead of being recorded.
 */
export interface GitCallBudget {
  /** Hard cap on git subprocesses one poll may start. */
  maxCalls: number;
  /** Once this many calls were made, no further worktree is started this poll (it waits for the next one). */
  softCalls: number;
  timeoutMs: number;
  /** Epoch ms after which no git call starts. */
  deadline?: number;
  signal?: AbortSignal;
  calls: number;
  denied: number;
  timedOut: number;
  aborted: number;
  active: number;
  maxActive: number;
}

export const DEFAULT_GIT_CALL_LIMITS = { maxCalls: 2000, softCalls: 500, timeoutMs: GIT_TIMEOUT_MS, pollTimeoutMs: 60_000 } as const;

const budgetStore = new AsyncLocalStorage<GitCallBudget>();

export function newGitCallBudget(input: Partial<Pick<GitCallBudget, "maxCalls" | "softCalls" | "timeoutMs" | "signal">> & { pollTimeoutMs?: number } = {}): GitCallBudget {
  const pollTimeoutMs = input.pollTimeoutMs ?? DEFAULT_GIT_CALL_LIMITS.pollTimeoutMs;
  return {
    maxCalls: input.maxCalls ?? DEFAULT_GIT_CALL_LIMITS.maxCalls,
    softCalls: input.softCalls ?? DEFAULT_GIT_CALL_LIMITS.softCalls,
    timeoutMs: input.timeoutMs ?? DEFAULT_GIT_CALL_LIMITS.timeoutMs,
    ...(pollTimeoutMs > 0 ? { deadline: Date.now() + pollTimeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    calls: 0,
    denied: 0,
    timedOut: 0,
    aborted: 0,
    active: 0,
    maxActive: 0
  };
}

export function withGitCallBudget<T>(budget: GitCallBudget, run: () => Promise<T>): Promise<T> {
  return budgetStore.run(budget, run);
}

const budgetFailures = (budget: GitCallBudget | undefined) => (budget ? budget.denied + budget.timedOut + budget.aborted : 0);

export async function runReadOnlyGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  assertReadOnlyGitArgs(args);
  const budget = budgetStore.getStore();
  if (budget) {
    if (budget.signal?.aborted) {
      budget.aborted += 1;
      return { ok: false, code: "ABORT_ERR", stderr: "aborted" };
    }
    if (budget.calls >= budget.maxCalls || (budget.deadline !== undefined && Date.now() >= budget.deadline)) {
      budget.denied += 1;
      return { ok: false, code: "BUDGET", stderr: "git call budget exhausted for this poll" };
    }
    budget.calls += 1;
    budget.active += 1;
    budget.maxActive = Math.max(budget.maxActive, budget.active);
  }
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      ["--no-pager", "-c", "core.quotePath=false", "-c", "log.showSignature=false", ...args],
      // SIGKILL on timeout/abort: these are read-only queries without optional
      // locks, and a plain SIGTERM can leave the poll waiting on a stuck git.
      { cwd, timeout: budget?.timeoutMs ?? GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: GIT_MAX_BUFFER, env: gitEnv(), windowsHide: true, ...(budget?.signal ? { signal: budget.signal } : {}) },
      (error, stdout, stderr) => {
        if (budget) budget.active -= 1;
        if (!error) {
          resolvePromise({ ok: true, stdout: String(stdout) });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean };
        let code: number | string | undefined = failure.code;
        if (failure.name === "AbortError" || budget?.signal?.aborted) {
          if (budget) budget.aborted += 1;
          code = "ABORT_ERR";
        } else if (failure.killed && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          if (budget) budget.timedOut += 1;
          code = "ETIMEDOUT";
        }
        resolvePromise({ ok: false, code, stderr: String(stderr ?? "").slice(0, 400) });
      }
    );
  });
}

// --- helpers -------------------------------------------------------------------

const ZERO = /^0+$/;
const HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function hash(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

function clip(text: string | undefined, max: number): string | undefined {
  const value = text?.replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

async function realOrResolved(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Project-relative POSIX path, or `<outside>/<basename>` (no absolute external path is ever stored). */
function displayPath(root: string, abs: string): string {
  if (isInside(root, abs)) return clip(relative(root, abs).split(sep).join("/") || ".", GIT_LIMITS.path) ?? ".";
  return clip(`<outside>/${basename(abs)}`, GIT_LIMITS.path) ?? "<outside>";
}

function repoIdFor(root: string, commonDir: string): string {
  return hash(isInside(root, commonDir) ? `rel:${relative(root, commonDir).split(sep).join("/")}` : `abs:${commonDir}`, 12);
}

/**
 * The stable identity of one worktree of a repository, exactly as discovery
 * keys it (`<repo>/<admin>`): `admin` is `main` for the main worktree, else
 * the `<common-dir>/worktrees/<admin>` name — which `git worktree move`
 * keeps, so a moved worktree stays the same worktree.
 */
export function worktreeKeyFor(root: string, commonDir: string, admin: string): string {
  return `${repoIdFor(root, commonDir)}/${admin}`;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

// --- discovery -------------------------------------------------------------------

export interface GitDiscoveryLimits {
  maxDepth: number;
  maxDirs: number;
  maxRepos: number;
  /** Worktrees listed (stat calls only). Reading their history is bounded separately (DEFAULT_OBSERVED_PER_POLL). */
  maxWorktrees: number;
}

export const DEFAULT_DISCOVERY_LIMITS: GitDiscoveryLimits = { maxDepth: 4, maxDirs: 5000, maxRepos: 64, maxWorktrees: GIT_LIMITS.worktrees };

export interface DiscoveredWorktree extends GitWorktreeRef {
  admin: string;
  status: GitWorktreeStatus;
  reason?: string;
  head?: string;
  branch?: string;
  detached: boolean;
  locked: boolean;
  /** In memory only: never written to the ledger. */
  absPath: string;
  reflogPath: string;
  /** This worktree's index file (moves on `git add`, commit, checkout). In memory only. */
  indexPath: string;
  repoCwd: string;
  /** Commit de-duplication lineage: the primary's repo id for a same-project clone (see GitWorktreeRef.lineage). */
  lineage?: string;
}

/** Why an independent clone inside the project counts as this project's work. */
export type CloneEvidence = "origin" | "local-origin" | "root-commit";

export interface DiscoveredRepo {
  repo: string;
  kind: "PRIMARY" | "CLONE";
  path: string;
  /** CLONE only: how it was identified as the same project. */
  evidence?: CloneEvidence;
  /** In memory only. */
  commonDir: string;
  cwd: string;
  /** `git worktree list` failed (timeout, budget, error): its linked worktrees are unknown this time, not gone. */
  listFailed?: boolean;
}

/** An independent clone found inside the project that is NOT this project: never observed. */
export interface ForeignClone {
  path: string;
  reason: string;
}

export interface GitDiscovery {
  repos: DiscoveredRepo[];
  worktrees: DiscoveredWorktree[];
  /** Independent clones of other projects (different origin, no shared history): skipped, listed for diagnostics. */
  foreign: ForeignClone[];
  /** Independent clones were searched (discovery roots given) and the search completed. */
  clonesScanned: boolean;
  truncated: { repos: boolean; worktrees: boolean; dirs: boolean };
  /** Registered worktrees past `maxWorktrees`: known to exist, not observed. */
  omittedWorktrees: number;
  dirsScanned: number;
  errors: string[];
}

export interface GitDiscoveryOptions {
  /** Project-relative (or absolute, inside the project) directories to search for independent clones. Default: none. */
  discoveryRoots?: readonly string[];
  /**
   * Independent clone directories already known (project-relative or absolute,
   * inside the project) — e.g. the separate Git trees the file watcher found.
   * Described directly, without a directory walk.
   */
  cloneDirs?: readonly string[];
  limits?: Partial<GitDiscoveryLimits>;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".devguard", "dist", "build", ".next", ".turbo", "coverage", ".venv", "venv", "__pycache__", ".cache"]);

interface WorktreeRecord {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable?: string;
}

/** Parses `git worktree list --porcelain [-z]`. */
export function parseWorktreeList(output: string, nulSeparated: boolean): WorktreeRecord[] {
  const records: WorktreeRecord[] = [];
  const blocks = nulSeparated ? output.split("\0\0") : output.split(/\n\n+/);
  for (const block of blocks) {
    const fields = block.split(nulSeparated ? "\0" : "\n").filter(Boolean);
    const first = fields[0];
    if (!first?.startsWith("worktree ")) continue;
    const record: WorktreeRecord = { path: first.slice("worktree ".length), detached: false, bare: false, locked: false };
    for (const field of fields.slice(1)) {
      if (field.startsWith("HEAD ")) record.head = field.slice(5);
      else if (field.startsWith("branch ")) record.branch = field.slice(7).replace(/^refs\/heads\//, "");
      else if (field === "detached") record.detached = true;
      else if (field === "bare") record.bare = true;
      else if (field === "locked" || field.startsWith("locked ")) record.locked = true;
      else if (field === "prunable" || field.startsWith("prunable ")) record.prunable = field.slice(9).trim() || "prunable";
    }
    records.push(record);
  }
  return records;
}

async function locateRepo(cwd: string): Promise<{ top: string; commonDir: string } | undefined> {
  const result = await runReadOnlyGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  if (!result.ok) return undefined;
  const [top, commonDir] = result.stdout.split("\n").map((line) => line.trim());
  if (!top || !commonDir) return undefined;
  return { top: await realOrResolved(top), commonDir: await realOrResolved(commonDir) };
}

/** `.git/worktrees/<admin>/gitdir` → worktree path, so a worktree keeps its identity when it moves. */
async function adminNames(commonDir: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const entries = await readdir(join(commonDir, "worktrees"), { withFileTypes: true }).catch(() => []);
  // Every entry: a worktree whose admin name is not found gets a made-up key
  // and a reflog path that does not exist, i.e. its commits are never seen.
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const admin = join(commonDir, "worktrees", entry.name);
    const pointer = (await readFile(join(admin, "gitdir"), "utf8").catch(() => "")).trim();
    if (!pointer) continue;
    const dotGit = isAbsolute(pointer) ? pointer : resolve(admin, pointer);
    names.set(await realOrResolved(dirname(dotGit)), entry.name);
  }
  return names;
}

async function describeRepo(root: string, located: { top: string; commonDir: string }, kind: DiscoveredRepo["kind"], budget: { worktrees: number }, errors: string[], clone?: { lineage: string; evidence: CloneEvidence }): Promise<{ repo: DiscoveredRepo; worktrees: DiscoveredWorktree[]; omitted: number }> {
  const repoId = repoIdFor(root, located.commonDir);
  const repo: DiscoveredRepo = { repo: repoId, kind, path: displayPath(root, located.top), commonDir: located.commonDir, cwd: located.top, ...(clone ? { evidence: clone.evidence } : {}) };
  let listed = await runReadOnlyGit(located.top, ["worktree", "list", "--porcelain", "-z"]);
  let nul = true;
  if (!listed.ok) {
    listed = await runReadOnlyGit(located.top, ["worktree", "list", "--porcelain"]);
    nul = false;
  }
  const records = listed.ok ? parseWorktreeList(listed.stdout, nul) : [];
  if (!listed.ok) {
    errors.push(`worktree list failed for ${repo.path}`);
    repo.listFailed = true;
  }
  if (records.length === 0) records.push({ path: located.top, detached: false, bare: false, locked: false });
  const admins = await adminNames(located.commonDir);
  const worktrees: DiscoveredWorktree[] = [];
  let omitted = 0;
  for (const [index, record] of records.entries()) {
    if (record.bare) continue;
    if (budget.worktrees <= 0) {
      omitted += 1;
      continue;
    }
    const absPath = await realOrResolved(record.path);
    const main = index === 0;
    const admin = main ? "main" : admins.get(absPath) ?? `path-${hash(absPath, 8)}`;
    const reflogPath = main ? join(located.commonDir, "logs", "HEAD") : join(located.commonDir, "worktrees", admin, "logs", "HEAD");
    const indexPath = main ? join(located.commonDir, "index") : join(located.commonDir, "worktrees", admin, "index");
    let status: GitWorktreeStatus = "PRESENT";
    let reason: string | undefined;
    if (record.prunable) {
      status = "MISSING";
      reason = clip(record.prunable, GIT_LIMITS.reason);
    } else {
      const info = await stat(absPath).catch((error: NodeJS.ErrnoException) => error);
      if (info instanceof Error) {
        status = info.code === "ENOENT" || info.code === "ENOTDIR" ? "MISSING" : "INACCESSIBLE";
        reason = info.code;
      } else if (!(await access(absPath, fsConstants.R_OK | fsConstants.X_OK).then(() => true, () => false))) {
        status = "INACCESSIBLE";
        reason = "EACCES";
      }
    }
    const worktreeKind: GitWorktreeKind = main ? (kind === "PRIMARY" ? "MAIN" : "CLONE") : "LINKED";
    worktrees.push({
      key: `${repoId}/${admin}`,
      repo: repoId,
      kind: worktreeKind,
      path: displayPath(root, absPath),
      admin,
      status,
      ...(reason ? { reason } : {}),
      ...(record.head && HEX.test(record.head) ? { head: record.head } : {}),
      ...(record.branch ? { branch: clip(record.branch, GIT_LIMITS.branch) } : {}),
      detached: record.detached,
      locked: record.locked,
      absPath,
      reflogPath,
      indexPath,
      repoCwd: located.top,
      ...(clone ? { lineage: clone.lineage } : {})
    });
    budget.worktrees -= 1;
  }
  return { repo, worktrees, omitted };
}

/** Bounded walk for repositories (`.git` dir or file) under the discovery roots. Never follows symlinks, never leaves the project. */
async function findRepoDirs(root: string, roots: readonly string[], limits: GitDiscoveryLimits): Promise<{ dirs: string[]; scanned: number; truncatedDirs: boolean; errors: string[] }> {
  const found: string[] = [];
  const errors: string[] = [];
  let scanned = 0;
  let truncatedDirs = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (scanned >= limits.maxDirs) {
      truncatedDirs = true;
      return;
    }
    scanned += 1;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    if (entries.some((entry) => entry.name === ".git" && (entry.isDirectory() || entry.isFile()))) {
      found.push(dir);
      return; // a repository's own tree is not searched further
    }
    if (depth >= limits.maxDepth) return;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
      await walk(join(dir, entry.name), depth + 1);
      if (scanned >= limits.maxDirs) {
        truncatedDirs = true;
        return;
      }
    }
  };
  for (const entry of roots) {
    const candidate = isAbsolute(entry) ? entry : resolve(root, entry);
    const info = await lstat(candidate).catch(() => undefined);
    if (!info?.isDirectory()) {
      errors.push(`discovery root not a directory: ${displayPath(root, candidate)}`);
      continue;
    }
    const real = await realOrResolved(candidate);
    if (!isInside(root, real)) {
      errors.push(`discovery root outside the project ignored: ${displayPath(root, real)}`);
      continue;
    }
    if (real === root) {
      // The project root itself is the primary repository: search its children.
      const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
      for (const child of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (child.isDirectory() && !child.isSymbolicLink() && !SKIP_DIRS.has(child.name)) await walk(join(real, child.name), 1);
      }
    } else {
      await walk(real, 0);
    }
  }
  return { dirs: found, scanned, truncatedDirs, errors };
}

export async function discoverGit(root: string, options: GitDiscoveryOptions = {}): Promise<GitDiscovery> {
  const limits = { ...DEFAULT_DISCOVERY_LIMITS, ...options.limits };
  const realRoot = await realOrResolved(root);
  const discovery: GitDiscovery = { repos: [], worktrees: [], foreign: [], clonesScanned: false, truncated: { repos: false, worktrees: false, dirs: false }, omittedWorktrees: 0, dirsScanned: 0, errors: [] };
  const primary = await locateRepo(realRoot);
  if (!primary) return discovery;
  const budget = { worktrees: limits.maxWorktrees };
  const first = await describeRepo(realRoot, primary, "PRIMARY", budget, discovery.errors);
  discovery.repos.push(first.repo);
  discovery.worktrees.push(...first.worktrees);
  discovery.omittedWorktrees += first.omitted;
  discovery.truncated.worktrees ||= first.omitted > 0;

  const roots = options.discoveryRoots ?? [];
  const known = (options.cloneDirs ?? []).map((dir) => (isAbsolute(dir) ? dir : resolve(realRoot, dir)));
  if (roots.length === 0 && known.length === 0) return discovery;
  const walk = roots.length > 0 ? await findRepoDirs(realRoot, roots, limits) : { dirs: [] as string[], scanned: 0, truncatedDirs: false, errors: [] as string[] };
  discovery.dirsScanned = walk.scanned;
  discovery.truncated.dirs = walk.truncatedDirs;
  discovery.errors.push(...walk.errors);
  const knownCommon = new Set([primary.commonDir]);
  const knownPaths = new Set(discovery.worktrees.map((worktree) => worktree.absPath));
  const identity = new CloneIdentity(primary, first.repo.repo);
  const candidates = [...new Set([...known, ...walk.dirs])].sort();
  for (const dir of candidates) {
    const real = await realOrResolved(dir);
    if (knownPaths.has(real) || !isInside(realRoot, real) || real === realRoot) continue;
    const located = await locateRepo(real);
    if (!located) {
      discovery.errors.push(`not readable as a repository: ${displayPath(realRoot, real)}`);
      continue;
    }
    // A directory inside a known repository, or a linked worktree of one, is not a clone.
    if (located.top !== real || knownCommon.has(located.commonDir)) continue;
    if (discovery.repos.length - 1 >= limits.maxRepos) {
      discovery.truncated.repos = true;
      break;
    }
    knownCommon.add(located.commonDir);
    const verdict = await identity.classify(located);
    if (!verdict.same) {
      discovery.foreign.push({ path: displayPath(realRoot, real), reason: verdict.reason });
      continue;
    }
    const described = await describeRepo(realRoot, located, "CLONE", budget, discovery.errors, { lineage: first.repo.repo, evidence: verdict.evidence });
    identity.accept(located);
    discovery.repos.push(described.repo);
    discovery.worktrees.push(...described.worktrees);
    discovery.omittedWorktrees += described.omitted;
    discovery.truncated.worktrees ||= described.omitted > 0;
  }
  discovery.clonesScanned = !discovery.truncated.dirs && !discovery.truncated.repos;
  return discovery;
}

// --- clone identity ------------------------------------------------------------

/**
 * A remote URL reduced to host/path: credentials, scheme, `.git` and case of
 * the host removed, `git@host:org/repo` and `https://host/org/repo` equal.
 * A local path (absolute, relative or file://) is returned as undefined: it
 * names a directory, resolved separately.
 */
export function normalizeRemoteUrl(url: string | undefined): string | undefined {
  const value = url?.trim();
  if (!value) return undefined;
  if (/^file:\/\//i.test(value) || value.startsWith("/") || value.startsWith(".") || /^[A-Za-z]:[\\/]/.test(value)) return undefined;
  let rest = value;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(rest);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(rest)) {
    rest = `${scp[1].toLowerCase()}/${scp[2]}`;
  } else {
    const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(rest);
    if (!match) return undefined;
    rest = `${match[1].toLowerCase()}/${match[2]}`;
  }
  return rest.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
}

/** The local directory a file:// or path remote points at (relative to the clone's top). */
function localRemotePath(url: string | undefined, cloneTop: string): string | undefined {
  const value = url?.trim();
  if (!value) return undefined;
  if (/^file:\/\//i.test(value)) return decodeURIComponent(value.replace(/^file:\/\//i, ""));
  if (value.startsWith("/") || value.startsWith(".") || /^[A-Za-z]:[\\/]/.test(value)) return resolve(cloneTop, value);
  return undefined;
}

async function originUrl(cwd: string): Promise<string | undefined> {
  const result = await runReadOnlyGit(cwd, ["config", "--get", "remote.origin.url"]);
  return result.ok ? result.stdout.trim() || undefined : undefined;
}

async function rootCommits(cwd: string): Promise<Set<string>> {
  const result = await runReadOnlyGit(cwd, ["rev-list", "--max-parents=0", "HEAD"]);
  return new Set(result.ok ? result.stdout.split("\n").map((line) => line.trim()).filter((line) => HEX.test(line)) : []);
}

/**
 * Decides whether an independent clone inside the project is this project
 * (its commits are this project's work) or another one (a vendored or
 * reference repository, never recorded). In order:
 *  1. same normalized origin URL as the primary checkout → same;
 *  2. a local-path origin that leads (up to 3 hops, through clones of
 *     clones) to the primary checkout or an accepted clone → same;
 *  3. an origin URL that differs → foreign;
 *  4. no origin at all: a root commit shared with the primary → same,
 *     otherwise foreign.
 * Read-only: `git config --get remote.origin.url` and `git rev-list
 * --max-parents=0 HEAD`, each at most once per repository.
 */
class CloneIdentity {
  private primaryOrigin: Promise<string | undefined> | undefined;
  private primaryRoots: Promise<Set<string>> | undefined;
  private readonly sameTops = new Set<string>();
  private readonly sameCommon = new Set<string>();

  constructor(private readonly primary: { top: string; commonDir: string }, readonly primaryRepo: string) {
    this.sameTops.add(primary.top);
    this.sameCommon.add(primary.commonDir);
  }

  accept(located: { top: string; commonDir: string }): void {
    this.sameTops.add(located.top);
    this.sameCommon.add(located.commonDir);
  }

  async classify(located: { top: string; commonDir: string }): Promise<{ same: true; evidence: CloneEvidence } | { same: false; reason: string }> {
    this.primaryOrigin ??= originUrl(this.primary.top).then(normalizeRemoteUrl);
    const primaryOrigin = await this.primaryOrigin;
    let cwd = located.top;
    for (let hop = 0; hop < 3; hop += 1) {
      const url = await originUrl(cwd);
      const normalized = normalizeRemoteUrl(url);
      if (normalized) {
        if (primaryOrigin && normalized === primaryOrigin) return { same: true, evidence: hop === 0 ? "origin" : "local-origin" };
        return { same: false, reason: primaryOrigin ? "its origin is a different repository" : "this project has no origin to compare with" };
      }
      const local = localRemotePath(url, cwd);
      if (!local) break; // no origin: decided by shared history below
      const target = await locateRepo(await realOrResolved(local));
      if (!target) return { same: false, reason: "its origin is a local path that is not a readable repository" };
      if (this.sameTops.has(target.top) || this.sameCommon.has(target.commonDir)) return { same: true, evidence: "local-origin" };
      cwd = target.top;
    }
    this.primaryRoots ??= rootCommits(this.primary.top);
    const [mine, theirs] = await Promise.all([this.primaryRoots, rootCommits(located.top)]);
    for (const sha of theirs) if (mine.has(sha)) return { same: true, evidence: "root-commit" };
    return { same: false, reason: "no origin and no history shared with this project" };
  }
}

// --- reflog --------------------------------------------------------------------

export interface ReflogEntry {
  id: string;
  old: string;
  new: string;
  /** Unix seconds (Git's resolution). */
  ts: number;
  at: string;
  message: string;
}

const REFLOG_READ_BYTES = 1024 * 1024;
const REFLOG_LINE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-9a-f]{40}(?:[0-9a-f]{24})?) .*? (\d+) ([+-]\d{4})(?:\t(.*))?$/;

/** Reads a HEAD reflog (bounded tail). Author identity is matched over and never kept. */
export async function readReflog(path: string, worktreeKey: string): Promise<{ entries: ReflogEntry[]; truncated: boolean } | { error: string }> {
  let text: string;
  let truncated = false;
  try {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, REFLOG_READ_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      text = buffer.toString("utf8");
      if (size > length) {
        truncated = true;
        text = text.slice(text.indexOf("\n") + 1);
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { error: (error as NodeJS.ErrnoException).code ?? "EIO" };
  }
  const entries: ReflogEntry[] = [];
  const ordinals = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = REFLOG_LINE.exec(line);
    if (!match) continue;
    const [, old, next, seconds, zone, message = ""] = match;
    const tuple = `${old}\0${next}\0${seconds}\0${zone}\0${message}`;
    const ordinal = ordinals.get(tuple) ?? 0;
    ordinals.set(tuple, ordinal + 1);
    const ts = Number(seconds);
    entries.push({ id: `rl_${hash(`${worktreeKey}\0${tuple}\0${ordinal}`, 20)}`, old, new: next, ts, at: iso(ts), message });
  }
  return { entries, truncated };
}

interface EntryAnalysis {
  operation: string;
  switch?: { from: string; to: string };
  /** The entry created exactly one new commit: `new`. */
  singleCommit?: { subject?: string };
  /** Commits newly reachable: `new` not `old`. */
  range?: boolean;
  /** May have rewritten history (needs an ancestry check unless certain). */
  rewriteCandidate?: boolean;
  rewriteCertain?: boolean;
}

const SINGLE_COMMIT = /^(?:commit(?: \((?:initial|amend|merge)\))?|cherry-pick|revert|(?:pull --rebase|rebase(?: -i)?) \((?:pick|reword|edit|squash|fixup|continue)\))$/;

export function analyzeReflogEntry(entry: Pick<ReflogEntry, "old" | "new" | "message">): EntryAnalysis | undefined {
  const message = entry.message;
  const colon = message.indexOf(": ");
  const head = (colon >= 0 ? message.slice(0, colon) : message).trim();
  const rest = colon >= 0 ? message.slice(colon + 2) : "";
  const checkout = /^checkout: moving from (.+) to (.+)$/.exec(message);
  if (checkout) return checkout[1] === checkout[2] ? undefined : { operation: "checkout", switch: { from: checkout[1], to: checkout[2] } };
  if (ZERO.test(entry.old)) return head === "commit (initial)" ? { operation: "commit", singleCommit: { subject: rest } } : undefined;
  if (entry.old === entry.new) return undefined;
  const operation = clip(head.replace(/\s*\(.*\)$/, "").replace(/^merge .*/, "merge").replace(/^pull .*/, "pull"), GIT_LIMITS.operation) ?? "unknown";
  if (SINGLE_COMMIT.test(head)) {
    const amend = head === "commit (amend)";
    return { operation: amend ? "amend" : operation, singleCommit: { subject: rest }, ...(amend ? { rewriteCandidate: true, rewriteCertain: true } : {}) };
  }
  if (/^(?:rebase|pull --rebase)/.test(head)) return { operation: "rebase", rewriteCandidate: true };
  if (head === "reset") return { operation: "reset", range: true, rewriteCandidate: true };
  return { operation, range: true, rewriteCandidate: !/^(?:merge|pull)$/.test(operation) };
}

// --- observation -----------------------------------------------------------------

export interface GitObserveOptions {
  now?: Date;
  /** Entries at/after this instant happened while the observer ran: LIVE. Unset = every finding is BACKFILL. */
  liveSince?: string;
  backfillDays?: number;
  /** Override the backfill window start (ISO); otherwise now - backfillDays. */
  backfillSince?: string;
  /** Read only these worktrees this time, in this order (the others wait: see ObservationQueue). Unset: all. */
  only?: readonly string[];
  /** Worktrees that existed when the observer started but were not read yet: finding them now is not live activity. */
  catchUp?: ReadonlySet<string>;
}

export type GitEventDraft = Extract<ProjectEvent, { type: "GIT_ACTIVITY_OBSERVED" }>;

export interface GitObservationStats {
  worktrees: number;
  byKind: Record<GitWorktreeKind, number>;
  reflogEntriesRead: number;
  backfill: { commits: number; commitDetails: number; transitions: number; transitionsOmitted: number; truncated: boolean };
  live: { commits: number; transitions: number };
  skippedDuplicateCommits: number;
  /** Worktrees deferred to the next poll (a git call timed out, was denied or aborted). */
  incomplete: string[];
  /** Of `incomplete`: never started (soft call budget). The others were started and failed. */
  notStarted: string[];
  /** Read, but more new reflog entries are left than one poll records. */
  partial: string[];
}

export const BACKFILL_LIMITS = { days: 14, commitDetails: GIT_LIMITS.commitDetails, commitCount: GIT_LIMITS.commitCount, transitions: 50 } as const;
const LIVE_ENTRIES_PER_POLL = 100;
/** Upper bound for one serialized event (500 short SHAs alone are ~7.5 KB). */
export const MAX_EVENT_CHARS = 16_000;

interface PendingActivity {
  activity: GitActivityKind;
  mode: GitObservationMode;
  identity: string;
  source: GitActivityPayload["source"];
  fields: Partial<GitActivityPayload>;
  cursor?: GitReflogCursor;
  /** Sort position within the worktree batch. */
  order: number;
}

interface CommitCandidate {
  sha: string;
  subject?: string;
  at: string;
  ts: number;
  worktree: string;
  entryOrder: number;
}

export async function observeGitActivity(root: string, state: FoldedGitState | undefined, discovery: GitDiscovery, options: GitObserveOptions = {}): Promise<{ events: GitEventDraft[]; stats: GitObservationStats }> {
  const now = options.now ?? new Date();
  const observedAt = now.toISOString();
  const windowSince = options.backfillSince ?? new Date(now.getTime() - (options.backfillDays ?? BACKFILL_LIMITS.days) * 86_400_000).toISOString();
  const liveSince = options.liveSince;
  const known = new Map((state?.worktrees ?? []).map((worktree) => [worktree.key, worktree]));
  const seen = new Set(state?.seenCommits ?? []);
  const stats: GitObservationStats = {
    worktrees: discovery.worktrees.length,
    byKind: { MAIN: 0, LINKED: 0, CLONE: 0 },
    reflogEntriesRead: 0,
    backfill: { commits: 0, commitDetails: 0, transitions: 0, transitionsOmitted: 0, truncated: false },
    live: { commits: 0, transitions: 0 },
    skippedDuplicateCommits: 0,
    incomplete: [],
    notStarted: [],
    partial: []
  };
  const refsByRepo = new Map<string, Promise<RefIndex>>();
  const refsFor = (worktree: DiscoveredWorktree) => {
    let refs = refsByRepo.get(worktree.repo);
    if (!refs) refsByRepo.set(worktree.repo, (refs = loadRefs(worktree.repoCwd)));
    return refs;
  };
  for (const worktree of discovery.worktrees) stats.byKind[worktree.kind] += 1;
  const inOrder = [...discovery.worktrees].sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.key.localeCompare(b.key));
  const byKey = new Map(inOrder.map((worktree) => [worktree.key, worktree]));
  const ordered = options.only ? options.only.map((key) => byKey.get(key)).filter((worktree): worktree is DiscoveredWorktree => worktree !== undefined) : inOrder;
  let knownMissing = (state?.worktrees ?? []).filter((worktree) => worktree.status === "MISSING").length;
  const batches = new Map<string, { worktree: DiscoveredWorktree; pending: PendingActivity[]; finalCursor?: GitReflogCursor; summary?: GitBackfillSummary; backfillCursor?: GitReflogCursor }>();
  let backfillCommits: CommitCandidate[] = [];
  let backfillTransitions: Array<{ worktree: string; pending: PendingActivity; ts: number }> = [];
  let rangeTruncated = false;

  const budget = budgetStore.getStore();
  const incomplete = new Set<string>();
  const observeWorktree = async (worktree: DiscoveredWorktree): Promise<void> => {
    const previous = known.get(worktree.key);
    const batch = { worktree, pending: [] as PendingActivity[] } as { worktree: DiscoveredWorktree; pending: PendingActivity[]; finalCursor?: GitReflogCursor; summary?: GitBackfillSummary; backfillCursor?: GitReflogCursor };
    batches.set(worktree.key, batch);
    const chain = previous?.lastActivityId ?? "first";
    let order = 0;
    const firstSeen = !previous;
    const stateMode: GitObservationMode = liveSince && !options.catchUp?.has(worktree.key) ? "LIVE" : "BACKFILL";
    const headFields = { ...(worktree.head ? { head: worktree.head } : {}), ...(worktree.detached ? { detached: true } : worktree.branch ? { branch: worktree.branch, detached: false } : {}), locked: worktree.locked };

    // Readability of its history is part of the worktree's state.
    const reflog = worktree.status === "PRESENT" ? await readReflog(worktree.reflogPath, worktree.key) : undefined;
    let status = worktree.status;
    let reason = worktree.reason;
    if (reflog && "error" in reflog && (reflog.error === "EACCES" || reflog.error === "EPERM")) {
      status = "INACCESSIBLE";
      reason = "reflog unreadable";
    }
    if (firstSeen) {
      if (status === "MISSING") {
        // The fold keeps a bounded number of missing worktrees; announcing
        // one it cannot keep would repeat at every poll.
        if (knownMissing >= GIT_LIMITS.missingWorktrees) return;
        knownMissing += 1;
      }
      batch.pending.push({ activity: "WORKTREE_DISCOVERED", mode: stateMode, identity: `${worktree.key}|discovered`, source: "WORKTREE_LIST", fields: { status, ...(reason ? { reason } : {}), ...headFields }, order: order++ });
    } else {
      if (worktree.status === "PRESENT" && previous.path !== worktree.path) {
        batch.pending.push({ activity: "WORKTREE_MOVED", mode: stateMode, identity: `${worktree.key}|moved|${previous.path}|${worktree.path}|${chain}`, source: "WORKTREE_LIST", fields: { from: previous.path, to: worktree.path }, order: order++ });
      }
      if (status !== previous.status) {
        const activity: GitActivityKind = status === "PRESENT" ? "WORKTREE_RESTORED" : status === "MISSING" ? "WORKTREE_MISSING" : "WORKTREE_INACCESSIBLE";
        batch.pending.push({ activity, mode: stateMode, identity: `${worktree.key}|${activity}|${chain}`, source: "FILESYSTEM", fields: { status, ...(reason ? { reason } : {}), ...(status === "PRESENT" ? headFields : {}) }, order: order++ });
      }
    }
    if (status !== "PRESENT" || !reflog) return;

    if ("error" in reflog) {
      // No reflog: only before/after HEAD can be compared.
      if (firstSeen) {
        const discoveredEntry = batch.pending.find((entry) => entry.activity === "WORKTREE_DISCOVERED");
        if (discoveredEntry) discoveredEntry.fields = { ...discoveredEntry.fields, backfill: { window: { since: windowSince, until: observedAt }, coverage: "NO_REFLOG", reflogEntries: 0, commits: 0, transitions: 0, beforeWindow: 0 } };
      } else if (previous?.head && worktree.head && previous.head !== worktree.head) {
        await headCompare(worktree, previous, chain, stateMode, batch.pending, seen, stats, () => order++);
      } else if (previous && !previous.detached && previous.branch && worktree.branch && previous.branch !== worktree.branch) {
        batch.pending.push({ activity: "BRANCH_SWITCHED", mode: stateMode, identity: `${worktree.key}|hc-switch|${previous.branch}|${worktree.branch}|${chain}`, source: "HEAD_COMPARE", fields: { from: previous.branch, to: worktree.branch, branch: worktree.branch, detached: false }, order: order++ });
      }
      return;
    }

    const all = reflog.entries;
    stats.reflogEntriesRead += all.length;
    let fresh: ReflogEntry[];
    if (previous?.cursor) {
      const index = all.findIndex((entry) => entry.id === previous.cursor?.entryId);
      // Cursor entry gone (reflog expired/rewritten): resume by Git time, skipping what was applied.
      // (Same-second entries already applied come back with the same activity ids and are dropped by the fold.)
      fresh = index >= 0 ? all.slice(index + 1) : all.filter((entry) => entry.at >= (previous.cursor?.at ?? "") && entry.id !== previous.cursor?.entryId);
    } else {
      fresh = all;
    }
    const isLive = (entry: ReflogEntry) => Boolean(liveSince && entry.at >= liveSince);
    const backfillEntries = fresh.filter((entry) => !isLive(entry));
    let liveEntries = fresh.filter(isLive);
    if (liveEntries.length > LIVE_ENTRIES_PER_POLL) {
      liveEntries = liveEntries.slice(0, LIVE_ENTRIES_PER_POLL);
      stats.partial.push(worktree.key);
    }
    const last = liveEntries.at(-1) ?? backfillEntries.at(-1);
    if (last) batch.finalCursor = { entryId: last.id, at: last.at };

    // BACKFILL: reconstructed from the reflog, within the window.
    if (backfillEntries.length > 0 || firstSeen) {
      const inWindow = backfillEntries.filter((entry) => entry.at >= windowSince);
      let transitions = 0;
      let commits = 0;
      for (const entry of inWindow) {
        const analysis = analyzeReflogEntry(entry);
        if (!analysis) continue;
        const items = await entryActivities(worktree, entry, analysis, refsFor, "BACKFILL");
        rangeTruncated ||= items.truncated;
        for (const item of items.transitions) {
          transitions += 1;
          backfillTransitions.push({ worktree: worktree.key, pending: { ...item, cursor: { entryId: entry.id, at: entry.at }, order: order++ }, ts: entry.ts });
        }
        for (const commit of items.commits) {
          const key = seenCommitKey(worktree.lineage ?? worktree.repo, commit.sha);
          if (seen.has(key)) {
            stats.skippedDuplicateCommits += 1;
            continue;
          }
          seen.add(key);
          commits += 1;
          backfillCommits.push({ ...commit, worktree: worktree.key, entryOrder: order++ });
        }
      }
      const lastBackfill = backfillEntries.at(-1);
      if (lastBackfill) batch.backfillCursor = { entryId: lastBackfill.id, at: lastBackfill.at };
      if (firstSeen) {
        const since = all[0] && all[0].at > windowSince ? all[0].at : windowSince;
        batch.summary = {
          window: { since, until: observedAt },
          coverage: "REFLOG",
          reflogEntries: all.length,
          ...(all[0] ? { reflogOldest: all[0].at } : {}),
          ...(reflog.truncated ? { reflogTruncated: true } : {}),
          commits,
          transitions,
          beforeWindow: backfillEntries.length - inWindow.length
        };
      }
    }

    // LIVE: one activity per reflog entry, in order.
    for (const entry of liveEntries) {
      const analysis = analyzeReflogEntry(entry);
      if (!analysis) continue;
      const items = await entryActivities(worktree, entry, analysis, refsFor, "LIVE");
      const cursor = { entryId: entry.id, at: entry.at };
      for (const item of items.transitions) {
        stats.live.transitions += 1;
        batch.pending.push({ ...item, cursor, order: 1_000_000 + order++ });
      }
      const fresh = items.commits.filter((commit) => {
        const key = seenCommitKey(worktree.lineage ?? worktree.repo, commit.sha);
        if (seen.has(key)) {
          stats.skippedDuplicateCommits += 1;
          return false;
        }
        seen.add(key);
        return true;
      });
      if (fresh.length > 0) {
        const details = fresh.slice(0, GIT_LIMITS.commitDetails).map(({ sha, subject, at }) => ({ sha, ...(subject ? { subject } : {}), at }));
        const more = fresh.slice(GIT_LIMITS.commitDetails, GIT_LIMITS.commitCount).map((commit) => commit.sha.slice(0, 12));
        stats.live.commits += details.length + more.length;
        batch.pending.push({
          activity: "COMMITS_ADDED",
          mode: "LIVE",
          identity: `${worktree.key}|reflog|${entry.id}|commits`,
          source: "REFLOG",
          fields: { occurredAt: entry.at, operation: analysis.operation, oldHead: entry.old, newHead: entry.new, head: entry.new, commits: details, ...(more.length ? { more } : {}), count: details.length + more.length, ...(items.truncated || fresh.length > GIT_LIMITS.commitCount ? { truncated: true } : {}) },
          cursor,
          order: 1_000_000 + order++
        });
      }
    }
  };
  for (const worktree of ordered) {
    // Past the soft budget, a worktree not yet started waits for the next
    // poll (its cursor did not move), so every poll still finishes at least
    // the worktrees it began and none is starved for good.
    if (budget && budget.calls >= budget.softCalls) {
      incomplete.add(worktree.key);
      stats.notStarted.push(worktree.key);
      continue;
    }
    const before = budgetFailures(budget);
    await observeWorktree(worktree);
    if (budgetFailures(budget) > before) incomplete.add(worktree.key);
  }
  if (incomplete.size > 0) {
    // A git call of this worktree timed out, was denied or aborted: what it
    // would have shown is unknown, so nothing of it is recorded and its
    // cursor stays put. The next poll recomputes the same identities.
    for (const key of incomplete) batches.delete(key);
    backfillCommits = backfillCommits.filter((commit) => !incomplete.has(commit.worktree));
    backfillTransitions = backfillTransitions.filter((entry) => !incomplete.has(entry.worktree));
  }
  stats.incomplete = [...incomplete];

  // Backfill budgets apply to the whole run, newest first.
  backfillCommits.sort((a, b) => b.ts - a.ts || a.entryOrder - b.entryOrder);
  const counted = backfillCommits.slice(0, BACKFILL_LIMITS.commitCount);
  const backfillTruncated = backfillCommits.length > BACKFILL_LIMITS.commitCount || rangeTruncated;
  stats.backfill.commits = counted.length;
  stats.backfill.truncated = backfillTruncated;
  const detailed = new Set(counted.slice(0, BACKFILL_LIMITS.commitDetails));
  stats.backfill.commitDetails = detailed.size;
  const keptTransitions = new Set([...backfillTransitions].sort((a, b) => b.ts - a.ts).slice(0, BACKFILL_LIMITS.transitions).map((entry) => entry.pending));
  stats.backfill.transitions = keptTransitions.size;
  stats.backfill.transitionsOmitted = backfillTransitions.length - keptTransitions.size;

  const events: GitEventDraft[] = [];
  for (const worktree of ordered) {
    const batch = batches.get(worktree.key);
    if (!batch) continue;
    const omitted = backfillTransitions.filter((entry) => entry.worktree === worktree.key && !keptTransitions.has(entry.pending)).length;
    for (const entry of backfillTransitions) if (entry.worktree === worktree.key && keptTransitions.has(entry.pending)) batch.pending.push(entry.pending);
    const mine = counted.filter((commit) => commit.worktree === worktree.key).sort((a, b) => a.ts - b.ts || a.entryOrder - b.entryOrder);
    if (mine.length > 0) {
      const details = mine.filter((commit) => detailed.has(commit)).map(({ sha, subject, at }) => ({ sha, ...(subject ? { subject } : {}), at }));
      const more = mine.filter((commit) => !detailed.has(commit)).map((commit) => commit.sha.slice(0, 12));
      batch.pending.push({
        activity: "COMMITS_ADDED",
        mode: "BACKFILL",
        identity: `${worktree.key}|backfill-commits|${batch.backfillCursor?.entryId ?? "none"}`,
        source: "REFLOG",
        fields: { commits: details, ...(more.length ? { more } : {}), count: mine.length, ...(backfillTruncated ? { truncated: true } : {}), window: { since: batch.summary?.window.since ?? windowSince, until: observedAt }, operation: "backfill" },
        ...(batch.backfillCursor ? { cursor: batch.backfillCursor } : {}),
        order: 999_999
      });
    }
    if (batch.summary) {
      batch.summary.commits = mine.length;
      if (omitted > 0) {
        batch.summary.transitionsOmitted = omitted;
        batch.summary.transitions -= omitted;
      }
      const discoveredEntry = batch.pending.find((entry) => entry.activity === "WORKTREE_DISCOVERED");
      if (discoveredEntry) discoveredEntry.fields = { ...discoveredEntry.fields, backfill: batch.summary };
    }
    batch.pending.sort((a, b) => a.order - b.order);
    // The read-through cursor rides on the worktree's last event, so it only
    // moves when everything before it was recorded too.
    const lastPending = batch.pending.at(-1);
    if (lastPending && batch.finalCursor) lastPending.cursor = batch.finalCursor;
    for (const pending of batch.pending) {
      const activityId = `ga_${hash(pending.identity, 24)}`;
      const payload = shrink({
        activity: pending.activity,
        mode: pending.mode,
        activityId,
        worktree: { key: worktree.key, repo: worktree.repo, kind: worktree.kind, path: worktree.path, ...(worktree.lineage ? { lineage: worktree.lineage } : {}) },
        observedAt,
        source: pending.source,
        ...pending.fields,
        ...(pending.cursor ? { cursor: pending.cursor } : {})
      } as GitActivityPayload);
      events.push({ schemaVersion: 1, eventId: `ev_${hash(activityId, 16)}`, timestamp: observedAt, type: "GIT_ACTIVITY_OBSERVED", provenance: pending.mode === "LIVE" ? "OBSERVED" : "DERIVED", payload });
    }
  }
  // Registered before, gone from its repository's `git worktree list` now
  // (removed / pruned). Only for repositories listed in this run: a clone the
  // search did not reach this time is unknown, not missing.
  const discoveredKeys = new Set(discovery.worktrees.map((worktree) => worktree.key));
  const listedRepos = new Set(discovery.repos.filter((repo) => !repo.listFailed).map((repo) => repo.repo));
  if (!discovery.truncated.worktrees) {
    for (const previous of state?.worktrees ?? []) {
      if (discoveredKeys.has(previous.key) || previous.status === "MISSING" || !listedRepos.has(previous.repo)) continue;
      const mode: GitObservationMode = liveSince ? "LIVE" : "BACKFILL";
      const activityId = `ga_${hash(`${previous.key}|WORKTREE_MISSING|${previous.lastActivityId ?? "first"}`, 24)}`;
      events.push({
        schemaVersion: 1,
        eventId: `ev_${hash(activityId, 16)}`,
        timestamp: observedAt,
        type: "GIT_ACTIVITY_OBSERVED",
        provenance: mode === "LIVE" ? "OBSERVED" : "DERIVED",
        payload: { activity: "WORKTREE_MISSING", mode, activityId, worktree: { key: previous.key, repo: previous.repo, kind: previous.kind, path: previous.path }, observedAt, source: "WORKTREE_LIST", status: "MISSING", reason: "no longer registered" }
      });
    }
  }
  return { events, stats };
}

function kindRank(kind: GitWorktreeKind): number {
  return kind === "MAIN" ? 0 : kind === "LINKED" ? 1 : 2;
}

/**
 * Keeps one event under MAX_EVENT_CHARS: subjects of the oldest details go
 * first, then whole details (their SHAs stay in `more`), then trailing short
 * SHAs (marked truncated). The count always stays.
 */
function shrink(payload: GitActivityPayload): GitActivityPayload {
  const size = () => JSON.stringify(payload).length;
  for (const commit of payload.commits ?? []) {
    if (size() <= MAX_EVENT_CHARS) return payload;
    delete commit.subject;
  }
  while (size() > MAX_EVENT_CHARS && payload.commits && payload.commits.length > 0) {
    const dropped = payload.commits.shift();
    if (dropped) payload.more = [dropped.sha.slice(0, 12), ...(payload.more ?? [])];
  }
  while (size() > MAX_EVENT_CHARS && payload.more && payload.more.length > 0) {
    payload.more.pop();
    payload.truncated = true;
  }
  return payload;
}

interface RefIndex {
  heads: Set<string>;
  other: Set<string>;
}

async function loadRefs(cwd: string): Promise<RefIndex> {
  const result = await runReadOnlyGit(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"]);
  const heads = new Set<string>();
  const other = new Set<string>();
  if (result.ok) {
    for (const line of result.stdout.split("\n")) {
      if (line.startsWith("refs/heads/")) heads.add(line.slice(11));
      else if (line.startsWith("refs/tags/")) other.add(line.slice(10));
      else if (line.startsWith("refs/remotes/")) other.add(line.slice(13));
    }
  }
  return { heads, other };
}

async function isAncestor(cwd: string, older: string, newer: string): Promise<boolean | undefined> {
  const result = await runReadOnlyGit(cwd, ["merge-base", "--is-ancestor", older, newer]);
  if (result.ok) return true;
  return result.code === 1 ? false : undefined;
}

/** Commits reachable from `newer` but not `older` (bounded), oldest first. */
async function commitsBetween(cwd: string, older: string | undefined, newer: string, at: string, ts: number): Promise<{ commits: Array<{ sha: string; subject?: string; at: string; ts: number }>; truncated: boolean } | undefined> {
  if (!HEX.test(newer) || (older && !HEX.test(older))) return undefined;
  const args = ["log", "--no-color", "--format=%H%x1f%s", `--max-count=${GIT_LIMITS.commitCount + 1}`, newer, ...(older ? ["--not", older] : []), "--"];
  const result = await runReadOnlyGit(cwd, args);
  if (!result.ok) return undefined;
  const lines = result.stdout.split("\n").filter(Boolean);
  const commits = lines.slice(0, GIT_LIMITS.commitCount).map((line) => {
    const [sha, subject] = line.split("\x1f");
    return { sha, ...(subject ? { subject: clip(subject, GIT_LIMITS.subject) } : {}), at, ts };
  }).filter((commit) => HEX.test(commit.sha)).reverse();
  return { commits, truncated: lines.length > GIT_LIMITS.commitCount };
}

/** What one reflog entry means: transitions (switch / detach / rewrite) and commits it added. */
async function entryActivities(worktree: DiscoveredWorktree, entry: ReflogEntry, analysis: EntryAnalysis, refsFor: (worktree: DiscoveredWorktree) => Promise<RefIndex>, mode: GitObservationMode): Promise<{ transitions: Omit<PendingActivity, "order">[]; commits: Array<{ sha: string; subject?: string; at: string; ts: number }>; truncated: boolean }> {
  const transitions: Omit<PendingActivity, "order">[] = [];
  const base = { mode, source: "REFLOG" as const };
  const identity = (kind: string) => `${worktree.key}|reflog|${entry.id}|${kind}`;
  if (analysis.switch) {
    const refs = await refsFor(worktree);
    const { from, to } = analysis.switch;
    const detachedTarget = !refs.heads.has(to) && ((/^[0-9a-f]{7,40}$/.test(to) && entry.new.startsWith(to)) || refs.other.has(to) || /^(?:HEAD~|HEAD\^|[0-9a-f]{7,40}$)/.test(to));
    const fields = { occurredAt: entry.at, from: clip(from, GIT_LIMITS.branch), to: clip(to, GIT_LIMITS.branch), oldHead: entry.old, newHead: entry.new, head: entry.new, operation: "checkout" };
    if (detachedTarget) transitions.push({ ...base, activity: "HEAD_DETACHED", identity: identity("detach"), fields: { ...fields, detached: true } });
    else transitions.push({ ...base, activity: "BRANCH_SWITCHED", identity: identity("switch"), fields: { ...fields, branch: clip(to, GIT_LIMITS.branch), detached: false, ...(refs.heads.has(to) ? {} : { reason: "target is not a local branch now" }) } });
    return { transitions, commits: [], truncated: false };
  }
  let rewritten = false;
  let unverified = false;
  if (analysis.rewriteCandidate) {
    if (analysis.rewriteCertain) rewritten = true;
    else {
      const ancestor = await isAncestor(worktree.repoCwd, entry.old, entry.new);
      rewritten = ancestor === false || ancestor === undefined;
      unverified = ancestor === undefined;
    }
  }
  if (rewritten) {
    transitions.push({ ...base, activity: "HEAD_REWRITTEN", identity: identity("rewrite"), fields: { occurredAt: entry.at, oldHead: entry.old, newHead: entry.new, head: entry.new, operation: analysis.operation, ...(unverified ? { unverified: true } : {}) } });
  }
  if (analysis.singleCommit) {
    return { transitions, commits: [{ sha: entry.new, ...(analysis.singleCommit.subject ? { subject: clip(analysis.singleCommit.subject, GIT_LIMITS.subject) } : {}), at: entry.at, ts: entry.ts }], truncated: false };
  }
  if (analysis.range) {
    const range = await commitsBetween(worktree.repoCwd, entry.old, entry.new, entry.at, entry.ts);
    return { transitions, commits: range?.commits ?? [], truncated: range?.truncated ?? false };
  }
  return { transitions, commits: [], truncated: false };
}

/** No reflog: the HEAD moved between two looks; only that much is known (no intermediate switches). */
async function headCompare(worktree: DiscoveredWorktree, previous: FoldedGitWorktree, chain: string, mode: GitObservationMode, pending: PendingActivity[], seen: Set<string>, stats: GitObservationStats, nextOrder: () => number): Promise<void> {
  const oldHead = previous.head as string;
  const newHead = worktree.head as string;
  const identity = (kind: string) => `${worktree.key}|head-compare|${oldHead}|${newHead}|${kind}|${chain}`;
  const ancestor = await isAncestor(worktree.repoCwd, oldHead, newHead);
  if (ancestor !== true) pending.push({ activity: "HEAD_REWRITTEN", mode, identity: identity("rewrite"), source: "HEAD_COMPARE", fields: { oldHead, newHead, head: newHead, operation: "unknown", ...(ancestor === undefined ? { unverified: true } : {}) }, order: nextOrder() });
  const range = await commitsBetween(worktree.repoCwd, ancestor === undefined ? undefined : oldHead, newHead, new Date().toISOString(), 0);
  const commits = (ancestor === undefined ? range?.commits.slice(-1) : range?.commits)?.filter((commit) => {
    const key = seenCommitKey(worktree.lineage ?? worktree.repo, commit.sha);
    if (seen.has(key)) {
      stats.skippedDuplicateCommits += 1;
      return false;
    }
    seen.add(key);
    return true;
  }) ?? [];
  if (commits.length > 0) {
    const details = commits.slice(-GIT_LIMITS.commitDetails).map(({ sha, subject }) => ({ sha, ...(subject ? { subject } : {}) }));
    pending.push({ activity: "COMMITS_ADDED", mode, identity: identity("commits"), source: "HEAD_COMPARE", fields: { oldHead, newHead, head: newHead, commits: details, count: commits.length, operation: "unknown", ...(range?.truncated ? { truncated: true } : {}) }, order: nextOrder() });
  }
  const branchAfter = worktree.detached ? undefined : worktree.branch;
  if (branchAfter !== previous.branch || Boolean(worktree.detached) !== Boolean(previous.detached)) {
    const activity: GitActivityKind = worktree.detached ? "HEAD_DETACHED" : "BRANCH_SWITCHED";
    pending.push({ activity, mode, identity: identity("switch"), source: "HEAD_COMPARE", fields: { ...(previous.branch ? { from: previous.branch } : {}), ...(branchAfter ? { to: branchAfter, branch: branchAfter } : {}), detached: Boolean(worktree.detached), oldHead, newHead, head: newHead }, order: nextOrder() });
  }
}

// --- uncommitted changes (git status) ------------------------------------------

/** Worktrees whose uncommitted changes are probed in one poll, at most. */
export const MAX_STATUS_PROBES_PER_POLL = 4;
/** Of those, places a signalled edit may take from the worktrees waiting longest (one place always stays theirs). */
const SIGNALLED_PROBES_PER_POLL = MAX_STATUS_PROBES_PER_POLL - 1;
const STATUS_ARGS = ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=dirty"] as const;
const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Parses `git status --porcelain=v1 -z --no-renames` into counts, a bounded sample and a digest of (code, path) pairs. */
export function parseStatusPorcelain(output: string): GitUncommittedSummary {
  const entries: Array<{ code: string; path: string }> = [];
  for (const record of output.split("\0")) {
    if (record.length < 4 || record[2] !== " ") continue;
    entries.push({ code: record.slice(0, 2), path: record.slice(3) });
  }
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  for (const { code } of entries) {
    if (code === "??") untracked += 1;
    else if (CONFLICT_CODES.has(code)) conflicted += 1;
    else {
      if (code[0] !== " ") staged += 1;
      if (code[1] !== " ") unstaged += 1;
    }
  }
  const lines = entries.map(({ code, path }) => `${code} ${path}`).sort();
  const files = new Set(entries.map((entry) => entry.path)).size;
  if (files === 0) return { state: "CLEAN", files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, digest: "clean" };
  const sample = [...new Set(entries.map((entry) => entry.path))].sort().slice(0, GIT_LIMITS.uncommittedSample).map((path) => clip(path, GIT_LIMITS.path) ?? path);
  return { state: "DIRTY", files, staged, unstaged, untracked, conflicted, sample, digest: hash(lines.join("\n"), 20) };
}

type StatusProbe = { ok: true; summary: GitUncommittedSummary } | { ok: false; error: string };

async function probeWorktreeStatus(worktree: DiscoveredWorktree): Promise<StatusProbe> {
  const result = await runReadOnlyGit(worktree.absPath, STATUS_ARGS);
  if (result.ok) return { ok: true, summary: parseStatusPorcelain(result.stdout) };
  // More output than the bound: there ARE changes, their counts are unknown.
  if (result.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { ok: true, summary: { state: "DIRTY", files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, digest: "overflow", truncated: true } };
  return { ok: false, error: `${result.code ?? "error"}${result.stderr ? `: ${clip(result.stderr, 120)}` : ""}` };
}

export interface UncommittedProbeResult {
  key: string;
  path: string;
  kind: GitWorktreeKind;
  state?: GitUncommittedSummary["state"];
  files?: number;
  error?: string;
}

// --- change fingerprint --------------------------------------------------------

/**
 * A stat-only signature of everything Git updates when the observable state
 * of a worktree changes: reflogs, HEAD files, the worktree admin entries
 * (add / remove / lock / move) and the worktree directories themselves
 * (missing / permission). Equal signatures between two polls mean a poll
 * would find nothing new, so it is skipped without starting git. Clone
 * discovery (arbitrary directories) cannot be covered this way, so a
 * discovery-roots observer never skips.
 */
/**
 * `content`: size + mtime too (files Git rewrites on a change, and the
 * worktrees/ admin directory whose entries come and go). `identity`: only
 * existence, inode and mode — for working directories and `.git` dirs, whose
 * mtime moves with every unrelated top-level file (DevGuard's own `.devguard/`,
 * an editor's index refresh) and would defeat the skip.
 */
async function statSignature(path: string, kind: "content" | "identity"): Promise<string> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => error);
  if (info instanceof Error) return `!${info.code ?? "ERR"}`;
  return kind === "identity" ? `${info.ino}:${info.mode}` : `${info.ino}:${info.mode}:${info.size}:${info.mtimeMs}`;
}

export async function gitFingerprint(root: string, discovery: Pick<GitDiscovery, "repos" | "worktrees">): Promise<string> {
  const paths = new Map<string, "content" | "identity">([[join(root, ".git"), "identity"]]);
  for (const repo of discovery.repos) {
    for (const name of ["HEAD", "worktrees", join("logs", "HEAD")]) paths.set(join(repo.commonDir, name), "content");
  }
  for (const worktree of discovery.worktrees) {
    paths.set(worktree.reflogPath, "content");
    paths.set(worktree.absPath, "identity");
    paths.set(join(worktree.absPath, ".git"), "identity");
    if (worktree.kind === "LINKED") {
      const admin = dirname(dirname(worktree.reflogPath));
      paths.set(admin, "identity");
      for (const name of ["HEAD", "gitdir", "locked"]) paths.set(join(admin, name), "content");
    }
  }
  const signatures = await Promise.all([...paths.entries()].sort(([a], [b]) => a.localeCompare(b)).map(async ([path, kind]) => `${path}=${await statSignature(path, kind)}`));
  return hash(signatures.join("\n"), 32);
}

// --- observation queue ------------------------------------------------------------

/** Worktrees whose history one poll reads, at most (DEFAULT_GIT_CALL_LIMITS bounds the git calls on top). */
export const DEFAULT_OBSERVED_PER_POLL = 64;
/** Paths / errors named in a coverage record (the counts stay exact). */
const COVERAGE_LISTED = 5;

/**
 * How much of what is registered has really been observed. Facts for status,
 * doctor and the dashboard: anything but `waiting: 0, failing: 0, omitted: 0,
 * inaccessible: 0, unlistedRepos: 0, clonesTruncated: false` is not a complete
 * observation, and is never shown as one.
 */
export interface GitObservationCoverage {
  /** Worktrees Git lists (repository + linked + clones), omitted ones included. */
  registered: number;
  /** Read at least once by this observer. */
  observed: number;
  /** Never read by this observer yet. */
  neverObserved: number;
  /** Changed since they were last read, or never read: waiting for their turn. */
  waiting: number;
  waitingPaths: string[];
  /** Tried, and the last attempt failed: retried in turn. */
  failing: number;
  errors: Array<{ path: string; error: string; at: string }>;
  /** Registered past the hard bound: not observed at all. */
  omitted: number;
  /** Directory or reflog unreadable. */
  inaccessible: number;
  /** Repositories whose worktree list could not be read this time. */
  unlistedRepos: number;
  /** The search for independent clones hit a bound: there may be more. */
  clonesTruncated: boolean;
  /** The least / most recent time a worktree's history was read. */
  oldestObservedAt?: string;
  newestObservedAt?: string;
  /** Separate worktrees `git status` was never run in by this observer, and the oldest check. */
  uncommittedNeverChecked: number;
  oldestUncommittedCheckAt?: string;
}

export function coverageComplete(coverage: GitObservationCoverage): boolean {
  return coverage.waiting === 0 && coverage.failing === 0 && coverage.omitted === 0 && coverage.inaccessible === 0 && coverage.unlistedRepos === 0 && !coverage.clonesTruncated;
}

/** What moves whenever a poll of this worktree could find something new (stat calls only). */
async function worktreeSignature(worktree: DiscoveredWorktree): Promise<{ signature: string; reflogMtimeMs: number }> {
  const info = await stat(worktree.reflogPath).catch((error: NodeJS.ErrnoException) => error);
  const reflog = info instanceof Error ? `!${info.code ?? "ERR"}` : `${info.ino}:${info.size}:${info.mtimeMs}`;
  return {
    signature: [reflog, worktree.status, worktree.path, worktree.head ?? "", worktree.branch ?? "", worktree.detached, worktree.locked].join("|"),
    reflogMtimeMs: info instanceof Error ? 0 : info.mtimeMs
  };
}

interface QueueEntry {
  /** Signature at the last successful read. */
  signature?: string;
  observedAt?: string;
  /** Position in line since this moment (sequence number); absent = nothing new to read. */
  waitingSince?: number;
  error?: { path: string; error: string; at: string };
}

/**
 * Which worktrees a poll reads. Every registered worktree is stat-ed each
 * poll; those that are new or changed queue first come, first served, so a
 * per-poll bound delays a worktree but can never starve it. A failed one goes
 * to the back of the line. Free places re-read the least recently read ones.
 */
class ObservationQueue {
  private readonly entries = new Map<string, QueueEntry>();
  private sequence = 0;

  async plan(worktrees: readonly DiscoveredWorktree[], limit: number): Promise<{ keys: string[]; signatures: Map<string, string> }> {
    const present = new Set(worktrees.map((worktree) => worktree.key));
    for (const key of [...this.entries.keys()]) if (!present.has(key)) this.entries.delete(key);
    this.sequence += 1;
    const signatures = new Map<string, string>();
    const mtimes = new Map<string, number>();
    for (const worktree of worktrees) {
      const { signature, reflogMtimeMs } = await worktreeSignature(worktree);
      signatures.set(worktree.key, signature);
      mtimes.set(worktree.key, reflogMtimeMs);
      const entry = this.entries.get(worktree.key) ?? {};
      if (entry.signature !== signature) entry.waitingSince ??= this.sequence;
      this.entries.set(worktree.key, entry);
    }
    const line = (worktree: DiscoveredWorktree) => this.entries.get(worktree.key)?.waitingSince ?? Number.POSITIVE_INFINITY;
    const readAt = (worktree: DiscoveredWorktree) => this.entries.get(worktree.key)?.observedAt ?? "";
    const compare = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
    const chosen = [...worktrees]
      .sort(
        (a, b) =>
          compare(line(a), line(b)) ||
          (line(a) === Number.POSITIVE_INFINITY ? readAt(a).localeCompare(readAt(b)) : 0) ||
          // Same place in line (a start): the project's own tree, then the most recently active.
          Number(b.kind === "MAIN") - Number(a.kind === "MAIN") ||
          compare(mtimes.get(b.key) ?? 0, mtimes.get(a.key) ?? 0) ||
          a.key.localeCompare(b.key)
      )
      .slice(0, Math.max(1, limit));
    chosen.sort((a, b) => compare(line(a), line(b)) || kindRank(a.kind) - kindRank(b.kind) || a.key.localeCompare(b.key));
    return { keys: chosen.map((worktree) => worktree.key), signatures };
  }

  /** After the poll's events were recorded (never before: a failed write must be recomputed). */
  settle(worktrees: readonly DiscoveredWorktree[], keys: readonly string[], signatures: ReadonlyMap<string, string>, stats: GitObservationStats, at: string): void {
    const paths = new Map(worktrees.map((worktree) => [worktree.key, worktree.path]));
    const incomplete = new Set(stats.incomplete);
    const notStarted = new Set(stats.notStarted);
    const partial = new Set(stats.partial);
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || notStarted.has(key)) continue;
      if (incomplete.has(key)) {
        entry.error = { path: paths.get(key) ?? key, error: "a git call timed out or was refused by the poll's budget; nothing of it was recorded", at };
        entry.waitingSince = this.sequence + 1;
        continue;
      }
      delete entry.error;
      entry.observedAt = at;
      if (partial.has(key)) {
        entry.waitingSince = this.sequence + 1;
        continue;
      }
      entry.signature = signatures.get(key);
      delete entry.waitingSince;
    }
  }

  everRead(key: string): boolean {
    return this.entries.get(key)?.observedAt !== undefined;
  }

  coverage(discovery: GitDiscovery, state: FoldedGitState | undefined, clonesTruncated: boolean, probedAt: ReadonlyMap<string, string>): GitObservationCoverage {
    const rows = discovery.worktrees.map((worktree) => ({ worktree, entry: this.entries.get(worktree.key) ?? {} }));
    const waiting = rows.filter(({ entry }) => entry.waitingSince !== undefined);
    const failing = rows.flatMap(({ entry }) => (entry.error ? [entry.error] : []));
    const times = rows.flatMap(({ entry }) => (entry.observedAt ? [entry.observedAt] : [])).sort();
    const unreadable = new Set((state?.worktrees ?? []).filter((worktree) => worktree.status === "INACCESSIBLE").map((worktree) => worktree.key));
    const separate = discovery.worktrees.filter((worktree) => worktree.kind !== "MAIN" && worktree.status === "PRESENT");
    const checks = separate.flatMap((worktree) => probedAt.get(worktree.key) ?? []).sort();
    return {
      registered: rows.length + discovery.omittedWorktrees,
      observed: times.length,
      neverObserved: rows.length - times.length + discovery.omittedWorktrees,
      waiting: waiting.length,
      waitingPaths: waiting.sort((a, b) => (a.entry.waitingSince ?? 0) - (b.entry.waitingSince ?? 0)).slice(0, COVERAGE_LISTED).map(({ worktree }) => worktree.path),
      failing: failing.length,
      errors: failing.slice(0, COVERAGE_LISTED),
      omitted: discovery.omittedWorktrees,
      inaccessible: discovery.worktrees.filter((worktree) => worktree.status === "INACCESSIBLE" || (worktree.status === "PRESENT" && unreadable.has(worktree.key))).length,
      unlistedRepos: discovery.repos.filter((repo) => repo.listFailed).length,
      clonesTruncated: clonesTruncated || discovery.truncated.repos || discovery.truncated.dirs,
      ...(times[0] ? { oldestObservedAt: times[0] } : {}),
      ...(times.length ? { newestObservedAt: times[times.length - 1] } : {}),
      uncommittedNeverChecked: separate.length - checks.length,
      ...(checks[0] ? { oldestUncommittedCheckAt: checks[0] } : {})
    };
  }
}

// --- observer --------------------------------------------------------------------

/**
 * The shared ledger as the source of the Git fold. Watch, hooks, the CLI and
 * MCP all append to the same file; an observer that re-reads it before and
 * after each poll never overwrites a newer cursor with an old in-memory one
 * and never re-records what another process already recorded.
 */
export interface GitLedgerSource {
  /** The Git fold as the ledger has it now (implementations re-read only what changed). */
  sync(): Promise<FoldedGitState | undefined>;
  /** Forces the next sync to re-read the whole ledger. */
  invalidate(): void;
}

export interface GitObserverOptions extends GitDiscoveryOptions {
  backfillDays?: number;
  backfillSince?: string;
  now?: () => Date;
  /** Compute and return events without writing the ledger. */
  dryRun?: boolean;
  /** Start state instead of the ledger's (tests, replays). */
  initialState?: FoldedGitState | null;
  /** Re-read the Git fold from the shared ledger around every poll (watch). */
  ledger?: GitLedgerSource;
  /** Per git subprocess (default 5 s). */
  gitTimeoutMs?: number;
  /** Hard cap on git subprocesses per poll. */
  maxGitCalls?: number;
  /** After this many calls no further worktree is started in the same poll. */
  softGitCalls?: number;
  /** No git call starts after this much time in one poll (0 = none). */
  pollTimeoutMs?: number;
  /** Worktrees whose history one poll reads (default DEFAULT_OBSERVED_PER_POLL); the rest take their turn. */
  maxObservedPerPoll?: number;
  /** Independent clone directories known to the caller right now (the watch's separate Git trees). */
  cloneDirsProvider?: () => readonly string[];
  /**
   * Own bounded search for independent clones in the project (directory walk,
   * DEFAULT_DISCOVERY_LIMITS), at most once per this interval; its result is
   * reused in between. 0/unset = no own search.
   */
  cloneScanMs?: number;
}

export interface GitPollResult {
  events: GitEventDraft[];
  /** Events actually new to the fold (duplicates removed). */
  applied: number;
  written: boolean;
  /** Computed events another process had already recorded (dropped before the append). */
  alreadyRecorded: number;
  /** Every registered worktree is observed up to now (none waiting, deferred or omitted; no failed discovery call). */
  complete: boolean;
  coverage: GitObservationCoverage;
  incomplete: string[];
  gitCalls: number;
  /** Separate worktrees whose uncommitted changes were checked this poll (`probe`). */
  uncommitted: UncommittedProbeResult[];
  discovery: Pick<GitDiscovery, "clonesScanned" | "truncated" | "dirsScanned" | "errors" | "foreign"> & { repos: number; clones: Array<Pick<DiscoveredRepo, "path" | "evidence">>; worktrees: Array<Pick<DiscoveredWorktree, "key" | "kind" | "path" | "status" | "branch" | "detached" | "locked">> };
  stats: GitObservationStats;
}

function abortError(): Error {
  const error = new Error("git-observer: poll aborted");
  error.name = "AbortError";
  return error;
}

/** Applies `events` to a copy of `state`; keeps only the ones the fold would not drop as duplicates. */
function applyNew(state: FoldedGitState | undefined, events: readonly GitEventDraft[]): { state: FoldedGitState | undefined; kept: GitEventDraft[] } {
  let next = state ? structuredClone(state) : undefined;
  const kept: GitEventDraft[] = [];
  for (const event of events) {
    const before = next?.recent.at(-1)?.eventId;
    const count = next?.recent.length ?? 0;
    next = applyGitActivity(next, event.payload, event.eventId);
    if (next.recent.at(-1)?.eventId !== before || next.recent.length !== count) kept.push(event);
  }
  return { state: next, kept };
}

/**
 * Holds only the bounded fold of Git activity. The first poll of an instance
 * is BACKFILL (everything it finds predates it); later polls report what
 * happened since as LIVE. State advances only after the append succeeded,
 * so a failed write is simply recomputed — same identities — next time.
 * Polls never overlap: a second call while one runs is refused.
 */
export type ProbeSelector = (worktree: DiscoveredWorktree) => boolean | "signalled";

export class GitObserver {
  private state: FoldedGitState | undefined;
  private loaded = false;
  private firstPollAt: string | undefined;
  private polling = false;
  private lastDiscovery: Pick<GitDiscovery, "repos" | "worktrees"> | undefined;
  private lastFingerprint: string | undefined;
  /** Worktrees this instance already ran `git status` in: a later change is LIVE. */
  private readonly probedAt = new Map<string, string>();
  /** Same worktrees by when a check was last attempted (a failing one must not hold its place in line). */
  private readonly probeTurn = new Map<string, number>();
  private probeSequence = 0;
  private readonly queue = new ObservationQueue();
  /** Worktrees that were there at the first poll and have not been read yet. */
  private catchUp: Set<string> | undefined;
  private cloneScanTruncated = false;
  private scannedClones: string[] = [];
  private lastCloneScanAt = Number.NEGATIVE_INFINITY;
  private lastCloneKey = "";

  constructor(readonly root: string, readonly options: GitObserverOptions = {}) {
    if (options.initialState !== undefined) {
      this.state = options.initialState ? structuredClone(options.initialState) : undefined;
      this.loaded = true;
    }
  }

  get gitState(): FoldedGitState | undefined {
    return this.state;
  }

  get isPolling(): boolean {
    return this.polling;
  }

  /** The worktrees of the last poll (in memory; absolute paths never leave the process). */
  get worktrees(): readonly DiscoveredWorktree[] {
    return this.lastDiscovery?.worktrees ?? [];
  }

  private get usesLedger(): boolean {
    return Boolean(this.options.ledger && !this.options.dryRun && this.options.initialState === undefined);
  }

  /**
   * True when nothing Git records changed since the last complete poll
   * (stat calls only, no git subprocess). Unknown → false, so it never hides
   * a change: no complete poll yet, clone discovery configured, or any
   * failure while checking.
   */
  async unchanged(): Promise<boolean> {
    if (!this.lastFingerprint || !this.lastDiscovery || this.options.discoveryRoots?.length) return false;
    // A clone search is due, or the caller knows of a clone set this poll did not see.
    if (this.cloneScanDue() || this.cloneKey(this.knownCloneDirs()) !== this.lastCloneKey) return false;
    try {
      return (await gitFingerprint(await realOrResolved(this.root), this.lastDiscovery)) === this.lastFingerprint;
    } catch {
      return false;
    }
  }

  private knownCloneDirs(): string[] {
    let provided: readonly string[] = [];
    try {
      provided = this.options.cloneDirsProvider?.() ?? [];
    } catch {
      provided = [];
    }
    return [...new Set([...(this.options.cloneDirs ?? []), ...provided, ...this.scannedClones])].sort();
  }

  private cloneKey(dirs: readonly string[]): string {
    return dirs.join("\n");
  }

  private cloneScanDue(): boolean {
    const every = this.options.cloneScanMs ?? 0;
    return every > 0 && (this.options.now?.() ?? new Date()).getTime() - this.lastCloneScanAt >= every;
  }

  /** The bounded own search, when due (its directories are reused until the next one). */
  private async refreshClones(): Promise<void> {
    if (!this.cloneScanDue()) return;
    this.lastCloneScanAt = (this.options.now?.() ?? new Date()).getTime();
    const realRoot = await realOrResolved(this.root);
    const walk = await findRepoDirs(realRoot, ["."], { ...DEFAULT_DISCOVERY_LIMITS, ...this.options.limits }).catch(() => undefined);
    if (walk) this.scannedClones = walk.dirs;
    this.cloneScanTruncated = !walk || walk.truncatedDirs;
  }

  /**
   * `probe`: which separate worktrees (LINKED / CLONE, present) to run `git
   * status` in this poll ("signalled": an edit was seen there). Unset: none —
   * commits and HEAD moves only.
   */
  async poll(control: { signal?: AbortSignal; probe?: ProbeSelector } = {}): Promise<GitPollResult> {
    if (this.polling) throw new Error("git-observer: a poll is already running");
    this.polling = true;
    try {
      return await this.pollOnce(control.signal, control.probe);
    } finally {
      this.polling = false;
    }
  }

  /**
   * `git status` in the due separate worktrees (bounded). An event only when
   * what Git shows differs from the fold: a new set of changed paths
   * (WORKTREE_DIRTY), or an observed dirty state that is gone (WORKTREE_CLEAN).
   * A failed or denied call records nothing — unknown is not clean.
   */
  private async probeUncommitted(discovery: GitDiscovery, state: FoldedGitState | undefined, deferred: readonly string[], probe: ProbeSelector, now: Date): Promise<{ events: GitEventDraft[]; results: UncommittedProbeResult[] }> {
    const known = new Map((state?.worktrees ?? []).map((worktree) => [worktree.key, worktree]));
    const skip = new Set(deferred);
    // Longest-unchecked first, so the per-poll bound never leaves the same
    // worktrees out; signalled edits go ahead of them, up to all places but one.
    const due = discovery.worktrees
      .filter((worktree) => worktree.kind !== "MAIN" && worktree.status === "PRESENT" && !skip.has(worktree.key))
      .map((worktree) => ({ worktree, due: probe(worktree) }))
      .filter((entry) => entry.due)
      .sort((a, b) => (this.probeTurn.get(a.worktree.key) ?? 0) - (this.probeTurn.get(b.worktree.key) ?? 0));
    const signalled = due.filter((entry) => entry.due === "signalled").slice(0, SIGNALLED_PROBES_PER_POLL);
    const candidates = [...signalled, ...due.filter((entry) => !signalled.includes(entry))].slice(0, MAX_STATUS_PROBES_PER_POLL).map((entry) => entry.worktree);
    const observedAt = now.toISOString();
    const events: GitEventDraft[] = [];
    const results: UncommittedProbeResult[] = [];
    for (const worktree of candidates) {
      this.probeTurn.set(worktree.key, (this.probeSequence += 1));
      const outcome = await probeWorktreeStatus(worktree);
      const base = { key: worktree.key, path: worktree.path, kind: worktree.kind };
      if (!outcome.ok) {
        results.push({ ...base, error: outcome.error });
        continue;
      }
      const { summary } = outcome;
      results.push({ ...base, state: summary.state, files: summary.files });
      const mode: GitObservationMode = this.probedAt.has(worktree.key) ? "LIVE" : "BACKFILL";
      this.probedAt.set(worktree.key, observedAt);
      const previous = known.get(worktree.key);
      const seen = previous?.uncommitted;
      const changed = summary.state === "DIRTY" ? !(seen?.state === "DIRTY" && seen.digest === summary.digest) : seen?.state === "DIRTY";
      if (!changed) continue;
      const activity: GitActivityKind = summary.state === "DIRTY" ? "WORKTREE_DIRTY" : "WORKTREE_CLEAN";
      const activityId = `ga_${hash(`${worktree.key}|status|${summary.state}|${summary.digest}|${previous?.lastActivityId ?? "first"}`, 24)}`;
      events.push({
        schemaVersion: 1,
        eventId: `ev_${hash(activityId, 16)}`,
        timestamp: observedAt,
        type: "GIT_ACTIVITY_OBSERVED",
        provenance: mode === "LIVE" ? "OBSERVED" : "DERIVED",
        payload: {
          activity,
          mode,
          activityId,
          worktree: { key: worktree.key, repo: worktree.repo, kind: worktree.kind, path: worktree.path, ...(worktree.lineage ? { lineage: worktree.lineage } : {}) },
          observedAt,
          source: "GIT_STATUS",
          ...(worktree.head ? { head: worktree.head } : {}),
          count: summary.files,
          uncommitted: summary
        }
      });
    }
    return { events, results };
  }

  private async pollOnce(signal: AbortSignal | undefined, probe: ProbeSelector | undefined): Promise<GitPollResult> {
    if (signal?.aborted) throw abortError();
    const ledger = this.usesLedger ? this.options.ledger : undefined;
    if (ledger) {
      this.state = await ledger.sync();
      this.loaded = true;
    } else if (!this.loaded) {
      this.state = foldEvents(await readProjectEvents(this.root)).git;
      this.loaded = true;
    }
    const now = this.options.now?.() ?? new Date();
    const budget = newGitCallBudget({
      ...(this.options.maxGitCalls !== undefined ? { maxCalls: this.options.maxGitCalls } : {}),
      ...(this.options.softGitCalls !== undefined ? { softCalls: this.options.softGitCalls } : {}),
      ...(this.options.gitTimeoutMs !== undefined ? { timeoutMs: this.options.gitTimeoutMs } : {}),
      ...(this.options.pollTimeoutMs !== undefined ? { pollTimeoutMs: this.options.pollTimeoutMs } : {}),
      ...(signal ? { signal } : {})
    });
    const observedState = this.state;
    await this.refreshClones();
    const cloneDirs = this.knownCloneDirs();
    const { discovery, events, stats, fingerprint, uncommitted, plan } = await withGitCallBudget(budget, async () => {
      const discovery = await discoverGit(this.root, { ...this.options, cloneDirs });
      // Taken right after discovery, before any reflog is read: a change made
      // while this poll runs moves the signature, so the next check polls.
      const fingerprint = this.options.discoveryRoots?.length ? undefined : await gitFingerprint(await realOrResolved(this.root), discovery).catch(() => undefined);
      const plan = await this.queue.plan(discovery.worktrees, this.options.maxObservedPerPoll ?? DEFAULT_OBSERVED_PER_POLL);
      const observed = await observeGitActivity(this.root, observedState, discovery, {
        now,
        only: plan.keys,
        ...(this.catchUp ? { catchUp: this.catchUp } : {}),
        ...(this.firstPollAt ? { liveSince: this.firstPollAt } : {}),
        ...(this.options.backfillDays !== undefined ? { backfillDays: this.options.backfillDays } : {}),
        ...(this.options.backfillSince ? { backfillSince: this.options.backfillSince } : {})
      });
      const probed = probe ? await this.probeUncommitted(discovery, observedState, observed.stats.incomplete, probe, now) : { events: [], results: [] };
      return { discovery, fingerprint, plan, ...observed, events: [...observed.events, ...probed.events], uncommitted: probed.results };
    });
    if (signal?.aborted) throw abortError();
    // Right before the append: another process may have recorded the same
    // activity meanwhile (same identities) — drop what the fold already has.
    let base = observedState;
    if (ledger && events.length > 0) base = await ledger.sync();
    const { state: projected, kept } = applyNew(base, events);
    let written = false;
    if (kept.length > 0 && !this.options.dryRun) {
      if (signal?.aborted) throw abortError();
      await appendProjectEvents(this.root, kept);
      written = true;
    }
    if (ledger && written) {
      try {
        this.state = await ledger.sync();
      } catch {
        ledger.invalidate();
        this.state = projected;
      }
    } else {
      this.state = projected;
    }
    this.firstPollAt ??= now.toISOString();
    this.queue.settle(discovery.worktrees, plan.keys, plan.signatures, stats, now.toISOString());
    this.catchUp ??= new Set(discovery.worktrees.map((worktree) => worktree.key));
    for (const key of [...this.catchUp]) if (this.queue.everRead(key)) this.catchUp.delete(key);
    const registered = new Set(discovery.worktrees.map((worktree) => worktree.key));
    for (const key of [...this.probeTurn.keys()]) {
      if (registered.has(key)) continue;
      this.probeTurn.delete(key);
      this.probedAt.delete(key);
    }
    const coverage = this.queue.coverage(discovery, this.state, this.cloneScanTruncated, this.probedAt);
    const complete = budgetFailures(budget) === 0 && stats.incomplete.length === 0 && coverageComplete(coverage);
    this.lastDiscovery = { repos: discovery.repos, worktrees: discovery.worktrees };
    // Something still to read or list: the next check must poll. What a poll
    // cannot improve (an unreadable directory, a bound) does not force one.
    const settled = budgetFailures(budget) === 0 && stats.incomplete.length === 0 && coverage.waiting === 0 && coverage.unlistedRepos === 0;
    this.lastFingerprint = settled ? fingerprint : undefined;
    this.lastCloneKey = this.cloneKey(cloneDirs);
    return {
      events,
      applied: kept.length,
      written,
      alreadyRecorded: events.length - kept.length,
      complete,
      coverage,
      incomplete: stats.incomplete,
      gitCalls: budget.calls,
      uncommitted,
      discovery: {
        repos: discovery.repos.length,
        clones: discovery.repos.filter((repo) => repo.kind === "CLONE").map(({ path, evidence }) => ({ path, ...(evidence ? { evidence } : {}) })),
        foreign: discovery.foreign,
        worktrees: discovery.worktrees.map(({ key, kind, path, status, branch, detached, locked }) => ({ key, kind, path, status, ...(branch ? { branch } : {}), detached, locked })),
        clonesScanned: discovery.clonesScanned,
        truncated: discovery.truncated,
        dirsScanned: discovery.dirsScanned,
        errors: discovery.errors
      },
      stats
    };
  }
}
