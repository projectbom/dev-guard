// Parallel tasks (0.16): independent agents in one project no longer replace
// each other's task. A second agent's task runs beside the current one
// (its own lane, checks, finish); same-tree edits still conflict; a
// displaced agent task is parked, not abandoned; a thread's Stop hook closes
// only its own parallel task; a check from another thread never binds to
// the open task. Every scenario runs in an isolated temp fixture.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ensureDevguardWorkspace, processDoneEvent, readRuntimeState, recordQAExecutionResult } from "../dist/runtime-state.js";
import { foldEvents, readProjectEvents } from "../dist/project-state.js";
import { startAgentTask } from "../dist/agent-lifecycle.js";
import { listParallelTasks, readParallelTask } from "../dist/parallel-tasks.js";
import { fixtureEnv } from "./support/fixture-env.js";

process.env.LC_ALL = "en-US";
process.env.LC_MESSAGES = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", DC_REMOTE_DEVICE: "", DEV_GUARD_AGENT_PROVIDER: "", DEV_GUARD_AGENT_CLIENT: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const VALUE_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('value', () => assert.match(readFileSync('src/app.ts', 'utf8'), /value = 2;/));\n";
const RUN_VALUE_TEST = ["--kind", "TEST", "--name", "value", "--", process.execPath, "--test", "test/value.test.js"];
/** A local Codex agent (observed thread) and a web ChatGPT agent through Desktop Commander remote. */
const CODEX_A = { CODEX_THREAD_ID: "thread-codex-a" };
const WEB_B = { DC_REMOTE_DEVICE: "true", DEV_GUARD_AGENT_PROVIDER: "chatgpt", DEV_GUARD_AGENT_CLIENT: "chatgpt-web" };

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
  const parent = await mkdtemp(join(tmpdir(), "devguard-par-"));
  cleanup.push(parent);
  const root = join(parent, "fixture-main");
  const home = join(parent, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await writeFile(join(root, "src", "other.ts"), "export const other = 1;\n");
  await writeFile(join(root, "test", "value.test.js"), VALUE_TEST);
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  const real = await realpath(root);
  const addWorktree = async (name) => {
    const dir = join(root, ".local", name, "source");
    await mkdir(join(root, ".local", name), { recursive: true });
    await git(root, "worktree", "add", "-q", "-b", name, dir);
    return realpath(dir);
  };
  return { parent, root: real, home, git, addWorktree };
}

async function agent(repo, args, { cwd = repo.root, env = {} } = {}) {
  let result;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, "agent", ...args], { cwd, env: childEnv({ HOME: repo.home, ...NO_THREAD, ...env }), maxBuffer: 16 * 1024 * 1024 });
    result = { code: 0, stdout, stderr };
  } catch (error) {
    result = { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
  const last = result.stdout.trim().split("\n").at(-1) ?? "";
  return { ...result, json: last.startsWith("{") ? JSON.parse(last) : undefined };
}

const folded = async (repo) => foldEvents(await readProjectEvents(repo.root));
const taskOf = async (repo, taskId) => (await folded(repo)).tasks.find((task) => task.taskId === taskId);
const validationsOf = async (repo, taskId) => (await folded(repo)).validations.filter((entry) => entry.taskId === taskId);

test("independent worktree work runs in parallel: no conflict, own checks, own finish, the current task untouched", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("banner-fix");

  const a = await agent(repo, ["start", "--task", "Improve ad server throughput in src/other.ts."], { env: CODEX_A });
  assert.equal(a.code, 0, a.stdout + a.stderr);
  const taskA = a.json.adapter.taskId;

  // The web agent starts different work in its own worktree while A is active.
  const b = await agent(repo, ["start", "--task", "Fix the dynamic banner value in src/app.ts."], { cwd: linked, env: WEB_B });
  assert.equal(b.code, 0, `not refused: ${b.stdout}${b.stderr}`);
  assert.equal(b.json.parallel.mode, "edit");
  assert.equal(b.json.parallel.besideTask.taskId, taskA);
  const taskB = b.json.adapter.taskId;
  assert.notEqual(taskB, taskA);
  assert.equal((await readRuntimeState(repo.root)).sessionId, taskA, "the current task is still A's");
  assert.ok(await readParallelTask(repo.root, taskB), "B has its own lane");

  // Each agent's checks bind to its own task.
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  const runB = await agent(repo, ["run", "--task-id", taskB, ...RUN_VALUE_TEST], { cwd: linked, env: WEB_B });
  assert.equal(runB.code, 0, runB.stderr);
  assert.match(runB.stderr, /task BOUND/);
  // Without --task-id, a check from B's worktree is still B's (the one lane working there).
  const runB2 = await agent(repo, ["run", ...RUN_VALUE_TEST.map((arg) => (arg === "value" ? "value-again" : arg))], { cwd: linked, env: WEB_B });
  assert.match(runB2.stderr, /task BOUND/);
  const runA = await agent(repo, ["run", "--task-id", taskA, ...RUN_VALUE_TEST], { env: CODEX_A });
  assert.equal(runA.code, 1, "main still has value = 1: a real FAIL");
  assert.match(runA.stderr, /task BOUND/);
  const bChecks = await validationsOf(repo, taskB);
  assert.deepEqual(bChecks.map((entry) => `${entry.name}:${entry.status}:${entry.binding}`).sort(), ["value-again:PASS:BOUND", "value:PASS:BOUND"]);
  assert.deepEqual((await validationsOf(repo, taskA)).map((entry) => `${entry.name}:${entry.status}:${entry.binding}`), ["value:FAIL:BOUND"]);

  // B's finish closes B only.
  const finishB = await agent(repo, ["finish", "--task-id", taskB, "--status", "PASS"], { cwd: linked, env: WEB_B });
  assert.equal(finishB.code, 0, finishB.stdout);
  assert.equal(finishB.json.parallel, true);
  assert.equal(finishB.json.changedFiles, 1);
  assert.ok((await taskOf(repo, taskB)).closedAt, "B closed");
  assert.equal((await taskOf(repo, taskA)).closedAt, undefined, "A still open");
  assert.equal((await readRuntimeState(repo.root)).sessionId, taskA);
  assert.equal(await readParallelTask(repo.root, taskB), undefined, "B's lane is gone");
  // A repeated finish is an idempotent no-op.
  const again = await agent(repo, ["finish", "--task-id", taskB, "--status", "PASS"], { cwd: linked, env: WEB_B });
  assert.equal(again.json.alreadyFinished, true);

  const finishA = await agent(repo, ["finish", "--task-id", taskA, "--status", "FAIL", "--reason", "value still 1 in main"], { env: CODEX_A });
  assert.equal(finishA.code, 0, finishA.stdout);
  assert.equal(finishA.json.finished, true);
});

test("same-tree edits conflict; a read-only investigation runs beside and claims nothing", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const a = await agent(repo, ["start", "--task", "Refactor src/other.ts."], { env: CODEX_A });
  const taskA = a.json.adapter.taskId;

  const edit = await agent(repo, ["start", "--task", "Fix SUB_ID passing in src/app.ts."], { env: WEB_B });
  assert.equal(edit.code, 2);
  assert.equal(edit.json.refused, "active_session_conflict");
  assert.equal(edit.json.reason, "same_tree");
  assert.match(edit.json.next, /git worktree add/);
  assert.equal((await readRuntimeState(repo.root)).sessionId, taskA, "nothing recorded");

  const look = await agent(repo, ["start", "--read-only", "--task", "Investigate why the SUB_ID is dropped."], { env: WEB_B });
  assert.equal(look.code, 0, look.stdout);
  assert.equal(look.json.parallel.mode, "read-only");
  const taskB = look.json.adapter.taskId;
  // A edits meanwhile: the read-only task never claims it.
  await writeFile(join(repo.root, "src", "other.ts"), "export const other = 2;\n");
  const done = await agent(repo, ["finish", "--task-id", taskB, "--status", "PASS", "--reason", "root cause found"], { env: WEB_B });
  assert.equal(done.code, 0, done.stdout);
  assert.equal(done.json.changedFiles, 0);
  assert.deepEqual(done.json.observedChangesDuringReadOnlyTask, ["src/other.ts"]);
  assert.deepEqual((await taskOf(repo, taskB)).closed.taskOwnedChanges, []);
  assert.equal((await readRuntimeState(repo.root)).sessionId, taskA);
});

test("reconnect: --continue --task-id resumes the same parallel task, only from its own tree", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("delete-placement");
  await agent(repo, ["start", "--task", "Main work."], { env: CODEX_A });
  const b = await agent(repo, ["start", "--task", "Fix the placement list after ad deletion."], { cwd: linked, env: WEB_B });
  const taskB = b.json.adapter.taskId;
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  await agent(repo, ["run", "--task-id", taskB, ...RUN_VALUE_TEST], { cwd: linked, env: WEB_B });

  // The connection dropped; a fresh remote session resumes by id.
  const resumed = await agent(repo, ["start", "--continue", "--task-id", taskB, "--task", "continue"], { cwd: linked, env: WEB_B });
  assert.equal(resumed.code, 0, resumed.stdout);
  assert.equal(resumed.json.adapter.taskId, taskB, "same task id");
  assert.equal((await validationsOf(repo, taskB)).length, 1, "its check is still there");
  const lane = await readParallelTask(repo.root, taskB);
  assert.ok(lane.qaResults && Object.keys(lane.qaResults).length === 1, "lane keeps its checks across the resume");

  const wrongTree = await agent(repo, ["start", "--continue", "--task-id", taskB, "--task", "continue"], { env: WEB_B });
  assert.equal(wrongTree.code, 2);
  assert.equal(wrongTree.json.refused, "open_task_in_other_worktree");
});

test("an MCP start parks another agent's active agent-finished task instead of abandoning it", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-task");
  const b = await agent(repo, ["start", "--task", "Web agent: set value to 2."], { cwd: linked, env: WEB_B });
  const taskB = b.json.adapter.taskId;
  assert.equal((await readRuntimeState(repo.root)).sessionId, taskB, "B holds the current slot (nothing else was active)");

  const started = await startAgentTask({
    root: repo.root,
    task: "Codex: speed up src/other.ts.",
    channel: "mcp",
    caller: { provider: "codex", threadId: "thread-mcp-c", source: "mcp-meta" },
    agent: { provider: "codex", providerSource: "OBSERVED", transport: "mcp-stdio", transportSource: "OBSERVED", client: "codex", clientSource: "OBSERVED" }
  });
  assert.equal(started.payload.lifecycle.parallelTask.taskId, taskB);
  assert.equal((await readRuntimeState(repo.root)).sessionId, started.taskId);
  assert.ok(await readParallelTask(repo.root, taskB), "B parked as a parallel task");

  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  const run = await agent(repo, ["run", "--task-id", taskB, ...RUN_VALUE_TEST], { cwd: linked, env: WEB_B });
  assert.match(run.stderr, /task BOUND/);
  const finish = await agent(repo, ["finish", "--task-id", taskB, "--status", "PASS"], { cwd: linked, env: WEB_B });
  assert.equal(finish.code, 0, finish.stdout);
  assert.equal(finish.json.changedFiles, 1);
  assert.equal((await readRuntimeState(repo.root)).sessionId, started.taskId, "the MCP task stays current");
});

test("two Codex threads: the displaced thread's task is parked; its Stop hook closes only it; a foreign thread's check never binds", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const codex = (threadId) => ({ provider: "codex", threadId, source: "mcp-meta" });
  const attribution = { provider: "codex", providerSource: "OBSERVED", transport: "mcp-stdio", transportSource: "OBSERVED", client: "codex", clientSource: "OBSERVED" };
  const x = await startAgentTask({ root: repo.root, task: "Thread X: investigate banner rendering.", channel: "mcp", caller: codex("thread-x"), agent: attribution });
  const y = await startAgentTask({ root: repo.root, task: "Thread Y: fix the SUB_ID mapping.", channel: "mcp", caller: codex("thread-y"), agent: attribution });
  assert.equal(y.payload.lifecycle.parallelTask.taskId, x.taskId);
  assert.equal(y.payload.lifecycle.parallelTask.sharedTree, true, "same tree: marked shared");

  // X's MCP check binds to X's lane; a check from an unrelated thread binds to nothing.
  const base = { kind: "TEST", status: "PASS", name: "unit", command: "pnpm test", startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), source: "mcp-agent" };
  const recordedX = await recordQAExecutionResult(repo.root, base, codex("thread-x"), { workingDirectory: "." });
  assert.equal(recordedX.sessionId, x.taskId);
  assert.equal(recordedX.taskBinding, "BOUND");
  const stranger = await recordQAExecutionResult(repo.root, { ...base, name: "lint", kind: "LINT" }, codex("thread-z"), { workingDirectory: "." });
  assert.equal(stranger.taskBinding, "UNBOUND");
  assert.match(stranger.bindingNote, /another agent thread/);

  // X's Stop hook closes X's parallel task only.
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 2;\n");
  const done = await processDoneEvent(repo.root, { completionSource: "hook-codex-stop", sourceThreadId: "thread-x" });
  assert.equal(done.ignored.reason, "parallel_task_closed");
  const closedX = await taskOf(repo, x.taskId);
  assert.ok(closedX.closedAt);
  assert.deepEqual(closedX.closed.taskOwnedChanges, [], "shared tree: nothing claimed");
  assert.equal((await taskOf(repo, y.taskId)).closedAt, undefined);
  assert.equal((await readRuntimeState(repo.root)).sessionId, y.taskId);
  assert.deepEqual(await listParallelTasks(repo.root), []);
});

test("perf regression: a hook done after a linked-worktree task closed does not finalize the main tree's dirty files", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("wt-task");
  // The main tree is dirty with many unrelated files.
  await mkdir(join(repo.root, "docs", "evidence"), { recursive: true });
  await Promise.all(Array.from({ length: 400 }, (_, index) => writeFile(join(repo.root, "docs", "evidence", `e${index}.md`), `evidence ${index}\n`)));
  const start = await agent(repo, ["start", "--task", "Set value to 2 in the worktree."], { cwd: linked, env: CODEX_A });
  const taskId = start.json.adapter.taskId;
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  const finish = await agent(repo, ["finish", "--task-id", taskId, "--status", "PASS"], { cwd: linked, env: CODEX_A });
  assert.equal(finish.code, 0, finish.stdout);

  const historyBefore = await readFile(join(repo.root, ".devguard", "history.jsonl"), "utf8");
  const startedAt = Date.now();
  const late = await processDoneEvent(repo.root, { completionSource: "hook-codex-stop", sourceThreadId: "thread-codex-a" });
  assert.equal(late.alreadyProcessed, true, "nothing of that lineage moved");
  assert.ok(Date.now() - startedAt < 5_000, "a cheap no-op");
  assert.equal(await readFile(join(repo.root, ".devguard", "history.jsonl"), "utf8"), historyBefore, "no follow-up finalization of main-tree files");
  assert.equal(existsSync(join(repo.root, ".devguard", "state", "lanes")) ? (await listParallelTasks(repo.root)).length : 0, 0);
});
