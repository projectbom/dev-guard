// Git Observer inside `dev-guard watch` (P0-1 / U2): bounded, non-overlapping
// polling on the real watch lifecycle; the shared ledger (watch + hooks + CLI
// + MCP) as the only source of the Git fold; clean shutdown; Git activity
// never completes, validates or creates a DevGuard task. Also: a Stop hook
// started with another project's INIT_CWD finalizes its own project.
//
// Every CLI / watch / hook child gets fixtureEnv(); the last test checks the
// developer checkout this suite runs from was not touched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { GitObserver } from "../dist/git-observer.js";
import { GitLedgerTail, GitWatchLoop, foldGitEvents } from "../dist/git-watch.js";
import { appendProjectEvents, foldEvents, readProjectEvents } from "../dist/project-state.js";
import { refreshGeneratedHookScripts } from "../dist/hooks.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const SOAK_CHILD = fileURLToPath(new URL("./support/git-watch-soak.js", import.meta.url));
const DEV_REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PREFIX = "devguard-gitwatch-";

const cleanup = [];
const children = new Set();
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

// --- developer checkout guard (compared in the last test) ----------------------
const sha256 = async (path) => createHash("sha256").update(await readFile(path).catch(() => "<missing>")).digest("hex");
const GUARDED = ["AGENTS.md", "CLAUDE.md"];
const devBefore = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));

// --- fixtures -------------------------------------------------------------------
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

async function fixtureRepo({ outside = true, local = true } = {}) {
  const parent = await mkdtemp(join(tmpdir(), PREFIX));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  await mkdir(root);
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { build: "true", test: "true" } })}\n`);
  await writeFile(join(root, "README.md"), "# fixture\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  const worktrees = {};
  if (outside) {
    worktrees.outside = join(parent, `${PREFIX}wt-outside`);
    await git(root, "worktree", "add", "-q", worktrees.outside, "-b", "outside-branch");
  }
  if (local) {
    await mkdir(join(root, ".local"), { recursive: true });
    worktrees.local = join(root, ".local", "agent");
    await git(root, "worktree", "add", "-q", worktrees.local, "-b", "local-branch");
  }
  let serial = 0;
  const commit = async (cwd, { file = false } = {}) => {
    serial += 1;
    if (file) {
      await writeFile(join(cwd, `work-${serial}.txt`), `${serial}\n`);
      await git(cwd, "add", "-A");
      await git(cwd, "commit", "-q", "-m", `work ${serial}`);
    } else {
      await git(cwd, "commit", "-q", "--allow-empty", "-m", `empty ${serial}`);
    }
    return git(cwd, "rev-parse", "HEAD");
  };
  return { parent, root, home, git, commit, worktrees, ledger: join(root, devguardPaths.projectEvents) };
}

const ofKind = (events, activity) => events.filter((event) => event.payload.activity === activity);
const gitEventsOf = async (root) => (await readProjectEvents(root)).filter((event) => event.type === "GIT_ACTIVITY_OBSERVED");
async function rawLines(path) {
  return (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean);
}
/** Raw ledger lines recording `sha` as added (counts real duplicates, which the fold would hide). */
async function commitLines(path, sha) {
  return (await rawLines(path)).filter((line) => {
    const event = JSON.parse(line);
    if (event.type !== "GIT_ACTIVITY_OBSERVED" || event.payload.activity !== "COMMITS_ADDED") return false;
    return [...(event.payload.commits ?? []).map((commit) => commit.sha), ...(event.payload.more ?? [])].some((recorded) => sha.startsWith(recorded));
  }).length;
}
const linkedState = (observer, path) => observer.gitState.worktrees.find((worktree) => worktree.path === path);

/** A `git` that stalls (exec sleep: same pid) on `worktree …` while DEVGUARD_TEST_SLOW_GIT names a pid file. */
async function slowGitDir(parent) {
  const dir = join(parent, "slow-git-bin");
  await mkdir(dir, { recursive: true });
  const real = (await execFileAsync("sh", ["-c", "command -v git"], { env: fixtureEnv() })).stdout.trim();
  await writeFile(
    join(dir, "git"),
    `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "worktree" ] && [ -n "$DEVGUARD_TEST_SLOW_GIT" ]; then echo $$ >> "$DEVGUARD_TEST_SLOW_GIT"; exec sleep 30; fi\ndone\nexec "${real}" "$@"\n`
  );
  await chmod(join(dir, "git"), 0o755);
  return dir;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function pidsIn(file) {
  return (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
}
async function withEnv(values, run) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function spawnWatch(repo, { args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [CLI, "watch", "--git-observer", "--no-dashboard", ...args], {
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

function runNode(source, cwd) {
  return execFileAsync(process.execPath, ["--input-type=module", "-e", source], { cwd, env: fixtureEnv() });
}

// --- real watch lifecycle ----------------------------------------------------------

test("1+2+3+5+6. watch: linked worktrees found at start, each commit recorded once, file watch independent, Git never completes a task", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const watch = spawnWatch(repo, { args: ["--stable-after", "1", "--auto-complete-delay", "1"] });
  const historyPath = join(repo.root, devguardPaths.history);
  try {
    // 1. Initial poll: main + both linked worktrees (one outside the project, one under ignored .local/).
    await waitFor(async () => ofKind(await gitEventsOf(repo.root), "WORKTREE_DISCOVERED").length === 3, { timeoutMs: 60_000, what: "3 worktrees discovered" });
    assert.match(watch.out.stdout, /Git observer: on/);
    const discovered = ofKind(await gitEventsOf(repo.root), "WORKTREE_DISCOVERED");
    assert.deepEqual(discovered.map((event) => event.payload.worktree.path).sort(), [".", ".local/agent", `<outside>/${PREFIX}wt-outside`]);
    assert.ok(discovered.every((event) => event.payload.mode === "BACKFILL"), "the first poll reconstructs: BACKFILL");
    const nonGitBefore = (await rawLines(repo.ledger)).filter((line) => !line.includes('"GIT_ACTIVITY_OBSERVED"')).length;
    const historyBefore = (await rawLines(historyPath)).length;

    // 2. A commit with a real file change in the linked worktree outside the project: one LIVE event.
    await sleep(1100); // reflog time has 1 s resolution: stay clear of the first poll's second
    const first = await repo.commit(repo.worktrees.outside, { file: true });
    await waitFor(async () => (await commitLines(repo.ledger, first)) === 1, { what: "first commit recorded" });
    const [added] = ofKind(await gitEventsOf(repo.root), "COMMITS_ADDED").filter((event) => event.payload.commits?.some((commit) => commit.sha === first));
    assert.equal(added.payload.mode, "LIVE");
    assert.equal(added.provenance, "OBSERVED");
    assert.equal(added.payload.source, "REFLOG");
    assert.equal(added.taskId, undefined, "task owner unknown: Git activity is bound to no task");
    assert.equal(added.lineageId, undefined);

    // 3. Same HEAD for ~10 polls: nothing appended at all.
    const linesAfterFirst = (await rawLines(repo.ledger)).length;
    await sleep(2000);
    assert.equal((await rawLines(repo.ledger)).length, linesAfterFirst, "no event (and no duplicate) while Git is unchanged");
    assert.equal(await commitLines(repo.ledger, first), 1);

    // 6. Git alone, well past stable-after + auto-complete-delay: no finalize, no task, no validation.
    assert.equal((await rawLines(historyPath)).length, historyBefore, "no auto-finalize from Git activity");
    assert.equal((await rawLines(repo.ledger)).filter((line) => !line.includes('"GIT_ACTIVITY_OBSERVED"')).length, nonGitBefore, "only Git events were added");
    const runtime = JSON.parse(await readFile(join(repo.root, devguardPaths.runtime), "utf8"));
    assert.deepEqual(runtime.pendingChangedFiles ?? [], [], "a commit is not a pending file change");

    // 5. File watch + Git poll together: a project edit and a commit in .local/ at once.
    await writeFile(join(repo.root, "README.md"), "# fixture\nedited while git is polled\n");
    const second = await repo.commit(repo.worktrees.local);
    await waitFor(async () => (await commitLines(repo.ledger, second)) === 1, { what: "second commit recorded" });
    await waitFor(async () => (await rawLines(historyPath)).length > historyBefore, { timeoutMs: 60_000, what: "file-change auto-finalize" });
    assert.equal(await commitLines(repo.ledger, first), 1, "still exactly once");

    // Git events stay taskless; the fold's tasks/validations equal a fold without them.
    const events = await readProjectEvents(repo.root);
    assert.ok(events.filter((event) => event.type === "GIT_ACTIVITY_OBSERVED").every((event) => !event.taskId && !event.lineageId));
    const withGit = foldEvents(events);
    const withoutGit = foldEvents(events.filter((event) => event.type !== "GIT_ACTIVITY_OBSERVED"));
    assert.deepEqual(withGit.tasks, withoutGit.tasks);
    assert.deepEqual(withGit.validations, withoutGit.validations);
    assert.equal(new Set(events.map((event) => event.eventId)).size, events.length, "no duplicate event ids");
  } finally {
    watch.child.kill("SIGINT");
  }
  const exit = await watch.exited;
  assert.equal(exit.code, 0, `watch exits cleanly: ${watch.out.stderr.slice(-500)}`);
  assert.match(watch.out.stdout, /dev-guard watch stopped/);
});

test("12. watch shutdown during an in-flight Git poll: timer cleared, git subprocess killed, exit 0", { timeout: 90_000 }, async () => {
  const repo = await fixtureRepo({ local: false });
  const slow = await slowGitDir(repo.parent);
  const pidFile = join(repo.parent, "slow.pids");
  const watch = spawnWatch(repo, { env: { PATH: `${slow}:${process.env.PATH}`, DEVGUARD_TEST_SLOW_GIT: pidFile } });
  await waitFor(async () => watch.out.stdout.includes("Git observer: on") && (await pidsIn(pidFile)).length > 0, { timeoutMs: 60_000, what: "a Git poll stuck in `git worktree list`" });
  await sleep(300); // signal handlers are installed right after the loop starts
  const [stuck] = await pidsIn(pidFile);
  assert.ok(alive(stuck), "the stalled git is running when the signal arrives");
  const started = Date.now();
  watch.child.kill("SIGTERM");
  const exit = await watch.exited;
  assert.equal(exit.code, 0, "clean exit, not the 3 s force-exit fallback");
  assert.ok(Date.now() - started < 2900, `stopped in ${Date.now() - started} ms`);
  await sleep(100);
  for (const pid of await pidsIn(pidFile)) assert.equal(alive(pid), false, `git ${pid} was killed with the poll`);
  assert.equal(ofKind(await gitEventsOf(repo.root), "WORKTREE_MISSING").length, 0, "an aborted poll records nothing");
});

test("7 (multi-process). watch observer + external hook/CLI-like writers on one ledger: no lost task events, no duplicate Git events", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo({ local: false });
  const watch = spawnWatch(repo, { args: ["--manual"] });
  try {
    await waitFor(async () => ofKind(await gitEventsOf(repo.root), "WORKTREE_DISCOVERED").length === 2, { timeoutMs: 60_000, what: "discovery" });
    await sleep(1100);
    // An external process appends 60 task/validation-like events while commits happen.
    const writer = runNode(
      `const { appendProjectEvents } = await import(${JSON.stringify(`${DIST}project-state.js`)});
       for (let i = 0; i < 30; i += 1) {
         await appendProjectEvents(${JSON.stringify(repo.root)}, [
           { type: "TASK_STARTED", provenance: "OBSERVED", taskId: "task_ext_" + i, lineageId: "task_ext_" + i, payload: { task: "external writer " + i } },
           { type: "VALIDATION_RECORDED", provenance: "AGENT_REPORTED", taskId: "task_ext_" + i, payload: { identity: "TEST::ext", kind: "TEST", name: "ext", status: "PASS", command: "true", verification: "UNVERIFIED", scope: { mode: "SESSION" }, binding: "BOUND", completedAt: new Date().toISOString() } }
         ]);
         await new Promise((r) => setTimeout(r, 25));
       }`,
      repo.root
    );
    const shas = [];
    for (let i = 0; i < 4; i += 1) {
      shas.push(await repo.commit(repo.worktrees.outside));
      await sleep(350);
    }
    await writer;
    for (const sha of shas) await waitFor(async () => (await commitLines(repo.ledger, sha)) >= 1, { what: `commit ${sha.slice(0, 8)}` });
    await sleep(800);
    for (const sha of shas) assert.equal(await commitLines(repo.ledger, sha), 1, "each commit exactly once");
    const lines = (await rawLines(repo.ledger)).map((line) => JSON.parse(line));
    assert.equal(lines.filter((event) => event.type === "TASK_STARTED" && event.taskId.startsWith("task_ext_")).length, 30, "every external task event kept");
    assert.equal(lines.filter((event) => event.type === "VALIDATION_RECORDED" && event.taskId?.startsWith("task_ext_")).length, 30);
    const ids = lines.filter((event) => event.type === "GIT_ACTIVITY_OBSERVED").map((event) => event.payload.activityId);
    assert.equal(new Set(ids).size, ids.length, "no Git activity recorded twice");
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

// --- observer + ledger tail (in process, real git, real ledger files) -------------

test("7. an external observer's append is seen: the newer cursor wins, nothing is re-recorded", async () => {
  const repo = await fixtureRepo({ local: false });
  const watchSide = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  const stale = new GitObserver(repo.root); // U1-style: reads the ledger once, then trusts memory
  await watchSide.poll();
  await stale.poll();
  await sleep(1100);
  const sha = await repo.commit(repo.worktrees.outside);
  await runNode(
    `const { GitObserver } = await import(${JSON.stringify(`${DIST}git-observer.js`)});
     const { appendProjectEvents } = await import(${JSON.stringify(`${DIST}project-state.js`)});
     await new GitObserver(${JSON.stringify(repo.root)}).poll();
     await appendProjectEvents(${JSON.stringify(repo.root)}, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "task_hook", lineageId: "task_hook", payload: { task: "hook-side task" } }]);`,
    repo.root
  );
  assert.equal(await commitLines(repo.ledger, sha), 1, "the other process recorded it");
  const external = foldEvents(await readProjectEvents(repo.root)).git;
  const result = await watchSide.poll();
  assert.equal(result.events.length, 0, "already in the ledger: not computed again");
  assert.equal(result.written, false);
  assert.equal(await commitLines(repo.ledger, sha), 1);
  const path = `<outside>/${PREFIX}wt-outside`;
  assert.deepEqual(linkedState(watchSide, path).cursor, external.worktrees.find((worktree) => worktree.path === path).cursor, "the ledger's newer cursor, not an old in-memory one");
  assert.ok(foldEvents(await readProjectEvents(repo.root)).tasks.some((task) => task.taskId === "task_hook"), "the other process's task event is intact");

  // Negative control: without the ledger tail the stale observer records the same commit again.
  await stale.poll();
  assert.equal(await commitLines(repo.ledger, sha), 2, "why the watch observer re-reads the ledger");
});

test("8. ledger rotation: the checkpoint carries the cursors, the tail re-reads, no duplicate, new commits still recorded", async () => {
  const repo = await fixtureRepo({ local: false });
  const tail = new GitLedgerTail(repo.root);
  const observer = new GitObserver(repo.root, { ledger: tail });
  await observer.poll();
  await sleep(1100);
  const first = await repo.commit(repo.worktrees.outside);
  await observer.poll();
  const path = `<outside>/${PREFIX}wt-outside`;
  const cursor = linkedState(observer, path).cursor;
  // ~2.1 MB of other writers' history, then one more append rotates the live file.
  await appendFile(repo.ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_filler", timestamp: new Date().toISOString(), type: "FILLER_FOR_ROTATION", provenance: "DERIVED", payload: { pad: "x".repeat(2_150_000) } })}\n`);
  await appendProjectEvents(repo.root, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "task_rot", lineageId: "task_rot", payload: { task: "rotation trigger" } }]);
  assert.ok(existsSync(`${repo.ledger}.1`), "rotated");
  // 0.13: the checkpoint closes the rotated generation (written before the rename).
  assert.ok((await rawLines(`${repo.ledger}.1`)).at(-1).includes('"STATE_CHECKPOINT"'));
  const fullReads = tail.stats.fullReads;
  const after = await observer.poll();
  assert.equal(after.events.length, 0, "nothing re-recorded after the rotation");
  assert.ok(tail.stats.fullReads > fullReads, "rotation detected: whole re-read");
  assert.deepEqual(linkedState(observer, path).cursor, cursor, "cursor survived the checkpoint");
  const second = await repo.commit(repo.worktrees.outside);
  const next = await observer.poll();
  assert.deepEqual(ofKind(next.events, "COMMITS_ADDED").flatMap((event) => event.payload.commits.map((commit) => commit.sha)), [second]);
  assert.equal(await commitLines(repo.ledger, first), 0, "the first commit lives in the rotated generation only");
  assert.equal(await commitLines(`${repo.ledger}.1`, first), 1);
  // The incremental fold equals the reference fold of the same ledger.
  const reference = foldEvents(await readProjectEvents(repo.root)).git;
  assert.deepEqual(observer.gitState, reference);
  assert.deepEqual(foldGitEvents(await readProjectEvents(repo.root)), reference);
});

test("9. git subprocess timeout: the poll ends in bounded time, the stuck git is killed, nothing false is recorded", async () => {
  const repo = await fixtureRepo({ local: false });
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root), gitTimeoutMs: 300 });
  await observer.poll();
  const slow = await slowGitDir(repo.parent);
  const pidFile = join(repo.parent, "timeout.pids");
  const linesBefore = (await rawLines(repo.ledger)).length;
  const started = Date.now();
  const result = await withEnv({ PATH: `${slow}:${process.env.PATH}`, DEVGUARD_TEST_SLOW_GIT: pidFile }, () => observer.poll());
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `bounded: ${elapsed} ms for two 300 ms timeouts`);
  assert.equal(result.complete, false);
  assert.ok(result.discovery.errors.some((error) => error.includes("worktree list failed")));
  assert.equal(ofKind(result.events, "WORKTREE_MISSING").length, 0, "a timed-out `worktree list` is not a removed worktree");
  assert.equal((await rawLines(repo.ledger)).length, linesBefore);
  const pids = await pidsIn(pidFile);
  assert.equal(pids.length, 2, "both list attempts were tried");
  for (const pid of pids) assert.equal(alive(pid), false, `timed-out git ${pid} killed`);
  assert.equal(await observer.unchanged(), false, "an incomplete poll is never followed by a skip: the deferred worktree is retried");
  const healthy = await observer.poll();
  assert.equal(healthy.complete, true);
  assert.equal(linkedState(observer, `<outside>/${PREFIX}wt-outside`).status, "PRESENT");
});

test("10. an inaccessible worktree is isolated: recorded as such, the other worktrees keep being observed", async () => {
  const repo = await fixtureRepo();
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await observer.poll();
  await sleep(1100);
  await chmod(repo.worktrees.local, 0o000);
  let result;
  let sha;
  try {
    sha = await repo.commit(repo.worktrees.outside);
    result = await observer.poll();
  } finally {
    await chmod(repo.worktrees.local, 0o755);
  }
  assert.equal(result.complete, true, "an unreadable worktree is a fact, not a failed poll");
  const local = result.events.filter((event) => event.payload.worktree.path === ".local/agent");
  assert.equal(local.length, 1);
  assert.match(local[0].payload.activity, /^WORKTREE_(?:INACCESSIBLE|MISSING)$/);
  assert.equal(ofKind(result.events, "COMMITS_ADDED")[0].payload.commits[0].sha, sha, "the commit in the other worktree is still recorded");
  const restored = await observer.poll();
  assert.deepEqual(restored.events.map((event) => event.payload.activity), ["WORKTREE_RESTORED"]);
});

test("4+no overlap. loop: one poll at a time, unchanged polls start no git and append nothing, stop leaves no timer", async () => {
  const repo = await fixtureRepo({ local: false });
  // onPoll fires at the very end of a poll, after its stats are counted.
  const completed = [];
  // Live fs signals off: under load macOS FSEvents can deliver the fixture's own
  // `git worktree add` writes 0.1–0.7 s late to a watch started after them,
  // which (correctly) triggers a clean re-check. That timing is the OS's, not
  // this loop's; the signal planner is covered with injected watches.
  const loop = new GitWatchLoop(repo.root, { intervalMs: 15, fullPollEvery: 1_000, uncommitted: { signals: false }, onPoll: (result) => completed.push(result) });
  loop.start();
  loop.start(); // idempotent
  await waitFor(() => loop.stats.polls >= 1, { what: "first poll" });
  const size = (await stat(repo.ledger)).size;
  const callsAfterFirst = loop.stats.gitCalls;
  await waitFor(() => loop.stats.ticks >= 40, { what: "40 ticks" });
  assert.equal(loop.stats.maxConcurrentPolls, 1);
  assert.equal(loop.stats.overlapsPrevented, 0);
  assert.equal(loop.stats.polls, 1, "every later tick skipped: nothing changed");
  assert.equal(loop.stats.gitCalls, callsAfterFirst, "no git subprocess for an unchanged repository");
  assert.equal((await stat(repo.ledger)).size, size, "no ledger append without an observed event");
  await sleep(1100);
  const sha = await repo.commit(repo.worktrees.outside);
  await waitFor(async () => (await commitLines(repo.ledger, sha)) === 1, { what: "commit seen after a skip streak" });
  // The ledger append happens inside observer.poll(); the loop counts the poll
  // only after its post-poll bookkeeping. Wait for that poll to complete.
  const recorded = (result) => result.events.some((event) => event.payload.activity === "COMMITS_ADDED" && (event.payload.commits ?? []).some((commit) => sha.startsWith(commit.sha)));
  await waitFor(() => completed.some(recorded), { what: "the poll that recorded the commit completed" });
  assert.equal(loop.stats.polls, 2);
  assert.equal(completed.length, 2, "exactly two full polls: the first look and the commit");
  await assert.rejects(Promise.all([loop.observer.poll(), loop.observer.poll()]), /already running/, "a second concurrent poll is refused");
  await loop.stop();
  assert.equal(loop.isScheduled, false);
  const ticks = loop.stats.ticks;
  await sleep(150);
  assert.equal(loop.stats.ticks, ticks, "no tick after stop");

  // Forced full polls (safety net) still append nothing when nothing changed.
  const forced = new GitWatchLoop(repo.root, { intervalMs: 10, fullPollEvery: 2 });
  const sizeBefore = (await stat(repo.ledger)).size;
  forced.start();
  await waitFor(() => forced.stats.ticks >= 20, { what: "20 forced ticks" });
  await forced.stop();
  assert.ok(forced.stats.polls >= 9 && forced.stats.skippedUnchanged >= 9, JSON.stringify(forced.stats));
  assert.equal((await stat(repo.ledger)).size, sizeBefore);
});

test("11. append failure: nothing advances, one warning, the next poll after recovery records it exactly once", async () => {
  const repo = await fixtureRepo({ local: false });
  const warnings = [];
  const loop = new GitWatchLoop(repo.root, { intervalMs: 20, maxBackoffMs: 80, warn: (line) => warnings.push(line) });
  loop.start();
  await waitFor(() => loop.stats.polls >= 1, { what: "first poll" });
  const path = `<outside>/${PREFIX}wt-outside`;
  const cursor = linkedState(loop.observer, path).cursor;
  await sleep(1100);
  await chmod(repo.ledger, 0o444); // the stand-in for a full disk: appends fail, reads work
  let sha;
  try {
    sha = await repo.commit(repo.worktrees.outside);
    await waitFor(() => loop.stats.failures >= 3, { what: "3 failed polls" });
    assert.equal(await commitLines(repo.ledger, sha), 0);
    assert.deepEqual(linkedState(loop.observer, path).cursor, cursor, "cursor did not advance");
    assert.equal(warnings.length, 1, `the same failure is reported once: ${warnings.join(" | ")}`);
    assert.match(warnings[0], /EACCES|permission/i);
  } finally {
    await chmod(repo.ledger, 0o644);
  }
  await waitFor(async () => (await commitLines(repo.ledger, sha)) === 1, { what: "retry after recovery" });
  await sleep(200);
  assert.equal(await commitLines(repo.ledger, sha), 1);
  assert.equal(loop.stats.consecutiveFailures, 0);
  await loop.stop();
});

test("4. soak: 1000 real polls with commits and two 600-commit bursts stay bounded in heap and fold size", { timeout: 180_000 }, async () => {
  const repo = await fixtureRepo({ local: false });
  // Two fast-forward bursts of 600 commits each on top of main (fast-import: a few KB).
  const base = await repo.git(repo.root, "rev-parse", "HEAD");
  let script = "";
  for (let i = 1; i <= 1200; i += 1) {
    const branch = i <= 600 ? "burst-a" : "burst-b";
    script += `commit refs/heads/${branch}\nmark :${i}\ncommitter Soak <soak@example.invalid> ${1_700_000_000 + i} +0000\ndata ${String(i).length}\n${i}\n${i === 1 ? `from ${base}` : i === 601 ? "from :600" : `from :${i - 1}`}\n\n`;
  }
  await new Promise((resolve, reject) => {
    const child = spawn("git", ["fast-import", "--quiet"], { cwd: repo.root, env: fixtureEnv(gitIdentity), stdio: ["pipe", "ignore", "pipe"] });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`fast-import ${code}`))));
    child.stdin.end(script);
  });
  const { stdout } = await execFileAsync(process.execPath, ["--expose-gc", SOAK_CHILD, repo.root, repo.worktrees.outside, "1000", "burst-a", "burst-b"], { cwd: repo.root, env: fixtureEnv(gitIdentity), maxBuffer: 1024 * 1024 });
  const report = JSON.parse(stdout.trim().split("\n").at(-1));
  console.log(`# git-watch soak: ${JSON.stringify(report)}`);
  assert.equal(report.polls, 1000);
  const growth = report.final.heapUsed - report.warm.heapUsed;
  assert.ok(growth < 8 * 1024 * 1024, `heap after GC grew ${(growth / 1048576).toFixed(2)} MB between poll 100 and 1000`);
  assert.ok(report.sizes.recent <= 50 && report.sizes.seenCommits <= 1000 && report.sizes.worktrees <= 64, JSON.stringify(report.sizes));
  assert.equal(report.sizes.seenCommits, 1000, "the seen-commit set filled up and was capped");
  assert.ok(report.ledgerBytes < 1024 * 1024, `ledger stayed small: ${report.ledgerBytes} B`);
  // Whole re-reads only during poll 1, before the ledger file exists; afterwards only appended bytes are read.
  assert.ok(report.tail.fullReads <= 3 && report.tail.tailReads >= 100, JSON.stringify(report.tail));
  // RSS is reported (allocator/child-process noise); it must level off, not climb with every poll.
  const lastRss = report.samples.slice(-3).map((entry) => entry.rss);
  assert.ok(Math.max(...lastRss) - Math.min(...lastRss) < 32 * 1024 * 1024, `RSS still climbing at the end: ${JSON.stringify(report.samples)}`);
});

// --- production hook root (INIT_CWD) ----------------------------------------------

test("13. a Stop hook started with another project's INIT_CWD finalizes its own project; the CLI ignores a foreign INIT_CWD", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo({ outside: false, local: false });
  const canary = join(repo.parent, "canary-project");
  const control = join(repo.parent, "control-project");
  for (const dir of [canary, control]) {
    await mkdir(dir);
    await writeFile(join(dir, "AGENTS.md"), "# canary — never touched\n");
  }
  const bin = join(repo.parent, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "dev-guard"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  await chmod(join(bin, "dev-guard"), 0o755);
  const env = (extra) => fixtureEnv({ HOME: repo.home, PATH: `${bin}:${process.env.PATH}`, ...extra });
  await execFileAsync(process.execPath, [CLI, "install-hooks", "--agent", "claude"], { cwd: repo.root, env: env({}) });
  const hook = join(repo.root, ".devguard/hooks/claude-stop.sh");
  const settings = join(repo.root, ".claude/settings.json");
  const settingsHash = await sha256(settings);
  const script = await readFile(hook, "utf8");
  assert.match(script, /dev-guard-hook-script: v4/);
  assert.match(script, /local INIT_CWD="\$ROOT"/);

  const hookRun = spawn("bash", [hook], { cwd: repo.root, env: env({ INIT_CWD: canary }), stdio: ["pipe", "ignore", "ignore"] });
  hookRun.stdin.end('{"session_id":"thread-a"}\n');
  assert.equal(await new Promise((resolve) => hookRun.on("exit", resolve)), 0);
  assert.deepEqual(await readdir(canary), ["AGENTS.md"], "the foreign INIT_CWD project is untouched");
  assert.ok(existsSync(join(repo.root, devguardPaths.history)), "the hook's own project was finalized");
  assert.match(await readFile(join(repo.root, devguardPaths.claudeLog), "utf8"), /status=success/);

  // Plain CLI use: the working directory decides. A foreign INIT_CWD (inherited
  // from whatever npm/pnpm command started an ancestor process) is ignored…
  await execFileAsync(process.execPath, [CLI, "done"], { cwd: repo.root, env: env({ INIT_CWD: control }) });
  assert.deepEqual(await readdir(control), ["AGENTS.md"], "a foreign INIT_CWD is never acted on");
  // …while `pnpm --filter <pkg>` style (cwd below INIT_CWD, same tree) still re-roots up to INIT_CWD.
  const pkg = join(repo.root, "packages", "pkg");
  await mkdir(pkg, { recursive: true });
  await execFileAsync(process.execPath, [CLI, "done"], { cwd: pkg, env: env({ INIT_CWD: repo.root }) });
  assert.equal(existsSync(join(pkg, ".devguard")), false, "the package directory gets no state of its own");

  // An installed pre-fix (v3) script is refreshed in place; agent config untouched.
  await writeFile(hook, script.replace("dev-guard-hook-script: v4", "dev-guard-hook-script: v3").replace(/  local INIT_CWD="\$ROOT"\n  export INIT_CWD\n/, ""));
  assert.deepEqual(await refreshGeneratedHookScripts(repo.root), [".devguard/hooks/claude-stop.sh"]);
  assert.match(await readFile(hook, "utf8"), /local INIT_CWD="\$ROOT"/);
  assert.equal(await sha256(settings), settingsHash, ".claude/settings.json is not rewritten");
});

// --- 14: the checkout this suite runs from ----------------------------------------

test("14. the developer checkout is untouched by this file's children", async () => {
  assert.deepEqual(await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name)))), devBefore, "AGENTS.md / CLAUDE.md unchanged");
  for (const file of [devguardPaths.projectEvents, devguardPaths.history, devguardPaths.runtime]) {
    const text = await readFile(join(DEV_REPO, file), "utf8").catch(() => "");
    assert.equal(text.includes(PREFIX), false, `${file} holds nothing from these fixtures`);
    assert.equal(/task_ext_|task_hook|task_rot|rotation trigger/.test(text), false, `${file} holds no fixture task`);
  }
});
