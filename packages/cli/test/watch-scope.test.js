// Low-Overhead Watch phase 2 — watch scope: verified caches and watch.exclude
// are kept out of the file watcher from the first traversal on, real sources
// stay watched, and a watcher that could not register every path says
// DEGRADED instead of READY.
//
//   - cache evidence: npm _cacache, pnpm store, Playwright browsers,
//     CACHEDIR.TAG — never a directory name alone (core-source, cache, tmp)
//   - watch.exclude: relative, segment-bounded, unsafe entries rejected
//   - traversal: no ignored() call and no fs.watch handle inside an excluded
//     directory; .local/ notes, a copied source tree, submodules watched
//   - a running watch: main edit → change + auto-finalize; .local/notes.md
//     seen; cache and watch.exclude edits ignored; linked worktree edit never
//     finalizes, its commit is recorded by the Git observer; submodule edit
//     seen; a cache appearing / vanishing / recreated as a plain directory
//   - EMFILE (injected): READY is never claimed; status/record say DEGRADED
//
// Every CLI / watch child gets fixtureEnv(); the last test checks the
// developer checkout was not touched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { createWatchIgnored } from "../dist/watch.js";
import { WorktreeBoundaryFilter } from "../dist/worktree-boundary.js";
import { CacheDirFilter, compileWatchExclude, detectCacheDirSync, matchWatchExclude } from "../dist/watch-scope.js";
import { assessGitObserver, fileWatcherState, readWatchProcessRecord } from "../dist/watch-process.js";
import { readProjectEvents } from "../dist/project-state.js";
import { readRuntimeState } from "../dist/runtime-state.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DEV_REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PREFIX = "devguard-watchscope-";
const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

const cleanup = [];
const children = new Set();
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const sha256 = async (path) => createHash("sha256").update(await readFile(path).catch(() => "<missing>")).digest("hex");
const GUARDED = ["AGENTS.md", "CLAUDE.md", ".devguard/events/task-events.jsonl", ".devguard/runtime.json", ".devguard/config.json"];
const devBefore = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, { timeoutMs = 20_000, intervalMs = 100, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`waitFor: ${what} never became true`);
    await sleep(intervalMs);
  }
}
const gitIdentity = { GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };

async function touch(path, content = "") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

/** The cache shapes PartnerFlow has, in miniature (empty files only). */
async function addCaches(root) {
  const cacache = join(root, ".local", "tools", "npm-cache", "_cacache");
  for (const bucket of ["00", "01", "02"]) await mkdir(join(cacache, "index-v5", bucket, "aa"), { recursive: true });
  await mkdir(join(cacache, "content-v2", "sha512", "00"), { recursive: true });
  await touch(join(cacache, "index-v5", "00", "aa", "entry"));
  const store = join(root, ".pnpm-store", "v10");
  for (const bucket of ["00", "01"]) {
    await mkdir(join(store, "files", bucket), { recursive: true });
    await mkdir(join(store, "index", bucket), { recursive: true });
  }
  const browsers = join(root, ".local", "tools", "browsers");
  await mkdir(join(browsers, ".links"), { recursive: true });
  await touch(join(browsers, "chromium-1248", "INSTALLATION_COMPLETE"));
  await mkdir(join(browsers, "chromium-1248", "chrome-mac-arm64", "Chromium.app", "Contents"), { recursive: true });
  await touch(join(root, ".local", "tagged", "CACHEDIR.TAG"), `${CACHEDIR_SIGNATURE}\n# test\n`);
  await mkdir(join(root, ".local", "tagged", "deep", "er"), { recursive: true });
  return { cacache, store, browsers, tagged: join(root, ".local", "tagged") };
}

/**
 * Main repo with src/, .local/notes.md, a copied source tree without .git at
 * .local/copy/core-source (UNKNOWN: stays watched), a directory the user
 * excludes, the caches above, a linked worktree and optionally a submodule.
 */
async function fixtureRepo({ submodule = false, exclude } = {}) {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  await mkdir(join(root, "src", "lib"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n.pnpm-store/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { build: "true", test: "true" } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await writeFile(join(root, "src", "lib", "util.ts"), "export const util = 1;\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await touch(join(root, ".local", "notes.md"), "# notes\n");
  await touch(join(root, ".local", "copy", "core-source", "src", "index.ts"), "export {};\n");
  await touch(join(root, ".local", "copy-excluded", "src", "index.ts"), "export {};\n");
  await touch(join(root, ".local", "copy-excluded-notes", "a.md"), "# not excluded: only a name prefix\n");
  const caches = await addCaches(root);
  const linked = join(root, ".local", "wt", "source");
  await git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
  if (submodule) {
    const upstream = join(parent, "upstream");
    await mkdir(join(upstream, "lib"), { recursive: true });
    await git(upstream, "init", "-q", "-b", "main");
    await writeFile(join(upstream, "lib", "s.ts"), "export const s = 1;\n");
    await git(upstream, "add", "-A");
    await git(upstream, "commit", "-q", "-m", "upstream");
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, "vendor/sub");
    await git(root, "commit", "-q", "-m", "submodule");
  }
  if (exclude) {
    await mkdir(join(root, ".devguard"), { recursive: true });
    await writeFile(join(root, ".devguard", "config.json"), `${JSON.stringify({ watch: { exclude } }, null, 2)}\n`);
  }
  return { parent, root, home, git, linked, ...caches };
}

// --- 1. evidence, never names ----------------------------------------------------------

test("1. cache evidence: npm _cacache, pnpm store, Playwright browser, CACHEDIR.TAG — a name alone never excludes", async () => {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "p");
  const caches = await addCaches(root);
  assert.equal(detectCacheDirSync(caches.cacache)?.kind, "DEPENDENCY_CACHE");
  assert.equal(detectCacheDirSync(caches.store)?.kind, "DEPENDENCY_CACHE");
  assert.equal(detectCacheDirSync(join(caches.browsers, "chromium-1248"))?.kind, "DEPENDENCY_CACHE");
  assert.equal(detectCacheDirSync(caches.tagged)?.kind, "GENERATED_CACHE");

  // Same names, no evidence: watched.
  for (const dir of ["plain/_cacache", "plain/npm-cache", "plain/cache", "plain/tmp", "plain/core-source", "plain/browsers/chromium-1248", "src/v10", "plain/.pnpm-store/v10"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await mkdir(join(root, "src", "v10", "files"), { recursive: true });
  await mkdir(join(root, "src", "v10", "index"), { recursive: true }); // files/+index/ but not below a pnpm store
  await touch(join(root, "plain", "browsers", "chromium-1248", "INSTALLATION_COMPLETE")); // marker without Playwright's .links
  await touch(join(root, "plain", "bad-tag", "CACHEDIR.TAG"), "Signature: something else\n");
  for (const dir of ["plain/_cacache", "plain/npm-cache", "plain/cache", "plain/tmp", "plain/core-source", "plain/browsers/chromium-1248", "src/v10", "plain/.pnpm-store/v10", "plain/bad-tag", "plain/missing"]) {
    assert.equal(detectCacheDirSync(join(root, dir)), null, `${dir}: no evidence → stays watched`);
  }

  // Cached like the worktree boundary: tied to the inode, forget() drops it.
  let now = 1_000;
  const filter = new CacheDirFilter(root, () => now);
  const rel = ".local/tools/npm-cache/_cacache";
  const ino = (await stat(caches.cacache)).ino;
  assert.equal(filter.cacheDirSync(rel), null, "no stats, nothing cached: never excluded");
  assert.ok(filter.cacheDirSync(rel, ino));
  assert.ok(filter.cacheDirSync(`${rel}/`), "cached answer serves the stat-less call");
  assert.equal(filter.cacheAncestorSync(`${rel}/index-v5/00/aa/entry`)?.dir, rel);
  await rm(caches.cacache, { recursive: true });
  await mkdir(join(caches.cacache, "plain"), { recursive: true });
  const newIno = (await stat(caches.cacache)).ino;
  assert.equal(filter.cacheDirSync(rel, newIno), null, "recreated as a plain directory (new inode): watched again");
  assert.equal(filter.cacheAncestorSync(`${rel}/plain`), undefined, "ancestor check uses the current inode");
});

// --- 2. watch.exclude -----------------------------------------------------------------------

test("2. watch.exclude: relative, normalized, segment-bounded; absolute, outside, root, .devguard, globs rejected", () => {
  const set = compileWatchExclude(["./.local/npm-cache/", ".local//old/../copy", ".local/npm-cache", "/Users/x/abs", "C:\\abs", "~/x", "../outside", "a/../../b", ".", "./", "", ".devguard", ".devguard/logs", ".git", "src/**", "*.log", 42]);
  assert.deepEqual(set.paths, [".local/npm-cache", ".local/copy"]);
  assert.deepEqual(set.rejected.map((r) => r.entry), ["/Users/x/abs", "C:\\abs", "~/x", "../outside", "a/../../b", ".", "./", "", ".devguard", ".devguard/logs", ".git", "src/**", "*.log", "42"]);
  assert.equal(matchWatchExclude(set, ".local/npm-cache"), ".local/npm-cache");
  assert.equal(matchWatchExclude(set, ".local/npm-cache/_cacache/x"), ".local/npm-cache");
  assert.equal(matchWatchExclude(set, ".local/npm-cache-notes/a.md"), undefined, "a name prefix is not a path segment");
  assert.equal(matchWatchExclude(set, ".local/npm"), undefined);
  assert.equal(matchWatchExclude(set, "src/.local/npm-cache/x"), undefined, "anchored at the project root");
  assert.deepEqual(compileWatchExclude(undefined), { paths: [], rejected: [] }, "default: nothing excluded");
  assert.equal(compileWatchExclude(".local/x").rejected.length, 1, "a string instead of a list is rejected, not guessed");
});

// --- 3. traversal -------------------------------------------------------------------------------

test("3. traversal: no ignored() call and no fs.watch handle inside a verified cache or a watch.exclude path; sources, .local/ notes, a copied source tree, the submodule stay watched", async () => {
  const repo = await fixtureRepo({ submodule: true });
  const fs = require("node:fs");
  const realWatch = fs.watch;
  const watchedPaths = [];
  fs.watch = function patched(path, ...rest) {
    watchedPaths.push(String(path));
    return realWatch.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  const asked = [];
  const excluded = new Map();
  const exclude = compileWatchExclude([".local/copy-excluded"]);
  const inner = createWatchIgnored(repo.root, { includeLockfiles: false }, new WorktreeBoundaryFilter(repo.root), undefined, {
    caches: new CacheDirFilter(repo.root),
    exclude,
    onExcluded: (dir, why) => excluded.set(dir, why.source)
  });
  const ignored = (path, stats) => {
    asked.push(path);
    return inner(path, stats);
  };
  const chokidar = await import("chokidar");
  const watcher = chokidar.watch([repo.root], { ignoreInitial: true, ignored, depth: 8 });
  try {
    await new Promise((resolve) => watcher.on("ready", resolve));
    const inside = (abs) => (path) => path.startsWith(`${abs}/`);
    for (const dir of [repo.cacache, repo.store, join(repo.browsers, "chromium-1248"), repo.tagged, join(repo.root, ".local", "copy-excluded"), repo.linked]) {
      assert.deepEqual(asked.filter(inside(dir)), [], `${dir}: never traversed (no ignored() call below it)`);
      assert.deepEqual(watchedPaths.filter((path) => path === dir || path.startsWith(`${dir}/`)), [], `${dir}: no fs.watch handle`);
    }
    assert.deepEqual([...excluded].sort(), [
      [".local/copy-excluded", "watch.exclude"],
      [".local/tagged", "cache"],
      [".local/tools/browsers/chromium-1248", "cache"],
      [".local/tools/npm-cache/_cacache", "cache"],
      [".pnpm-store/v10", "cache"]
    ]);
    const watched = watcher.getWatched();
    assert.ok(watched[join(repo.root, ".local")].includes("notes.md"), ".local/notes.md stays watched");
    assert.ok(watched[join(repo.root, ".local", "copy", "core-source", "src")]?.includes("index.ts"), "a copied source tree (UNKNOWN) stays watched");
    assert.ok(watched[join(repo.root, ".local", "copy-excluded-notes")]?.includes("a.md"), "a sibling sharing the excluded name's prefix stays watched");
    assert.ok(watched[join(repo.root, ".local", "tools", "npm-cache")], "the cache's parent stays watched (it may hold other files)");
    assert.ok(watched[join(repo.root, "src", "lib")]?.includes("util.ts"), "sources watched");
    assert.ok(watched[join(repo.root, "vendor", "sub", "lib")]?.includes("s.ts"), "submodule policy unchanged: watched");
  } finally {
    await watcher.close();
    fs.watch = realWatch;
    syncBuiltinESMExports();
  }
});

// --- 4. file watcher state ------------------------------------------------------------------

test("4. file watcher state: READY only after a clean traversal; any registration error is DEGRADED; the fallback is DEGRADED; old watches UNKNOWN", () => {
  const now = Date.parse("2026-11-17T00:00:00.000Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  const fw = (extra = {}) => ({ backend: "chokidar", startedAt: ago(60_000), readyAt: ago(50_000), readyMs: 10_000, directories: 3012, errors: {}, excluded: { caches: 3, userPaths: [".local/copy"], separateTrees: 2 }, ...extra });
  const record = (fileWatcher) => ({ schemaVersion: 1, pid: 4242, cliVersion: "0.13.0", build: { module: "/x" }, startedAt: ago(60_000), heartbeatAt: ago(1_000), gitObserver: { enabled: false, consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 }, ...(fileWatcher ? { fileWatcher } : {}) });
  const assess = (fileWatcher, extra = {}) => assessGitObserver({ now, runtime: {}, record: record(fileWatcher), installed: { version: "0.13.0", module: "/x" }, isAlive: () => true, ...extra });

  const ready = assess(fw());
  assert.equal(ready.fileWatcher.state, "READY");
  assert.match(ready.fileWatcher.reason, /3012 directories/);
  assert.deepEqual(ready.fileWatcher.excludedPaths, [".local/copy"], "user exclusions are reported");
  assert.equal(ready.notices.some((n) => n.startsWith("File watcher")), false);

  const degraded = assess(fw({ errors: { EMFILE: 4200 } }));
  assert.equal(degraded.fileWatcher.state, "DEGRADED", "the process lives, but paths are unwatched: never READY");
  assert.match(degraded.fileWatcher.reason, /4200 EMFILE/);
  assert.ok(degraded.notices.some((n) => /^File watcher DEGRADED/.test(n) && /watch\.exclude/.test(n)), "a notice says what to do");

  assert.equal(assess(fw({ readyAt: undefined, readyMs: undefined, directories: undefined, errors: { EMFILE: 3 } })).fileWatcher.state, "DEGRADED", "errors during the scan: DEGRADED already");
  assert.equal(assess(fw({ readyAt: undefined, readyMs: undefined, directories: undefined })).fileWatcher.state, "STARTING");
  assert.equal(assess(fw({ backend: "fs.watch-fallback" })).fileWatcher.state, "DEGRADED", "top-level-only fallback");
  assert.equal(assess(undefined).fileWatcher.state, "UNKNOWN", "a watch that predates the field");
  assert.equal(assess(fw(), { isAlive: () => false }).fileWatcher.state, "STOPPED");
  assert.equal(fileWatcherState({ backend: "chokidar", readyAt: ago(1), errors: { EMFILE: 0 } }), "READY", "zero counts are no errors");
});

// --- 5. config set ----------------------------------------------------------------------------------

test("5. dev-guard config set watch.exclude: writes a normalized list, refuses unsafe entries, none clears; config shows it", async () => {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "p");
  await mkdir(join(root, ".devguard"), { recursive: true });
  await writeFile(join(root, ".devguard", "config.json"), `${JSON.stringify({ watch: { stableAfter: 20 } })}\n`);
  const cli = (...args) => execFileAsync(process.execPath, [CLI, ...args], { cwd: root, env: fixtureEnv({ HOME: parent }) });
  const set = await cli("config", "set", "watch.exclude", "./.local/npm-cache/, .local/copy");
  assert.match(set.stdout, /watch\.exclude: \.local\/npm-cache, \.local\/copy/);
  assert.match(set.stdout, /will not see edits there/);
  const config = JSON.parse(await readFile(join(root, ".devguard", "config.json"), "utf8"));
  assert.deepEqual(config.watch, { stableAfter: 20, exclude: [".local/npm-cache", ".local/copy"] }, "existing keys kept");
  await assert.rejects(cli("config", "set", "watch.exclude", "/abs/path"), (error) => /absolute paths are not allowed/.test(error.stderr + error.stdout));
  await assert.rejects(cli("config", "set", "watch.exclude", "../outside"), (error) => /outside the project/.test(error.stderr + error.stdout));
  assert.deepEqual(JSON.parse(await readFile(join(root, ".devguard", "config.json"), "utf8")).watch.exclude, [".local/npm-cache", ".local/copy"], "a refused value changes nothing");
  await cli("config", "set", "watch.exclude", "none");
  assert.deepEqual(JSON.parse(await readFile(join(root, ".devguard", "config.json"), "utf8")).watch, { stableAfter: 20 });
});

// --- 6. running watch ------------------------------------------------------------------------------------

function spawnWatch(repo, { args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [CLI, "watch", "--no-dashboard", ...args], {
    cwd: repo.root,
    env: fixtureEnv({ HOME: repo.home, BROWSER: "echo", DEV_GUARD_GIT_POLL_MS: "300", ...env }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.add(child);
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (out.stdout = (out.stdout + chunk).slice(-400_000)));
  child.stderr.on("data", (chunk) => (out.stderr = (out.stderr + chunk).slice(-200_000)));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => {
    children.delete(child);
    resolve({ code, signal });
  }));
  return { child, out, exited };
}
const field = (text, name) => new RegExp(`^  ${name}: (.*)$`, "m").exec(text)?.[1];
const status = async (repo) => (await execFileAsync(process.execPath, [CLI, "status"], { cwd: repo.root, env: fixtureEnv({ HOME: repo.home }) })).stdout;

test("6. running watch: caches and watch.exclude not entered and shown; main edit → change + auto-finalize; .local/notes.md seen; cache / excluded edits ignored; linked worktree edit never finalizes, its commit is recorded; submodule seen; caches appearing, vanishing, recreated; clean stop", { timeout: 240_000 }, async () => {
  const repo = await fixtureRepo({ submodule: true, exclude: [".local/copy-excluded", "/abs/elsewhere", "../outside", ".local/not-there"] });
  const watch = spawnWatch(repo, {
    args: ["--git-observer", "--stable-after", "1", "--auto-complete-delay", "1"],
    env: { DEV_GUARD_SEPARATE_TREE_RECHECK_MS: "400", DEV_GUARD_WATCHER_REBUILD_MIN_MS: "300" }
  });
  const changes = (prefix) => watch.out.stdout.split(`change: ${prefix}`).length - 1;
  const autoDone = () => watch.out.stdout.split("auto: done").length - 1;
  try {
    await waitFor(() => /file watcher: READY — /.test(watch.out.stdout), { timeoutMs: 60_000, what: "file watcher READY line" });
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.fileWatcher?.readyAt && (await readWatchProcessRecord(repo.root))?.gitObserver.lastCheckAt, { timeoutMs: 60_000, what: "record with file watcher + first observer poll" });

    // Shown to the user: their exclusions (also the rejected and missing ones) and the verified caches.
    assert.match(watch.out.stdout, /not watched \(watch\.exclude\): \.local\/copy-excluded\//);
    assert.match(watch.out.stdout, /not watched \(watch\.exclude\): \.local\/not-there — not found/);
    assert.match(watch.out.stdout, /does not see edits there/);
    assert.match(watch.out.stderr, /watch\.exclude entry "\/abs\/elsewhere" ignored — absolute paths are not allowed/);
    assert.match(watch.out.stderr, /watch\.exclude entry "\.\.\/outside" ignored — outside the project/);
    for (const dir of [".local/tools/npm-cache/_cacache", ".pnpm-store/v10", ".local/tools/browsers/chromium-1248", ".local/tagged"]) {
      assert.match(watch.out.stdout, new RegExp(`not watched: ${dir.replace(/[.]/g, "\\.")}/ is a verified cache`), dir);
    }
    const record = await readWatchProcessRecord(repo.root);
    assert.equal(fileWatcherState(record.fileWatcher), "READY");
    assert.deepEqual(record.fileWatcher.errors, {});
    assert.equal(record.fileWatcher.excluded.caches, 4);
    assert.deepEqual(record.fileWatcher.excluded.userPaths, [".local/copy-excluded", ".local/not-there"]);
    assert.deepEqual(record.fileWatcher.rejectedExcludes, ["/abs/elsewhere", "../outside"]);
    const statusText = await status(repo);
    assert.match(field(statusText, "File watcher") ?? "", /^READY — every directory in scope is watched/);
    assert.match(field(statusText, "Not watched \\(watch\\.exclude\\)") ?? "", /^\.local\/copy-excluded, \.local\/not-there — the watch does not see edits there/);

    // Main source edit → change + auto-finalize.
    const doneBefore = autoDone();
    await writeFile(join(repo.root, "src", "app.ts"), "export const value = 2;\n");
    await waitFor(() => changes("src/app.ts") > 0, { what: "main source change" });
    await waitFor(() => autoDone() > doneBefore, { timeoutMs: 60_000, what: "auto-finalize of the main edit" });

    // .local/notes.md (a plain gitignored file) is still seen.
    await writeFile(join(repo.root, ".local", "notes.md"), "# notes\nedited\n");
    await waitFor(() => changes(".local/notes.md") > 0, { what: ".local/notes.md seen" });
    await waitFor(() => autoDone() > doneBefore + 1, { timeoutMs: 60_000, what: "finalize of the notes edit" });

    // Cache and watch.exclude edits: never a change, never a finalize.
    const quietDone = autoDone();
    await writeFile(join(repo.cacache, "index-v5", "00", "aa", "entry"), "x");
    await writeFile(join(repo.store, "files", "00", "blob"), "x");
    await writeFile(join(repo.root, ".local", "copy-excluded", "src", "index.ts"), "export const edited = 1;\n");
    // Linked worktree: an edit never finalizes the main task; its commit is recorded by the Git observer.
    await writeFile(join(repo.linked, "src", "app.ts"), "export const value = 99;\n");
    await repo.git(repo.linked, "commit", "-q", "-am", "linked work");
    const linkedHead = await repo.git(repo.linked, "rev-parse", "HEAD");
    await waitFor(async () => (await readProjectEvents(repo.root)).some((event) => event.type === "GIT_ACTIVITY_OBSERVED" && JSON.stringify(event.payload).includes(linkedHead)), { timeoutMs: 30_000, what: "linked worktree commit recorded" });
    await sleep(4_000);
    assert.equal(changes(".local/tools/"), 0, "cache edit ignored");
    assert.equal(changes(".pnpm-store/"), 0, "pnpm store edit ignored");
    assert.equal(changes(".local/copy-excluded/"), 0, "watch.exclude edit ignored");
    assert.equal(changes(".local/wt/"), 0, "linked worktree edit is no project change");
    assert.equal(autoDone(), quietDone, "none of them auto-finalized the main task");

    // Submodule: watched as before.
    await writeFile(join(repo.root, "vendor", "sub", "lib", "s.ts"), "export const s = 2;\n");
    await waitFor(() => changes("vendor/sub/lib/s.ts") > 0, { what: "submodule edit seen" });

    // A directory that becomes a cache while the watcher is inside it: its
    // events are ignored and the watcher is rebuilt without it.
    const late = join(repo.root, ".local", "late", "_cacache");
    await mkdir(late, { recursive: true });
    await writeFile(join(late, "README"), "x");
    await waitFor(() => changes(".local/late/_cacache/README") > 0, { what: "plain _cacache directory watched" });
    await mkdir(join(late, "index-v5", "00"), { recursive: true });
    await writeFile(join(late, "index-v5", "00", "entry"), "x");
    await waitFor(() => /file watcher refreshed: \.local\/late\/_cacache\/ is a verified cache/.test(watch.out.stdout), { timeoutMs: 30_000, what: "rebuild after a directory became a cache" });
    await waitFor(() => watch.out.stdout.split("file watcher: READY").length - 1 >= 2, { timeoutMs: 30_000, what: "rebuilt watcher READY" });
    const lateChanges = changes(".local/late/_cacache/");
    await writeFile(join(late, "index-v5", "00", "entry2"), "x");
    await sleep(3_000);
    assert.equal(changes(".local/late/_cacache/"), lateChanges, "events from the new cache ignored");

    // A verified cache removed, then recreated as a plain directory: watched again.
    await rm(repo.tagged, { recursive: true, force: true });
    await sleep(1_500);
    await mkdir(repo.tagged, { recursive: true });
    await writeFile(join(repo.tagged, "real.md"), "# a real file now\n");
    await waitFor(() => changes(".local/tagged") > 0, { timeoutMs: 30_000, what: "recreated plain directory watched" });

    assert.equal((await readWatchProcessRecord(repo.root)).fileWatcher.errors.EMFILE ?? 0, 0, "no EMFILE along the way");
  } finally {
    watch.child.kill("SIGINT");
  }
  const exit = await watch.exited;
  assert.equal(exit.code, 0, `clean exit: ${watch.out.stderr.slice(-400)}`);
  assert.ok((await readWatchProcessRecord(repo.root)).stoppedAt, "the record says it stopped");
  assert.match(field(await status(repo), "State") ?? "", /^STOPPED/);
  assert.doesNotMatch(watch.out.stderr, /file watcher refresh failed/, watch.out.stderr.slice(-400));
});

// --- 7. EMFILE ---------------------------------------------------------------------------------------------

test("7. EMFILE while registering watches (injected): the watch never claims READY — console, record and status say DEGRADED, unaffected paths stay watched", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  for (let index = 0; index < 5; index += 1) await touch(join(repo.root, "src", "emfile-sim", `d${index}`, "x.ts"), "export {};\n");
  const preload = join(repo.parent, "emfile-preload.cjs");
  await writeFile(preload, [
    "const fs = require('node:fs');",
    "const real = fs.watch;",
    "fs.watch = function (path, ...rest) {",
    "  if (String(path).includes('emfile-sim')) {",
    "    const error = new Error(`EMFILE: too many open files, watch '${path}'`);",
    "    Object.assign(error, { code: 'EMFILE', errno: -24, syscall: 'watch', path: String(path) });",
    "    throw error;",
    "  }",
    "  return real.call(this, path, ...rest);",
    "};",
    "require('node:module').syncBuiltinESMExports();"
  ].join("\n"));
  // Pinned to chokidar: on macOS the default (auto) switches to one recursive watch after an EMFILE (test 7b).
  const watch = spawnWatch(repo, { args: ["--manual"], env: { NODE_OPTIONS: `--require ${preload}`, DEV_GUARD_WATCH_BACKEND: "chokidar" } });
  try {
    await waitFor(() => /file watcher: DEGRADED — \d+ EMFILE/.test(watch.out.stderr), { timeoutMs: 60_000, what: "DEGRADED line" });
    assert.doesNotMatch(watch.out.stdout, /file watcher: READY/, "READY is never claimed");
    assert.match(watch.out.stderr, /watch\.exclude/, "recovery names watch.exclude");
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.fileWatcher?.readyAt, { what: "record after the scan" });
    const record = await readWatchProcessRecord(repo.root);
    assert.equal(fileWatcherState(record.fileWatcher), "DEGRADED");
    assert.ok(record.fileWatcher.errors.EMFILE >= 1);
    const statusText = await status(repo);
    assert.match(field(statusText, "File watcher") ?? "", /^DEGRADED — \d+ EMFILE watch registration error/);
    assert.match(statusText, /! File watcher DEGRADED/);
    // What could be watched still is.
    await writeFile(join(repo.root, "src", "app.ts"), "export const value = 3;\n");
    await waitFor(() => watch.out.stdout.includes("change: src/app.ts"), { what: "unaffected source still watched" });
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

test("7b. EMFILE with the default backend (macOS): reported, then the watch switches to one recursive watch — READY, and the paths that failed are seen again", { skip: process.platform !== "darwin" && "the recursive backend is macOS-only", timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  for (let index = 0; index < 5; index += 1) await touch(join(repo.root, "src", "emfile-sim", `d${index}`, "x.ts"), "export {};\n");
  const preload = join(repo.parent, "emfile-preload.cjs");
  await writeFile(preload, [
    "const fs = require('node:fs');",
    "const real = fs.watch;",
    "fs.watch = function (path, ...rest) {",
    "  if (String(path).includes('emfile-sim')) {",
    "    const error = new Error(`EMFILE: too many open files, watch '${path}'`);",
    "    Object.assign(error, { code: 'EMFILE', errno: -24, syscall: 'watch', path: String(path) });",
    "    throw error;",
    "  }",
    "  return real.call(this, path, ...rest);",
    "};",
    "require('node:module').syncBuiltinESMExports();"
  ].join("\n"));
  const watch = spawnWatch(repo, { args: ["--manual"], env: { NODE_OPTIONS: `--require ${preload}` } });
  try {
    await waitFor(() => /switching the file watcher to one recursive watch/.test(watch.out.stderr), { timeoutMs: 60_000, what: "switch announced" });
    await waitFor(() => /file watcher refreshed: switched to one recursive watch after EMFILE/.test(watch.out.stdout), { timeoutMs: 60_000, what: "rebuild done" });
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.fileWatcher?.backend === "fs.watch-recursive", { what: "record names the recursive backend" });
    const record = await readWatchProcessRecord(repo.root);
    assert.equal(fileWatcherState(record.fileWatcher), "READY");
    assert.match(field(await status(repo), "File watcher") ?? "", /^READY — every path in scope is watched — one recursive watch/);
    // The directory whose watch failed is seen now.
    await writeFile(join(repo.root, "src", "emfile-sim", "d0", "x.ts"), "export const fixed = 1;\n");
    await waitFor(() => watch.out.stdout.includes("change: src/emfile-sim/d0/x.ts"), { what: "edit in the formerly failing directory" });
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

test("7c. a scope at the directory-watch cap starts with one recursive watch (macOS); the ignore rules, depth and watch.exclude still apply", { skip: process.platform !== "darwin" && "the recursive backend is macOS-only", timeout: 120_000 }, async () => {
  const repo = await fixtureRepo({ exclude: ["data/big"] });
  for (let index = 0; index < 110; index += 1) await mkdir(join(repo.root, "src", "many", `d${index}`), { recursive: true });
  await touch(join(repo.root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  await touch(join(repo.root, "data", "big", "dump.csv"), "a,b\n");
  // A cap of 100 (test hook; the smallest it accepts): ~125 directories in scope.
  const watch = spawnWatch(repo, { args: ["--manual"], env: { DEV_GUARD_DIR_WATCH_LIMIT: "100" } });
  try {
    await waitFor(() => /watched with ONE recursive watch instead/.test(watch.out.stdout), { timeoutMs: 60_000, what: "recursive at start" });
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.fileWatcher?.backend === "fs.watch-recursive", { what: "record" });
    assert.doesNotMatch(watch.out.stderr, /EMFILE/);
    await writeFile(join(repo.root, "node_modules", "pkg", "index.js"), "module.exports = 2;\n");
    await writeFile(join(repo.root, "data", "big", "dump.csv"), "a,b,c\n");
    // An FSEvents stream has no "ready" signal and drops what happens before it starts, so
    // under load the first edit can fall in that window: edit again until one is seen.
    for (let attempt = 0; ; attempt += 1) {
      await writeFile(join(repo.root, "src", "many", "d7", "new.ts"), `export const seen = ${attempt};\n`);
      try {
        await waitFor(() => watch.out.stdout.includes("change: src/many/d7/new.ts"), { timeoutMs: 4_000, what: "source edit seen" });
        break;
      } catch (error) {
        if (attempt >= 7) throw error;
      }
    }
    await sleep(1500);
    assert.doesNotMatch(watch.out.stdout, /change: node_modules\//, "ignored directory");
    assert.doesNotMatch(watch.out.stdout, /change: data\/big\//, "watch.exclude");
    // A linked worktree (separate Git tree) stays out, as with chokidar.
    await writeFile(join(repo.root, ".local", "wt", "source", "src", "app.ts"), "export const value = 9;\n");
    await sleep(1500);
    assert.doesNotMatch(watch.out.stdout, /change: \.local\/wt\//, "separate Git tree");
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

test("7d. a burst (a copied source tree, then its removal) is recorded in batches: every path pending, far fewer runtime writes and renders than events", { skip: process.platform !== "darwin" && "the recursive backend is macOS-only", timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  for (let index = 0; index < 110; index += 1) await mkdir(join(repo.root, "src", "many", `d${index}`), { recursive: true });
  const watch = spawnWatch(repo, { args: ["--manual"], env: { DEV_GUARD_DIR_WATCH_LIMIT: "100" } });
  const renders = () => watch.out.stdout.split("Changes detected (").length - 1;
  try {
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.fileWatcher?.backend === "fs.watch-recursive", { timeoutMs: 60_000, what: "recursive backend" });
    for (let attempt = 0; ; attempt += 1) {
      await writeFile(join(repo.root, "src", "warm.ts"), `export const seen = ${attempt};\n`);
      try {
        await waitFor(() => watch.out.stdout.includes("change: src/warm.ts"), { timeoutMs: 4_000, what: "stream live" });
        break;
      } catch (error) {
        if (attempt >= 7) throw error;
      }
    }
    // Like an agent's `cp -R` of a source tree: 20 directories × 20 files.
    const copied = [];
    for (let dir = 0; dir < 20; dir += 1) {
      await mkdir(join(repo.root, ".local", "copy-burst", `pkg${dir}`), { recursive: true });
      for (let file = 0; file < 20; file += 1) copied.push(`.local/copy-burst/pkg${dir}/f${file}.ts`);
    }
    const rendersBefore = renders();
    await Promise.all(copied.map((path) => writeFile(join(repo.root, path), "export {};\n")));
    await waitFor(async () => {
      const pending = new Set((await readRuntimeState(repo.root)).pendingChangedFiles);
      return copied.every((path) => pending.has(path));
    }, { timeoutMs: 30_000, what: "every copied file pending" });
    const burstRenders = renders() - rendersBefore;
    assert.ok(burstRenders < copied.length / 4, `${burstRenders} renders for ${copied.length} files: batched, not one per event`);
    // The removal of the copy is seen too (a deleted path is a change).
    const before = watch.out.stdout.length;
    await rm(join(repo.root, ".local", "copy-burst", "pkg0"), { recursive: true, force: true });
    await waitFor(() => /change: \.local\/copy-burst\/pkg0(\/|$)/m.test(watch.out.stdout.slice(before)), { timeoutMs: 10_000, what: "removal seen" });
    assert.doesNotMatch(watch.out.stderr, /EMFILE|watch warning/);
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

test("7e. a temp file vanishing in the auto-finalize grace window does not cancel the finalize (after an earlier completion)", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const watch = spawnWatch(repo, { args: ["--stable-after", "1", "--auto-complete-delay", "3"] });
  const autoDone = () => watch.out.stdout.split("auto: done").length - 1;
  const settling = () => watch.out.stdout.split("auto: settling done").length - 1;
  try {
    // A first completion, so lastProcessedAt is set (the rule that drops a
    // missing path as the completion's own write applies from then on).
    for (let attempt = 0; autoDone() === 0; attempt += 1) {
      await writeFile(join(repo.root, "src", "app.ts"), `export const value = ${10 + attempt};\n`);
      try {
        await waitFor(() => autoDone() > 0, { timeoutMs: 15_000, what: "first auto-finalize" });
      } catch (error) {
        if (attempt >= 3) throw error;
      }
    }
    await sleep(1500);
    const doneBefore = autoDone();
    const settlingBefore = settling();
    const temp = join(repo.root, "src", ".app.ts.swp-tmp");
    await writeFile(join(repo.root, "src", "app.ts"), "export const value = 99;\n");
    await writeFile(temp, "swap\n");
    // In the grace window (stable reached, finalize timer running): the
    // temp file disappears, as an editor's or an atomic write's does.
    await waitFor(() => settling() > settlingBefore, { timeoutMs: 20_000, intervalMs: 20, what: "grace window" });
    await rm(temp, { force: true });
    await waitFor(() => autoDone() > doneBefore, { timeoutMs: 20_000, what: "the finalize still ran" });
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

// --- 9. the per-process directory-watch cap (macOS FSEvents: 4,096) -------------------------------------

test("9. near the directory-watch cap: a warning before the cliff, the cap in the record and in status", { skip: process.platform !== "darwin" && "the cap is macOS-only", timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  for (let index = 0; index < 175; index += 1) await mkdir(join(repo.root, "src", "many", `d${index}`), { recursive: true });
  // A cap of 200 (test hook): ~190 directories are past 85 % of it.
  const watch = spawnWatch(repo, { args: ["--manual"], env: { DEV_GUARD_DIR_WATCH_LIMIT: "200" } });
  try {
    await waitFor(() => /file watcher: READY — /.test(watch.out.stdout), { timeoutMs: 60_000, what: "READY" });
    await waitFor(() => /watch warning: \d+ of the 200 directory watches macOS allows a process — past the limit EVERY directory watch fails/.test(watch.out.stderr), { what: "near-cap warning" });
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.fileWatcher?.dirWatchLimit === 200, { what: "cap in the record" });
    assert.match(field(await status(repo), "File watcher") ?? "", /^READY — .*of the 200 directory watches this platform allows a process.*close to the limit/);
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

// --- 8 ---------------------------------------------------------------------------------------------------

test("8. the developer checkout is untouched by this file's children", async () => {
  const devAfter = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));
  assert.deepEqual(devAfter, devBefore);
});
