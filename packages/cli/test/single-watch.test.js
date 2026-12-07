// Single Watch Architecture: `dev-guard watch` with no flags is all a user
// runs. The Git Observer is on by default (main + linked worktrees, commits,
// branch switches, HEAD rewrites), uncommitted changes of separate worktrees
// are found by a bounded `git status` on change signals, observations never
// become a task / completion / validation, one watch per project, and the
// added watches never cause an EMFILE.
//
// Every CLI / watch child gets fixtureEnv() (no INIT_CWD leak into the
// developer checkout) and its own HOME.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { GitObserver, assertReadOnlyGitArgs, parseStatusPorcelain } from "../dist/git-observer.js";
import { GitWatchLoop, UncommittedPlanner, WorktreeChangeSignals, isSignalNoise } from "../dist/git-watch.js";
import { applyGitActivity, projectGitActivity } from "../dist/git-activity.js";
import { agentGitActivity, gitStatusLines, observationScope, devguardTaskState } from "../dist/git-activity-status.js";
import { acquireWatchLock, assessGitObserver, installedBuild, processStartedAt } from "../dist/watch-process.js";
import { foldEvents, readProjectEvents } from "../dist/project-state.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const PREFIX = "devguard-single-watch-";

const cleanup = [];
const children = new Set();
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, { timeoutMs = 30_000, intervalMs = 100, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`waitFor: ${what} never became true`);
    await sleep(intervalMs);
  }
}

const gitIdentity = { GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };

/**
 * main repo + `.local/agent` (linked, under a gitignored folder — a PC agent's
 * scratch tree) + a linked worktree outside the project (what a web agent's
 * "Local Work" checks out on this Mac). Config makes the bare `dev-guard
 * watch` headless and quick to settle.
 */
async function fixture({ linked = 1, outside = true, mainDirs = 0, linkedDirs = 0, config = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { build: "true", test: "true" } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n");
  for (let index = 0; index < mainDirs; index += 1) await mkdir(join(root, "src", "tree", `d${index}`), { recursive: true });
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  const worktrees = {};
  await mkdir(join(root, ".local"), { recursive: true });
  for (let index = 0; index < linked; index += 1) {
    const name = index === 0 ? "agent" : `agent-${index}`;
    const path = join(root, ".local", name);
    await git(root, "worktree", "add", "-q", path, "-b", `local-${index}`);
    for (let dir = 0; dir < linkedDirs; dir += 1) await mkdir(join(path, "data", `d${dir}`), { recursive: true });
    worktrees[name] = path;
  }
  if (outside) {
    worktrees.outside = join(parent, `${PREFIX}web-wt`);
    await git(root, "worktree", "add", "-q", worktrees.outside, "-b", "web-branch");
  }
  await mkdir(join(root, ".devguard"), { recursive: true });
  await writeFile(join(root, ".devguard", "config.json"), `${JSON.stringify({ watch: { dashboard: false, stableAfter: 1, autoCompleteDelay: 1, ...config } }, null, 2)}\n`);
  return { parent, root, home, git, worktrees, ledger: join(root, devguardPaths.projectEvents) };
}

function spawnWatch(repo, { args = [], env = {}, nodeArgs = [] } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, CLI, "watch", ...args], {
    cwd: repo.root,
    env: fixtureEnv({ HOME: repo.home, BROWSER: "echo", DEV_GUARD_GIT_POLL_MS: "200", ...env }),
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

/** SIGINT once the watch runs (0); during its startup it releases its lock and exits 130. Either is a clean stop. */
async function stopWatch(watch) {
  if (watch.child.exitCode !== null) return;
  watch.child.kill("SIGINT");
  const result = await Promise.race([watch.exited, sleep(15_000).then(() => ({ code: "TIMEOUT" }))]);
  assert.ok(result.code === 0 || result.code === 130, `watch exits cleanly on SIGINT, got ${JSON.stringify(result)} (stderr: ${watch.out.stderr.slice(-400)})`);
}

const rawLines = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean);
const gitEvents = async (root) => (await readProjectEvents(root)).filter((event) => event.type === "GIT_ACTIVITY_OBSERVED");
const ofKind = (events, activity, path) => events.filter((event) => event.payload.activity === activity && (path === undefined || event.payload.worktree.path === path));
const nonGitLines = async (ledger) => (await rawLines(ledger)).filter((line) => !line.includes('"GIT_ACTIVITY_OBSERVED"'));
const readRecord = async (root) => JSON.parse(await readFile(join(root, devguardPaths.watchProcess), "utf8").catch(() => "null"));
const readyRecord = (root) => waitFor(async () => Boolean((await readRecord(root))?.fileWatcher?.readyAt), { what: "file watcher ready" });
const historyLines = (root) => rawLines(join(root, devguardPaths.history));
const OUTSIDE = `<outside>/${PREFIX}web-wt`;

// --- the real thing -----------------------------------------------------------------

test("1-7. bare `dev-guard watch`: Git Observer on, main edit auto-finalizes, web/PC worktree edits seen uncommitted then committed, never a task", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const watch = spawnWatch(repo); // 1. no flags at all
  try {
    // 1. Git Observer on by default; main + both linked worktrees found.
    await waitFor(async () => ofKind(await gitEvents(repo.root), "WORKTREE_DISCOVERED").length === 3, { timeoutMs: 60_000, what: "3 worktrees discovered" });
    assert.match(watch.out.stdout, /Git observer: on/);
    assert.doesNotMatch(watch.out.stdout + watch.out.stderr, /--git-observer/, "no flag is asked for");
    await readyRecord(repo.root);
    const record = await readRecord(repo.root);
    assert.equal(record.gitObserver.enabled, true);
    assert.ok(record.gitObserver.uncommitted, "uncommitted checks reported");
    await waitFor(async () => (await readRecord(repo.root)).gitObserver.uncommitted.checks >= 2, { what: "first look at both separate worktrees" });
    assert.equal(ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY").length, 0, "clean worktrees: nothing recorded");

    // 2 + 6. PC agent edits main source: the normal pending → auto-finalize path.
    const finalized = () => (watch.out.stdout.match(/auto: done — /g) ?? []).length;
    assert.equal(finalized(), 0);
    await writeFile(join(repo.root, "src", "app.ts"), "export const app = 2;\n");
    // (The first finalize of a fresh project also lists the files its first-run setup wrote.)
    await waitFor(() => finalized() === 1, { timeoutMs: 60_000, what: "main edit auto-finalized" });
    // The finalize's own ledger writes settle first.
    let taskLinesAfterMain = -1;
    await waitFor(async () => {
      const count = (await nonGitLines(repo.ledger)).length;
      const settled = count === taskLinesAfterMain;
      taskLinesAfterMain = count;
      return settled;
    }, { intervalMs: 700, what: "task ledger settled after the finalize" });

    // 3 + 4. Web agent edits the Mac worktree it works in, without committing: WORKTREE_DIRTY.
    await writeFile(join(repo.worktrees.outside, "web-change.ts"), "export const web = 1;\n");
    await writeFile(join(repo.worktrees.outside, "package.json"), "{\"changed\":true}\n");
    await waitFor(async () => ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", OUTSIDE).length === 1, { what: "web worktree uncommitted change observed" });
    const [dirty] = ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", OUTSIDE);
    assert.equal(dirty.payload.source, "GIT_STATUS");
    assert.equal(dirty.payload.mode, "LIVE", "seen happening, after the first look");
    assert.equal(dirty.payload.uncommitted.state, "DIRTY");
    assert.equal(dirty.payload.uncommitted.files, 2);
    assert.equal(dirty.payload.uncommitted.untracked, 1);
    assert.equal(dirty.payload.uncommitted.unstaged, 1);
    assert.deepEqual(dirty.payload.uncommitted.sample, ["package.json", "web-change.ts"]);
    assert.equal(dirty.taskId, undefined);
    assert.equal(dirty.lineageId, undefined);

    // PC agent's scratch tree under .local/: same, and not a main-task change.
    await writeFile(join(repo.worktrees.agent, "pc-change.ts"), "export const pc = 1;\n");
    await waitFor(async () => ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", ".local/agent").length === 1, { what: "PC worktree uncommitted change observed" });

    // Same edits again (contents only): the same set of changed paths — no new event.
    await writeFile(join(repo.worktrees.outside, "web-change.ts"), "export const web = 2;\n");
    await sleep(1500);
    assert.equal(ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", OUTSIDE).length, 1, "same changed paths: one observation");

    // 5. Web agent commits: COMMITS_ADDED (LIVE) and the dirty state ends (WORKTREE_CLEAN).
    await repo.git(repo.worktrees.outside, "add", "-A");
    await repo.git(repo.worktrees.outside, "commit", "-q", "-m", "web work");
    const sha = await repo.git(repo.worktrees.outside, "rev-parse", "HEAD");
    await waitFor(async () => ofKind(await gitEvents(repo.root), "COMMITS_ADDED", OUTSIDE).some((event) => event.payload.commits?.some((commit) => commit.sha === sha)), { what: "web commit recorded" });
    await waitFor(async () => ofKind(await gitEvents(repo.root), "WORKTREE_CLEAN", OUTSIDE).length === 1, { what: "web worktree clean after commit" });

    // 7. None of that Git activity touched a task: no finalize, no task/validation event, nothing pending.
    await sleep(2500); // > stableAfter + autoCompleteDelay
    assert.equal(finalized(), 1, "external Git activity never auto-finalizes");
    assert.equal((await nonGitLines(repo.ledger)).length, taskLinesAfterMain, "no task / validation event from observations");
    const runtime = JSON.parse(await readFile(join(repo.root, devguardPaths.runtime), "utf8"));
    assert.deepEqual(runtime.pendingChangedFiles ?? [], [], "worktree edits are never pending files of the main task");
    const folded = foldEvents(await readProjectEvents(repo.root));
    const view = projectGitActivity(folded.git);
    assert.equal(view.evidence, "OBSERVED");
    assert.equal(view.taskAssociation, "UNKNOWN");
    assert.deepEqual(view.uncommitted.map((entry) => entry.path), [".local/agent"], "only the still-dirty worktree");

    // `dev-guard status` tells it the same way, with the scope it cannot see.
    const { stdout } = await execFileAsync(process.execPath, [CLI, "status"], { cwd: repo.root, env: fixtureEnv({ HOME: repo.home }) });
    assert.match(stdout, /Uncommitted changes: 1 separate worktree\(s\)\n    - LINKED \.local\/agent: 1 file\(s\) — 1 untracked \(pc-change\.ts\)/);
    assert.match(stdout, /NOT_OBSERVABLE: Cloud-only work/);
    assert.match(stdout, /VERIFIED_ONLY: Task owner, QA PASS, deployment/);
    assert.match(stdout, /Evidence: OBSERVED/);
  } finally {
    await stopWatch(watch);
  }
  // 10. Clean stop: lock released, record says stopped.
  assert.equal(existsSync(join(repo.root, devguardPaths.watchLock)), false, "lock removed on exit");
  assert.ok((await readRecord(repo.root)).stoppedAt);
});

test("8+10. restart: pre-existing uncommitted changes recorded once (BACKFILL), a restarted watch adds no duplicate", { timeout: 150_000 }, async () => {
  const repo = await fixture({ outside: true });
  await writeFile(join(repo.worktrees.outside, "left-over.ts"), "x\n"); // made while no watch ran
  let watch = spawnWatch(repo);
  try {
    await waitFor(async () => ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", OUTSIDE).length === 1, { timeoutMs: 60_000, what: "left-over change found at start" });
    const [found] = ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", OUTSIDE);
    assert.equal(found.payload.mode, "BACKFILL", "found already there, not seen happening");
    assert.equal(found.provenance, "DERIVED");
    const folded = foldEvents(await readProjectEvents(repo.root));
    assert.equal(folded.git.worktrees.find((worktree) => worktree.path === OUTSIDE).lastActivityAt, undefined, "a first look does not date the worktree");
  } finally {
    await stopWatch(watch);
  }
  const gitLinesBefore = (await rawLines(repo.ledger)).filter((line) => line.includes('"GIT_ACTIVITY_OBSERVED"')).length;

  watch = spawnWatch(repo);
  try {
    await waitFor(async () => {
      const record = await readRecord(repo.root);
      return !record?.stoppedAt && record?.gitObserver?.polls >= 3 && record.gitObserver.uncommitted?.checks >= 2;
    }, { timeoutMs: 60_000, what: "restarted watch polled and checked both worktrees" });
    const gitLinesAfter = (await rawLines(repo.ledger)).filter((line) => line.includes('"GIT_ACTIVITY_OBSERVED"')).length;
    assert.equal(gitLinesAfter, gitLinesBefore, "restart: nothing re-recorded (discoveries, backfill, the same dirty state)");
    assert.equal((await readRecord(repo.root)).gitObserver.uncommitted.dirtyWorktrees, 1);
  } finally {
    await stopWatch(watch);
  }
});

test("one watch per project: a second watch refuses and leaves the first running; a dead holder's lock is taken over", { timeout: 120_000 }, async () => {
  const repo = await fixture({ outside: false });
  const first = spawnWatch(repo);
  try {
    await readyRecord(repo.root);
    const second = spawnWatch(repo);
    const result = await Promise.race([second.exited, sleep(20_000).then(() => ({ code: "TIMEOUT" }))]);
    assert.equal(result.code, 1, "the second watch exits on its own");
    assert.match(second.out.stderr, new RegExp(`another watch is already running for this project \\(pid ${first.child.pid}`));
    assert.match(second.out.stderr, /DevGuard never stops it for you/);
    assert.doesNotMatch(second.out.stdout, /Watching project/, "nothing was started");
    process.kill(first.child.pid, 0); // still alive
    const lock = JSON.parse(await readFile(join(repo.root, devguardPaths.watchLock), "utf8"));
    assert.equal(lock.pid, first.child.pid, "the first watch's lock is untouched");
    await sleep(500);
    assert.equal(first.child.exitCode, null);
  } finally {
    await stopWatch(first);
  }

  // A lock left by a process that is gone (SIGKILL, crash): taken over.
  await writeFile(join(repo.root, devguardPaths.watchLock), `${JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString() })}\n`);
  const third = spawnWatch(repo);
  try {
    await waitFor(() => /took over a stale watch lock — the previous watch \(pid 999999\) is gone/.test(third.out.stdout), { what: "stale lock taken over" });
    await waitFor(async () => {
      const record = await readRecord(repo.root);
      return record?.pid === third.child.pid && Boolean(record.fileWatcher?.readyAt);
    }, { what: "the new watch is up" });
  } finally {
    await stopWatch(third);
  }
  assert.equal(existsSync(join(repo.root, devguardPaths.watchLock)), false);

  // Ctrl+C while the watch is still starting: it leaves, and takes its lock with it.
  const early = spawnWatch(repo);
  await waitFor(() => existsSync(join(repo.root, devguardPaths.watchLock)), { what: "lock taken at start" });
  early.child.kill("SIGINT");
  const stopped = await early.exited;
  assert.ok(stopped.code === 130 || stopped.code === 0, `clean early stop: ${JSON.stringify(stopped)}`);
  assert.equal(existsSync(join(repo.root, devguardPaths.watchLock)), false, "no lock left behind");
});

test("9. many separate worktrees: no EMFILE, signal watches bounded; near the directory-watch cap they are not started and a periodic check still finds changes", { timeout: 180_000 }, async () => {
  // 12 linked worktrees × 40 directories each: kept out of the file watcher, one signal watch each (≤ 16).
  const repo = await fixture({ linked: 12, outside: false, linkedDirs: 40 });
  let watch = spawnWatch(repo);
  try {
    await waitFor(async () => (await readRecord(repo.root))?.gitObserver?.uncommitted?.checks >= 12, { timeoutMs: 90_000, what: "first look at 12 worktrees" });
    await readyRecord(repo.root);
    await waitFor(async () => (await readRecord(repo.root)).gitObserver.uncommitted.signalWatches === (process.platform === "darwin" || process.platform === "win32" ? 12 : 0), { what: "signal watches started" });
    const record = await readRecord(repo.root);
    assert.deepEqual(record.fileWatcher.errors, {}, "no watch registration error");
    assert.equal(record.fileWatcher.excluded.separateTrees, 12);
    assert.ok(record.fileWatcher.directories < 20, `separate worktrees are not traversed (${record.fileWatcher.directories} dirs)`);
    assert.doesNotMatch(watch.out.stderr, /EMFILE|ENOSPC/);
    await writeFile(join(repo.worktrees["agent-7"], "edit.ts"), "x\n");
    await waitFor(async () => ofKind(await gitEvents(repo.root), "WORKTREE_DIRTY", ".local/agent-7").length === 1, { what: "edit in worktree 7 observed" });
  } finally {
    await stopWatch(watch);
  }

  // Cap headroom: with the main tree past 85 % of a (simulated) 100-watch cap, no signal watch is added.
  const tight = await fixture({ linked: 2, outside: false, mainDirs: 90 });
  watch = spawnWatch(tight, { env: { DEV_GUARD_DIR_WATCH_LIMIT: "100", DEV_GUARD_UNCOMMITTED_FALLBACK_MS: "400" } });
  try {
    await readyRecord(tight.root);
    await waitFor(async () => (await readRecord(tight.root)).gitObserver.uncommitted?.checks >= 2, { what: "first look" });
    await sleep(1000);
    const record = await readRecord(tight.root);
    assert.equal(record.gitObserver.uncommitted.signalWatches, 0, "no headroom: no signal watch");
    assert.equal(record.gitObserver.uncommitted.mode, "periodic");
    await writeFile(join(tight.worktrees.agent, "edit.ts"), "x\n");
    await waitFor(async () => ofKind(await gitEvents(tight.root), "WORKTREE_DIRTY", ".local/agent").length === 1, { what: "periodic check found the edit" });
  } finally {
    await stopWatch(watch);
  }
});

test("opt-out stays explicit: --no-git-observer, DEV_GUARD_GIT_OBSERVER=0 and watch.gitObserver=false; --git-observer still accepted", { timeout: 120_000 }, async () => {
  const cases = [
    { args: ["--no-git-observer"], env: {}, config: {}, enabled: false, line: /Git observer: off \(--no-git-observer\)/ },
    { args: [], env: { DEV_GUARD_GIT_OBSERVER: "0" }, config: {}, enabled: false, line: /Git observer: off \(DEV_GUARD_GIT_OBSERVER=0\)/ },
    { args: [], env: {}, config: { gitObserver: false }, enabled: false, line: /Git observer: off \(watch\.gitObserver=false\)/ },
    { args: ["--git-observer"], env: { DEV_GUARD_GIT_OBSERVER: "1" }, config: { gitObserver: false }, enabled: true, line: /Git observer: on/ }
  ];
  for (const entry of cases) {
    const repo = await fixture({ outside: false, config: entry.config });
    const watch = spawnWatch(repo, { args: entry.args, env: entry.env });
    try {
      await readyRecord(repo.root);
      await waitFor(() => entry.line.test(watch.out.stdout), { what: `${JSON.stringify(entry)} start line` });
      assert.equal((await readRecord(repo.root)).gitObserver.enabled, entry.enabled);
      if (!entry.enabled) {
        await sleep(800);
        assert.equal((await gitEvents(repo.root)).length, 0, "off: nothing observed");
      }
    } finally {
      await stopWatch(watch);
    }
  }
});

test("Ctrl+C right when startup hands over to the running watch is never lost: the SIGINT/SIGTERM listener is never removed, and the stop is real (exit 0, lock released, record stopped)", { timeout: 120_000 }, async () => {
  // A signal libuv has caught is dispatched to the handle that was listening
  // then; Node closes that handle when the listener count reaches 0. Swapping
  // the startup listener for the shutdown listener (remove, then add) in one
  // turn therefore dropped a Ctrl+C that arrived in that turn and the watch
  // kept running (seen under full-suite load: SIGINT → no exit after 15 s).
  // The preload records every moment the count reaches 0 while the process
  // is not exiting — deterministic, no timing involved.
  const repo = await fixture({ outside: false });
  const log = join(repo.parent, "signal-listeners.log");
  const preload = join(repo.parent, "signal-listeners.mjs");
  await writeFile(preload, [
    'import { appendFileSync } from "node:fs";',
    `const log = ${JSON.stringify(log)};`,
    "let exiting = false;",
    'process.once("exit", () => { exiting = true; });',
    'process.on("newListener", (event) => { if (event === "SIGINT" || event === "SIGTERM") appendFileSync(log, `add ${event}\\n`); });',
    'process.on("removeListener", (event) => { if ((event === "SIGINT" || event === "SIGTERM") && !exiting && process.listenerCount(event) === 0) appendFileSync(log, `dropped ${event}\\n`); });',
    ""
  ].join("\n"));
  const watch = spawnWatch(repo, { args: ["--git-observer"], nodeArgs: ["--import", preload] });
  await readyRecord(repo.root);
  await waitFor(() => /Git observer: on/.test(watch.out.stdout), { what: "start line" });
  watch.child.kill("SIGINT");
  const result = await Promise.race([watch.exited, sleep(15_000).then(() => ({ code: "TIMEOUT" }))]);
  if (result.code === "TIMEOUT") watch.child.kill("SIGKILL");
  assert.equal(result.code, 0, `stopped by the shutdown path: ${JSON.stringify(result)} ${watch.out.stderr.slice(-400)}`);
  const entries = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  assert.ok(entries.includes("add SIGINT") && entries.includes("add SIGTERM"), `listeners registered: ${entries.join(", ")}`);
  assert.deepEqual(entries.filter((entry) => entry.startsWith("dropped")), [], "the signal listener count never reached 0 while the watch ran");
  // The stop is real, not only an exit code.
  assert.match(watch.out.stdout, /dev-guard watch stopped/);
  assert.equal(existsSync(join(repo.root, devguardPaths.watchLock)), false, "lock released");
  assert.ok((await readRecord(repo.root)).stoppedAt, "the process record says it stopped");
});

test("Ctrl+C once the record says READY is a real stop (exit 0, Git observer stopped, record stopped) even while startup is still printing — 130 only before the watch runs", { timeout: 120_000 }, async () => {
  // The record (with fileWatcher.readyAt) was written, and the watcher's
  // ready callback could write readyAt, while the end of startup still
  // awaited printState's file reads — and Ctrl+C only reached shutdown()
  // after those. A Ctrl+C in that window took the startup-cancel path:
  // exit 130, Git observer not stopped, record never marked stopped (seen
  // once under full-suite load in the handover test above). The preload
  // holds that window open — the first runtime.json read after this
  // process's record exists waits until the test has sent SIGINT — so the
  // order is fixed, not a matter of load.
  const repo = await fixture({ outside: false });
  const log = join(repo.parent, "startup-window.log");
  const release = join(repo.parent, "startup-window.release");
  const preload = join(repo.parent, "startup-window.mjs");
  await writeFile(preload, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    `const log = ${JSON.stringify(log)};`,
    `const release = ${JSON.stringify(release)};`,
    `const record = ${JSON.stringify(join(repo.root, devguardPaths.watchProcess))};`,
    "const readFile = fs.promises.readFile;",
    "let held = false;",
    "fs.promises.readFile = async function (path, ...rest) {",
    '  if (!held && typeof path === "string" && path.endsWith("/.devguard/runtime.json") && fs.existsSync(record)) {',
    "    held = true;",
    '    fs.appendFileSync(log, "held\\n");',
    "    const deadline = Date.now() + 20_000;",
    "    while (!fs.existsSync(release) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));",
    '    fs.appendFileSync(log, "released\\n");',
    "  }",
    "  return readFile.call(this, path, ...rest);",
    "};",
    "syncBuiltinESMExports();",
    ""
  ].join("\n"));
  const watch = spawnWatch(repo, { nodeArgs: ["--import", preload] });
  try {
    await waitFor(async () => (await readFile(log, "utf8").catch(() => "")).includes("held"), { what: "startup held in its last await" });
    await waitFor(async () => {
      const record = await readRecord(repo.root);
      return record?.pid === watch.child.pid && Boolean(record.fileWatcher?.readyAt);
    }, { what: "this watch's record says READY" });
    assert.match(watch.out.stdout, /Git observer: on/);
    watch.child.kill("SIGINT");
    // Let startup go on only after the signal had a chance to be dispatched.
    await sleep(300);
    await writeFile(release, "");
    const result = await Promise.race([watch.exited, sleep(15_000).then(() => ({ code: "TIMEOUT" }))]);
    if (result.code === "TIMEOUT") watch.child.kill("SIGKILL");
    assert.equal(result.code, 0, `a stop after READY is shutdown(), not a startup cancel: ${JSON.stringify(result)} ${watch.out.stderr.slice(-400)}`);
  } finally {
    await writeFile(release, "").catch(() => undefined);
    if (watch.child.exitCode === null && watch.child.signalCode === null) watch.child.kill("SIGKILL");
  }
  assert.match(watch.out.stdout, /dev-guard watch stopped/);
  assert.equal(existsSync(join(repo.root, devguardPaths.watchLock)), false, "lock released");
  const record = await readRecord(repo.root);
  assert.equal(record.pid, watch.child.pid);
  assert.ok(record.stoppedAt, "the record says it stopped — no later heartbeat overwrote it");
  assert.equal(record.gitObserver.enabled, true);
});

// --- units ----------------------------------------------------------------------------

test("git status parsing: counts, conflicts, bounded sample, digest of paths and codes only", () => {
  const output = ["M  staged.ts", " M unstaged.ts", "MM both.ts", "?? new.ts", "UU conflict.ts", ""].join("\0");
  const summary = parseStatusPorcelain(output);
  assert.equal(summary.state, "DIRTY");
  assert.equal(summary.files, 5);
  assert.equal(summary.staged, 2);
  assert.equal(summary.unstaged, 2);
  assert.equal(summary.untracked, 1);
  assert.equal(summary.conflicted, 1);
  assert.deepEqual(summary.sample, ["both.ts", "conflict.ts", "new.ts", "staged.ts", "unstaged.ts"]);
  assert.equal(parseStatusPorcelain(["?? new.ts", "M  staged.ts", " M unstaged.ts", "MM both.ts", "UU conflict.ts", ""].join("\0")).digest, summary.digest, "order-independent");
  assert.notEqual(parseStatusPorcelain(" M unstaged.ts\0").digest, parseStatusPorcelain("M  unstaged.ts\0").digest, "a staged change is a new state");
  assert.deepEqual(parseStatusPorcelain(""), { state: "CLEAN", files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, digest: "clean" });
  const many = Array.from({ length: 30 }, (_, index) => `?? f${String(index).padStart(2, "0")}.ts`).join("\0");
  assert.equal(parseStatusPorcelain(many).sample.length, 8);
  assert.equal(parseStatusPorcelain(many).files, 30);
  // Only the machine-readable form is allowed through the read-only gate.
  assert.doesNotThrow(() => assertReadOnlyGitArgs(["status", "--porcelain=v1", "-z"]));
  assert.throws(() => assertReadOnlyGitArgs(["status"]), /porcelain/);
});

test("fold: dirty observations dedupe by changed-path set; CLEAN only ends an observed dirty state; never a task fact", () => {
  const worktree = { key: "r/wt", repo: "r", kind: "LINKED", path: ".local/agent" };
  const dirty = (digest, activityId, mode = "LIVE") => ({ activity: "WORKTREE_DIRTY", mode, activityId, worktree, observedAt: "2026-11-17T00:00:00.000Z", source: "GIT_STATUS", count: 1, uncommitted: { state: "DIRTY", files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, sample: ["a.ts"], digest } });
  const clean = (activityId) => ({ activity: "WORKTREE_CLEAN", mode: "LIVE", activityId, worktree, observedAt: "2026-11-17T00:01:00.000Z", source: "GIT_STATUS", count: 0, uncommitted: { state: "CLEAN", files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, digest: "clean" } });
  let git = applyGitActivity(undefined, { activity: "WORKTREE_DISCOVERED", mode: "BACKFILL", activityId: "ga_d", worktree, observedAt: "2026-11-17T00:00:00.000Z", source: "WORKTREE_LIST", status: "PRESENT" }, "ev_d");
  git = applyGitActivity(git, clean("ga_c0"), "ev_c0");
  assert.equal(git.recent.length, 1, "clean without an observed dirty state: no news");
  git = applyGitActivity(git, dirty("aaa", "ga_1"), "ev_1");
  git = applyGitActivity(git, dirty("aaa", "ga_2"), "ev_2");
  assert.equal(git.counts.uncommitted, 1, "same changed paths under another id (restart): one observation");
  git = applyGitActivity(git, dirty("bbb", "ga_3"), "ev_3");
  assert.equal(git.counts.uncommitted, 2);
  git = applyGitActivity(git, clean("ga_4"), "ev_4");
  git = applyGitActivity(git, clean("ga_5"), "ev_5");
  assert.equal(git.recent.filter((entry) => entry.activity === "WORKTREE_CLEAN").length, 1);
  const view = projectGitActivity(git);
  assert.deepEqual(view.uncommitted, [], "clean now");
  assert.equal(view.taskAssociation, "UNKNOWN");
  assert.equal(view.evidence, "OBSERVED");
  // Old folds (checkpoints before this build) have no `uncommitted` count.
  const legacy = structuredClone(git);
  delete legacy.counts.uncommitted;
  assert.equal(projectGitActivity(legacy).counts.uncommitted, 0);
});

test("planner: first look, then only on a signal, an index move or the fallback cadence; a signal during the probe is kept", async () => {
  const dir = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(dir);
  const indexPath = join(dir, "index");
  await writeFile(indexPath, "1");
  let now = 1_000_000;
  const signals = new WorktreeChangeSignals({ enabled: true, now: () => now, watch: () => ({ on() {}, close() {} }) });
  const planner = new UncommittedPlanner(signals, { fallbackMs: 60_000, safetyMs: 600_000, now: () => now });
  const worktree = { key: "r/a", kind: "LINKED", status: "PRESENT", absPath: dir, indexPath };
  const main = { key: "r/main", kind: "MAIN", status: "PRESENT", absPath: dir, indexPath };
  assert.deepEqual([...(await planner.due([worktree, main]))], ["r/a"], "first look; MAIN is the file watcher's");
  await planner.probed([worktree], ["r/a"], now);
  signals.sync([worktree]);
  assert.equal(signals.covers("r/a"), true);
  now += 30_000;
  assert.equal((await planner.due([worktree])).size, 0, "nothing signalled: not due");
  // A signal watch that could not start at the first look (no headroom while the file watcher scans)
  // did not see edits made since: when it finally starts, one more look on the next tick.
  let headroom = false;
  const late = new WorktreeChangeSignals({ enabled: true, now: () => now, canAdd: () => headroom, watch: () => ({ on() {}, close() {} }) });
  const latePlanner = new UncommittedPlanner(late, { fallbackMs: 300_000, safetyMs: 600_000, now: () => now });
  await latePlanner.due([worktree]);
  await latePlanner.probed([worktree], ["r/a"], now);
  late.sync([worktree]);
  assert.equal(late.covers("r/a"), false);
  now += 30_000;
  headroom = true;
  late.sync([worktree]);
  assert.equal(late.covers("r/a"), true);
  assert.equal((await latePlanner.due([worktree])).size, 1, "postponed watch started: one more look, not after fallbackMs");
  await latePlanner.probed([worktree], ["r/a"], now);
  late.sync([worktree]);
  assert.equal((await latePlanner.due([worktree])).size, 0, "only once");
  await writeFile(indexPath, "22");
  assert.equal((await planner.due([worktree])).size, 1, "index moved (git add / commit / checkout)");
  await planner.probed([worktree], ["r/a"], now);
  // A signal that arrives while git status runs survives the probe.
  const started = now;
  now += 10;
  signals["marked"].set("r/a", now);
  await planner.probed([worktree], ["r/a"], started);
  assert.equal((await planner.due([worktree])).size, 1, "edit during the probe: looked at next tick");
  await planner.probed([worktree], ["r/a"], now);
  assert.equal((await planner.due([worktree])).size, 0);
  now += 600_000;
  assert.equal((await planner.due([worktree])).size, 1, "safety re-check with a live signal watch");
  // Without a signal watch: the fallback cadence.
  const periodic = new UncommittedPlanner(new WorktreeChangeSignals({ enabled: false }), { fallbackMs: 60_000, now: () => now });
  await periodic.probed([worktree], ["r/a"], now);
  now += 59_000;
  assert.equal((await periodic.due([worktree])).size, 0);
  now += 1_000;
  assert.equal((await periodic.due([worktree])).size, 1);
  assert.equal(isSignalNoise("node_modules/x/index.js"), true);
  assert.equal(isSignalNoise(".git/index"), true);
  assert.equal(isSignalNoise("src/app.ts"), false);
});

test("observer: git status only where asked, at most 4 per poll, MAIN never; a probe failure records nothing", async () => {
  const repo = await fixture({ linked: 6, outside: false });
  for (const path of Object.values(repo.worktrees)) await writeFile(join(path, "wip.ts"), "x\n");
  await writeFile(join(repo.root, "src", "main-wip.ts"), "x\n");
  const observer = new GitObserver(repo.root, { initialState: null, dryRun: true });
  const first = await observer.poll({ probe: () => true });
  assert.equal(first.uncommitted.length, 4, "bounded per poll");
  assert.ok(first.uncommitted.every((entry) => entry.kind === "LINKED"), "MAIN is never probed");
  assert.equal(ofKind(first.events, "WORKTREE_DIRTY").length, 4);
  assert.ok(ofKind(first.events, "WORKTREE_DIRTY").every((event) => event.payload.mode === "BACKFILL"));
  const none = await observer.poll({ probe: () => false });
  assert.equal(none.uncommitted.length, 0, "not due: no git status");
  const plain = await observer.poll();
  assert.equal(plain.uncommitted.length, 0, "no probe given: commits and HEAD only");
});

test("scope and wording: NOT_OBSERVABLE for cloud-only work, VERIFIED_ONLY for task facts, uncommitted in status / agent block", () => {
  const now = Date.parse("2026-11-17T12:00:00.000Z");
  const record = {
    schemaVersion: 1,
    pid: process.pid,
    cliVersion: installedBuild().version,
    build: { module: installedBuild().module, builtAt: installedBuild().builtAt },
    startedAt: new Date(now - 60_000).toISOString(),
    heartbeatAt: new Date(now - 1_000).toISOString(),
    gitObserver: { enabled: true, intervalMs: 30_000, startedAt: new Date(now - 60_000).toISOString(), lastPollAt: new Date(now - 5_000).toISOString(), lastCheckAt: new Date(now - 5_000).toISOString(), consecutiveFailures: 0, failures: 0, polls: 3, eventsWritten: 4, uncommitted: { mode: "fs-events", signalWatches: 2, checks: 3, dirtyWorktrees: 1 } },
    fileWatcher: { backend: "chokidar", startedAt: new Date(now - 60_000).toISOString(), readyAt: new Date(now - 55_000).toISOString(), readyMs: 500, directories: 12, errors: {}, excluded: { caches: 0, userPaths: [], separateTrees: 2 } }
  };
  const assessment = assessGitObserver({ now, runtime: {}, record, installed: installedBuild(), isAlive: () => true });
  const scope = observationScope(assessment);
  assert.equal(scope.find((entry) => entry.scope.startsWith("Cloud-only")).state, "NOT_OBSERVABLE");
  assert.equal(scope.find((entry) => entry.scope.startsWith("Task owner")).state, "VERIFIED_ONLY");
  assert.equal(scope.find((entry) => entry.scope.startsWith("Separate worktrees: uncommitted")).state, "OBSERVED");
  const off = assessGitObserver({ now, runtime: {}, record: { ...record, gitObserver: { enabled: false, consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 } }, installed: installedBuild(), isAlive: () => true });
  assert.equal(off.observer.state, "DISABLED");
  assert.match(off.observer.reason, /--no-git-observer, DEV_GUARD_GIT_OBSERVER=0 or watch\.gitObserver=false/);
  assert.equal(observationScope(off).find((entry) => entry.scope.startsWith("Separate worktrees: uncommitted")).state, "DISABLED");

  const worktree = { key: "r/wt", repo: "r", kind: "LINKED", path: ".local/agent" };
  let git = applyGitActivity(undefined, { activity: "WORKTREE_DISCOVERED", mode: "BACKFILL", activityId: "ga_d", worktree, observedAt: new Date(now - 60_000).toISOString(), source: "WORKTREE_LIST", status: "PRESENT" }, "ev_d");
  git = applyGitActivity(git, { activity: "WORKTREE_DIRTY", mode: "LIVE", activityId: "ga_1", worktree, observedAt: new Date(now - 10_000).toISOString(), source: "GIT_STATUS", count: 2, uncommitted: { state: "DIRTY", files: 2, staged: 1, unstaged: 0, untracked: 1, conflicted: 0, sample: ["a.ts", "b.ts"], digest: "x" } }, "ev_1");
  const view = projectGitActivity(git);
  assert.equal(view.activityCount, 0, "no commit / switch / rewrite");
  const agent = agentGitActivity(view, assessment, now);
  assert.ok(agent, "uncommitted work alone is worth telling the next agent");
  assert.equal(agent.evidence, "OBSERVED");
  assert.equal(agent.taskAssociation, "UNKNOWN");
  assert.deepEqual(agent.uncommitted, ["LINKED .local/agent: 2 file(s) — 1 staged, 1 untracked (a.ts, b.ts), seen 10s ago"]);
  const lines = gitStatusLines(assessment, view, devguardTaskState(undefined), now).join("\n");
  assert.match(lines, /Uncommitted checks: on edit signals \(2 worktree watch\(es\)\); 3 check\(s\)/);
  assert.match(lines, /Latest activity: 2026-11-17T11:59:50\.000Z — WORKTREE_DIRTY ×2 in \.local\/agent \(LIVE\)/);
  assert.match(lines, /Git activity above is not part of this task's progress, completion or validation\./);
});

test("lock: exclusive, released only by its holder, never signals another process", async () => {
  const root = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(root);
  const first = await acquireWatchLock(root, { pid: 4242, isAlive: (pid) => pid === 4242 });
  assert.equal(first.acquired, true);
  const second = await acquireWatchLock(root, { pid: 4343, isAlive: (pid) => pid === 4242 });
  assert.equal(second.acquired, false, "a starting holder (grace period) keeps the lock");
  assert.equal(second.holder.pid, 4242);
  // Holder alive but silent past the grace period (a hung or suspended watch): it keeps the lock.
  const lockedAt = Date.parse(JSON.parse(await readFile(join(root, devguardPaths.watchLock), "utf8")).startedAt);
  const later = Date.now() + 120_000;
  const hung = await acquireWatchLock(root, { pid: 4343, now: () => later, isAlive: () => true, processStartedAt: () => lockedAt - 5_000 });
  assert.equal(hung.acquired, false, "a live, silent holder that is the lock's own process is never replaced");
  assert.equal(hung.holder.pid, 4242);
  assert.match(hung.holder.reason, /pid 4242 is alive but has not reported for \d+s — it may be hung or suspended; DevGuard never stops it/);
  const unknown = await acquireWatchLock(root, { pid: 4343, now: () => later, isAlive: () => true, processStartedAt: () => undefined });
  assert.equal(unknown.acquired, false, "an identity that cannot be read keeps the lock");
  const sameSecond = await acquireWatchLock(root, { pid: 4343, now: () => later, isAlive: () => true, processStartedAt: () => lockedAt + 1_000 });
  assert.equal(sameSecond.acquired, false, "lstart's one-second resolution is not a reused pid");
  // Only a pid provably reused (its process started after the lock was written) is taken over, not signalled.
  const third = await acquireWatchLock(root, { pid: 4343, now: () => later, isAlive: () => true, processStartedAt: () => lockedAt + 60_000 });
  assert.equal(third.acquired, true);
  assert.match(third.tookOver, /pid 4242 now belongs to a process started .* — a reused pid, not the watch/);
  await first.release(); // not its lock any more: left alone
  assert.equal(JSON.parse(await readFile(join(root, devguardPaths.watchLock), "utf8")).pid, 4343);
  await third.release();
  assert.equal(await stat(join(root, devguardPaths.watchLock)).then(() => true, () => false), false);

  // An older-build watch: no lock, no record of its own, a fresh runtime.json heartbeat —
  // even with a stale record left by an earlier watch of this build.
  await writeFile(join(root, devguardPaths.runtime), `${JSON.stringify({ watchHeartbeatAt: new Date().toISOString() })}\n`);
  await writeFile(join(root, devguardPaths.watchProcess), `${JSON.stringify({ schemaVersion: 1, pid: 5151, cliVersion: "0.12.0", build: { module: "x" }, startedAt: new Date(Date.now() - 3_600_000).toISOString(), heartbeatAt: new Date(Date.now() - 3_000_000).toISOString(), gitObserver: { enabled: true, consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 } })}\n`);
  const legacy = await acquireWatchLock(root, { pid: 6161, isAlive: (pid) => pid === 5151 });
  assert.equal(legacy.acquired, false);
  assert.match(legacy.holder.reason, /a watch of an older build is running/);
  assert.equal(existsSync(join(root, devguardPaths.watchLock)), false, "refused before taking the lock");
});

test("lock: a live holder past 60 s of silence keeps the lock; only a real reused pid is released", { skip: process.platform === "win32" }, async () => {
  // A real process stands in for the holder (it is only ever probed, never signalled by DevGuard).
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  after(() => holder.kill());
  await new Promise((resolve) => holder.once("spawn", resolve));
  const started = processStartedAt(holder.pid);
  assert.ok(Number.isFinite(started) && started <= Date.now() + 1_000 && started > Date.now() - 60_000, "ps reports the child's start time");
  assert.equal(processStartedAt(2 ** 30), undefined, "no such pid");

  const later = Date.now() + 120_000;
  const own = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(own);
  await mkdir(join(own, ".devguard", "state"), { recursive: true });
  await writeFile(join(own, devguardPaths.watchLock), `${JSON.stringify({ pid: holder.pid, startedAt: new Date(started + 500).toISOString() })}\n`);
  const refused = await acquireWatchLock(own, { pid: 4343, now: () => later });
  assert.equal(refused.acquired, false, "the lock's own (hung) process keeps it: no second watch");
  assert.equal(refused.holder.pid, holder.pid);
  assert.equal(JSON.parse(await readFile(join(own, devguardPaths.watchLock), "utf8")).pid, holder.pid, "lock untouched");

  const reused = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(reused);
  await mkdir(join(reused, ".devguard", "state"), { recursive: true });
  await writeFile(join(reused, devguardPaths.watchLock), `${JSON.stringify({ pid: holder.pid, startedAt: new Date(started - 3_600_000).toISOString() })}\n`);
  const taken = await acquireWatchLock(reused, { pid: 4343, now: () => later });
  assert.equal(taken.acquired, true, "a pid whose process started after the lock is a reused pid");
  assert.match(taken.tookOver, /a reused pid/);
  assert.equal(holder.exitCode, null, "the probed process was not signalled");
  await taken.release();
});

test("a failed `git status` is DEGRADED until a check succeeds — never recorded, never shown as the last state", async () => {
  const repo = await fixture({ linked: 1, outside: false });
  const index = (await repo.git(repo.worktrees.agent, "rev-parse", "--path-format=absolute", "--git-path", "index"));
  const good = await readFile(index);
  const warnings = [];
  const loop = new GitWatchLoop(repo.root, { intervalMs: 20, uncommitted: { signals: false, fallbackMs: 60 }, warn: (line) => warnings.push(line) });
  loop.start();
  try {
    await waitFor(() => loop.stats.uncommittedChecks >= 1, { what: "first uncommitted check" });
    const before = (await readProjectEvents(repo.root)).length;
    await writeFile(index, "garbage"); // `git status` exits 128: index file smaller than expected
    await waitFor(() => loop.stats.lastIncomplete === true, { what: "failed check reported" });
    assert.match(loop.stats.lastWarning, /uncommitted-changes check failed in \.local\/agent .*unknown until a check succeeds/);
    assert.equal(warnings.length, 1);
    const polls = loop.stats.polls;
    await waitFor(() => loop.stats.polls >= polls + 3, { what: "later polls" });
    assert.equal(loop.stats.lastIncomplete, true, "still unknown on later polls, not cleared by a poll that did not check it");
    const record = assessGitObserver({ now: Date.now(), runtime: {}, record: { schemaVersion: 1, pid: process.pid, cliVersion: installedBuild().version, build: { module: installedBuild().module }, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), gitObserver: { enabled: true, intervalMs: 20, consecutiveFailures: 0, failures: 0, polls: loop.stats.polls, eventsWritten: 0, lastIncomplete: true, lastWarning: loop.stats.lastWarning } }, installed: installedBuild(), isAlive: () => true });
    assert.equal(record.observer.state, "DEGRADED");
    assert.equal((await readProjectEvents(repo.root)).length, before, "nothing recorded while status fails (unknown is not clean)");
    await writeFile(index, good);
    await waitFor(() => loop.stats.lastIncomplete === false, { what: "recovered" });
    assert.equal(loop.stats.lastWarning, undefined);
    assert.equal((await readProjectEvents(repo.root)).length, before, "still clean: no event after recovery");
  } finally {
    await loop.stop();
  }
});
