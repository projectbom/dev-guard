/**
 * Watch scope (Low-Overhead Watch, phase 2): which directories the file
 * watcher must not enter, besides DevGuard's own artifacts, the generated
 * segments of isIgnoredWatchPath and separate Git trees (worktree-boundary.ts).
 *
 * macOS refuses directory watches past roughly four thousand per process
 * (EMFILE). A project that keeps tool caches inside its tree (a large project:
 * an npm `_cacache` of ~1,000 directories, an empty pnpm store skeleton of
 * 514) runs into that limit, and then real source directories go unwatched.
 *
 * Two sources, and only these:
 *
 * 1. Verified caches — a directory is excluded only on positive evidence
 *    that the tool which owns it wrote it, never by name alone:
 *      - `CACHEDIR.TAG` with the Cache Directory Tagging signature
 *        (bford.info/cachedir; cargo, Go, pip, … write it);
 *      - npm's content-addressable cache: a `_cacache` directory holding
 *        `index-v5` or `content-v2`;
 *      - pnpm's content-addressable store: `v<N>` holding both `files` and
 *        `index`, below a directory whose name says pnpm;
 *      - a Playwright browser install: `<browser>-<revision>` holding the
 *        `INSTALLATION_COMPLETE` marker, next to Playwright's `.links`.
 *    A directory name such as `core-source`, `cache` or `tmp` proves
 *    nothing and is never enough. Each check is one or two lstat calls on
 *    the directory chokidar is about to enter, cached like the worktree
 *    boundary (a positive answer is tied to the directory's inode).
 *
 * 2. `watch.exclude` in .devguard/config.json — project-relative paths the
 *    user listed. Matched by whole path segments (".local/npm-cache" never
 *    catches ".local/npm-cache-notes"), lexically, case-sensitively. An
 *    absolute path, a path leaving the project, the project root itself,
 *    DevGuard's own `.devguard`, or a glob is rejected with a warning.
 *
 * What an exclusion means: the file watcher never sees edits there, so the
 * watch neither marks them pending nor auto-finalizes on them. `dev-guard
 * done` still lists them when they are part of the project's own `git
 * status` (tracked, or untracked and not gitignored). The Git Observer only
 * records commits and branch switches of Git worktrees — never uncommitted
 * edits — so an excluded copy without its own `.git` is not observed at all.
 */
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import { DEVGUARD_DIR } from "./paths.js";

export type WatchScopeClass = "SOURCE" | "GIT_WORKTREE" | "GENERATED_CACHE" | "BUILD_OUTPUT" | "DEPENDENCY_CACHE" | "TEMPORARY" | "UNKNOWN";

export interface CacheEvidence {
  kind: "DEPENDENCY_CACHE" | "GENERATED_CACHE";
  /** What proved it (shown to the user). */
  evidence: string;
}

const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const PLAYWRIGHT_BROWSER_DIR = /^[a-z][a-z0-9_]*-\d+$/;
const PNPM_STORE_VERSION_DIR = /^v\d+$/;

const isDir = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

function hasCacheDirTag(dirAbs: string): boolean {
  const tag = join(dirAbs, "CACHEDIR.TAG");
  if (!isFile(tag)) return false;
  try {
    const fd = openSync(tag, "r");
    try {
      const buffer = Buffer.alloc(CACHEDIR_SIGNATURE.length);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.subarray(0, read).toString("utf8") === CACHEDIR_SIGNATURE;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Is `dirAbs` a cache directory its owning tool demonstrably wrote? Null
 * when there is no positive evidence (the directory stays watched).
 */
export function detectCacheDirSync(dirAbs: string): CacheEvidence | null {
  const name = basename(dirAbs);
  if (name === "_cacache" && (isDir(join(dirAbs, "index-v5")) || isDir(join(dirAbs, "content-v2")))) {
    return { kind: "DEPENDENCY_CACHE", evidence: "npm cache (_cacache with index-v5/content-v2)" };
  }
  if (PNPM_STORE_VERSION_DIR.test(name) && isDir(join(dirAbs, "files")) && isDir(join(dirAbs, "index"))) {
    const parent = dirname(dirAbs);
    if (/pnpm/i.test(basename(parent)) || (basename(parent) === "store" && /pnpm/i.test(basename(dirname(parent))))) {
      return { kind: "DEPENDENCY_CACHE", evidence: "pnpm content-addressable store (files/ + index/)" };
    }
  }
  if (PLAYWRIGHT_BROWSER_DIR.test(name) && isFile(join(dirAbs, "INSTALLATION_COMPLETE")) && isDir(join(dirname(dirAbs), ".links"))) {
    return { kind: "DEPENDENCY_CACHE", evidence: "Playwright browser install (INSTALLATION_COMPLETE, .links)" };
  }
  if (hasCacheDirTag(dirAbs)) return { kind: "GENERATED_CACHE", evidence: "CACHEDIR.TAG" };
  return null;
}

const POSITIVE_TTL_MS = 30_000;
const NEGATIVE_TTL_MS = 2_000;
const MAX_ENTRIES = 4_000;

type Entry = { evidence: CacheEvidence | null; until: number; ino?: number };

/**
 * Cached `detectCacheDirSync` for chokidar's synchronous `ignored`
 * callback. Same contract as WorktreeBoundaryFilter.separateTreeSync:
 * without stats only a cached answer is given; with stats (the call that
 * decides) a positive answer is tied to that directory's inode, so a cache
 * removed and recreated as a plain directory is classified afresh.
 */
export class CacheDirFilter {
  private readonly cache = new Map<string, Entry>();

  constructor(
    readonly root: string,
    private readonly now: () => number = Date.now
  ) {}

  cacheDirSync(relDir: string, ino?: number, recheckNegative = false): CacheEvidence | null {
    const dir = normalizeRelPath(relDir);
    if (!dir || dir.startsWith("..")) return null;
    const at = this.now();
    const cached = this.cache.get(dir);
    if (cached && cached.until > at && (ino === undefined || cached.ino === undefined || cached.ino === ino) && !(recheckNegative && !cached.evidence && ino !== undefined)) return cached.evidence;
    if (ino === undefined) return null;
    const evidence = detectCacheDirSync(join(this.root, dir));
    if (this.cache.size >= MAX_ENTRIES) this.cache.clear();
    this.cache.set(dir, { evidence, until: at + (evidence ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS), ino });
    return evidence;
  }

  /**
   * The verified cache directory `relPath` lies in (its outermost one), or
   * undefined. For events from a directory that became a cache while the
   * watcher was already inside it.
   */
  cacheAncestorSync(relPath: string): { dir: string; evidence: CacheEvidence } | undefined {
    const segments = normalizeRelPath(relPath).split("/").filter(Boolean);
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const dir = segments.slice(0, depth).join("/");
      if (dir.startsWith("..")) return undefined;
      // Always with the directory's current inode (a cache removed and
      // recreated as a plain directory is never answered from the cache),
      // and a cached "no evidence" is checked again: the directory may have
      // just become a cache — that is why this event is asked about.
      let ino: number;
      try {
        const info = lstatSync(join(this.root, dir));
        if (!info.isDirectory()) return undefined;
        ino = info.ino;
      } catch {
        return undefined;
      }
      const evidence = this.cacheDirSync(dir, ino, true);
      if (evidence) return { dir, evidence };
    }
    return undefined;
  }

  forget(relDir: string): void {
    this.cache.delete(normalizeRelPath(relDir));
  }
}

// --- watch.exclude ---------------------------------------------------------------------

export interface WatchExcludeRejection {
  entry: string;
  reason: string;
}

export interface WatchExcludeSet {
  /** Normalized project-relative paths, POSIX separators, no trailing slash. */
  paths: string[];
  rejected: WatchExcludeRejection[];
}

const GLOB_CHARS = /[*?[\]{}!]/;

/** Normalize the configured `watch.exclude` list; anything unsafe or unsupported is rejected, never guessed. */
export function compileWatchExclude(entries: unknown): WatchExcludeSet {
  const paths: string[] = [];
  const rejected: WatchExcludeRejection[] = [];
  if (entries === undefined || entries === null) return { paths, rejected };
  if (!Array.isArray(entries)) return { paths, rejected: [{ entry: String(entries), reason: "watch.exclude must be a list of project-relative paths" }] };
  for (const raw of entries) {
    if (typeof raw !== "string") {
      rejected.push({ entry: String(raw), reason: "not a string" });
      continue;
    }
    const entry = raw.trim();
    const reason = rejectionReason(entry);
    if (reason) {
      rejected.push({ entry: raw, reason });
      continue;
    }
    const normalized = normalizeRelPath(posix.normalize(entry.replace(/\\/g, "/")));
    if (!paths.includes(normalized)) paths.push(normalized);
  }
  return { paths, rejected };
}

function rejectionReason(entry: string): string | undefined {
  if (!entry) return "empty";
  if (isAbsolute(entry) || /^[A-Za-z]:[\\/]/.test(entry) || entry.startsWith("~")) return "absolute paths are not allowed — use a path relative to the project root";
  if (GLOB_CHARS.test(entry)) return "globs are not supported — list the directory itself";
  const normalized = normalizeRelPath(posix.normalize(entry.replace(/\\/g, "/")));
  if (!normalized || normalized === ".") return "excluding the whole project would turn the file watcher off";
  if (normalized === ".." || normalized.startsWith("../")) return "outside the project";
  if (normalized === DEVGUARD_DIR || normalized.startsWith(`${DEVGUARD_DIR}/`)) return "DevGuard's own state cannot be excluded";
  if (normalized === ".git" || normalized.startsWith(".git/")) return ".git is never watched anyway";
  return undefined;
}

/** The configured exclusion `relPath` falls under (whole path segments), or undefined. */
export function matchWatchExclude(set: WatchExcludeSet, relPath: string): string | undefined {
  if (set.paths.length === 0) return undefined;
  const path = normalizeRelPath(relPath);
  if (!path || path.startsWith("..")) return undefined;
  return set.paths.find((dir) => path === dir || path.startsWith(`${dir}/`));
}

export function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}
