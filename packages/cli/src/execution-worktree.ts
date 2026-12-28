/**
 * Canonical project vs. execution worktree.
 *
 * A DevGuard project has ONE ledger (`<project>/.devguard`), but an agent may
 * work in a linked Git worktree of that project (for example
 * `.local/<task>/source`). The ledger is the project's; the code an agent
 * edits and validates is the worktree's. Both are decided by Git itself:
 *
 * - same repository = same `--git-common-dir` (realpath), never path likeness;
 * - linked worktree = `--absolute-git-dir` is `<common-dir>/worktrees/<admin>`;
 * - the main worktree = the first `git worktree list --porcelain` record;
 * - an independent clone has its own common dir: a different project, never
 *   attached to this ledger.
 *
 * A worktree's identity is the Git Observer's key (`<repo>/<admin>`): the
 * admin name survives `git worktree move`, so a moved worktree stays the same
 * execution worktree. Nothing here writes: read-only `git rev-parse` /
 * `git worktree list` and a read of the admin `gitdir` file.
 */
import { execFile } from "node:child_process";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { computeWorkingTreeContentHash } from "./git.js";
import { worktreeKeyFor } from "./git-observer.js";
import { devguardPaths } from "./paths.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5000;

/** Where a task's code lives when it is not the project's own working tree. Stored on the task (runtime only keeps `absPath`). */
export interface ExecutionWorktree {
  kind: "LINKED";
  /** Git Observer worktree key `<repo>/<admin>` — stable across `git worktree move`. */
  key: string;
  /** `<common-dir>/worktrees/<admin>` name. */
  admin: string;
  /** Project-relative POSIX path, or `<outside>/<name>` when outside the project directory. */
  path: string;
  /** Where it was when last resolved (runtime state only; re-located by `admin` before use). */
  absPath: string;
  head?: string;
  branch?: string;
  detached: boolean;
}

export interface ExecutionContext {
  /** The DevGuard project whose ledger records this work. */
  projectRoot: string;
  /** Undefined = the project's own working tree. */
  execution?: ExecutionWorktree;
}

export type ExecutionContextFailure =
  | { kind: "NOT_SET_UP"; workingTree: string }
  | { kind: "MISSING_DIR"; path: string };

export class ExecutionContextError extends Error {
  constructor(message: string, readonly failure: ExecutionContextFailure) {
    super(message);
    this.name = "ExecutionContextError";
  }
}

/**
 * The project + execution worktree for a directory an agent works in:
 * 1. the nearest directory at/above `start`, inside the same working tree,
 *    with `.devguard/runtime.json` (a worktree set up as its own project is
 *    its own project);
 * 2. else, a linked worktree whose MAIN worktree (same common dir) has
 *    DevGuard state → that project, executing in this worktree;
 * 3. else not a DevGuard project (nothing is created).
 */
export async function resolveExecutionContext(start: string): Promise<ExecutionContext> {
  const base = await realpath(resolve(start)).catch(() => undefined);
  if (!base) throw new ExecutionContextError(`Directory does not exist: ${start}`, { kind: "MISSING_DIR", path: start });
  const located = await locate(base);
  const ceiling = located?.top ?? base;
  for (let dir = base; ; dir = dirname(dir)) {
    if (await exists(join(dir, devguardPaths.runtime))) return { projectRoot: dir };
    if (dir === ceiling || dirname(dir) === dir || !isInside(ceiling, dir)) break;
  }
  if (located && located.gitDir !== located.commonDir) {
    const admin = adminOf(located);
    const main = admin ? await mainWorktreeOf(located.top) : undefined;
    // Same repository, by Git: the main worktree reports the very same common dir.
    const mainCommon = main ? (await locate(main))?.commonDir : undefined;
    if (admin && main && mainCommon === located.commonDir && main !== located.top && (await exists(join(main, devguardPaths.runtime)))) {
      return { projectRoot: main, execution: await describeLinked(main, located, admin) };
    }
  }
  throw new ExecutionContextError(`DevGuard is not set up for ${ceiling} (no ${devguardPaths.runtime}). Nothing was recorded.`, { kind: "NOT_SET_UP", workingTree: ceiling });
}

/** A stored execution worktree, found again by its admin name. */
export type LocatedWorktree =
  | { ok: true; absPath: string; head?: string; branch?: string; detached: boolean }
  | { ok: false; reason: "MISSING" | "INACCESSIBLE" | "NOT_SAME_WORKTREE"; detail: string };

/**
 * Where the project's linked worktree `admin` is now — by Git's own record
 * (`<common-dir>/worktrees/<admin>/gitdir`, which `git worktree move`
 * updates), verified by asking Git in that directory for its git dir.
 * Removed / pruned / unreadable → not ok (callers report UNKNOWN, never main's state).
 */
export async function locateExecutionWorktree(projectRootInput: string, ref: Pick<ExecutionWorktree, "admin" | "key">): Promise<LocatedWorktree> {
  // Keys are computed from real paths (resolveExecutionContext): compare the same way.
  const projectRoot = await realOr(projectRootInput);
  const project = await locate(projectRoot);
  if (!project) return { ok: false, reason: "INACCESSIBLE", detail: "the project is not a readable Git repository" };
  if (worktreeKeyFor(projectRoot, project.commonDir, ref.admin) !== ref.key) return { ok: false, reason: "NOT_SAME_WORKTREE", detail: "the worktree key does not belong to this project's repository" };
  const adminDir = join(project.commonDir, "worktrees", ref.admin);
  const pointer = (await readFile(join(adminDir, "gitdir"), "utf8").catch(() => "")).trim();
  if (!pointer) return { ok: false, reason: "MISSING", detail: `Git has no worktree "${ref.admin}" any more (removed or pruned)` };
  const dotGit = isAbsolute(pointer) ? pointer : resolve(adminDir, pointer);
  const absPath = await realpath(dirname(dotGit)).catch(() => undefined);
  if (!absPath) return { ok: false, reason: "MISSING", detail: `worktree "${ref.admin}" directory is gone` };
  const there = await locate(absPath);
  if (!there) return { ok: false, reason: "INACCESSIBLE", detail: `worktree "${ref.admin}" is not readable by Git` };
  if (there.commonDir !== project.commonDir || there.gitDir !== (await realOr(adminDir))) return { ok: false, reason: "NOT_SAME_WORKTREE", detail: `${absPath} is no longer worktree "${ref.admin}"` };
  return { ok: true, absPath: there.top, ...(await headOf(there.top)) };
}

/**
 * The working-tree content hash of a linked worktree by key, or undefined
 * when it cannot be located (deleted, moved out of Git's knowledge).
 */
export async function worktreeCodeStateHash(projectRoot: string, key: string): Promise<string | undefined> {
  const admin = key.slice(key.indexOf("/") + 1);
  if (!admin || admin === "main") return undefined;
  const located = await locateExecutionWorktree(projectRoot, { admin, key });
  return located.ok ? computeWorkingTreeContentHash(located.absPath) : undefined;
}

/** Same execution worktree? Undefined on both sides = the project's own working tree. */
export function sameExecution(a: Pick<ExecutionWorktree, "key"> | undefined, b: Pick<ExecutionWorktree, "key"> | undefined): boolean {
  return (a?.key ?? "") === (b?.key ?? "");
}

/** A short label for messages: the worktree path, or "the project's main working tree". */
export function executionLabel(execution: Pick<ExecutionWorktree, "path"> | undefined): string {
  return execution ? `linked worktree ${execution.path}` : "the project's main working tree";
}

/**
 * A stored execution worktree (by key) as a full ExecutionWorktree at its
 * current place, or undefined when Git no longer knows it.
 */
export async function executionByKey(projectRootInput: string, key: string): Promise<ExecutionWorktree | undefined> {
  const admin = key.slice(key.indexOf("/") + 1);
  if (!key.includes("/") || !admin || admin === "main") return undefined;
  const projectRoot = await realOr(projectRootInput);
  const located = await locateExecutionWorktree(projectRoot, { admin, key });
  if (!located.ok) return undefined;
  return {
    kind: "LINKED",
    key,
    admin,
    path: displayPath(projectRoot, located.absPath),
    absPath: located.absPath,
    ...(located.head ? { head: located.head } : {}),
    ...(located.branch ? { branch: located.branch } : {}),
    detached: located.detached
  };
}

/** A linked worktree of the project's repository, as Git records it (no HEAD lookup). */
export interface LinkedWorktreeRef {
  key: string;
  admin: string;
  /** Project-relative POSIX path, or `<outside>/<name>`. */
  path: string;
  absPath: string;
}

/**
 * Every linked worktree of the project's repository whose directory still
 * exists — from Git's own records (`<common-dir>/worktrees/<admin>/gitdir`),
 * wherever the worktree lives (inside the project, `/tmp`, a sibling folder).
 * One `git rev-parse`; no `git worktree list`, nothing written.
 */
export async function listLinkedWorktrees(projectRootInput: string): Promise<LinkedWorktreeRef[]> {
  const projectRoot = await realOr(projectRootInput);
  const project = await locate(projectRoot);
  if (!project) return [];
  const base = join(project.commonDir, "worktrees");
  const admins = await readdir(base).catch(() => [] as string[]);
  const found = await Promise.all(
    admins.map(async (admin): Promise<LinkedWorktreeRef | undefined> => {
      const pointer = (await readFile(join(base, admin, "gitdir"), "utf8").catch(() => "")).trim();
      if (!pointer) return undefined;
      const dotGit = isAbsolute(pointer) ? pointer : resolve(base, admin, pointer);
      const absPath = await realpath(dirname(dotGit)).catch(() => undefined);
      if (!absPath || absPath === projectRoot) return undefined;
      return { key: worktreeKeyFor(projectRoot, project.commonDir, admin), admin, path: displayPath(projectRoot, absPath), absPath };
    })
  );
  return found.filter((entry): entry is LinkedWorktreeRef => Boolean(entry)).sort((a, b) => b.absPath.length - a.absPath.length);
}

/**
 * The linked worktree a directory lies in (the deepest one, for worktrees
 * nested in worktrees), or undefined for the main tree / anywhere else.
 * `/tmp/x` and `/private/tmp/x` are the same place on macOS: both spellings match.
 */
export function linkedWorktreeOf(worktrees: readonly LinkedWorktreeRef[], dir: string): LinkedWorktreeRef | undefined {
  const spellings = new Set([resolve(dir)]);
  for (const value of [...spellings]) {
    if (value.startsWith("/private/")) spellings.add(value.slice("/private".length));
    else if (value.startsWith("/tmp/") || value.startsWith("/var/")) spellings.add(`/private${value}`);
  }
  for (const worktree of worktrees) {
    for (const spelling of spellings) if (isInside(worktree.absPath, spelling)) return worktree;
  }
  return undefined;
}

/** Which tree a directory (or a file) lies in, decided by Git. `id` is equal for the same tree. */
export type TreePlace =
  | { kind: "PROJECT"; id: string; /** Undefined = the project's own (main) tree. */ execution?: ExecutionWorktree }
  | { kind: "INDEPENDENT"; id: string; key: string; path: string; absPath: string; head?: string; branch?: string; detached: boolean }
  | { kind: "NONE"; id: string; path: string; reason: string };

export async function describeTree(projectRootInput: string, target: string): Promise<TreePlace> {
  const projectRoot = await realOr(projectRootInput);
  // The nearest directory that exists: a file, or a file a check has since removed.
  let dir: string | undefined;
  let missing = false;
  for (let path = resolve(target), up = 0; ; path = dirname(path), up += 1) {
    const info = await stat(path).catch(() => undefined);
    if (info) {
      dir = await realOr(info.isDirectory() ? path : dirname(path));
      missing = up > 0;
      break;
    }
    if (dirname(path) === path) break;
  }
  const none = (reason: string): TreePlace => ({ kind: "NONE", id: `none:${resolve(target)}`, path: displayPath(projectRoot, resolve(target)), reason });
  if (!dir) return none("gone");
  const [there, project] = await Promise.all([locate(dir), locate(projectRoot)]);
  // A removed clone or worktree: what is left above it says nothing about it.
  if (missing && (!there || there.top === project?.top) && !(there && (await isTracked(there.top, resolve(target))))) return none("no longer there");
  if (!project) return !there && isInside(projectRoot, dir) ? { kind: "PROJECT", id: "main" } : there ? independent(projectRoot, there) : none("not in a Git repository");
  if (!there) return none("not in a Git repository");
  if (there.commonDir === project.commonDir) {
    if (there.top === project.top) return { kind: "PROJECT", id: "main" };
    const admin = adminOf(there);
    if (admin) return { kind: "PROJECT", id: `linked:${admin}`, execution: await describeLinked(projectRoot, there, admin) };
    return none("a working tree Git does not list");
  }
  // A submodule is part of the tree that holds it.
  const holder = await git(there.top, ["rev-parse", "--show-superproject-working-tree"]);
  return holder ? describeTree(projectRoot, holder) : independent(projectRoot, there);
}

async function independent(projectRoot: string, there: Located): Promise<TreePlace> {
  const admin = there.gitDir === there.commonDir ? "main" : adminOf(there) ?? "main";
  const key = worktreeKeyFor(projectRoot, there.commonDir, admin);
  return { kind: "INDEPENDENT", id: `clone:${key}`, key, path: displayPath(projectRoot, there.top), absPath: there.top, ...(await headOf(there.top)) };
}

async function isTracked(top: string, path: string): Promise<boolean> {
  return Boolean(await git(top, ["ls-files", "--", path]));
}

// --- helpers -------------------------------------------------------------------

interface Located {
  top: string;
  gitDir: string;
  commonDir: string;
}

async function locate(cwd: string): Promise<Located | undefined> {
  const out = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
  const [top, gitDir, commonDir] = out?.split("\n").map((line) => line.trim()) ?? [];
  if (!top || !gitDir || !commonDir) return undefined;
  return { top: await realOr(top), gitDir: await realOr(gitDir), commonDir: await realOr(commonDir) };
}

/** `<common-dir>/worktrees/<admin>` → admin; anything else (e.g. a separate git dir) is not a linked worktree. */
function adminOf(located: Located): string | undefined {
  return dirname(located.gitDir) === join(located.commonDir, "worktrees") ? basename(located.gitDir) : undefined;
}

async function mainWorktreeOf(cwd: string): Promise<string | undefined> {
  const listed = await git(cwd, ["worktree", "list", "--porcelain"]);
  const first = listed?.split("\n").find((line) => line.startsWith("worktree "));
  return first ? realOr(first.slice("worktree ".length)) : undefined;
}

async function describeLinked(projectRoot: string, located: Located, admin: string): Promise<ExecutionWorktree> {
  return {
    kind: "LINKED",
    key: worktreeKeyFor(projectRoot, located.commonDir, admin),
    admin,
    path: displayPath(projectRoot, located.top),
    absPath: located.top,
    ...(await headOf(located.top))
  };
}

async function headOf(cwd: string): Promise<{ head?: string; branch?: string; detached: boolean }> {
  const [head, ref] = await Promise.all([git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]), git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])]);
  const detached = ref === "HEAD";
  return { ...(head ? { head } : {}), ...(ref && !detached ? { branch: ref } : {}), detached };
}

function displayPath(root: string, abs: string): string {
  return isInside(root, abs) ? relative(root, abs).split(sep).join("/") || "." : `<outside>/${basename(abs)}`;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function realOr(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, timeout: GIT_TIMEOUT_MS });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}
