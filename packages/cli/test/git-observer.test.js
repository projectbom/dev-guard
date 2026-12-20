// Git Observer (P0-1 / U1): Git activity is discovered from Git itself —
// main repository, linked worktrees (also under gitignored `.local/`),
// optional independent clones — and recorded in the existing ledger as
// GIT_ACTIVITY_OBSERVED events with stable identities. It never feeds task,
// validation, decision or blocker state.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { GitObserver, analyzeReflogEntry, assertReadOnlyGitArgs, discoverGit, parseWorktreeList } from "../dist/git-observer.js";
import { GIT_LIMITS, applyGitActivity } from "../dist/git-activity.js";
import { appendProjectEvents, compactForCheckpoint, computeProjectState, foldEvents, projectFoldedState, readProjectEvents } from "../dist/project-state.js";

const execFileAsync = promisify(execFile);
const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const fixture = JSON.parse(await readFile(fileURLToPath(new URL("./fixtures-replay-state.json", import.meta.url)), "utf8"));

/** One fake clock for git (committer/reflog time) and the observer, so LIVE vs BACKFILL is deterministic. */
function clock(start = Math.floor(Date.now() / 1000) - 86_400) {
  let seconds = start;
  return {
    tick: (by = 1) => (seconds += by),
    get seconds() {
      return seconds;
    },
    now: () => new Date(seconds * 1000 + 500)
  };
}

async function fixtureRepo() {
  const parent = await mkdtemp(join(tmpdir(), "devguard-gitobs-"));
  cleanup.push(parent);
  const root = join(parent, "project");
  await mkdir(root);
  const time = clock();
  const env = (extra = {}) => ({
    ...process.env,
    GIT_AUTHOR_NAME: "Fixture Author",
    GIT_AUTHOR_EMAIL: "author@example.invalid",
    GIT_COMMITTER_NAME: "Fixture Author",
    GIT_COMMITTER_EMAIL: "author@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_COMMITTER_DATE: `@${time.tick()} +0000`,
    GIT_AUTHOR_DATE: `@${time.seconds} +0000`,
    ...extra
  });
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: env() })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await git(root, "add", ".gitignore");
  await git(root, "commit", "-q", "-m", "init");
  let serial = 0;
  const commit = async (cwd, message = `change ${(serial += 1)}`) => {
    await git(cwd, "commit", "-q", "--allow-empty", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  return { parent, root, git, commit, time };
}

const gitEvents = async (root) => (await readProjectEvents(root)).filter((event) => event.type === "GIT_ACTIVITY_OBSERVED");
const ofKind = (events, activity) => events.filter((event) => event.payload.activity === activity);
const observer = (repo, options = {}) => new GitObserver(repo.root, { now: repo.time.now, ...options });

test("1+2. main repository and linked worktrees are discovered, including under gitignored .local/", async () => {
  const repo = await fixtureRepo();
  await mkdir(join(repo.root, ".local"), { recursive: true });
  await repo.git(repo.root, "worktree", "add", "-q", ".local/ci/source", "-b", "ci-branch");
  await repo.git(repo.root, "worktree", "add", "-q", "--detach", ".local/qa/source", "HEAD");
  await repo.git(repo.root, "worktree", "lock", ".local/qa/source");
  const discovery = await discoverGit(repo.root);
  const summary = discovery.worktrees.map(({ kind, path, branch, detached, locked, status }) => ({ kind, path, branch, detached, locked, status }));
  assert.deepEqual(summary, [
    { kind: "MAIN", path: ".", branch: "main", detached: false, locked: false, status: "PRESENT" },
    { kind: "LINKED", path: ".local/ci/source", branch: "ci-branch", detached: false, locked: false, status: "PRESENT" },
    { kind: "LINKED", path: ".local/qa/source", branch: undefined, detached: true, locked: true, status: "PRESENT" }
  ]);
  // One repository: worktrees share its id; keys come from the admin dir, not the path.
  assert.equal(new Set(discovery.worktrees.map((worktree) => worktree.repo)).size, 1);
  assert.deepEqual(discovery.worktrees.map((worktree) => worktree.key.split("/")[1]), ["main", "source", "source1"]);

  // A commit inside the ignored worktree is seen (main's own diff never shows it).
  const first = await observer(repo).poll();
  assert.equal(ofKind(first.events, "WORKTREE_DISCOVERED").length, 3);
  const live = observer(repo);
  await live.poll();
  const sha = await repo.commit(join(repo.root, ".local/ci/source"), "fix(ci): work in ignored worktree");
  const result = await live.poll();
  const [added] = ofKind(result.events, "COMMITS_ADDED");
  assert.equal(added.payload.worktree.path, ".local/ci/source");
  assert.equal(added.payload.commits[0].sha, sha);
  assert.equal(added.payload.mode, "LIVE");
});

test("3. independent clones are found only under explicit discovery roots, bounded, never through symlinks or outside the project", async () => {
  const repo = await fixtureRepo();
  await mkdir(join(repo.root, ".local/nested"), { recursive: true });
  await repo.git(repo.root, "clone", "-q", repo.root, join(repo.root, ".local/nested/clone"));
  // The same commit reaches both repositories (the clone fast-forwards to it).
  await repo.commit(repo.root, "shared commit");
  await repo.git(join(repo.root, ".local/nested/clone"), "pull", "-q", "--ff-only");
  // A repository outside the project, reachable only through a symlink.
  const outside = join(repo.parent, "outside");
  await mkdir(outside);
  await repo.git(outside, "init", "-q", "-b", "main");
  await symlink(outside, join(repo.root, ".local/link-out"));

  const plain = await discoverGit(repo.root);
  assert.deepEqual(plain.worktrees.map((worktree) => worktree.kind), ["MAIN"], "no clone search by default");
  assert.equal(plain.dirsScanned, 0);

  const searched = await discoverGit(repo.root, { discoveryRoots: [".local", "../outside"] });
  const clones = searched.worktrees.filter((worktree) => worktree.kind === "CLONE");
  assert.deepEqual(clones.map((worktree) => worktree.path), [".local/nested/clone"]);
  assert.notEqual(clones[0].repo, searched.worktrees[0].repo, "a clone is a different repository even with the same commits");
  assert.equal(clones[0].lineage, searched.worktrees[0].repo, "a clone of this project (local-path origin) shares the project's commit lineage");
  assert.equal(searched.repos.find((entry) => entry.kind === "CLONE")?.evidence, "local-origin");
  assert.ok(searched.errors.some((error) => error.includes("outside the project")));
  assert.ok(!searched.worktrees.some((worktree) => worktree.path.includes("link-out")));
  assert.equal(searched.clonesScanned, true);

  // Same SHA in the project and its own clone: one lineage, recorded once
  // (0.15 — before, the clone's fast-forward counted the commit a second time).
  const result = await observer(repo, { discoveryRoots: [".local"] }).poll();
  const added = ofKind(result.events, "COMMITS_ADDED");
  const shared = added.filter((event) => event.payload.commits.some((commit) => commit.subject === "shared commit"));
  assert.equal(shared.length, 1, "a commit shared by the project and its clone is recorded once");

  const tight = await discoverGit(repo.root, { discoveryRoots: [".local"], limits: { maxDirs: 1 } });
  assert.equal(tight.truncated.dirs, true);
  assert.equal(tight.clonesScanned, false, "an incomplete search proves nothing about missing clones");
});

test("4+5. a new commit is observed LIVE once; repeated polls add nothing", async () => {
  const repo = await fixtureRepo();
  const watcher = observer(repo);
  const initial = await watcher.poll();
  assert.ok(initial.events.every((event) => event.payload.mode === "BACKFILL"), "the first poll only reconstructs");
  const sha = await repo.commit(repo.root, "feat: observed live");
  const live = await watcher.poll();
  assert.equal(live.events.length, 1);
  const [event] = live.events;
  assert.equal(event.type, "GIT_ACTIVITY_OBSERVED");
  assert.equal(event.provenance, "OBSERVED");
  assert.equal(event.taskId, undefined);
  assert.deepEqual({ activity: event.payload.activity, mode: event.payload.mode, operation: event.payload.operation, sha: event.payload.commits[0].sha, subject: event.payload.commits[0].subject }, { activity: "COMMITS_ADDED", mode: "LIVE", operation: "commit", sha, subject: "feat: observed live" });
  const before = (await gitEvents(repo.root)).length;
  for (let index = 0; index < 3; index += 1) assert.equal((await watcher.poll()).events.length, 0);
  assert.equal((await gitEvents(repo.root)).length, before);

  // Re-appending the very same events (a second observer racing) changes nothing in the fold.
  const folded = foldEvents(await readProjectEvents(repo.root));
  await appendProjectEvents(repo.root, live.events);
  const refolded = foldEvents(await readProjectEvents(repo.root));
  assert.deepEqual(refolded.git, folded.git);
  // No author identity anywhere in the ledger.
  const ledger = await readFile(join(repo.root, ".devguard/events/task-events.jsonl"), "utf8");
  assert.ok(!ledger.includes("author@example.invalid") && !ledger.includes("Fixture Author"));
  assert.ok(!ledger.includes(repo.parent), "no absolute path is stored");
});

test("6. a recreated observer resumes from the ledger cursor: no duplicates, catch-up is BACKFILL", async () => {
  const repo = await fixtureRepo();
  await observer(repo).poll();
  const recorded = (await gitEvents(repo.root)).length;
  assert.equal((await observer(repo).poll()).events.length, 0);
  assert.equal((await gitEvents(repo.root)).length, recorded);
  // Work done while no observer ran is reconstructed after the fact, once.
  await repo.commit(repo.root, "while devguard was down");
  const restarted = await observer(repo).poll();
  assert.equal(restarted.events.length, 1);
  assert.equal(restarted.events[0].payload.mode, "BACKFILL");
  assert.equal(restarted.events[0].provenance, "DERIVED");
  assert.equal((await observer(repo).poll()).events.length, 0);
});

test("7. ledger rotation carries the Git cursor and dedupe state forward", async () => {
  const repo = await fixtureRepo();
  const worktree = join(repo.root, ".local/wt");
  await repo.git(repo.root, "worktree", "add", "-q", ".local/wt", "-b", "wt");
  for (let index = 0; index < 3; index += 1) await repo.commit(worktree);
  await observer(repo).poll();
  const ledgerPath = join(repo.root, ".devguard/events/task-events.jsonl");
  // Pad past PROJECT_EVENTS_RETENTION (2 MiB) with unrelated events, then append one to rotate.
  const filler = [];
  for (let index = 0; index < 1100; index += 1) filler.push(JSON.stringify({ schemaVersion: 1, eventId: `ev_fill${index}`, timestamp: new Date().toISOString(), type: "COMMAND_OBSERVED", provenance: "OBSERVED", payload: { command: `echo ${"x".repeat(1900)}`, commandKey: `k${index % 7}`, observedAt: new Date().toISOString() } }));
  await appendFile(ledgerPath, `${filler.join("\n")}\n`);
  await appendProjectEvents(repo.root, [{ type: "COMMAND_OBSERVED", provenance: "OBSERVED", payload: { command: "echo rotate", commandKey: "rotate", observedAt: new Date().toISOString() } }]);
  assert.ok((await stat(`${ledgerPath}.1`)).size > 2 * 1024 * 1024, "rotated");
  // 0.13: the checkpoint is written into the live file BEFORE the rename, so
  // it closes the rotated generation; the new live file starts with a seed
  // copy of it (same state, same `covers`) for readers of older builds.
  const rotatedLines = (await readFile(`${ledgerPath}.1`, "utf8")).split("\n").filter(Boolean);
  const checkpoint = JSON.parse(rotatedLines.at(-1));
  assert.equal(checkpoint.type, "STATE_CHECKPOINT", "the rotated generation ends with its checkpoint");
  assert.ok(checkpoint.payload.covers?.lastEventId, "it names the last line it covers");
  const live = (await readFile(ledgerPath, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(live.length, 1, "the new live file holds only the seed");
  assert.equal(live[0].type, "STATE_CHECKPOINT");
  assert.deepEqual(live[0].payload.covers, checkpoint.payload.covers, "the seed covers what the checkpoint covers");
  assert.deepEqual(live[0].payload.folded, checkpoint.payload.folded, "and carries the same state");
  assert.equal(checkpoint.payload.folded.git.worktrees.length, 2);
  assert.ok(checkpoint.payload.folded.git.worktrees.every((entry) => entry.cursor));
  assert.ok(checkpoint.payload.folded.git.seenCommits.length >= 3);

  assert.equal((await observer(repo).poll()).events.length, 0, "nothing re-recorded after rotation");
  await repo.commit(worktree, "after rotation");
  const next = await observer(repo).poll();
  assert.deepEqual(next.events.map((event) => event.payload.activity), ["COMMITS_ADDED"]);
  assert.equal(next.events[0].payload.count, 1);
  // compactForCheckpoint keeps the git state bounded but complete for dedupe.
  const compacted = compactForCheckpoint(foldEvents(await readProjectEvents(repo.root)));
  assert.ok(compacted.git.recent.length <= GIT_LIMITS.checkpointRecent);
  assert.equal(compacted.git.worktrees.length, 2);
});

test("8. backfill: 14-day window, 50 commit details, 500 count cap, truncation stated", async () => {
  const repo = await fixtureRepo();
  // Old work, outside the window.
  repo.time.tick(-30 * 86_400);
  await repo.commit(repo.root, "ancient");
  repo.time.tick(30 * 86_400);
  for (let index = 0; index < 60; index += 1) await repo.commit(repo.root, `feat: commit ${index}`);
  const result = await observer(repo).poll();
  const [backfill] = ofKind(result.events, "COMMITS_ADDED");
  assert.equal(backfill.payload.mode, "BACKFILL");
  assert.equal(backfill.payload.commits.length, 50);
  assert.equal(backfill.payload.count, 61, "60 + the fixture's initial commit");
  assert.equal(backfill.payload.more.length, 11);
  assert.ok(!backfill.payload.truncated);
  assert.ok(!backfill.payload.commits.some((commit) => commit.subject === "ancient"));
  const [discovered] = ofKind(result.events, "WORKTREE_DISCOVERED");
  assert.equal(discovered.payload.backfill.coverage, "REFLOG");
  assert.equal(discovered.payload.backfill.commits, 61);
  assert.ok(discovered.payload.backfill.beforeWindow >= 1, "entries before the window are counted, not reconstructed");
  assert.ok(JSON.stringify(backfill).length <= 16_000);

  // A fast-forward bringing in > 500 commits: counted to the cap and marked truncated.
  const bulk = await fixtureRepo();
  const lines = [];
  for (let index = 0; index < 520; index += 1) lines.push(`commit refs/heads/bulk`, `mark :${index + 1}`, `committer Bulk <bulk@example.invalid> ${bulk.time.seconds} +0000`, `data 6`, `bulk${String(index % 10)}`, index === 0 ? `from refs/heads/main` : `from :${index}`, "");
  await new Promise((resolvePromise, reject) => {
    const child = execFile("git", ["fast-import", "--quiet"], { cwd: bulk.root }, (error) => (error ? reject(error) : resolvePromise()));
    child.stdin.end(`${lines.join("\n")}\n`);
  });
  await bulk.git(bulk.root, "merge", "-q", "--ff-only", "bulk");
  const big = await observer(bulk).poll();
  const [capped] = ofKind(big.events, "COMMITS_ADDED");
  assert.equal(capped.payload.count, 500);
  assert.equal(capped.payload.truncated, true);
  assert.equal(capped.payload.commits.length + (capped.payload.more?.length ?? 0), 500);
  assert.ok(JSON.stringify(capped).length <= 16_000);
});

test("9. a commit on a detached HEAD in a linked worktree", async () => {
  const repo = await fixtureRepo();
  await repo.git(repo.root, "worktree", "add", "-q", "--detach", ".local/detached", "HEAD");
  const watcher = observer(repo);
  await watcher.poll();
  const sha = await repo.commit(join(repo.root, ".local/detached"), "fix: on detached head");
  const { events } = await watcher.poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.worktree.path, ".local/detached");
  assert.equal(events[0].payload.commits[0].sha, sha);
  const state = watcher.gitState.worktrees.find((entry) => entry.path === ".local/detached");
  assert.equal(state.detached, true);
  assert.equal(state.head, sha);
});

test("10. A→B→A→B are separate real switches (same second, identical reflog tuples kept apart)", async () => {
  const repo = await fixtureRepo();
  await repo.git(repo.root, "branch", "b");
  const watcher = observer(repo);
  await watcher.poll();
  // Same committer second for every checkout: identity cannot rely on time alone.
  const second = repo.time.tick(5);
  const checkout = (branch) => execFileAsync("git", ["checkout", "-q", branch], { cwd: repo.root, env: { ...process.env, GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@example.invalid", GIT_COMMITTER_DATE: `@${second} +0000` } });
  await checkout("b");
  await checkout("main");
  await checkout("b");
  const { events } = await watcher.poll();
  const switches = ofKind(events, "BRANCH_SWITCHED");
  assert.deepEqual(switches.map((event) => `${event.payload.from}->${event.payload.to}`), ["main->b", "b->main", "main->b"]);
  assert.equal(new Set(switches.map((event) => event.payload.activityId)).size, 3);
  assert.equal(watcher.gitState.counts.branchSwitches, 3);
  assert.equal((await watcher.poll()).events.length, 0);
  // Backfill restores past switches too, not only commits.
  const replay = await new GitObserver(repo.root, { dryRun: true, initialState: null, now: repo.time.now }).poll();
  assert.equal(ofKind(replay.events, "BRANCH_SWITCHED").filter((event) => event.payload.mode === "BACKFILL").length, 3);
});

test("11. HEAD rewrites (reset, amend, rebase) are recorded and the cursor stays safe", async () => {
  const repo = await fixtureRepo();
  await repo.commit(repo.root, "base");
  const watcher = observer(repo);
  await watcher.poll();
  await repo.commit(repo.root, "to be dropped");
  await repo.git(repo.root, "reset", "-q", "--hard", "HEAD~1");
  let { events } = await watcher.poll();
  assert.deepEqual(events.map((event) => event.payload.activity), ["COMMITS_ADDED", "HEAD_REWRITTEN"]);
  assert.equal(events[1].payload.operation, "reset");

  await repo.commit(repo.root, "to amend");
  await repo.git(repo.root, "commit", "-q", "--amend", "--allow-empty", "-m", "amended");
  ({ events } = await watcher.poll());
  assert.deepEqual(events.map((event) => `${event.payload.activity}:${event.payload.operation}`), ["COMMITS_ADDED:commit", "HEAD_REWRITTEN:amend", "COMMITS_ADDED:amend"]);

  await repo.git(repo.root, "checkout", "-q", "-b", "topic");
  await repo.commit(repo.root, "topic work");
  await repo.git(repo.root, "checkout", "-q", "main");
  await repo.commit(repo.root, "main moves");
  await repo.git(repo.root, "checkout", "-q", "topic");
  await watcher.poll();
  await repo.git(repo.root, "rebase", "-q", "main");
  ({ events } = await watcher.poll());
  assert.ok(ofKind(events, "HEAD_REWRITTEN").some((event) => event.payload.operation === "rebase"));
  assert.equal(ofKind(events, "COMMITS_ADDED").reduce((sum, event) => sum + event.payload.count, 0), 1, "the rebased (new) commit only");
  assert.equal((await watcher.poll()).events.length, 0);
  await repo.commit(repo.root, "after rewrite");
  assert.equal((await watcher.poll()).events.length, 1);
});

test("12. missing, moved, inaccessible and restored worktrees", async () => {
  const repo = await fixtureRepo();
  await repo.git(repo.root, "worktree", "add", "-q", ".local/a", "-b", "a");
  const watcher = observer(repo);
  await watcher.poll();
  const kinds = async () => (await watcher.poll()).events.map((event) => event.payload.activity);

  await repo.git(repo.root, "worktree", "move", ".local/a", ".local/b");
  assert.deepEqual(await kinds(), ["WORKTREE_MOVED"]);
  assert.equal(watcher.gitState.worktrees.length, 2, "same worktree identity after a move");

  await rename(join(repo.root, ".local/b"), join(repo.root, ".local/away"));
  assert.deepEqual(await kinds(), ["WORKTREE_MISSING"]);
  assert.deepEqual(await kinds(), []);
  await rename(join(repo.root, ".local/away"), join(repo.root, ".local/b"));
  assert.deepEqual(await kinds(), ["WORKTREE_RESTORED"]);

  if (process.getuid?.() !== 0) {
    const reflog = join(repo.root, ".git/worktrees/a/logs/HEAD");
    await chmod(reflog, 0o000);
    try {
      assert.deepEqual(await kinds(), ["WORKTREE_INACCESSIBLE"]);
      assert.deepEqual(await kinds(), [], "stays inaccessible without flapping");
    } finally {
      await chmod(reflog, 0o644);
    }
    // Work done meanwhile is not lost once it becomes readable again.
    await repo.commit(join(repo.root, ".local/b"), "while unreadable");
    assert.deepEqual(await kinds(), ["WORKTREE_RESTORED", "COMMITS_ADDED"]);
  }
  // Deleted for good: missing, never a crash.
  await rm(join(repo.root, ".local/b"), { recursive: true, force: true });
  assert.deepEqual(await kinds(), ["WORKTREE_MISSING"]);
  await repo.git(repo.root, "worktree", "prune");
  assert.deepEqual(await kinds(), [], "already missing");
  // Removed through git: gone from the worktree list.
  await repo.git(repo.root, "worktree", "add", "-q", ".local/c", "-b", "c");
  assert.deepEqual(await kinds(), ["WORKTREE_DISCOVERED"]);
  await repo.git(repo.root, "worktree", "remove", ".local/c");
  const { events } = await watcher.poll();
  assert.deepEqual(events.map((event) => [event.payload.activity, event.payload.reason]), [["WORKTREE_MISSING", "no longer registered"]]);
  assert.deepEqual(await kinds(), []);
});

test("13. no reflog or an expired one: HEAD comparison fallback, no false reconstruction", async () => {
  const repo = await fixtureRepo();
  const watcher = observer(repo);
  await watcher.poll();
  // Expired: the cursor entry is gone; resume by Git time, exactly once.
  await repo.git(repo.root, "reflog", "expire", "--expire=now", "--all");
  const sha = await repo.commit(repo.root, "after expiry");
  let { events } = await watcher.poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.commits[0].sha, sha);
  assert.equal((await watcher.poll()).events.length, 0);

  // Absent: no reflog at all. Only before/after HEAD is known.
  await repo.git(repo.root, "config", "core.logAllRefUpdates", "false");
  await rm(join(repo.root, ".git/logs"), { recursive: true, force: true });
  const fresh = observer(repo, { initialState: null, dryRun: true });
  const first = await fresh.poll();
  assert.equal(ofKind(first.events, "WORKTREE_DISCOVERED")[0].payload.backfill.coverage, "NO_REFLOG");
  assert.equal(ofKind(first.events, "COMMITS_ADDED").length, 0, "nothing is claimed as reconstructed");
  const next = await repo.commit(repo.root, "no reflog");
  ({ events } = await watcher.poll());
  assert.deepEqual(events.map((event) => `${event.payload.activity}:${event.payload.source}`), ["COMMITS_ADDED:HEAD_COMPARE"]);
  assert.equal(events[0].payload.commits[0].sha, next);
  assert.equal((await watcher.poll()).events.length, 0);
});

test("14. Git activity without any task: no task is created, the projection stays empty", async () => {
  const repo = await fixtureRepo();
  await repo.git(repo.root, "worktree", "add", "-q", ".local/wt", "-b", "wt");
  await repo.commit(join(repo.root, ".local/wt"));
  await observer(repo).poll();
  const folded = foldEvents(await readProjectEvents(repo.root));
  assert.ok(folded.git.worktrees.length === 2 && folded.git.counts.commits >= 1);
  assert.deepEqual([folded.tasks, folded.validations, folded.decisions, folded.commands], [[], [], [], []]);
  const view = await computeProjectState(repo.root, { write: false });
  assert.equal(view.task, null);
  assert.equal(view.outcome, null);
  assert.equal(view.nextIntent, null);
  assert.equal(view.blockerCounts.inForce, 0);
  assert.equal(view.validations.counts.current, 0);
});

test("15. adding Git events leaves tasks, validations, decisions, blockers and completion unchanged", async () => {
  // Real Git events from a fixture repository, stamped into the fixture's time range.
  const repo = await fixtureRepo();
  await repo.git(repo.root, "worktree", "add", "-q", ".local/wt", "-b", "wt");
  for (let index = 0; index < 4; index += 1) await repo.commit(join(repo.root, ".local/wt"), `fix: ${index}`);
  await repo.git(join(repo.root, ".local/wt"), "checkout", "-q", "-b", "wt2");
  const { events: git } = await new GitObserver(repo.root, { dryRun: true, initialState: null, now: repo.time.now }).poll();
  assert.ok(git.length >= 4);
  const interleave = (events) => {
    const out = [];
    events.forEach((event, index) => {
      out.push(event);
      if (index % 9 === 0) for (const gitEvent of git) out.push({ ...gitEvent, timestamp: event.timestamp, taskId: index % 2 ? event.taskId : undefined });
    });
    return out;
  };
  const withoutGit = foldEvents(fixture);
  const withGit = foldEvents(interleave(fixture));
  for (const key of ["tasks", "validations", "decisions", "commands"]) assert.deepEqual(withGit[key], withoutGit[key], key);
  assert.equal(withoutGit.git, undefined);
  assert.ok(withGit.git.counts.commits >= 4);
  // Through a checkpoint as well.
  const checkpointed = foldEvents([{ schemaVersion: 1, eventId: "ev_cp", timestamp: fixture.at(-1).timestamp, type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: compactForCheckpoint(withGit) } }, ...git]);
  assert.deepEqual(checkpointed.tasks, foldEvents([{ schemaVersion: 1, eventId: "ev_cp", timestamp: fixture.at(-1).timestamp, type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: compactForCheckpoint(withoutGit) } }]).tasks);
  assert.deepEqual(checkpointed.git.worktrees, withGit.git.worktrees, "duplicates after a checkpoint change nothing");

  const now = { fingerprints: {}, codeStateHash: "h" };
  // gitActivity (U3) and untaskedGitWork (Git work no task accounts for) are
  // the only fields Git events add: separate projections beside the tasks.
  const strip = (view) => {
    const { generatedAt: _generatedAt, ledger: _ledger, gitActivity: _gitActivity, untaskedGitWork: _untaskedGitWork, ...rest } = view;
    return rest;
  };
  const a = projectFoldedState(withoutGit, now, "2026-11-16T00:00:00.000Z");
  const b = projectFoldedState(withGit, now, "2026-11-16T00:00:00.000Z");
  assert.deepEqual(strip(b), strip(a));
  assert.equal(a.gitActivity, undefined);
  assert.equal(b.gitActivity.taskAssociation, "UNKNOWN");
  assert.equal(b.gitActivity.unboundActivityCount, b.gitActivity.counts.events);
  assert.deepEqual([b.task, b.outcome, b.activeBlockers, b.blockerCounts, b.activeDecisions, b.validations.counts], [a.task, a.outcome, a.activeBlockers, a.blockerCounts, a.activeDecisions, a.validations.counts]);
  // Completion: closed tasks and their outcomes are the same.
  assert.deepEqual(withGit.tasks.map((task) => [task.taskId, task.closedAt, task.outcomes.at(-1)?.status]), withoutGit.tasks.map((task) => [task.taskId, task.closedAt, task.outcomes.at(-1)?.status]));
});

test("safety: only read-only git; an append failure leaves the cursor where it was", async () => {
  for (const args of [["fetch"], ["pull"], ["push"], ["reset", "--hard"], ["clean", "-fd"], ["gc"], ["prune"], ["worktree", "prune"], ["worktree", "remove", "x"], ["worktree", "add", "x"], ["reflog", "expire"], ["update-ref", "HEAD", "x"], ["log", "--output=x"]]) {
    assert.throws(() => assertReadOnlyGitArgs(args), /refusing|only used/, args.join(" "));
  }
  for (const args of [["rev-parse", "--show-toplevel"], ["worktree", "list", "--porcelain", "-z"], ["log", "--format=%H", "HEAD"], ["merge-base", "--is-ancestor", "a", "b"], ["for-each-ref", "--format=%(refname)"]]) assertReadOnlyGitArgs(args);

  const repo = await fixtureRepo();
  const ledger = join(repo.root, ".devguard/events/task-events.jsonl");
  await mkdir(ledger, { recursive: true }); // a directory where the ledger file should be: appends fail
  const watcher = observer(repo);
  await assert.rejects(() => watcher.poll());
  assert.equal(watcher.gitState, undefined, "nothing applied in memory");
  await rm(ledger, { recursive: true });
  const retried = await watcher.poll();
  assert.ok(retried.written && retried.events.length > 0);
  assert.ok(retried.events.every((event) => event.payload.mode === "BACKFILL"), "a failed first poll does not turn later findings into LIVE");
  assert.equal((await watcher.poll()).events.length, 0);
});

test("parsing: porcelain -z records and reflog operations", () => {
  const records = parseWorktreeList("worktree /r\0HEAD aaaa\0branch refs/heads/main\0\0worktree /r/.local/x\0HEAD bbbb\0detached\0locked reason here\0\0worktree /gone\0HEAD cccc\0branch refs/heads/g\0prunable gitdir file points to non-existent location\0\0", true);
  assert.deepEqual(records.map((record) => [record.path, record.branch, record.detached, record.locked, Boolean(record.prunable)]), [["/r", "main", false, false, false], ["/r/.local/x", undefined, true, true, false], ["/gone", "g", false, false, true]]);
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const zero = "0".repeat(40);
  assert.equal(analyzeReflogEntry({ old: a, new: b, message: "checkout: moving from main to feat" }).switch.to, "feat");
  assert.equal(analyzeReflogEntry({ old: a, new: a, message: "checkout: moving from main to main" }), undefined);
  assert.equal(analyzeReflogEntry({ old: zero, new: b, message: "" }), undefined, "worktree creation adds no commits");
  assert.equal(analyzeReflogEntry({ old: zero, new: b, message: "clone: from x" }), undefined, "a clone's history is not new work");
  assert.deepEqual(analyzeReflogEntry({ old: a, new: b, message: "commit (amend): x" }).operation, "amend");
  assert.equal(analyzeReflogEntry({ old: a, new: b, message: "merge topic: Fast-forward" }).range, true);
  assert.equal(analyzeReflogEntry({ old: a, new: b, message: "reset: moving to HEAD~1" }).rewriteCandidate, true);
  // Reducer bounds.
  let state;
  for (let index = 0; index < 1200; index += 1) {
    state = applyGitActivity(state, { activity: "COMMITS_ADDED", mode: "LIVE", activityId: `ga_${index}`, worktree: { key: `r/${index % 70}`, repo: "r", kind: "LINKED", path: `w${index % 70}` }, observedAt: new Date(index * 1000).toISOString(), source: "REFLOG", commits: [{ sha: (index + 0x100000000000).toString(16).padEnd(40, "0") }], count: 1 }, `ev_${index}`);
  }
  assert.ok(state.worktrees.length <= GIT_LIMITS.worktrees);
  assert.equal(state.seenCommits.length, GIT_LIMITS.seenCommits);
  assert.equal(state.recent.length, GIT_LIMITS.recent);
});
