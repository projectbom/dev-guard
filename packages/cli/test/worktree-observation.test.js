// Worktree observation (PartnerFlow 2026-12-06 audit): Codex agents always
// call DevGuard from the main project root, so no task ever carried its
// linked worktree (0 of 44), although ~17% of their commands ran in linked
// worktrees — some outside the project folder — and ChatGPT web work
// committed in worktrees with no task at all. Covered here:
// - where a command ran (transcript cwd, `cd X`, `git -C X`);
// - which linked worktrees a task's own commands touched (by Git's records);
// - Git work no task accounts for (untaskedGitWork) — by observation, never time alone;
// - MCP `workingDirectory`, and MCP calls that name no tree using the task's own tree.
// Every scenario runs in an isolated temp fixture (own HOME, no provider thread ids).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { ensureDevguardWorkspace, worktreesTouchedByCommands } from "../dist/runtime-state.js";
import { foldEvents, readProjectEvents } from "../dist/project-state.js";
import { linkedWorktreeOf, listLinkedWorktrees } from "../dist/execution-worktree.js";
import { codexCommandFromItem, claudeCommandFromResult, placeFields } from "../dist/observed-commands.js";
import { attributeGitEntry, untaskedGitWork } from "../dist/git-attribution.js";
import { untaskedLine } from "../dist/agent-lifecycle.js";
import { GitObserver } from "../dist/git-observer.js";
import { GitLedgerTail } from "../dist/git-watch.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

function childEnv(overrides) {
  const env = fixtureEnv(overrides);
  delete env.NODE_TEST_CONTEXT;
  return env;
}

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "devguard-wtobs-"));
  cleanup.push(parent);
  const root = join(parent, "fixture-main");
  const home = join(parent, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  const real = await realpath(root);
  const addWorktree = async (dir, branch) => {
    await mkdir(join(dir, ".."), { recursive: true });
    await git(root, "worktree", "add", "-q", "-b", branch, dir);
    return realpath(dir);
  };
  return { parent, root, real, home, git, addWorktree };
}

async function mcp(repo, name, args) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.root, env: childEnv({ HOME: repo.home, ...NO_THREAD }), stderr: "pipe" });
  const client = new Client({ name: "worktree-observation-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: Boolean(result.isError), json: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
}

// --- where a command ran ---------------------------------------------------------------

test("command place: Codex cwd (file URL), `cd X &&`, `git -C X`, `~/`; relative names resolve against cwd; variables are skipped", () => {
  const codex = codexCommandFromItem(
    { type: "CommandExecution", command: ["/bin/zsh", "-lc", "cd .local/a/source && pnpm test && git -C /abs/other status"], cwd: "file:///Users/me/proj", exit_code: 0 },
    "2026-12-01T00:00:00.000Z",
    "t"
  );
  assert.equal(codex.cwd, "/Users/me/proj");
  assert.deepEqual(codex.dirs, ["/Users/me/proj/.local/a/source", "/abs/other"]);
  assert.equal(codex.exitCode, 0, "matching fields are unchanged");

  const claude = claudeCommandFromResult("cd ~/elsewhere/wt; npm run build", { content: "ok" }, "2026-12-01T00:00:00.000Z", "t", "/Users/me/proj");
  assert.equal(claude.cwd, "/Users/me/proj");
  assert.deepEqual(claude.dirs, [join(homedir(), "elsewhere/wt")]);

  assert.deepEqual(placeFields('cd "$WT" && cd - && make', "/p"), { cwd: "/p" }, "a variable or `cd -` names no certain directory");
  assert.deepEqual(placeFields("cd sub && make", undefined), {}, "a relative name without a known cwd is unknown");
});

// --- which linked worktrees a task touched --------------------------------------------

test("touched worktrees: by Git's own records, inside or outside the project, deepest wins, main is never listed; /tmp ≡ /private/tmp", { timeout: 60_000 }, async () => {
  const repo = await fixture();
  const inside = await repo.addWorktree(join(repo.root, ".local", "fix", "source"), "fix");
  const outside = await repo.addWorktree(join(repo.parent, "release-prep", "rel"), "rel");
  const nested = await repo.addWorktree(join(outside, "evidence", "run", "source"), "nested");

  const linked = await listLinkedWorktrees(repo.root);
  assert.deepEqual(new Set(linked.map((entry) => entry.absPath)), new Set([inside, outside, nested]));
  assert.equal(linked.find((entry) => entry.absPath === inside).path, ".local/fix/source");
  assert.match(linked.find((entry) => entry.absPath === outside).path, /^<outside>\/rel$/);
  assert.equal(linkedWorktreeOf(linked, join(nested, "src")).absPath, nested, "a worktree nested in another: the deepest");
  assert.equal(linkedWorktreeOf(linked, join(outside, "src")).absPath, outside);
  assert.equal(linkedWorktreeOf(linked, repo.real), undefined, "the main tree is not a linked worktree");
  if (outside.startsWith("/private/")) {
    assert.equal(linkedWorktreeOf(linked, outside.slice("/private".length)).absPath, outside, "/tmp/... names the same place as /private/tmp/...");
  }

  const at = (minute) => `2026-12-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const touched = await worktreesTouchedByCommands(repo.root, [
    { command: "pnpm test", key: "a", at: at(1), provider: "codex", thread: "t", cwd: inside },
    { command: "git status", key: "b", at: at(2), provider: "codex", thread: "t", cwd: repo.real, dirs: [outside] },
    { command: "make", key: "c", at: at(3), provider: "codex", thread: "t", cwd: join(inside, "src") },
    { command: "ls", key: "d", at: at(4), provider: "codex", thread: "t", cwd: repo.real }
  ]);
  assert.deepEqual(
    touched.map(({ path, commands, lastAt }) => ({ path, commands, lastAt })),
    [
      { path: ".local/fix/source", commands: 2, lastAt: at(3) },
      { path: linked.find((entry) => entry.absPath === outside).path, commands: 1, lastAt: at(2) }
    ]
  );
});

// --- Git work no task accounts for ----------------------------------------------------

test("attribution: a Git change is a task's only by observation — main during a main task, or a worktree the task's own commands touched", () => {
  const MAIN = "r/main";
  const WT = "r/wt";
  const OTHER = "r/other";
  const entry = (worktree, at, activity = "COMMITS_ADDED") => ({ eventId: "e", activityId: "a", activity, mode: "LIVE", worktree, path: worktree, observedAt: at, count: 1 });
  const tasks = [
    { taskId: "observed", startedAt: "2026-12-01T01:00:00.000Z", closedAt: "2026-12-01T02:00:00.000Z", closed: { observedWorktrees: [{ worktree: WT }] } },
    { taskId: "blind", startedAt: "2026-12-01T03:00:00.000Z", closedAt: "2026-12-01T04:00:00.000Z", closed: {} },
    { taskId: "open", startedAt: "2026-12-01T05:00:00.000Z" }
  ];
  const mains = new Set([MAIN]);
  const now = Date.parse("2026-12-01T06:00:00.000Z");
  assert.equal(attributeGitEntry(entry(WT, "2026-12-01T00:30:00.000Z"), tasks, mains, now), "UNTASKED", "no task was open");
  assert.equal(attributeGitEntry(entry(MAIN, "2026-12-01T01:30:00.000Z"), tasks, mains, now), "TASK", "main during a main-tree task");
  assert.equal(attributeGitEntry(entry(WT, "2026-12-01T01:30:00.000Z"), tasks, mains, now), "TASK", "the task's commands ran there");
  assert.equal(attributeGitEntry(entry(WT, "2026-12-01T02:01:00.000Z"), tasks, mains, now), "TASK", "a commit right after done still is the task's");
  assert.equal(attributeGitEntry(entry(OTHER, "2026-12-01T01:30:00.000Z"), tasks, mains, now), "UNTASKED", "the open task never ran a command there: someone else");
  assert.equal(attributeGitEntry(entry(OTHER, "2026-12-01T03:30:00.000Z"), tasks, mains, now), "UNKNOWN", "the task's commands could not be observed");
  assert.equal(attributeGitEntry(entry(OTHER, "2026-12-01T05:30:00.000Z"), tasks, mains, now), "UNKNOWN", "a still-open task may yet show it ran there");
  assert.equal(attributeGitEntry({ ...entry(OTHER, "2026-12-01T00:30:00.000Z"), mode: "BACKFILL" }, tasks, mains, now), "UNKNOWN", "a backfilled entry without Git time has no time to judge");

  const git = {
    worktrees: [
      { key: MAIN, repo: "r", kind: "MAIN", path: ".", status: "PRESENT", recentIds: [], firstSeenAt: "x" },
      { key: OTHER, repo: "r", kind: "LINKED", path: ".local/other/source", status: "PRESENT", branch: "codex/other", recentIds: [], firstSeenAt: "x" }
    ],
    seenCommits: [],
    recent: [
      { ...entry(OTHER, "2026-12-01T00:20:00.000Z", "WORKTREE_DIRTY"), path: ".local/other/source" },
      { ...entry(OTHER, "2026-12-01T00:30:00.000Z"), path: ".local/other/source", count: 2 },
      { ...entry(OTHER, "2026-12-01T00:31:00.000Z", "WORKTREE_DISCOVERED"), path: ".local/other/source" },
      { ...entry(OTHER, "2026-12-01T03:30:00.000Z"), path: ".local/other/source" },
      { ...entry(WT, "2026-12-01T01:30:00.000Z"), path: ".local/wt/source" },
      { ...entry(OTHER, "2026-11-20T00:00:00.000Z"), path: ".local/other/source" }
    ],
    counts: { live: 6, backfill: 0, commits: 4, branchSwitches: 0, rewrites: 0 }
  };
  const work = untaskedGitWork(git, tasks, "2026-11-30T00:00:00.000Z", now);
  assert.equal(work.worktrees.length, 1);
  assert.deepEqual(work.worktrees[0], { path: ".local/other/source", commits: 2, branchSwitches: 0, edits: 1, firstAt: "2026-12-01T00:20:00.000Z", lastAt: "2026-12-01T00:30:00.000Z", branch: "codex/other" });
  assert.equal(work.unknown, 1, "the change during the blind task is counted, never claimed");
  assert.equal(untaskedLine(work.worktrees[0]), ".local/other/source (codex/other): 2 commits, uncommitted edits seen — 2026-12-01T00:20:00.000Z → 2026-12-01T00:30:00.000Z");
  assert.equal(untaskedGitWork(git, tasks.slice(0, 1).map((task) => ({ ...task, startedAt: "2026-11-01T00:00:00.000Z", closedAt: "2026-12-02T00:00:00.000Z", closed: { observedWorktrees: [{ worktree: OTHER }, { worktree: WT }] } })), "2026-11-30T00:00:00.000Z", now), undefined, "nothing unaccounted: no block");
});

// --- MCP: workingDirectory, and calls that name no tree ---------------------------------

test("MCP workingDirectory: a linked worktree (inside or outside the project folder) becomes the task's tree; later calls that name no tree use it; another repository is refused", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const outside = await repo.addWorktree(join(repo.parent, "release-prep", "rel"), "rel");

  const started = await mcp(repo, "prepare_task_context", { task: "Fix the release build in the release worktree.", workingDirectory: outside });
  assert.equal(started.isError, false, JSON.stringify(started.json));
  assert.equal(started.json.execution.root, outside, "a worktree outside the MCP root is accepted: same Git repository");
  const taskId = (await readProjectEvents(repo.root)).filter((event) => event.type === "TASK_STARTED").at(-1).taskId;
  const startedEvent = (await readProjectEvents(repo.root)).find((event) => event.type === "TASK_STARTED" && event.taskId === taskId);
  assert.match(startedEvent.payload.execution.path, /^<outside>\/rel$/);

  // The agent's next call names no tree (Codex always calls from the project root).
  const assumed = await mcp(repo, "record_validation_result", { kind: "TEST", status: "PASS", name: "release", command: "pnpm test" });
  assert.deepEqual([assumed.json.recorded.worktree, assumed.json.recorded.attribution.basis, assumed.json.recorded.taskBinding], [startedEvent.payload.execution.worktree, "ASSUMED", "UNBOUND"], "the task's tree, but a PASS nobody saw running is not counted");
  const recorded = await mcp(repo, "record_validation_result", { workingDirectory: outside, kind: "TEST", status: "PASS", name: "release", command: "pnpm test" });
  assert.equal(recorded.isError, false, JSON.stringify(recorded.json));
  assert.equal(recorded.json.recorded.taskBinding, "BOUND", "the task's own tree, not 'another tree'");
  assert.equal(recorded.json.recorded.worktree, startedEvent.payload.execution.worktree);

  // A continue that names no tree stays in the task's tree (no cross-tree refusal).
  const continued = await mcp(repo, "prepare_task_context", { task: "Fix the release build in the release worktree.", continueCurrentTask: true });
  assert.equal(continued.isError, false, JSON.stringify(continued.json));
  assert.equal(continued.json.execution?.root, outside);

  // Not this repository: refused, nothing recorded.
  const stranger = join(repo.parent, "stranger");
  await mkdir(stranger);
  await execFileAsync("git", ["init", "-q"], { cwd: stranger });
  const before = (await readProjectEvents(repo.root)).length;
  const refused = await mcp(repo, "prepare_task_context", { task: "Something else.", workingDirectory: stranger });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.json), /workingDirectory/);
  assert.equal((await readProjectEvents(repo.root)).length, before, "nothing was recorded");

  // Project-relative works too; the main tree is the default when named.
  const inside = await repo.addWorktree(join(repo.root, ".local", "fix", "source"), "fix");
  const relative = await mcp(repo, "prepare_task_context", { task: "Fix the bug in the fix worktree.", workingDirectory: ".local/fix/source/src" });
  assert.equal(relative.json.execution.root, inside, "a directory inside the worktree names the worktree");
  const main = await mcp(repo, "prepare_task_context", { task: "Update the main README.", workingDirectory: "." });
  assert.equal(main.json.execution, undefined, "the project root is the main tree");
});

test("prepare shows Git work no task accounts for (a commit in a linked worktree before any task), once, as an observation", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const wt = await repo.addWorktree(join(repo.root, ".local", "web", "source"), "codex/web-fix");
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await observer.poll();
  await writeFile(join(wt, "src", "app.ts"), "export const value = 2;\n");
  await repo.git(wt, "commit", "-q", "-am", "web: value 2");
  await observer.poll();
  assert.ok(foldEvents(await readProjectEvents(repo.root)).git.recent.some((entry) => entry.activity === "COMMITS_ADDED"), "the observer saw the commit");

  const prepared = await mcp(repo, "prepare_task_context", { task: "Continue the web fix." });
  assert.equal(prepared.isError, false, JSON.stringify(prepared.json));
  const block = prepared.json.untaskedGitWork;
  assert.ok(block, "the untasked commit is shown");
  assert.match(block.worktrees[0], /^\.local\/web\/source \(codex\/web-fix\): 1 commit/);
  assert.match(block.note, /no DevGuard task accounts for/);
});

// --- done: the worktrees the task's own commands ran in --------------------------------

test("done records observedWorktrees from the owner's Codex transcript (cwd and `cd X`); [] when read and none; main-tree commands are not listed", { timeout: 120_000 }, async () => {
  const { prepareTaskContext, processDoneEvent } = await import("../dist/runtime-state.js");
  const repo = await fixture();
  const wt = await repo.addWorktree(join(repo.root, ".local", "fix", "source"), "fix");
  const other = await repo.addWorktree(join(repo.parent, "release-prep", "rel"), "rel");
  const codexHome = join(repo.parent, "codex-home");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const thread = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    const dir = join(codexHome, "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    await mkdir(dir, { recursive: true });
    const rollout = join(dir, `rollout-x-${thread}.jsonl`);
    const line = (at, type, payload) => `${JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload })}\n`;
    const exec = (at, cwd, command) => line(at, "event_msg", { type: "item_completed", item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", command], cwd: `file://${cwd}`, exit_code: 0 } });

    const meta = line(Date.now() - 60_000, "session_meta", { id: thread, cwd: repo.root });
    await writeFile(rollout, meta);
    await prepareTaskContext({ root: repo.root, task: "Fix the bug in the fix worktree.", persistTask: true, caller: { provider: "codex", threadId: thread }, observeCodexOwner: true });
    const t = Date.now();
    await appendFile(rollout, exec(t, wt, "pnpm test") + exec(t + 1, repo.real, `cd ${other} && git status`) + exec(t + 2, repo.real, "ls"));
    await processDoneEvent(repo.root, { completionSource: "hook-codex-stop", sourceThreadId: thread });
    const closed = (await readProjectEvents(repo.root)).filter((event) => event.type === "TASK_CLOSED").at(-1);
    assert.deepEqual(closed.payload.observedWorktrees.map(({ path, commands }) => ({ path, commands })), [
      { path: "<outside>/rel", commands: 1 },
      { path: ".local/fix/source", commands: 1 }
    ]);

    // A second task whose commands all ran in main: [] (read, none) — not absent (unobservable).
    await new Promise((done) => setTimeout(done, 20));
    await prepareTaskContext({ root: repo.root, task: "Update the README in the main tree.", persistTask: true, caller: { provider: "codex", threadId: thread }, observeCodexOwner: true });
    await appendFile(rollout, exec(Date.now(), repo.real, "npm run build"));
    await processDoneEvent(repo.root, { completionSource: "hook-codex-stop", sourceThreadId: thread });
    const second = (await readProjectEvents(repo.root)).filter((event) => event.type === "TASK_CLOSED").at(-1);
    assert.notEqual(second.taskId, closed.taskId);
    assert.deepEqual(second.payload.observedWorktrees, []);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});
