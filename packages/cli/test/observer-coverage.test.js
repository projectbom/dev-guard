// 0.17.1 — Git Observer coverage. In a project with 162 registered worktrees
// the observer read the first 64 only, kept 64 cursors, matched the first 128
// admin names, and reported "polling normally" (PartnerFlow audit 2026-12-28:
// 41 of 72 commits missing). Every registered worktree must be read in turn,
// and an observation that is not complete must say so.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { gitStatusLines, observationScope } from "../dist/git-activity-status.js";
import { DEFAULT_OBSERVED_PER_POLL, GitObserver, discoverGit } from "../dist/git-observer.js";
import { GitLedgerTail, GitWatchLoop } from "../dist/git-watch.js";
import { compactForCheckpoint, foldEvents, readProjectEvents } from "../dist/project-state.js";
import { assessGitObserver, observerHealthFromStats } from "../dist/watch-process.js";

const run = promisify(execFile);
const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined))));

const env = () => ({ ...process.env, GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid", GIT_CONFIG_NOSYSTEM: "1" });
const git = async (cwd, ...args) => (await run("git", args, { cwd, env: env() })).stdout.trim();
const wt = (index) => `wt-${String(index).padStart(3, "0")}`;

async function manyWorktrees(count) {
  const parent = await mkdtemp(join(tmpdir(), "dg-coverage-"));
  cleanup.push(parent);
  const root = join(parent, "project");
  await mkdir(root);
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await git(root, "add", ".gitignore");
  await git(root, "commit", "-q", "-m", "init");
  for (let index = 0; index < count; index += 1) await git(root, "worktree", "add", "-q", `.local/${wt(index)}`, "-b", `b${index}`);
  return { root, at: (index) => join(root, ".local", wt(index)), commit: async (cwd, message) => (await git(cwd, "commit", "-q", "--allow-empty", "-m", message), git(cwd, "rev-parse", "HEAD")) };
}
const recorded = async (root) => new Set((await readProjectEvents(root)).filter((event) => event.type === "GIT_ACTIVITY_OBSERVED").flatMap((event) => (event.payload.commits ?? []).map((commit) => commit.sha)));

test("200 worktrees: every one is identified, read in turn, and no commit is missed; incomplete is never 'normal'", async () => {
  const repo = await manyWorktrees(200);
  const early = await repo.commit(repo.at(150), "before the watch");
  const discovery = await discoverGit(repo.root);
  assert.equal(discovery.worktrees.length, 201);
  assert.equal(discovery.truncated.worktrees, false);
  assert.deepEqual(discovery.worktrees.filter((entry) => entry.admin.startsWith("path-")), [], "every admin name is resolved (its reflog path is real)");

  const loop = new GitWatchLoop(repo.root, { uncommitted: { enabled: false } });
  const assess = () => {
    const now = Date.now();
    const record = { schemaVersion: 1, pid: process.pid, cliVersion: "x", build: { module: "m" }, startedAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString(), gitObserver: observerHealthFromStats(true, 30_000, loop.stats) };
    return assessGitObserver({ now, runtime: {}, record, installed: { version: "x", module: "m" }, isAlive: () => true });
  };
  loop.stats.startedAt = new Date().toISOString();
  await loop.runOnce(new AbortController().signal);
  const { coverage } = loop.stats;
  assert.deepEqual([coverage.registered, coverage.observed, coverage.waiting, coverage.neverObserved], [201, DEFAULT_OBSERVED_PER_POLL, 137, 137], "one poll stays bounded");
  assert.equal(assess().observer.state, "DEGRADED");
  assert.match(assess().observer.reason, /64 of 201 registered worktree\(s\) read, 137 waiting/);
  assert.equal(observationScope(assess())[1].state, "DEGRADED");
  assert.match(gitStatusLines(assess(), undefined, { state: "NONE" }).join("\n"), /Coverage: 64 of 201 .*never read 137, waiting 137, failing 0[\s\S]*Waiting: /);

  // Work goes on in worktrees that are still waiting.
  const during = await repo.commit(repo.at(10), "while it waits");
  for (let poll = 0; poll < 4; poll += 1) await loop.runOnce(new AbortController().signal);
  assert.deepEqual([loop.stats.coverage.waiting, loop.stats.coverage.neverObserved, loop.stats.coverage.observed], [0, 0, 201]);
  assert.equal(assess().observer.state, "RUNNING");

  const late = [];
  for (const index of [0, 63, 64, 65, 127, 128, 199]) late.push(await repo.commit(repo.at(index), `late ${index}`));
  await loop.runOnce(new AbortController().signal);
  const seen = await recorded(repo.root);
  for (const sha of [early, during, ...late]) assert.ok(seen.has(sha), `commit ${sha} is recorded`);

  const events = (await readProjectEvents(repo.root)).length;
  const folded = foldEvents(await readProjectEvents(repo.root));
  assert.equal(folded.git.worktrees.length, 201, "every cursor is kept");
  assert.equal(compactForCheckpoint(folded).git.worktrees.length, 201);
  for (const entry of (await readProjectEvents(repo.root)).filter((event) => event.payload.activity === "WORKTREE_DISCOVERED")) assert.equal(entry.payload.mode, "BACKFILL", "a worktree that existed at the start is not 'live' news");

  // A restart re-reads everything and records nothing twice.
  const restarted = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  let last;
  for (let poll = 0; poll < 4; poll += 1) last = await restarted.poll();
  assert.equal(last.complete, true);
  assert.equal((await readProjectEvents(repo.root)).length, events);
  await loop.stop();
});

test("a busy front of the line never starves the back, and a failing worktree keeps no place", async () => {
  const repo = await manyWorktrees(9);
  const observer = new GitObserver(repo.root, { maxObservedPerPoll: 2 });
  const target = await repo.commit(repo.at(8), "quiet, last by name");
  let polls = 0;
  let result;
  do {
    // Three worktrees change before every poll — more than one poll reads.
    for (const index of [0, 1, 2]) await repo.commit(repo.at(index), `busy ${polls}`);
    result = await observer.poll();
    polls += 1;
  } while (!(await recorded(repo.root)).has(target) && polls < 12);
  assert.ok((await recorded(repo.root)).has(target), "the quiet worktree was read");
  assert.ok(polls <= 6, `within one round of the line (${polls} polls)`);
  assert.equal(result.complete, false, "others wait: not complete");
  assert.ok(result.coverage.waiting > 0 && result.coverage.waitingPaths.length > 0);

  // A worktree whose reading needs a git call that is refused: failing, with a time.
  await git(repo.at(0), "reset", "-q", "--hard", "HEAD~1");
  const strict = new GitObserver(repo.root, { maxObservedPerPoll: 20, initialState: null, dryRun: true, maxGitCalls: 2 });
  const failed = await strict.poll();
  assert.equal(failed.complete, false);
  assert.ok(failed.coverage.failing > 0);
  assert.ok(failed.coverage.errors.every((entry) => entry.path && entry.error && entry.at));
});

test("git status turns: the per-poll bound never leaves the same worktrees out, a signalled one goes first", async () => {
  const repo = await manyWorktrees(14);
  const observer = new GitObserver(repo.root);
  const checked = new Set();
  for (let poll = 0; poll < 5; poll += 1) for (const entry of (await observer.poll({ probe: () => true })).uncommitted) checked.add(entry.path);
  assert.equal(checked.size, 14, "4 per poll reach all 14 within 5 polls");
  const signalled = (await observer.poll({ probe: (worktree) => (worktree.path.endsWith("wt-004") ? "signalled" : true) })).uncommitted;
  assert.equal(signalled[0].path, ".local/wt-004");
  assert.equal(signalled.length, 4);
});

test("bounds that remain are stated: omitted worktrees are counted, never silent; nothing is removed", async () => {
  const repo = await manyWorktrees(6);
  const observer = new GitObserver(repo.root, { limits: { maxWorktrees: 4 } });
  const result = await observer.poll();
  assert.equal(result.complete, false);
  assert.deepEqual([result.coverage.registered, result.coverage.omitted], [7, 3]);
  assert.deepEqual((await readProjectEvents(repo.root)).filter((event) => event.payload.activity === "WORKTREE_MISSING"), [], "unlisted is not missing");
  for (let index = 0; index < 6; index += 1) assert.ok((await stat(repo.at(index))).isDirectory(), "worktrees are never deleted");
  assert.equal((await git(repo.root, "worktree", "list")).split("\n").length, 7);
});
