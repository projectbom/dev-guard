// Low-Overhead Watch: the watch keeps every function while costing less.
//   - separate Git trees (linked worktree, nested clone) are never traversed
//     by the file watcher; submodules, `.local/` plain files and project
//     sources stay watched; a tree that appears, or turns back into a plain
//     directory, while the watch runs is handled by a watcher rebuild
//   - the liveness heartbeat is the small process record: an idle watch no
//     longer rewrites runtime.json; status / dashboard still see it running
//   - ENOSPC: a failed heartbeat write leaves the record intact and recovers;
//     a torn ledger append never swallows the next event, and the Git
//     observer's cursor does not move past what was not stored
//
// Every CLI / watch child gets fixtureEnv(); the last test checks the
// developer checkout was not touched.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { createWatchIgnored } from "../dist/watch.js";
import { WorktreeBoundaryFilter, classifyGitEntrySync } from "../dist/worktree-boundary.js";
import { assessWatcher, readWatchProcessRecord, writeWatchProcessRecord } from "../dist/watch-process.js";
import { readRuntimeState, writeRuntimeState } from "../dist/runtime-state.js";
import { getWriteHealth, isWriteBackingOff, resetWriteHealthForTests } from "../dist/write-health.js";
import { GitObserver } from "../dist/git-observer.js";
import { appendProjectEvents, readProjectEvents } from "../dist/project-state.js";
import { startDashboardServer } from "../dist/dashboard.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DEV_REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PREFIX = "devguard-lowwatch-";

const cleanup = [];
const children = new Set();
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const sha256 = async (path) => createHash("sha256").update(await readFile(path).catch(() => "<missing>")).digest("hex");
const GUARDED = ["AGENTS.md", "CLAUDE.md", ".devguard/events/task-events.jsonl", ".devguard/runtime.json"];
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
const errnoError = (code) => Object.assign(new Error(`${code}: injected`), { code });

/**
 * Main repo with src/, .local/notes.md, a linked worktree at
 * .local/wt/source (with a few directories), a nested independent clone at
 * .local/clone, a symlink to the worktree, and a submodule at vendor/sub.
 */
async function fixtureRepo({ submodule = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  await mkdir(join(root, "src", "lib"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { build: "true", test: "true" } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await writeFile(join(root, "src", "lib", "util.ts"), "export const util = 1;\n");
  for (let index = 0; index < 4; index += 1) {
    await mkdir(join(root, "src", "deep", `d${index}`), { recursive: true });
    await writeFile(join(root, "src", "deep", `d${index}`, "x.ts"), "export {};\n");
  }
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await mkdir(join(root, ".local"), { recursive: true });
  await writeFile(join(root, ".local", "notes.md"), "# notes\n");
  const linked = join(root, ".local", "wt", "source");
  await git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
  const clone = join(root, ".local", "clone");
  await mkdir(join(clone, "src"), { recursive: true });
  await git(clone, "init", "-q", "-b", "main");
  await writeFile(join(clone, "src", "c.ts"), "export const c = 1;\n");
  await symlink(linked, join(root, ".local", "link-to-wt"));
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
  return { parent, root, home, git, linked, clone };
}

async function chokidarWatch(root, ignored) {
  const chokidar = await import("chokidar");
  const watcher = chokidar.watch([root], { ignoreInitial: true, ignored, depth: 8 });
  await new Promise((resolve) => watcher.on("ready", resolve));
  return watcher;
}
const watchedUnder = (watcher, abs) => Object.keys(watcher.getWatched()).filter((dir) => dir === abs || dir.startsWith(`${abs}/`));

// --- 1, 3, 4, 5, symlinks: traversal --------------------------------------------------

test("1+3+4+5. the file watcher never enters a linked worktree, a nested clone or a symlink to one; submodule, .local/ files and sources stay watched", async () => {
  const repo = await fixtureRepo({ submodule: true });
  const found = new Set();
  const gate = new WorktreeBoundaryFilter(repo.root);
  const watcher = await chokidarWatch(repo.root, createWatchIgnored(repo.root, { includeLockfiles: false }, gate, (dir, kind) => found.add(`${dir}:${kind}`)));
  try {
    assert.deepEqual(watchedUnder(watcher, repo.linked), [], "linked worktree: not traversed");
    assert.deepEqual(watchedUnder(watcher, repo.clone), [], "nested clone: not traversed");
    assert.deepEqual(watchedUnder(watcher, join(repo.root, ".local", "link-to-wt")), [], "symlink to the worktree: not traversed");
    const watched = watcher.getWatched();
    assert.ok(watched[join(repo.root, ".local")].includes("notes.md"), ".local/notes.md stays watched");
    assert.ok(watched[join(repo.root, "src", "deep", "d3")], "project sources watched to depth");
    assert.ok(watched[join(repo.root, "vendor", "sub", "lib")]?.includes("s.ts"), "submodule stays watched (part of the project's own status)");
    assert.deepEqual([...found].sort(), [".local/clone:CLONE", ".local/link-to-wt:LINKED", ".local/wt/source:LINKED"]);
    assert.equal(classifyGitEntrySync(join(repo.root, "vendor", "sub")), null, "submodule gitfile → not a separate tree");
  } finally {
    await watcher.close();
  }
});

// --- 7: cache invalidation -----------------------------------------------------------------

test("7. classification cache: tied to the directory's inode, TTL-bounded, forget(); no stats and no cache entry never excludes", async () => {
  const repo = await fixtureRepo();
  let now = 1_000_000;
  const gate = new WorktreeBoundaryFilter(repo.root, () => now);
  const rel = ".local/wt/source";
  const ino = (await stat(repo.linked)).ino;
  assert.equal(gate.separateTreeSync(".local/other"), null, "unknown and no stats: never excluded");
  assert.equal(gate.separateTreeSync(rel, ino), "LINKED");
  assert.equal(gate.separateTreeSync(rel), "LINKED", "cached answer serves the stat-less call");
  assert.equal(gate.separateTreeSync(`${rel}/`, ino), "LINKED", "trailing slash normalized");
  // Removed and recreated as a plain directory: new inode → classified afresh.
  await repo.git(repo.root, "worktree", "remove", "--force", repo.linked);
  await mkdir(join(repo.linked, "src"), { recursive: true });
  const newIno = (await stat(repo.linked)).ino;
  assert.notEqual(newIno, ino);
  assert.equal(gate.separateTreeSync(rel, newIno), null, "a plain directory at the same path is watched again");
  // A negative answer expires after its short TTL; forget() drops any answer.
  await writeFile(join(repo.linked, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
  assert.equal(gate.separateTreeSync(rel, newIno), null, "still the cached negative");
  now += 2_500;
  assert.equal(gate.separateTreeSync(rel, newIno), "LINKED", "negative TTL expired");
  gate.forget(rel);
  await rm(join(repo.linked, ".git"));
  assert.equal(gate.separateTreeSync(rel, newIno), null, "after forget() the directory is checked again");
});

test("7b. a `.git` entry appearing inside a watched directory voids its cached negative answer at once (no TTL window in which an edit there is a project change)", async () => {
  const repo = await fixtureRepo();
  let now = 1_000_000;
  const gate = new WorktreeBoundaryFilter(repo.root, () => now);
  const late = join(repo.root, ".local", "late");
  await mkdir(join(late, "src"), { recursive: true });
  assert.equal(await gate.boundaryFor(".local/late/src/a.ts"), undefined, "plain directory: no boundary, negative answer cached");
  await repo.git(late, "init", "-q", "-b", "main");
  assert.equal(await gate.boundaryFor(".local/late/src/a.ts"), undefined, "without the signal: still the cached negative inside its TTL (the old window)");
  const ignored = createWatchIgnored(repo.root, { includeLockfiles: false }, gate);
  assert.equal(ignored(join(late, ".git"), { isDirectory: () => true, ino: 1 }), true, ".git itself stays ignored");
  assert.deepEqual(await gate.boundaryFor(".local/late/src/a.ts"), { dir: ".local/late", kind: "CLONE" }, "classified afresh right after the .git entry was seen, within the TTL");
  // The project root's own .git never touches the cache of anything outside it.
  assert.equal(ignored(join(repo.root, ".git"), { isDirectory: () => true, ino: 2 }), true);
});

// --- 2, 6, 9, 10, 11, 12, 15, 17: a running watch ---------------------------------------

function spawnWatch(repo, { args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [CLI, "watch", "--no-dashboard", ...args], {
    cwd: repo.root,
    env: fixtureEnv({ HOME: repo.home, BROWSER: "echo", DEV_GUARD_GIT_POLL_MS: "300", ...env }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.add(child);
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (out.stdout = (out.stdout + chunk).slice(-200_000)));
  child.stderr.on("data", (chunk) => (out.stderr = (out.stderr + chunk).slice(-200_000)));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => {
    children.delete(child);
    resolve({ code, signal });
  }));
  return { child, out, exited };
}
const field = (text, name) => new RegExp(`^  ${name}: (.*)$`, "m").exec(text)?.[1];
const sectionOf = (text, header) => {
  const lines = text.split("\n");
  const start = lines.indexOf(header);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && line === "");
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};
const rawLines = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean);
const sig = async (path) => {
  const info = await stat(path);
  return `${info.ino}:${info.size}:${info.mtimeMs}`;
};

test("2+6+9+10+11+12+15+17. running watch: heartbeat without runtime.json rewrites, external writer kept, status/dashboard RUNNING, .local/ file watched, a tree appearing / disappearing in place, clean stop", { timeout: 180_000 }, async () => {
  const repo = await fixtureRepo();
  const runtimePath = join(repo.root, devguardPaths.runtime);
  const historyPath = join(repo.root, devguardPaths.history);
  const ledgerPath = join(repo.root, devguardPaths.projectEvents);
  const watch = spawnWatch(repo, {
    args: ["--git-observer", "--stable-after", "1", "--auto-complete-delay", "1"],
    env: { DEV_GUARD_SEPARATE_TREE_RECHECK_MS: "400", DEV_GUARD_WATCHER_REBUILD_MIN_MS: "300" }
  });
  try {
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.gitObserver.lastCheckAt, { timeoutMs: 60_000, what: "first observer poll" });
    assert.match(watch.out.stdout, /not watched: \.local\/wt\/source\/ is a separate Git worktree/);
    assert.match(watch.out.stdout, /not watched: \.local\/clone\/ is a separate Git repository/);

    // 9+10. Idle: the record's heartbeat moves, runtime.json is not rewritten.
    const runtimeSig = await sig(runtimePath);
    const firstBeat = (await readWatchProcessRecord(repo.root)).heartbeatAt;
    const taskLines = (await rawLines(ledgerPath)).filter((line) => !line.includes('"GIT_ACTIVITY_OBSERVED"'));
    await sleep(17_000);
    const record = await readWatchProcessRecord(repo.root);
    assert.ok(Date.parse(record.heartbeatAt) - Date.parse(firstBeat) >= 5_000, `record heartbeat advanced: ${firstBeat} → ${record.heartbeatAt}`);
    assert.equal(await sig(runtimePath), runtimeSig, "an idle watch does not rewrite runtime.json");
    assert.deepEqual((await rawLines(ledgerPath)).filter((line) => !line.includes('"GIT_ACTIVITY_OBSERVED"')), taskLines, "17: no task/validation event from an idle watch");

    // 12. Status and the dashboard: RUNNING although runtime.json's own heartbeat is old.
    const runtime = await readRuntimeState(repo.root);
    assert.ok(Date.now() - Date.parse(runtime.watchHeartbeatAt) > 15_000, "runtime.json heartbeat is stale: liveness comes from the record");
    const { stdout: statusText } = await execFileAsync(process.execPath, [CLI, "status"], { cwd: repo.root, env: fixtureEnv({ HOME: repo.home }) });
    assert.equal(field(sectionOf(statusText, "Watcher"), "State"), "RUNNING");
    assert.match(field(statusText, "Last heartbeat") ?? "", /^\d+s ago/, "the record's recent heartbeat, not runtime.json's old one");
    let dashboard;
    for (let attempt = 0; attempt < 10 && !dashboard?.started; attempt += 1) dashboard = await startDashboardServer(repo.root, { port: 40_000 + Math.floor(Math.random() * 20_000) });
    try {
      const state = await (await fetch(`${dashboard.url}/api/state`)).json();
      assert.equal(state.watchRunning, true, "dashboard: watch running");
    } finally {
      await dashboard.close();
    }

    // 11. An external writer's runtime.json change survives (the watch has no stale copy to write back).
    await writeRuntimeState(repo.root, { ...(await readRuntimeState(repo.root)), qaResults: { "MANUAL_QA::external": { name: "external", kind: "MANUAL_QA", status: "PASS", command: "echo ok", startedAt: new Date().toISOString(), completedAt: new Date().toISOString() } } });
    await sleep(6_000);
    assert.ok((await readRuntimeState(repo.root)).qaResults?.["MANUAL_QA::external"], "external write kept");

    // 3. A .local/ plain file is a project change, as before.
    // (A finalize of gitignored-only changes is an idempotent duplicate — no
    // new history line — so the watch's own "auto: done" line is counted.)
    const autoDone = () => watch.out.stdout.split("auto: done").length - 1;
    const historyBefore = (await rawLines(historyPath)).length;
    const notesDoneBefore = autoDone();
    await writeFile(join(repo.root, ".local", "notes.md"), "# notes\nedited\n");
    await waitFor(() => watch.out.stdout.includes("change: .local/notes.md"), { what: ".local/notes.md seen" });
    await waitFor(async () => (await rawLines(historyPath)).length > historyBefore, { timeoutMs: 60_000, what: "finalize of the .local/ edit" });
    // The history line is written well before the finalize returns: wait for
    // its "auto: done" too, or step 6 counts this finalize as its own.
    await waitFor(() => autoDone() > notesDoneBefore, { timeoutMs: 60_000, what: "the .local/ edit's finalize returned" });

    // 6. A plain directory that becomes a nested clone while watched → rebuild;
    //    back to a plain directory → watched again.
    const late = join(repo.root, ".local", "late");
    await mkdir(join(late, "src"), { recursive: true });
    await writeFile(join(late, "src", "a.ts"), "export const a = 1;\n");
    const doneBefore = autoDone();
    await waitFor(() => watch.out.stdout.includes("change: .local/late"), { what: "plain directory watched" });
    await waitFor(() => autoDone() > doneBefore, { timeoutMs: 60_000, what: "finalize of the plain directory" });
    await repo.git(late, "init", "-q", "-b", "main");
    await writeFile(join(late, "src", "a.ts"), "export const a = 2;\n");
    await waitFor(() => /file watcher refreshed: \.local\/late\/ became a separate Git repository/.test(watch.out.stdout), { what: "rebuild after a new separate tree" });
    const doneAfterRebuild = autoDone();
    const changesAfterRebuild = watch.out.stdout.split("change: .local/late/").length;
    await writeFile(join(late, "src", "a.ts"), "export const a = 3;\n");
    await sleep(4_000);
    assert.equal(autoDone(), doneAfterRebuild, "edits in the new clone never finalize the main task");
    assert.equal(watch.out.stdout.split("change: .local/late/").length, changesAfterRebuild, "nor become project changes");
    const beforeBack = watch.out.stdout.split("change: .local/late/src/a.ts").length;
    await rm(join(late, ".git"), { recursive: true, force: true });
    await waitFor(() => /file watcher refreshed: \.local\/late\/ is no longer a separate Git tree/.test(watch.out.stdout), { what: "rebuild after the tree became plain" });
    await writeFile(join(late, "src", "a.ts"), "export const a = 4;\n");
    await waitFor(() => watch.out.stdout.split("change: .local/late/src/a.ts").length > beforeBack, { what: "plain again: watched" });
  } finally {
    watch.child.kill("SIGINT");
  }
  const exit = await watch.exited;
  assert.equal(exit.code, 0, `15: clean exit: ${watch.out.stderr.slice(-400)}`);
  assert.ok((await readWatchProcessRecord(repo.root)).stoppedAt, "the record says it stopped");
  assert.doesNotMatch(watch.out.stderr, /file watcher refresh failed/, watch.out.stderr.slice(-400));
});

// --- 12, 18: liveness rule, old and new watches ----------------------------------------------

test("12+18. one liveness rule: the record is the heartbeat; a pre-record watch's runtime.json heartbeat still counts", () => {
  const now = Date.parse("2026-11-17T00:00:00.000Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  const record = (extra = {}) => ({ schemaVersion: 1, pid: 4242, cliVersion: "0.13.0", build: { module: "/x" }, startedAt: ago(600_000), heartbeatAt: ago(3_000), gitObserver: { enabled: false, consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 }, ...extra });
  const alive = () => true;

  const current = assessWatcher({ now, runtime: { watchHeartbeatAt: ago(10 * 60_000) }, record: record(), isAlive: alive }).assessment;
  assert.equal(current.state, "RUNNING", "this build: fresh record, old runtime heartbeat");
  assert.equal(current.heartbeatAt, ago(3_000), "the newer heartbeat is reported");

  const legacy = assessWatcher({ now, runtime: { watchHeartbeatAt: ago(2_000) } }).assessment;
  assert.equal(legacy.state, "RUNNING", "an older watch without a record");
  assert.equal(legacy.heartbeatAt, ago(2_000));

  assert.equal(assessWatcher({ now, runtime: { watchHeartbeatAt: ago(10 * 60_000) }, record: record({ heartbeatAt: ago(40_000) }), isAlive: alive }).assessment.state, "STOPPED", "a record not refreshed for 30 s");
  assert.equal(assessWatcher({ now, runtime: { watchHeartbeatAt: ago(10 * 60_000) }, record: record(), isAlive: () => false }).assessment.state, "STOPPED", "its pid is gone");
  assert.equal(assessWatcher({ now, runtime: {}, record: record({ stoppedAt: ago(1_000) }), isAlive: alive }).assessment.state, "STOPPED", "a clean stop");
  assert.equal(assessWatcher({ now, runtime: {} }).assessment.state, "UNKNOWN");
});

// --- 13, 14: low disk ---------------------------------------------------------------------------

test("13. ENOSPC on the heartbeat write: the record stays intact and readable, no temp file, Write Health says disk-full, the next write recovers (EACCES: same path, category permission)", async () => {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "project");
  await mkdir(join(root, ".devguard", "state"), { recursive: true });
  resetWriteHealthForTests();
  const base = { schemaVersion: 1, pid: process.pid, cliVersion: "0.13.0", build: { module: "/x" }, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), gitObserver: { enabled: false, consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 } };
  await writeWatchProcessRecord(root, base);
  const recordPath = join(root, devguardPaths.watchProcess);
  const before = await readFile(recordPath, "utf8");
  const fsp = require("node:fs/promises");
  for (const [code, category] of [["ENOSPC", "disk-full"], ["EACCES", "permission"]]) {
    const ops = {
      writeFile: async (path, content) => {
        await fsp.writeFile(path, content.slice(0, 10)); // a partly written temp, then the failure
        throw errnoError(code);
      },
      stat: fsp.stat,
      rename: fsp.rename,
      unlink: fsp.unlink
    };
    await assert.rejects(writeWatchProcessRecord(root, { ...base, heartbeatAt: new Date().toISOString() }, { ops, sleep: async () => {} }), { code });
    assert.equal(await readFile(recordPath, "utf8"), before, `${code}: record untouched`);
    assert.ok(await readWatchProcessRecord(root), `${code}: still readable`);
    assert.deepEqual((await readdir(join(root, ".devguard", "state"))).filter((name) => name.endsWith(".tmp")), [], `${code}: no temp left`);
    assert.equal(getWriteHealth().failing.find((entry) => entry.path === recordPath)?.category, category);
    assert.equal(isWriteBackingOff(recordPath, 5_000), true, `${code}: the watch backs off instead of retrying every tick`);
  }
  await writeWatchProcessRecord(root, { ...base, heartbeatAt: new Date().toISOString() });
  assert.equal(getWriteHealth().failing.length, 0, "recovered by the next successful write");
  assert.notEqual(await readFile(recordPath, "utf8"), before);
});

test("13+14. ENOSPC mid-append: nothing is reported stored, the observer's cursor stays, the torn fragment never swallows the next event, recovery records it once", async () => {
  const repo = await fixtureRepo();
  await repo.git(repo.linked, "commit", "-q", "--allow-empty", "-m", "linked work");
  const head = await repo.git(repo.linked, "rev-parse", "HEAD");
  const ledger = join(repo.root, devguardPaths.projectEvents);
  await appendProjectEvents(repo.root, [{ type: "USER_DECISION", provenance: "USER", payload: { decision: "keep" } }]).catch(() => undefined);
  const fsp = require("node:fs/promises");
  const realAppend = fsp.appendFile;
  const torn = mock.method(fsp, "appendFile", async (path, content, ...rest) => {
    if (String(path).endsWith("task-events.jsonl")) {
      await realAppend(path, String(content).slice(0, 40), ...rest);
      throw errnoError("ENOSPC");
    }
    return realAppend(path, content, ...rest);
  });
  syncBuiltinESMExports();
  const observer = new GitObserver(repo.root, {});
  try {
    await assert.rejects(() => observer.poll(), { code: "ENOSPC" });
    assert.equal(observer.gitState, undefined, "nothing applied in memory: the cursor did not advance");
  } finally {
    torn.mock.restore();
    syncBuiltinESMExports();
  }
  const text = await readFile(ledger, "utf8");
  assert.ok(!text.endsWith("\n"), "the failed append left a torn tail (what ENOSPC does)");
  assert.ok(!text.includes(head), "the commit is not in the ledger");

  const retried = await observer.poll();
  assert.ok(retried.written, "recovered: written");
  const events = await readProjectEvents(repo.root);
  const commits = events.filter((event) => event.type === "GIT_ACTIVITY_OBSERVED" && event.payload.activity === "COMMITS_ADDED" && JSON.stringify(event.payload).includes(head));
  assert.equal(commits.length, 1, "the commit is recorded exactly once, intact after the torn fragment");
  assert.equal((await observer.poll()).events.length, 0, "nothing re-recorded");
  // A task event appended after another torn tail is intact too.
  await writeFile(ledger, `${await readFile(ledger, "utf8")}{"schemaVersion":1,"type":"TORN`);
  const [stamped] = await appendProjectEvents(repo.root, [{ type: "USER_DECISION", provenance: "USER", payload: { decision: "after-torn" } }]);
  assert.ok((await readProjectEvents(repo.root)).some((event) => event.eventId === stamped.eventId), "the event after a torn line is stored, not glued onto it");
});

// --- 19 ---------------------------------------------------------------------------------------------

test("19. the developer checkout is untouched by this file's children", async () => {
  const devAfter = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));
  assert.deepEqual(devAfter, devBefore);
});
