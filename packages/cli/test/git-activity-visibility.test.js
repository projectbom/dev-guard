// Git Activity visibility (P0-1 / U3): `dev-guard status`, the dashboard and
// prepare_task_context show Watcher / Git Observer / external Git activity /
// the DevGuard task apart, from the same sources (watch process record,
// ledger Git fold), and Git activity never becomes a task fact. Also the P0:
// a change inside a linked worktree under .local/ never auto-finalizes the
// main project's task, while a normal project edit still does.
//
// Every CLI / watch / MCP child gets fixtureEnv(); the last test checks the
// developer checkout this suite runs from was not touched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { GitObserver } from "../dist/git-observer.js";
import { GitLedgerTail } from "../dist/git-watch.js";
import { applyGitActivity, emptyGitState, projectGitActivity } from "../dist/git-activity.js";
import { appendProjectEvents, computeProjectState, foldEvents, readProjectEvents, readProjectStateCache } from "../dist/project-state.js";
import { prepareTaskContext } from "../dist/runtime-state.js";
import { agentGitActivity, dashboardGitActivity, devguardTaskState, gitStatusLines, readLiveGitActivity } from "../dist/git-activity-status.js";
import { OUTDATED_NOTICE, assessGitObserver, installedBuild, readWatchProcessRecord } from "../dist/watch-process.js";
import { WorktreeBoundaryFilter, classifyGitEntry } from "../dist/worktree-boundary.js";
import { startDashboardServer } from "../dist/dashboard.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DEV_REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PREFIX = "devguard-gitvis-";

const cleanup = [];
const children = new Set();
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const sha256 = async (path) => createHash("sha256").update(await readFile(path).catch(() => "<missing>")).digest("hex");
const GUARDED = ["AGENTS.md", "CLAUDE.md"];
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

/** Main repo (.local/ ignored) + a linked worktree at .local/test-worktree/source. */
async function fixtureRepo() {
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
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await mkdir(join(root, ".local"), { recursive: true });
  const linked = join(root, ".local", "test-worktree", "source");
  await git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
  return { parent, root, home, git, linked, ledger: join(root, devguardPaths.projectEvents) };
}

const rawLines = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean);
const nonGitLines = async (path) => (await rawLines(path)).filter((line) => !line.includes('"GIT_ACTIVITY_OBSERVED"'));

function spawnWatch(repo, { args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [CLI, "watch", "--no-dashboard", ...args], {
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

async function status(repo) {
  const { stdout } = await execFileAsync(process.execPath, [CLI, "status"], { cwd: repo.root, env: fixtureEnv({ HOME: repo.home }) });
  return stdout;
}
const field = (text, name) => new RegExp(`^  ${name}: (.*)$`, "m").exec(text)?.[1];
/** The text of one status section (from its header to the next blank line). */
const sectionOf = (text, header) => {
  const lines = text.split("\n");
  const start = lines.indexOf(header);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && line === "");
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};

// --- assessment fixtures -------------------------------------------------------------

const NOW = Date.parse("2026-11-16T12:00:00.000Z");
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const INSTALLED = { version: "0.13.0", module: "/opt/dev-guard/dist/watch-process.js", builtAt: iso(3_600_000) };
function record({ enabled = true, ...health } = {}, extra = {}) {
  return {
    schemaVersion: 1,
    pid: 4242,
    cliVersion: "0.13.0",
    build: { module: INSTALLED.module, builtAt: INSTALLED.builtAt },
    startedAt: iso(600_000),
    heartbeatAt: iso(2_000),
    gitObserver: { enabled, intervalMs: 30_000, consecutiveFailures: 0, failures: 0, polls: 3, eventsWritten: 4, ...health },
    ...extra
  };
}
const assess = (input) => assessGitObserver({ now: NOW, installed: INSTALLED, isAlive: () => true, runtime: { watchHeartbeatAt: iso(2_000), watchStartedAt: iso(600_000) }, ...input });

// --- 1-5, 16: states ------------------------------------------------------------------

test("1. observer enabled: ENABLED before the first poll, RUNNING once polls settle", () => {
  const starting = assess({ record: record({ startedAt: iso(1_000) }, { startedAt: iso(1_000) }) });
  assert.equal(starting.watcher.state, "RUNNING");
  assert.equal(starting.observer.state, "ENABLED");
  const polling = assess({ record: record({ lastPollAt: iso(40_000), lastCheckAt: iso(5_000) }) });
  assert.equal(polling.observer.state, "RUNNING");
  assert.equal(polling.versions.running, "0.13.0");
  assert.equal(polling.versions.outdated, "NO");
  assert.deepEqual(polling.notices, []);
});

test("2+3. observer disabled while the watch runs: DISABLED, and no Git events is never 'no activity'", () => {
  const assessment = assess({ record: record({ enabled: false }) });
  assert.equal(assessment.watcher.state, "RUNNING");
  assert.equal(assessment.observer.state, "DISABLED");
  const lines = gitStatusLines(assessment, undefined, { state: "NONE" }, NOW).join("\n");
  assert.match(lines, /Git Observer\n  State: DISABLED/);
  assert.match(lines, /Latest activity: none recorded — the Git Observer is DISABLED, so this does not mean there was no Git activity/);
  assert.doesNotMatch(lines, /Last successful poll/, "no poll line for an observer that is off");
});

test("4. degraded: repeated poll failures, heartbeat fine but no completed poll for long, a deferred worktree", () => {
  const failing = assess({ record: record({ lastCheckAt: iso(60_000), lastPollAt: iso(60_000), consecutiveFailures: 3, failures: 3, lastFailureAt: iso(10_000), lastError: "git worktree list timed out" }) });
  assert.equal(failing.observer.state, "DEGRADED");
  assert.match(failing.observer.reason, /3 polls in a row failed: git worktree list timed out/);
  const lines = gitStatusLines(failing, undefined, { state: "NONE" }, NOW).join("\n");
  assert.match(lines, /Last failure: 10s ago — git worktree list timed out/);

  const silent = assess({ record: record({ lastCheckAt: iso(10 * 60_000), lastPollAt: iso(10 * 60_000) }) });
  assert.equal(silent.watcher.state, "RUNNING", "heartbeat is fine");
  assert.equal(silent.observer.state, "DEGRADED");
  assert.match(silent.observer.reason, /no completed poll for 600s \(watch heartbeat is fine\)/);

  const neverPolled = assess({ record: record({ startedAt: iso(30 * 60_000) }) });
  assert.equal(neverPolled.observer.state, "DEGRADED");

  const deferred = assess({ record: record({ lastCheckAt: iso(5_000), lastIncomplete: true, lastWarning: "git observer: 1 worktree(s) deferred to the next poll" }) });
  assert.equal(deferred.observer.state, "DEGRADED");

  const once = assess({ record: record({ lastCheckAt: iso(5_000), consecutiveFailures: 1, lastError: "EAGAIN" }) });
  assert.equal(once.observer.state, "RUNNING", "a single failure is a warning, not DEGRADED");
  assert.match(once.observer.reason, /failed once: EAGAIN/);
});

test("5. stopped: a clean stop, a vanished pid and a stale heartbeat are STOPPED; never seen is UNKNOWN", () => {
  const clean = assess({ record: record({ lastCheckAt: iso(6_000) }, { heartbeatAt: iso(3_000), stoppedAt: iso(3_000) }), runtime: { watchHeartbeatAt: iso(4_000) } });
  assert.equal(clean.watcher.state, "STOPPED", "a fresh heartbeat written by the watch that then stopped is not a running watch");
  assert.equal(clean.observer.state, "STOPPED");
  assert.match(clean.observer.reason, /last run had the Git Observer on/);

  const crashed = assess({ record: record({ lastCheckAt: iso(6_000) }), isAlive: () => false, runtime: { watchHeartbeatAt: iso(2_000) } });
  assert.equal(crashed.watcher.state, "STOPPED");
  assert.match(crashed.watcher.reason, /4242 is gone/);

  const stale = assess({ runtime: { watchHeartbeatAt: iso(10 * 60_000) } });
  assert.equal(stale.watcher.state, "STOPPED");
  assert.equal(stale.observer.state, "STOPPED");

  const never = assess({ runtime: {} });
  assert.equal(never.watcher.state, "UNKNOWN");
  assert.equal(never.observer.state, "UNKNOWN");

  // Another (older) watch took over after the recorded one stopped.
  const takeover = assess({ record: record({}, { heartbeatAt: iso(60_000), stoppedAt: iso(60_000) }), runtime: { watchHeartbeatAt: iso(2_000), watchStartedAt: iso(50_000) } });
  assert.equal(takeover.watcher.state, "RUNNING");
  assert.equal(takeover.observer.state, "UNKNOWN");
});

test("16. running watch version: reported, outdated, provably older, or UNKNOWN — never guessed", () => {
  const current = assess({ record: record({ lastCheckAt: iso(1_000) }) });
  assert.equal(current.versions.outdated, "NO");

  const rebuilt = assess({ record: record({ lastCheckAt: iso(1_000) }, { build: { module: INSTALLED.module, builtAt: iso(7_200_000) } }) });
  assert.equal(rebuilt.versions.outdated, "YES");
  assert.deepEqual(rebuilt.notices, [OUTDATED_NOTICE]);
  assert.match(OUTDATED_NOTICE, /^Watch integration may be outdated\. Restart required to activate the installed Git Observer/);

  const otherVersion = assess({ record: record({ lastCheckAt: iso(1_000) }, { cliVersion: "0.12.0" }) });
  assert.equal(otherVersion.versions.outdated, "YES");
  assert.equal(otherVersion.versions.running, "0.12.0");

  // A pre-U3 watch: heartbeat only, no record. Its session began before the installed build.
  const legacy = assess({ runtime: { watchHeartbeatAt: iso(1_000), watchStartedAt: iso(5 * 86_400_000) } });
  assert.equal(legacy.watcher.state, "RUNNING");
  assert.equal(legacy.versions.running, "UNKNOWN");
  assert.equal(legacy.versions.outdated, "YES");
  assert.equal(legacy.observer.state, "UNKNOWN");
  assert.deepEqual(legacy.notices, [OUTDATED_NOTICE]);

  // Same, but its session (re)started after the installed build: nothing provable.
  const unknown = assess({ runtime: { watchHeartbeatAt: iso(1_000), watchStartedAt: iso(60_000) } });
  assert.equal(unknown.versions.running, "UNKNOWN");
  assert.equal(unknown.versions.outdated, "UNKNOWN");
  assert.match(unknown.notices[0], /^Running watch version: UNKNOWN/);

  const hooks = assess({ record: record({ lastCheckAt: iso(1_000) }), hookScript: { installed: "v3", expected: "v4" } });
  assert.match(hooks.notices.at(-1), /Hook scripts are v3, this build writes v4/);
  assert.match(gitStatusLines(hooks, undefined, { state: "NONE" }, NOW).join("\n"), /Hook version: v3 \(this build writes v4\)/);
});

// --- 6-8: projection --------------------------------------------------------------------

const wt = (path, kind = "LINKED") => ({ key: `r/${path}`, repo: "r", kind, path });
function payload(activity, extra) {
  return { activity, mode: "BACKFILL", activityId: `${activity}:${Math.random()}`, worktree: wt(".local/a/source"), observedAt: "2026-11-16T13:00:00.000Z", source: "REFLOG", ...extra };
}

test("6. BACKFILL: shown as reconstructed, with Git's own times — never as live or as 'just now'", () => {
  let git = emptyGitState();
  git = applyGitActivity(git, payload("WORKTREE_DISCOVERED", { worktree: wt(".", "MAIN") }), "e1");
  git = applyGitActivity(git, payload("WORKTREE_DISCOVERED", {}), "e2");
  git = applyGitActivity(git, payload("COMMITS_ADDED", { commits: [{ sha: "a".repeat(40), at: "2026-11-16T09:00:00.000Z" }, { sha: "b".repeat(40), at: "2026-11-16T10:06:42.000Z" }], count: 2, operation: "backfill" }), "e3");
  git = applyGitActivity(git, payload("BRANCH_SWITCHED", { occurredAt: "2026-11-16T10:10:44.000Z", from: "a", to: "b", branch: "b" }), "e4");
  // A backfilled entry whose Git time is unknown must not rank as newest.
  git = applyGitActivity(git, payload("HEAD_DETACHED", { source: "HEAD_COMPARE", detached: true }), "e5");
  const view = projectGitActivity(git);
  assert.equal(view.observationMode, "BACKFILL");
  assert.equal(view.taskAssociation, "UNKNOWN");
  assert.equal(view.latestActivityAt, "2026-11-16T10:10:44.000Z", "Git's time, not DevGuard's observation time");
  assert.equal(view.recent[0].activity, "BRANCH_SWITCHED");
  assert.equal(view.recent.at(-1).activity, "HEAD_DETACHED");
  assert.equal(view.recent.at(-1).timeKnown, false);
  assert.ok(view.recent.every((entry) => entry.activity !== "WORKTREE_DISCOVERED"), "discovery is not activity");
  assert.equal(view.worktrees.list.find((entry) => entry.kind === "MAIN").lastActivityAt, undefined, "finding a worktree is not Git activity");
  const commits = view.recent.find((entry) => entry.activity === "COMMITS_ADDED");
  assert.equal(commits.at, "2026-11-16T10:06:42.000Z", "a backfilled batch carries its newest commit's time");
  const lines = gitStatusLines(assess({ record: record({ lastCheckAt: iso(1_000) }) }), view, { state: "NONE" }, NOW).join("\n");
  assert.match(lines, /Observation mode: BACKFILL \(reconstructed from Git's records afterwards — not seen live\)/);
  assert.match(lines, /Commits observed: 2\n  Branch switches: 2/);
});

test("7. LIVE activity: observation mode LIVE with live/backfill counts", () => {
  let git = emptyGitState();
  git = applyGitActivity(git, payload("WORKTREE_DISCOVERED", {}), "e1");
  git = applyGitActivity(git, payload("COMMITS_ADDED", { mode: "LIVE", occurredAt: "2026-11-16T13:00:00.000Z", commits: [{ sha: "c".repeat(40), at: "2026-11-16T13:00:00.000Z" }], count: 1 }), "e2");
  const view = projectGitActivity(git);
  assert.equal(view.observationMode, "LIVE");
  assert.deepEqual([view.counts.live, view.counts.backfill], [1, 1]);
  assert.match(gitStatusLines(assess({ record: record({ lastCheckAt: iso(1_000) }) }), view, { state: "NONE" }, NOW).join("\n"), /Observation mode: LIVE \(1 live, 1 backfilled\)/);
});

test("8. linked worktree classification: MAIN/LINKED in the view; LINKED, CLONE and submodule .git entries", async () => {
  const repo = await fixtureRepo();
  await new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) }).poll();
  const view = await readLiveGitActivity(repo.root);
  assert.deepEqual(view.worktrees.byKind, { MAIN: 1, LINKED: 1, CLONE: 0 });
  assert.deepEqual(view.worktrees.list.map((entry) => [entry.kind, entry.path]), [["MAIN", "."], ["LINKED", ".local/test-worktree/source"]]);

  assert.equal(await classifyGitEntry(repo.linked), "LINKED");
  assert.equal(await classifyGitEntry(join(repo.root, "src")), null);
  const clone = join(repo.root, "vendor", "clone");
  await mkdir(join(clone, ".git"), { recursive: true });
  assert.equal(await classifyGitEntry(clone), "CLONE");
  const submodule = join(repo.root, "libs", "sub");
  await mkdir(submodule, { recursive: true });
  await writeFile(join(submodule, ".git"), "gitdir: ../../.git/modules/libs/sub\n");
  assert.equal(await classifyGitEntry(submodule), null, "a submodule is part of the project's own status");
  const filter = new WorktreeBoundaryFilter(repo.root);
  assert.deepEqual(await filter.boundaryFor(".local/test-worktree/source/src/app.ts"), { dir: ".local/test-worktree/source", kind: "LINKED" });
  assert.deepEqual(await filter.boundaryFor(".local/test-worktree/source"), { dir: ".local/test-worktree/source", kind: "LINKED" });
  assert.deepEqual(await filter.boundaryFor("vendor/clone/lib.ts"), { dir: "vendor/clone", kind: "CLONE" });
  assert.equal(await filter.boundaryFor("libs/sub/index.ts"), undefined);
  assert.equal(await filter.boundaryFor("src/app.ts"), undefined);
  assert.equal(await filter.boundaryFor(".local/notes.md"), undefined, "a plain file under .local/ is not filtered by its name");
  // Bounded cache: thousands of distinct paths never grow it past its cap.
  for (let index = 0; index < 2500; index += 1) await filter.boundaryFor(`gen/dir${index}/file.ts`);
  assert.ok(filter.cache.size <= 2000, `cache bounded (${filter.cache.size})`);
});

// --- 9, 12, 13: prepare_task_context (real MCP stdio) ---------------------------------------

async function mcpPrepare(repo, task) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.root, env: fixtureEnv({ HOME: repo.home }), stderr: "pipe" });
  const client = new Client({ name: "gitvis-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "prepare_task_context", arguments: { task } });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.error, undefined, `prepare failed: ${payload.error}`);
    return payload;
  } finally {
    await client.close();
  }
}

test("9+12+13. prepare_task_context: no Git block for discovery only; a short warning once Git work exists; the new task is never linked to it", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  // A set-up project (the MCP server refuses one without runtime state).
  await mkdir(join(repo.root, ".devguard"), { recursive: true });
  await writeFile(join(repo.root, devguardPaths.runtime), `${JSON.stringify({ pendingChangedFiles: [] })}\n`);
  const none = await mcpPrepare(repo, "Look at src/app.ts.");
  assert.equal(none.gitActivity, undefined, "nothing observed: no Git block");
  // Discovery only (a fixture whose only commit predates the backfill window is not needed: an
  // observer view without commits/switches/rewrites must stay silent).
  assert.equal(agentGitActivity(projectGitActivity(applyGitActivity(emptyGitState(), payload("WORKTREE_DISCOVERED", {}), "e")), undefined), undefined);
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await observer.poll();
  const first = await mcpPrepare(repo, "Rename the exported value in src/app.ts.");
  assert.equal(first.gitActivity?.observationMode, "BACKFILL", "the backfilled init commit is reported as reconstructed");
  assert.equal(first.gitActivity.commits, 1);

  await sleep(1100);
  await repo.git(repo.linked, "commit", "-q", "--allow-empty", "-m", "external work");
  await repo.git(repo.linked, "checkout", "-q", "-b", "external-branch");
  await observer.poll();
  const eventsBefore = await readProjectEvents(repo.root);
  const second = await mcpPrepare(repo, "Add a second export to src/app.ts.");
  const block = second.gitActivity;
  assert.ok(block, "Git work recorded: the block is there");
  assert.equal(block.taskAssociation, "UNKNOWN");
  assert.equal(block.commits, 2, "backfilled init commit + the live one");
  assert.equal(block.branchSwitches, 1);
  assert.equal(block.worktrees, "2 (MAIN 1, LINKED 1)");
  assert.equal(block.observationMode, "LIVE");
  assert.match(block.note, /^Git activity observed outside DevGuard tasks\./);
  assert.match(block.note, /not a task completion, validation or deployment/);
  assert.match(block.observer, /^STOPPED|^UNKNOWN/, "no watch runs here: the observer is not claimed RUNNING");
  assert.ok(JSON.stringify(block).length < 900, "short");

  // The new task: started, open, with no Git linkage; tasks/validations equal a fold without Git.
  const events = await readProjectEvents(repo.root);
  const added = events.slice(eventsBefore.length);
  assert.ok(added.some((event) => event.type === "TASK_STARTED"));
  assert.ok(added.every((event) => event.type !== "GIT_ACTIVITY_OBSERVED"), "prepare records no Git event");
  const withGit = foldEvents(events);
  const withoutGit = foldEvents(events.filter((event) => event.type !== "GIT_ACTIVITY_OBSERVED"));
  assert.deepEqual(withGit.tasks, withoutGit.tasks);
  assert.deepEqual(withGit.validations, withoutGit.validations);
  const view = await readProjectStateCache(repo.root);
  assert.equal(view.gitActivity.taskAssociation, "UNKNOWN");
  assert.equal(view.outcome, null, "no outcome, no PASS from Git activity");
  assert.equal(view.validations.counts.current, 0);
  assert.deepEqual(devguardTaskState(view).state, "OPEN");
});

// --- 10, 11: one projection on every surface; ledger dynamics -----------------------------

test("10+11. status, dashboard and current.json agree; rotation, observer restart, external task events, a half-written line", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const tail = new GitLedgerTail(repo.root);
  await new GitObserver(repo.root, { ledger: tail }).poll();
  await sleep(1100);
  await repo.git(repo.linked, "commit", "-q", "--allow-empty", "-m", "one");

  // Observer restart: a fresh instance on the same ledger records only the new commit.
  const restarted = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  const restartPoll = await restarted.poll();
  assert.deepEqual(restartPoll.events.map((event) => event.payload.activity), ["COMMITS_ADDED"]);
  assert.equal(restartPoll.events[0].payload.mode, "BACKFILL", "a new observer reconstructs what it did not see live");

  // External CLI/MCP task events interleave with Git events.
  await appendProjectEvents(repo.root, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "task_ext", lineageId: "task_ext", payload: { task: "external writer task" } }]);
  // Rotation: ~2.1 MB of filler, then one append rotates the live file and writes a checkpoint.
  await appendFile(repo.ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_filler", timestamp: new Date().toISOString(), type: "FILLER_FOR_ROTATION", provenance: "DERIVED", payload: { pad: "x".repeat(2_150_000) } })}\n`);
  await appendProjectEvents(repo.root, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "task_rot", lineageId: "task_rot", payload: { task: "rotation trigger" } }]);
  assert.ok(existsSync(`${repo.ledger}.1`), "rotated");
  await sleep(1100);
  await repo.git(repo.linked, "commit", "-q", "--allow-empty", "-m", "two");
  await restarted.poll();

  // A line another process is still writing is not read until it is complete.
  const pending = JSON.stringify({ schemaVersion: 1, eventId: "ev_partial", timestamp: new Date().toISOString(), type: "TASK_STARTED", provenance: "OBSERVED", taskId: "task_partial", lineageId: "task_partial", payload: { task: "half written" } });
  await appendFile(repo.ledger, pending.slice(0, 40));
  const midWrite = await readLiveGitActivity(repo.root, tail);
  await appendFile(repo.ledger, `${pending.slice(40)}\n`);
  const afterWrite = await readLiveGitActivity(repo.root, tail);
  assert.deepEqual(afterWrite.counts, midWrite.counts, "a task line changes no Git count");

  // One reference: the fold of readProjectEvents, as current.json projects it.
  const reference = projectGitActivity(foldEvents(await readProjectEvents(repo.root)).git);
  const projected = await computeProjectState(repo.root);
  assert.deepEqual(projected.gitActivity, reference, "current.json gitActivity = reference fold");
  assert.deepEqual(afterWrite, reference, "the long-lived incremental tail (dashboard) = reference fold");
  assert.deepEqual(await readLiveGitActivity(repo.root), reference, "a one-shot read (status) = reference fold");
  assert.equal(reference.counts.commits, 3);
  assert.ok(foldEvents(await readProjectEvents(repo.root)).tasks.some((task) => task.taskId === "task_partial"), "the completed line is a task event, kept apart from Git");

  // Status and dashboard print the same numbers.
  const text = await status(repo);
  let dashboard;
  for (let attempt = 0; attempt < 10 && !dashboard?.started; attempt += 1) dashboard = await startDashboardServer(repo.root, { port: 40_000 + Math.floor(Math.random() * 20_000) });
  try {
    assert.ok(dashboard.started);
    const overview = (await (await fetch(`${dashboard.url}/api/overview`)).json()).overview;
    const git = overview.git;
    assert.equal(git.activity.counts.commits, Number(field(text, "Commits observed")));
    assert.equal(git.activity.counts.branchSwitches, Number(field(text, "Branch switches")));
    assert.equal(git.worktrees, field(sectionOf(text, "Git Observer"), "Registered worktrees"));
    assert.equal(git.observer, field(sectionOf(text, "Git Observer"), "State").split(" — ")[0]);
    assert.equal(git.watcher, field(sectionOf(text, "Watcher"), "State").split(" — ")[0]);
    assert.equal(git.activity.observationMode, field(text, "Observation mode").split(" ")[0]);
    assert.deepEqual(git.activity.counts, reference.counts);
    assert.equal(overview.verified?.state ?? "NONE", "NONE", "Git activity creates no outcome on the dashboard");
    const html = await (await fetch(`${dashboard.url}/`)).text();
    for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(script[1]);
  } finally {
    await dashboard.close();
  }
});

// --- 14, 15, 18: the P0 on the real watch lifecycle ---------------------------------------

test("14+15+18. watch: a .local/ linked-worktree edit + commit never finalizes the main task; a project edit still does; clean shutdown", { timeout: 150_000 }, async () => {
  const repo = await fixtureRepo();
  const watch = spawnWatch(repo, { args: ["--git-observer", "--stable-after", "1", "--auto-complete-delay", "1"] });
  const historyPath = join(repo.root, devguardPaths.history);
  try {
    await waitFor(async () => (await readWatchProcessRecord(repo.root))?.gitObserver.lastCheckAt, { timeoutMs: 60_000, what: "first observer poll" });
    const runtimeBefore = JSON.parse(await readFile(join(repo.root, devguardPaths.runtime), "utf8"));
    const historyBefore = (await rawLines(historyPath)).length;
    const taskLinesBefore = await nonGitLines(repo.ledger);

    // 14. Edit + commit in the linked worktree under .local/.
    await sleep(1100);
    await writeFile(join(repo.linked, "src", "app.ts"), "export const value = 2; // edited in the linked worktree\n");
    await repo.git(repo.linked, "commit", "-qam", "linked edit");
    const head = await repo.git(repo.linked, "rev-parse", "HEAD");
    await waitFor(async () => (await rawLines(repo.ledger)).some((line) => line.includes('"COMMITS_ADDED"') && line.includes(head.slice(0, 12))), { what: "Git observer records the commit" });
    await sleep(5000); // well past stable-after + auto-complete-delay
    // Low-Overhead Watch: a worktree that exists at start is kept out of the
    // file watcher's traversal, so its edits never even reach handleChange.
    assert.match(watch.out.stdout, /not watched: \.local\/test-worktree\/source\/ is a separate Git worktree/);
    assert.doesNotMatch(watch.out.stdout, /change: \.local\//, "never recorded as a project change");
    assert.equal((await rawLines(historyPath)).length, historyBefore, "no auto-finalize from the linked worktree");
    assert.deepEqual(await nonGitLines(repo.ledger), taskLinesBefore, "task / validation / outcome events unchanged");
    const runtime = JSON.parse(await readFile(join(repo.root, devguardPaths.runtime), "utf8"));
    assert.deepEqual(runtime.pendingChangedFiles, [], "nothing pending");
    assert.equal(runtime.lastStatus ?? "idle", runtimeBefore.lastStatus ?? "idle");
    const [event] = (await readProjectEvents(repo.root)).filter((entry) => entry.type === "GIT_ACTIVITY_OBSERVED" && entry.payload.activity === "COMMITS_ADDED" && entry.payload.mode === "LIVE");
    assert.equal(event.taskId, undefined, "Git activity bound to no task");

    // Status while it runs: watcher RUNNING, observer RUNNING, LIVE, task NONE.
    const text = await status(repo);
    assert.equal(field(sectionOf(text, "Watcher"), "State"), "RUNNING");
    assert.match(field(sectionOf(text, "Git Observer"), "State"), /^RUNNING/);
    assert.match(field(text, "Watch build current"), /^YES/);
    assert.match(field(text, "Observation mode"), /^LIVE/);
    assert.equal(field(text, "Task association"), "UNKNOWN");
    assert.equal(field(sectionOf(text, "Current DevGuard Task"), "State"), "NONE");

    // 15. A normal project edit still auto-finalizes (file-inactivity fallback).
    await writeFile(join(repo.root, "src", "app.ts"), "export const value = 3; // main project edit\n");
    await waitFor(async () => (await rawLines(historyPath)).length > historyBefore, { timeoutMs: 60_000, what: "main-project auto-finalize" });
    const record = JSON.parse((await rawLines(historyPath)).at(-1));
    assert.ok(JSON.stringify(record).includes("src/app.ts"));
    assert.ok(!JSON.stringify(record.changedFiles ?? []).includes(".local/"), "the linked worktree's file is not among the finalized changes");
  } finally {
    watch.child.kill("SIGINT");
  }
  const exit = await watch.exited;
  assert.equal(exit.code, 0, `clean exit: ${watch.out.stderr.slice(-400)}`);
  const stopped = await readWatchProcessRecord(repo.root);
  assert.ok(stopped.stoppedAt, "the record says it stopped");
  const after = await status(repo);
  assert.match(field(sectionOf(after, "Watcher"), "State"), /^STOPPED/);
  assert.match(field(sectionOf(after, "Git Observer"), "State"), /^STOPPED/);
});

// The Git Observer is on by default (Single Watch Architecture); turned off explicitly here.
test("3 (real). watch with --no-git-observer: status says DISABLED, never 'no activity'", { timeout: 90_000 }, async () => {
  const repo = await fixtureRepo();
  const watch = spawnWatch(repo, { args: ["--manual", "--no-git-observer"] });
  try {
    await waitFor(async () => Boolean(await readWatchProcessRecord(repo.root)), { timeoutMs: 60_000, what: "process record" });
    const text = await status(repo);
    assert.equal(field(sectionOf(text, "Watcher"), "State"), "RUNNING");
    assert.match(field(sectionOf(text, "Git Observer"), "State"), /^DISABLED/);
    assert.match(field(text, "Latest activity"), /does not mean there was no Git activity/);
    assert.equal(existsSync(repo.ledger) ? (await rawLines(repo.ledger)).filter((line) => line.includes('"GIT_ACTIVITY_OBSERVED"')).length : 0, 0, "opted out: nothing observed");
  } finally {
    watch.child.kill("SIGINT");
  }
  assert.equal((await watch.exited).code, 0);
});

test("dashboard view of an assessment matches the status lines it came from", () => {
  let git = emptyGitState();
  git = applyGitActivity(git, payload("WORKTREE_DISCOVERED", {}), "e1");
  git = applyGitActivity(git, payload("COMMITS_ADDED", { commits: [{ sha: "d".repeat(40), at: "2026-11-16T11:00:00.000Z" }], count: 1 }), "e2");
  const view = projectGitActivity(git);
  const assessment = assess({ record: record({ enabled: false }) });
  const dashboard = dashboardGitActivity(view, assessment);
  assert.equal(dashboard.observer, "DISABLED");
  assert.equal(dashboard.activity, view);
  assert.equal(dashboard.absence, undefined, "activity exists: no absence sentence");
  assert.equal(agentGitActivity(view, assessment).observer.split(" — ")[0], "DISABLED");
  assert.equal(installedBuild().version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
});

// --- 17 -------------------------------------------------------------------------------------

test("17. the developer checkout is untouched by this file's children", async () => {
  const devAfter = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));
  assert.deepEqual(devAfter, devBefore);
});
