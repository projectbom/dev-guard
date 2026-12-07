/**
 * Git worktree boundaries for the watch's file watcher (P0-1 / U3).
 *
 * A directory below the project root that holds its own `.git` entry is a
 * separate working tree: a linked worktree (`.git` file → `…/worktrees/<n>`,
 * e.g. `.local/<task>/source`) or an independent nested clone (`.git`
 * directory, or a `.git` file pointing at a separate git dir). Git itself
 * stops at that boundary — the project's `git status` never lists what
 * happens inside — so an edit there is never a change of the main task, and
 * the watch must not record it as pending or auto-finalize on it. What
 * happens there is the Git Observer's business (GIT_ACTIVITY_OBSERVED).
 *
 * Submodules (`.git` file → `…/modules/<n>`) are part of the project's own
 * status and stay watched exactly as before.
 *
 * Only the path's own ancestor directories are checked (one lstat each, a
 * small read for a `.git` file), cached briefly: no repository walk, no git
 * subprocess.
 *
 * The watch also asks `separateTreeSync` from chokidar's synchronous
 * `ignored` callback, once per directory it is about to enter, so a separate
 * tree is never traversed or watched at all (Low-Overhead Watch). Both share
 * one bounded cache; a directory's inode is part of a positive entry, so a
 * tree removed and recreated as a plain directory is classified afresh.
 */
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

export type WorktreeBoundaryKind = "LINKED" | "CLONE";

export interface WorktreeBoundary {
  /** Project-relative directory of the separate working tree. */
  dir: string;
  kind: WorktreeBoundaryKind;
}

const POSITIVE_TTL_MS = 30_000;
/** Short: `git worktree add` creates the directory a moment before its `.git` file. */
const NEGATIVE_TTL_MS = 2_000;
const MAX_ENTRIES = 2_000;
const GITFILE_READ_BYTES = 1024;

type Entry = { kind: WorktreeBoundaryKind | null; until: number; ino?: number };

/** What a `.git` entry makes its directory, or null when it is not a separate working tree. */
export async function classifyGitEntry(dirAbs: string): Promise<WorktreeBoundaryKind | null> {
  const dotGit = join(dirAbs, ".git");
  let info;
  try {
    info = await lstat(dotGit);
  } catch {
    return null;
  }
  if (info.isDirectory()) return "CLONE";
  if (!info.isFile()) return null;
  let text = "";
  try {
    const handle = await open(dotGit, "r");
    try {
      const buffer = Buffer.alloc(GITFILE_READ_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, GITFILE_READ_BYTES, 0);
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    // Unreadable gitfile: Git cannot use it either — a separate tree, not the project's content.
    return "CLONE";
  }
  return kindFromGitfile(text);
}

/** Synchronous twin of classifyGitEntry, for chokidar's synchronous `ignored` callback. */
export function classifyGitEntrySync(dirAbs: string): WorktreeBoundaryKind | null {
  const dotGit = join(dirAbs, ".git");
  let info;
  try {
    info = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (info.isDirectory()) return "CLONE";
  if (!info.isFile()) return null;
  let text = "";
  try {
    const fd = openSync(dotGit, "r");
    try {
      const buffer = Buffer.alloc(GITFILE_READ_BYTES);
      const bytesRead = readSync(fd, buffer, 0, GITFILE_READ_BYTES, 0);
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "CLONE";
  }
  return kindFromGitfile(text);
}

function kindFromGitfile(text: string): WorktreeBoundaryKind | null {
  const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim().replace(/\\/g, "/");
  if (!gitdir) return null;
  if (/\/modules\//.test(gitdir)) return null; // submodule: part of the project's own status
  return /\/worktrees\/[^/]+\/?$/.test(gitdir) ? "LINKED" : "CLONE";
}

export class WorktreeBoundaryFilter {
  private readonly cache = new Map<string, Entry>();

  constructor(
    readonly root: string,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * The separate working tree `relPath` lies in (the outermost one), or
   * undefined when it belongs to the project's own tree. The project root
   * itself is never a boundary.
   */
  async boundaryFor(relPath: string): Promise<WorktreeBoundary | undefined> {
    const segments = relPath.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((segment) => segment && segment !== ".");
    // Ancestors only, plus the path itself (a directory event for the tree's own root).
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const dir = segments.slice(0, depth).join("/");
      if (dir.startsWith("..")) return undefined;
      const kind = await this.kindOf(dir);
      if (kind) return { dir, kind };
    }
    return undefined;
  }

  /**
   * Is the directory `relDir` itself the root of a separate working tree?
   * Synchronous (chokidar's `ignored` is), one lstat + at most one small read
   * per directory, cached. `ino` (from the stats chokidar already has) ties a
   * positive answer to that very directory; without stats only a cached
   * answer is given — the call with stats follows and decides.
   */
  separateTreeSync(relDir: string, ino?: number): WorktreeBoundaryKind | null {
    const dir = normalizeRel(relDir);
    if (!dir || dir.startsWith("..")) return null;
    const at = this.now();
    const cached = this.cache.get(dir);
    if (cached && cached.until > at && (ino === undefined || cached.ino === undefined || cached.ino === ino)) return cached.kind;
    if (ino === undefined) return null;
    const kind = classifyGitEntrySync(join(this.root, dir));
    this.remember(dir, kind, at, ino);
    return kind;
  }

  /** Drop a directory's cached answer (it is about to be re-checked). */
  forget(relDir: string): void {
    this.cache.delete(normalizeRel(relDir));
  }

  private async kindOf(dir: string): Promise<WorktreeBoundaryKind | null> {
    const at = this.now();
    const cached = this.cache.get(dir);
    if (cached && cached.until > at) return cached.kind;
    const kind = await classifyGitEntry(join(this.root, dir));
    this.remember(dir, kind, at);
    return kind;
  }

  private remember(dir: string, kind: WorktreeBoundaryKind | null, at: number, ino?: number): void {
    if (this.cache.size >= MAX_ENTRIES) this.cache.clear();
    this.cache.set(dir, { kind, until: at + (kind ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS), ...(ino !== undefined ? { ino } : {}) });
  }
}

function normalizeRel(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}
