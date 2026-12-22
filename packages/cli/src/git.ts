import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ChangeFile, ChangeFileStatus } from "@dev-guard/core";

const execFileAsync = promisify(execFile);

// Kept intentionally independent from runtime-state.ts's isIgnoredWatchPath
// (importing it here would create a circular dependency, since runtime-state.ts
// imports this module). These paths are excluded from the content fingerprint
// below unconditionally — not only via the project's own .gitignore — because
// .devguard/ specifically is written to by DevGuard itself (e.g. every
// recorded evidence updates runtime.json); if it were included, recording
// evidence would immediately change the fingerprint it was just stamped
// with. Keep this list conceptually in sync with isIgnoredWatchPath.
const CONTENT_HASH_EXCLUDE_PATHSPECS = [".devguard", "node_modules", ".next", "dist", "build", "coverage", ".turbo", "*.tsbuildinfo"];

export interface GitChanges {
  changedFiles: string[];
  changeFiles: ChangeFile[];
  diffText: string;
  workingTreeDiffText: string;
  stagedDiffText: string;
}

export async function getProjectFiles(cwd: string): Promise<string[]> {
  await assertGitRepo(cwd);
  const output = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);

  return [...new Set(output.split("\n").map((line) => line.trim()).filter(Boolean))]
    .filter(isProjectFile)
    .sort()
    .slice(0, 500);
}

export async function getGitIdentity(cwd: string): Promise<{ gitHead: string; gitBranch: string }> {
  await assertGitRepo(cwd);
  const [gitHead, gitBranch] = await Promise.all([
    git(cwd, ["rev-parse", "--short", "HEAD"]).catch(() => ""),
    git(cwd, ["branch", "--show-current"]).catch(() => "")
  ]);

  return {
    gitHead: gitHead.trim(),
    gitBranch: gitBranch.trim()
  };
}

export async function getGitRemoteOrigin(cwd: string): Promise<string> {
  await assertGitRepo(cwd);
  return (await git(cwd, ["config", "--get", "remote.origin.url"]).catch(() => "")).trim();
}

/**
 * Reads a file's content as it existed at `ref` (default HEAD) — used for
 * semantic (structural) diffing of specific files like package.json,
 * instead of scanning raw diff hunk text. Returns undefined if the file
 * didn't exist at that ref (e.g. a newly-added file) or the ref/path
 * doesn't resolve, so callers can treat "no prior version" as an empty
 * baseline rather than failing.
 */
export async function getFileContentAtRef(cwd: string, path: string, ref = "HEAD"): Promise<string | undefined> {
  try {
    return await git(cwd, ["show", `${ref}:${path}`]);
  } catch {
    return undefined;
  }
}

export async function hasGitBaseline(cwd: string): Promise<boolean> {
  await assertGitRepo(cwd);
  return git(cwd, ["rev-parse", "--verify", "HEAD"]).then(() => true).catch(() => false);
}

/**
 * A content-addressed fingerprint of the effective current working tree
 * (HEAD, overlaid with staged, unstaged, and untracked changes — restricted
 * to non-ignored, non-DevGuard-noise paths), independent of which commit
 * HEAD happens to be. Two states with byte-identical resulting file content
 * produce the same hash even if one is a clean commit and the other is the
 * same content sitting uncommitted in the working tree — history and
 * content identity are deliberately different questions (see getGitIdentity
 * for the former).
 *
 * Implemented with git's own plumbing rather than reading file contents
 * ourselves: a disposable temporary index (via GIT_INDEX_FILE) is seeded
 * from HEAD's tree, then `git add -A` overlays the current working tree
 * (staged + unstaged + untracked, respecting .gitignore) onto it, noise
 * paths are unstaged from that temp index with `git rm --cached`, and
 * `git write-tree` returns the resulting tree object's SHA — a pure content
 * hash. This never touches the real index or working directory, so it is
 * safe to call concurrently with other git operations. It does write a
 * (small, garbage-collectable) tree/blob object into .git/objects, the same
 * way `git stash` or `git add` normally would.
 *
 * Noise exclusion deliberately runs as a separate `git rm --cached` pass
 * rather than negative pathspecs on `git add` (e.g. `:!.devguard`): git
 * treats a pathspec that names an already-gitignored path as an error
 * ("paths are ignored by one of your .gitignore files"), even when the
 * pathspec is negative — so passing `:!.devguard` to `add` fails outright
 * on the very common setup where `.devguard/` is itself gitignored.
 * `git rm --cached` has no such restriction.
 *
 * Returns undefined for non-git projects or if git plumbing fails for any
 * reason — callers must fall back to a weaker signal, never throw.
 */
export async function computeWorkingTreeContentHash(cwd: string): Promise<string | undefined> {
  let hasHead: boolean;
  try {
    hasHead = await hasGitBaseline(cwd);
  } catch {
    return undefined;
  }
  const cache = await contentHashCache(cwd, hasHead);
  const tempIndexPath = cache ? `${cache.indexPath}.${randomUUID()}.tmp` : join(tmpdir(), `devguard-idx-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
  let keep = false;
  try {
    // Seeding the temp index from a copy of the real index (instead of
    // `read-tree HEAD`) keeps git's stat cache: `add -A` then re-hashes only
    // files whose stat changed, not every tracked file — the difference
    // between ~50ms and ~500ms on a 10K-file repository. The resulting tree
    // is the same working-tree content (HEAD and index differ only in what
    // `add -A` overwrites anyway), except for a gitignored path tracked in
    // just one of them (force-added or `rm --cached`). Falls back to HEAD.
    //
    // Untracked files are in no real index, so they were re-hashed on every
    // call: seconds on a tree with thousands of them. The temp index of the
    // last call is kept (see contentHashCache) and seeds the next one while
    // the real index and HEAD are unchanged; it then differs from a fresh
    // seed only by untracked entries, which `add -A` refreshes.
    const fromCache = cache?.valid ? await seedIndexCopy(cache.indexPath, tempIndexPath) : false;
    if (!fromCache && !(await seedFromRealIndex(cwd, tempIndexPath)) && hasHead) {
      await execFileAsync("git", ["read-tree", "HEAD"], { cwd, env });
    }
    await execFileAsync("git", ["add", "-A", "--", "."], { cwd, env });
    await execFileAsync("git", ["rm", "--cached", "-r", "--ignore-unmatch", "-q", "--", ...CONTENT_HASH_EXCLUDE_PATHSPECS], { cwd, env });
    if (fromCache) await dropNewlyIgnoredEntries(cwd, env);
    const { stdout } = await execFileAsync("git", ["write-tree"], { cwd, env, maxBuffer: 1 << 20 });
    if (cache) keep = await saveContentHashCache(cache, tempIndexPath);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  } finally {
    if (!keep) await rm(tempIndexPath, { force: true }).catch(() => undefined);
  }
}

interface ContentHashCache {
  indexPath: string;
  metaPath: string;
  key: string;
  valid: boolean;
}

/**
 * The kept temp index of computeWorkingTreeContentHash, in this working
 * tree's own Git dir (a linked worktree has its own). Valid only for the
 * same real index content and HEAD it was built on: a stage, commit,
 * checkout or reset invalidates it.
 */
async function contentHashCache(cwd: string, hasHead: boolean): Promise<ContentHashCache | undefined> {
  try {
    const [indexPath, head] = await Promise.all([
      git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).then((value) => value.trim()),
      hasHead ? git(cwd, ["rev-parse", "HEAD"]).then((value) => value.trim()) : Promise.resolve("none")
    ]);
    if (!indexPath) return undefined;
    // Keyed by the real index's content, not its mtime: a `git status` that
    // merely rewrites an unchanged index must not throw the cache away.
    const realIndex = await readFile(indexPath).catch(() => undefined);
    const key = `v1|${head}|${realIndex ? createHash("sha1").update(realIndex).digest("hex") : "no-index"}`;
    const cachePath = `${indexPath}.devguard-content-hash`;
    const meta = await readFile(`${cachePath}.key`, "utf8").catch(() => "");
    const cached = meta === key ? await stat(cachePath).catch(() => undefined) : undefined;
    return { indexPath: cachePath, metaPath: `${cachePath}.key`, key, valid: Boolean(cached?.isFile()) };
  } catch {
    return undefined;
  }
}

async function saveContentHashCache(cache: ContentHashCache, tempIndexPath: string): Promise<boolean> {
  try {
    // Key first, then the index: a reader that sees the new key with the
    // old index only seeds from a stale-but-valid stat cache (add -A fixes it).
    await writeFile(`${cache.metaPath}.${process.pid}.tmp`, cache.key);
    await rename(`${cache.metaPath}.${process.pid}.tmp`, cache.metaPath);
    await rename(tempIndexPath, cache.indexPath);
    return true;
  } catch {
    return false;
  }
}

async function seedIndexCopy(from: string, to: string): Promise<boolean> {
  try {
    await copyFile(from, to);
    const info = await stat(from);
    await utimes(to, info.atime, info.mtime);
    return true;
  } catch {
    return false;
  }
}

/**
 * Entries a cached seed can carry that a fresh one would not: a file that
 * was untracked when cached and is gitignored now (`add -A` never drops an
 * indexed path for being ignored). Those not in the real index are removed.
 */
async function dropNewlyIgnoredEntries(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const list = async (withEnv?: NodeJS.ProcessEnv) =>
    (await execFileAsync("git", ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], { cwd, ...(withEnv ? { env: withEnv } : {}), maxBuffer: 1 << 28 })).stdout.split("\0").filter(Boolean);
  const ignoredInTemp = await list(env);
  if (ignoredInTemp.length === 0) return;
  const ignoredInReal = new Set(await list());
  const drop = ignoredInTemp.filter((path) => !ignoredInReal.has(path));
  for (let index = 0; index < drop.length; index += 500) {
    await execFileAsync("git", ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...drop.slice(index, index + 500).map((path) => `:(literal)${path}`)], { cwd, env });
  }
}

async function seedFromRealIndex(cwd: string, tempIndexPath: string): Promise<boolean> {
  try {
    const indexPath = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
    if (!indexPath) return false;
    // git replaces its index by rename, so a copy is never a torn write.
    await copyFile(indexPath, tempIndexPath);
    // Keep the index's own timestamp: git judges "racily clean" entries (a
    // file rewritten in the same second as the index, same size) against
    // it. A copy stamped "now" made git trust stale stat data and hash the
    // OLD content of such a file.
    const info = await stat(indexPath);
    await utimes(tempIndexPath, info.atime, info.mtime);
    return true;
  } catch {
    return false;
  }
}

/**
 * Content fingerprint per working-tree file (git blob id of the current
 * content), for the given repo-relative paths. Missing paths and
 * directories are omitted. One `git hash-object` call for all files; on any
 * git failure returns {} (callers treat a missing hash as "unknown").
 */
/** execFile with text on stdin; rejects on a non-zero exit like execFile. */
function execFileWithInput(file: string, args: string[], input: string, options: { cwd: string; maxBuffer: number }): Promise<{ stdout: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.maxBuffer) child.kill();
      else chunks.push(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 && size <= options.maxBuffer ? resolvePromise({ stdout: Buffer.concat(chunks).toString("utf8") }) : reject(new Error(`${file} ${args[0]} exited ${code}`))));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

/** Where a tree keeps its file-hash cache: inside its own Git dir, so every worktree has its own and nothing appears in the tree. */
const FILE_HASH_CACHE = "devguard-file-hashes.json";
const FILE_HASH_CACHE_VERSION = 1;
/** Entries modified this close to the cache's write time are not trusted (a same-tick edit keeps size and mtime: Git's "racy" rule). */
const RACY_WINDOW_MS = 2_000;

interface FileHashCache {
  version: number;
  writtenAt: number;
  entries: Record<string, [size: number, mtimeMs: number, ino: number, hash: string]>;
}

/**
 * `git hash-object --no-filters` of the given working files (blob ids), for
 * the task baseline. A file whose size, mtime and inode match the cached
 * entry, and that was not modified within RACY_WINDOW_MS of the cache's
 * write, keeps its cached id; every other file is hashed again. Thousands of
 * dirty files therefore cost a stat each, not a full read each, after the
 * first call.
 */
export async function hashWorkingFiles(cwd: string, files: string[]): Promise<Record<string, string>> {
  const stats = new Map<string, { size: number; mtimeMs: number; ino: number }>();
  await Promise.all(files.map(async (file) => {
    try {
      const info = await stat(join(cwd, file));
      if (info.isFile()) stats.set(file, { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino });
    } catch {
      // deleted or unreadable: no hash
    }
  }));
  // A path with a newline cannot be passed one-per-line: it gets no hash (as for unreadable files).
  const regular = [...stats.keys()].filter((file) => !file.includes("\n")).sort();
  if (regular.length === 0) return {};
  const cachePath = (await execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-path", FILE_HASH_CACHE], { cwd }).then((result) => result.stdout.trim()).catch(() => ""));
  const cache = cachePath ? await readFileHashCache(cachePath) : undefined;
  const result: Record<string, string> = {};
  const toHash: string[] = [];
  for (const file of regular) {
    const info = stats.get(file)!;
    const cached = cache?.entries[file];
    if (cached && cached[0] === info.size && cached[1] === info.mtimeMs && cached[2] === info.ino && info.mtimeMs < cache!.writtenAt - RACY_WINDOW_MS) result[file] = cached[3];
    else toHash.push(file);
  }
  if (toHash.length) {
    try {
      // Paths on stdin: thousands of dirty files exceed the argument limit (E2BIG),
      // which used to leave the baseline silently without hashes.
      const { stdout } = await execFileWithInput("git", ["hash-object", "--no-filters", "--stdin-paths"], toHash.join("\n") + "\n", { cwd, maxBuffer: Math.max(4 * 1024 * 1024, toHash.length * 48) });
      const hashes = stdout.trim().split(/\r?\n/);
      if (hashes.length !== toHash.length) return {};
      toHash.forEach((file, index) => {
        result[file] = hashes[index];
      });
    } catch {
      return {};
    }
  }
  if (cachePath && (toHash.length || !cache)) {
    // Keep what is known (previous entries for files not asked about this time, at most 50K).
    const entries: FileHashCache["entries"] = {};
    const previous = Object.entries(cache?.entries ?? {}).filter(([file]) => !stats.has(file)).slice(-Math.max(0, 50_000 - regular.length));
    for (const [file, entry] of previous) entries[file] = entry;
    for (const file of regular) {
      const info = stats.get(file)!;
      entries[file] = [info.size, info.mtimeMs, info.ino, result[file]];
    }
    const temp = `${cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(temp, JSON.stringify({ version: FILE_HASH_CACHE_VERSION, writtenAt: Date.now(), entries } satisfies FileHashCache))
      .then(() => rename(temp, cachePath))
      .catch(() => rm(temp, { force: true }).catch(() => undefined));
  }
  return result;
}

async function readFileHashCache(path: string): Promise<FileHashCache | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as FileHashCache;
    return value?.version === FILE_HASH_CACHE_VERSION && typeof value.writtenAt === "number" && value.entries && typeof value.entries === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function getGitChanges(cwd: string): Promise<GitChanges> {
  await assertGitRepo(cwd);

  const [
    workingTreeNameOnly,
    workingTreeNameStatus,
    stagedNameOnly,
    stagedNameStatus,
    untrackedOutput,
    workingTreeDiffText,
    stagedDiffText
  ] = await Promise.all([
    git(cwd, ["diff", "--name-only"]),
    git(cwd, ["diff", "--name-status", "-M"]),
    git(cwd, ["diff", "--cached", "--name-only"]),
    git(cwd, ["diff", "--cached", "--name-status", "-M"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard"]),
    git(cwd, ["diff"]),
    git(cwd, ["diff", "--cached"])
  ]);

  const changeFiles = [
    ...mergeNameOnlyFallback(parseNameStatus(workingTreeNameStatus, "workingTree"), workingTreeNameOnly, "workingTree"),
    ...mergeNameOnlyFallback(parseNameStatus(stagedNameStatus, "staged"), stagedNameOnly, "staged"),
    ...parseUntracked(untrackedOutput)
  ];
  const changedFiles = [...new Set(changeFiles.map((file) => file.path))].sort();
  const untrackedSummary = parseUntracked(untrackedOutput)
    .map((file) => `Untracked file: ${file.path} - 새 파일 생성됨`)
    .join("\n");
  const diffText = [workingTreeDiffText, stagedDiffText, untrackedSummary].filter((text) => text.trim().length > 0).join("\n\n");

  return {
    changedFiles,
    changeFiles,
    diffText,
    workingTreeDiffText,
    stagedDiffText
  };
}

export async function getStagedGitChanges(cwd: string): Promise<GitChanges> {
  await assertGitRepo(cwd);
  const [stagedNameOnly, stagedNameStatus, stagedDiffText] = await Promise.all([
    git(cwd, ["diff", "--cached", "--name-only"]),
    git(cwd, ["diff", "--cached", "--name-status", "-M"]),
    git(cwd, ["diff", "--cached"])
  ]);
  const changeFiles = mergeNameOnlyFallback(parseNameStatus(stagedNameStatus, "staged"), stagedNameOnly, "staged");
  const changedFiles = [...new Set(changeFiles.map((file) => file.path))].sort();

  return {
    changedFiles,
    changeFiles,
    diffText: stagedDiffText,
    workingTreeDiffText: "",
    stagedDiffText
  };
}

export async function getCommitGitChanges(cwd: string, ref: string): Promise<GitChanges> {
  await assertGitRepo(cwd);
  const range = `${ref}..HEAD`;
  const [nameOnly, nameStatus, diffText] = await Promise.all([
    git(cwd, ["diff", "--name-only", range]),
    git(cwd, ["diff", "--name-status", "-M", range]),
    git(cwd, ["diff", range])
  ]);
  const changeFiles = mergeNameOnlyFallback(parseNameStatus(nameStatus, "workingTree"), nameOnly, "workingTree");
  const changedFiles = [...new Set(changeFiles.map((file) => file.path))].sort();

  return {
    changedFiles,
    changeFiles,
    diffText,
    workingTreeDiffText: diffText,
    stagedDiffText: ""
  };
}

export async function getDiffForChangeFiles(
  cwd: string,
  changeFiles: ChangeFile[],
  options: { stagedOnly?: boolean; commitRef?: string } = {}
): Promise<string> {
  await assertGitRepo(cwd);
  const paths = [...new Set(changeFiles.flatMap((file) => [file.path, file.oldPath].filter((path): path is string => Boolean(path))))].sort();
  if (paths.length === 0) {
    return "";
  }

  if (options.commitRef) {
    return git(cwd, ["diff", `${options.commitRef}..HEAD`, "--", ...paths]);
  }

  if (options.stagedOnly) {
    return git(cwd, ["diff", "--cached", "--", ...paths]);
  }

  const workingTreePaths = changeFiles.filter((file) => file.source === "workingTree").map((file) => file.path);
  const stagedPaths = changeFiles.filter((file) => file.source === "staged").map((file) => file.path);
  const untrackedSummary = changeFiles
    .filter((file) => file.source === "untracked")
    .map((file) => `Untracked file: ${file.path} - 새 파일 생성됨`)
    .join("\n");
  const [workingTreeDiff, stagedDiff] = await Promise.all([
    workingTreePaths.length > 0 ? git(cwd, ["diff", "--", ...workingTreePaths]) : Promise.resolve(""),
    stagedPaths.length > 0 ? git(cwd, ["diff", "--cached", "--", ...stagedPaths]) : Promise.resolve("")
  ]);

  return [workingTreeDiff, stagedDiff, untrackedSummary].filter((text) => text.trim().length > 0).join("\n\n");
}

function isProjectFile(path: string): boolean {
  if (
    path.startsWith("node_modules/") ||
    path.startsWith(".next/") ||
    path.startsWith("dist/") ||
    path.startsWith("build/") ||
    path.startsWith("coverage/")
  ) {
    return false;
  }

  if (/^(package-lock|pnpm-lock|yarn)\.json$/.test(path) || path === "pnpm-lock.yaml" || path === "yarn.lock") {
    return false;
  }

  if (/\.(png|jpe?g|gif|webp|avif|ico|svg|ttf|otf|woff2?|mp4|mov|mp3|wav|pdf)$/i.test(path)) {
    return false;
  }

  const allowedRoots = /^(app|apps|components|lib|hooks|utils|supabase|styles|constants|public|src|packages)\//;
  const allowedRootFile = /^(next\.config|vite\.config|tsconfig|tailwind\.config|postcss\.config|eslint\.config|biome\.json|package\.json|README\.md)/;
  const allowedExtension = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|css|scss|sass|sql|toml|ya?ml)$/i;

  return (allowedRoots.test(path) || allowedRootFile.test(path)) && allowedExtension.test(path);
}

function mergeNameOnlyFallback(parsed: ChangeFile[], nameOnlyOutput: string, source: "workingTree" | "staged"): ChangeFile[] {
  const knownPaths = new Set(parsed.map((file) => file.path));
  const fallbackFiles = nameOnlyOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((path) => !knownPaths.has(path))
    .map((path) => ({
      path,
      status: "modified" as const,
      source
    }));

  return [...parsed, ...fallbackFiles];
}

async function assertGitRepo(cwd: string): Promise<void> {
  try {
    await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    throw new Error("현재 디렉터리는 git 저장소가 아닙니다. git 저장소 안에서 dev-guard를 실행해 주세요.");
  }
}

function parseNameStatus(output: string, source: "workingTree" | "staged"): ChangeFile[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s+/);
      const rawStatus = parts[0] ?? "M";
      const status = parseStatus(rawStatus);

      if (status === "renamed") {
        return {
          path: parts[2] ?? parts[1] ?? "",
          oldPath: parts[1],
          status,
          source
        };
      }

      return {
        path: parts[1] ?? "",
        status,
        source
      };
    })
    .filter((file) => file.path.length > 0);
}

function parseUntracked(output: string): ChangeFile[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((path) => ({
      path,
      status: "untracked" as const,
      source: "untracked" as const
    }));
}

function parseStatus(rawStatus: string): ChangeFileStatus {
  const status = rawStatus[0];
  if (status === "A") {
    return "added";
  }
  if (status === "D") {
    return "deleted";
  }
  if (status === "R") {
    return "renamed";
  }
  if (status === "C") {
    return "added";
  }

  return "modified";
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.quotePath=false", ...args], { cwd, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    if (isGitFailure(error)) {
      throw new Error(`git ${args.join(" ")} failed: ${error.stderr || error.message}`);
    }

    throw error;
  }
}

function isGitFailure(error: unknown): error is Error & { stderr?: string } {
  return error instanceof Error;
}
