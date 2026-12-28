// Closed-task continuation (P0): a task that was finished — PASS, FAIL,
// STOPPED, BLOCKED or UNKNOWN — is closed for good. An explicit continue of
// it (`dev-guard agent start --continue`, MCP `continueCurrentTask: true`)
// never reopens its task id: from the task's own working tree it starts a
// NEW task linked to it (continues / continue-request); from another tree it
// is refused with nothing recorded. An open task keeps the existing rules.
// Every scenario runs against an isolated temp fixture (own HOME, no
// inherited provider thread ids); nothing here touches a real project.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { ensureDevguardWorkspace, readRuntimeState, writeRuntimeState } from "../dist/runtime-state.js";
import { foldEvents, readLedgerRotationRecord, readProjectEvents, rotateProjectLedger } from "../dist/project-state.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

process.env.LC_ALL = "en-US";
process.env.LC_MESSAGES = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const VALUE_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('value', () => assert.match(readFileSync('src/app.ts', 'utf8'), /value = 2;/));\n";
const RUN_VALUE_TEST = ["--kind", "TEST", "--name", "value", "--", process.execPath, "--test", "test/value.test.js"];
const TASK = "Set the value to 2 in src/app.ts.";

/** fixtureEnv, minus the test runner's own context: a nested `node --test` must report its real exit code. */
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
  const parent = await mkdtemp(join(tmpdir(), "devguard-closedlc-"));
  cleanup.push(parent);
  const root = join(parent, "fixture-main");
  const home = join(parent, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await writeFile(join(root, "test", "value.test.js"), VALUE_TEST);
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  const linkedDir = join(root, ".local", "web-a", "source");
  await mkdir(join(root, ".local", "web-a"), { recursive: true });
  await git(root, "worktree", "add", "-q", "-b", "web-a", linkedDir);
  return { parent, root, home, linked: await realpath(linkedDir), ledger: join(root, devguardPaths.projectEvents), runtime: join(root, devguardPaths.runtime) };
}

async function agent(repo, args, { cwd = repo.root } = {}) {
  let result;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, "agent", ...args], { cwd, env: childEnv({ HOME: repo.home, ...NO_THREAD }), maxBuffer: 16 * 1024 * 1024 });
    result = { code: 0, stdout, stderr };
  } catch (error) {
    result = { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
  const last = result.stdout.trim().split("\n").at(-1) ?? "";
  return { ...result, json: last.startsWith("{") ? JSON.parse(last) : undefined };
}

async function mcp(repo, cwd, name, args) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd, env: childEnv({ HOME: repo.home, ...NO_THREAD }), stderr: "pipe" });
  const client = new Client({ name: "closed-task-continuation-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: Boolean(result.isError), json: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
}

const folded = async (repo) => foldEvents(await readProjectEvents(repo.root));
const taskOf = async (repo, taskId) => (await folded(repo)).tasks.find((task) => task.taskId === taskId);
const eventsOf = async (repo, type, taskId) => (await readProjectEvents(repo.root)).filter((event) => event.type === type && (!taskId || event.taskId === taskId));
const snapshot = async (repo) => ({ ledger: await readFile(repo.ledger, "utf8"), runtime: await readFile(repo.runtime, "utf8") });

/** start → finish with `status`: the closed task's id. */
async function closedTask(repo, status, { cwd = repo.root, task = TASK, nextIntent } = {}) {
  const started = await agent(repo, ["start", "--task", task], { cwd });
  assert.equal(started.code, 0, started.stdout);
  const taskId = started.json.adapter.taskId;
  const finished = await agent(repo, ["finish", "--task-id", taskId, "--status", status, "--reason", `Closed as ${status}.`, ...(nextIntent ? ["--next-intent", nextIntent] : [])], { cwd });
  assert.equal(finished.json.finished, true, JSON.stringify(finished.json));
  return taskId;
}

/** The closed task kept exactly what it closed with: one TASK_CLOSED, its own outcomes, its own checks. */
/** After a rotation the task's own start/close events are behind the checkpoint: none may be appended again. */
async function assertClosedIntact(repo, taskId, { outcomes, validations = 0, rotated = false }) {
  const task = await taskOf(repo, taskId);
  assert.ok(task?.closedAt, `${taskId} stays closed`);
  assert.deepEqual(task.outcomes.map((outcome) => outcome.status), outcomes, `${taskId} keeps its own outcomes`);
  const once = rotated ? 0 : 1;
  assert.equal((await eventsOf(repo, "TASK_CLOSED", taskId)).length, once, `${taskId} is closed exactly once`);
  assert.equal((await eventsOf(repo, "TASK_STARTED", taskId)).length, once, `${taskId} is started exactly once`);
  const own = (await folded(repo)).validations.filter((entry) => entry.taskId === taskId && entry.binding !== "UNBOUND");
  assert.equal(own.length, validations, `${taskId} keeps only its own checks`);
}

test("1. STOPPED → --continue in the same tree: a NEW task id linked to it; its finish closes it; the next start reports nothing unfinished", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const stopped = await closedTask(repo, "STOPPED", { nextIntent: "Apply the value at checkout." });

  const continued = await agent(repo, ["start", "--continue", "--task", TASK]);
  assert.equal(continued.code, 0, continued.stdout);
  const next = continued.json.adapter.taskId;
  assert.notEqual(next, stopped, "a closed task id is never reused");
  assert.equal(continued.json.lifecycle?.transition, "continued-closed");
  assert.equal(continued.json.lifecycle.previousTask.taskId, stopped);
  assert.equal(continued.json.lifecycle.previousTask.outcome, "STOPPED");
  assert.equal(continued.json.lifecycle.unfinishedTask, undefined);
  assert.match(JSON.stringify(continued.json.state ?? {}), /Apply the value at checkout/, "the closed task's next-intent reaches the continuing agent");
  const linked = await taskOf(repo, next);
  assert.equal(linked.continues, stopped);
  assert.equal(linked.continuesBy, "continue-request");
  assert.equal(linked.lineageId, (await taskOf(repo, stopped)).lineageId, "same lineage");

  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 2;\n");
  const run = await agent(repo, ["run", "--task-id", next, ...RUN_VALUE_TEST]);
  assert.equal(run.code, 0);
  assert.match(run.stderr, /recorded TEST "value" PASS \(exit 0\) — OBSERVED, task BOUND/);
  const finished = await agent(repo, ["finish", "--task-id", next, "--status", "PASS", "--reason", "Value set."]);
  assert.equal(finished.json.finished, true);
  assert.deepEqual(finished.json.validations, ["TEST value: PASS (OBSERVED)"]);
  const runtime = await readRuntimeState(repo.root);
  assert.equal(runtime.currentTask, undefined, "the continuing task's finish really closed it");

  const after = await agent(repo, ["start", "--task", "Rename value to amount in src/app.ts."]);
  assert.equal(after.code, 0);
  assert.equal(after.json.lifecycle, undefined, "nothing was left unfinished");
  await assertClosedIntact(repo, stopped, { outcomes: ["STOPPED"] });
  await assertClosedIntact(repo, next, { outcomes: ["PASS"], validations: 1 });
});

test("2. PASS / FAIL / BLOCKED / UNKNOWN: an explicit continue never reuses the closed task id", { timeout: 240_000 }, async () => {
  const repo = await fixture();
  for (const status of ["PASS", "FAIL", "BLOCKED", "UNKNOWN"]) {
    const closed = await closedTask(repo, status, { task: `${TASK} (${status})` });
    const continued = await agent(repo, ["start", "--continue", "--task", `${TASK} (${status})`]);
    assert.equal(continued.code, 0, continued.stdout);
    assert.notEqual(continued.json.adapter.taskId, closed, `${status}: new id`);
    assert.equal(continued.json.lifecycle?.transition, "continued-closed", status);
    assert.equal((await taskOf(repo, continued.json.adapter.taskId)).continues, closed, status);
    await assertClosedIntact(repo, closed, { outcomes: [status] });
    const finished = await agent(repo, ["finish", "--task-id", continued.json.adapter.taskId, "--status", "UNKNOWN", "--reason", "Not checked."]);
    assert.equal(finished.json.finished, true, status);
  }
});

test("3/4. a closed task is not continued from another working tree: linked→main and main→linked are refused, nothing recorded", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  // 3. closed in the linked worktree, explicit continue from main.
  const linkedTask = await closedTask(repo, "STOPPED", { cwd: repo.linked });
  let before = await snapshot(repo);
  const fromMain = await agent(repo, ["start", "--continue", "--task", TASK], { cwd: repo.root });
  assert.equal(fromMain.code, 2);
  assert.equal(fromMain.json.ok, false);
  assert.equal(fromMain.json.refused, "closed_task_in_other_worktree");
  assert.equal(fromMain.json.taskId, linkedTask);
  assert.equal(fromMain.json.closedTaskRoot, repo.linked);
  assert.match(fromMain.json.next, /new task/);
  assert.deepEqual(await snapshot(repo), before, "a refused start changes neither the ledger nor runtime");
  // MCP, same rule.
  const mcpRefused = await mcp(repo, repo.root, "prepare_task_context", { task: TASK, continueCurrentTask: true });
  assert.equal(mcpRefused.isError, true);
  assert.equal(mcpRefused.json.refused, "closed_task_in_other_worktree");
  assert.equal((await snapshot(repo)).ledger, before.ledger, "MCP refusal records nothing");
  await assertClosedIntact(repo, linkedTask, { outcomes: ["STOPPED"] });

  // From its own tree it continues as a new task there.
  const own = await agent(repo, ["start", "--continue", "--task", TASK], { cwd: repo.linked });
  assert.equal(own.code, 0, own.stdout);
  assert.notEqual(own.json.adapter.taskId, linkedTask);
  assert.equal(own.json.adapter.worktree, ".local/web-a/source");
  assert.equal((await taskOf(repo, own.json.adapter.taskId)).worktree, (await taskOf(repo, linkedTask)).worktree);
  await agent(repo, ["finish", "--task-id", own.json.adapter.taskId, "--status", "STOPPED", "--reason", "Paused."], { cwd: repo.linked });

  // 4. closed in main, explicit continue from the linked worktree.
  const mainTask = await closedTask(repo, "STOPPED", { cwd: repo.root, task: "Rename value in src/app.ts." });
  before = await snapshot(repo);
  const fromLinked = await agent(repo, ["start", "--continue", "--task", "Rename value in src/app.ts."], { cwd: repo.linked });
  assert.equal(fromLinked.code, 2);
  assert.equal(fromLinked.json.refused, "closed_task_in_other_worktree");
  assert.equal(fromLinked.json.closedTaskWorktree, ".");
  assert.deepEqual(await snapshot(repo), before);
  await assertClosedIntact(repo, mainTask, { outcomes: ["STOPPED"] });
  // Different work there without --continue is an ordinary new task.
  const fresh = await agent(repo, ["start", "--task", "Add a README to the linked tree."], { cwd: repo.linked });
  assert.equal(fresh.code, 0);
  assert.equal(fresh.json.lifecycle, undefined);
});

test("5/6. an OPEN task: --continue from its own tree keeps the id; from another tree it is refused", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const started = await agent(repo, ["start", "--task", TASK], { cwd: repo.linked });
  const taskId = started.json.adapter.taskId;
  const resumed = await agent(repo, ["start", "--continue", "--task", TASK], { cwd: repo.linked });
  assert.equal(resumed.code, 0);
  assert.equal(resumed.json.adapter.taskId, taskId, "the open task is continued in place");
  assert.equal(resumed.json.lifecycle, undefined);
  const before = await snapshot(repo);
  const elsewhere = await agent(repo, ["start", "--continue", "--task", TASK], { cwd: repo.root });
  assert.equal(elsewhere.code, 2);
  assert.equal(elsewhere.json.refused, "open_task_in_other_worktree");
  assert.equal((await snapshot(repo)).ledger, before.ledger);
  assert.equal((await readRuntimeState(repo.root)).sessionId, taskId);
  assert.equal((await eventsOf(repo, "TASK_STARTED", taskId)).length, 1);
});

test("7. a plain \"이어서 진행해줘\" request after a finish keeps its policy: a new linked task, from any tree", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const closed = await closedTask(repo, "STOPPED", { nextIntent: "Apply the value at checkout." });
  const next = await agent(repo, ["start", "--task", "PartnerFlow 다음 작업 이어서 진행해줘"]);
  assert.equal(next.code, 0);
  assert.notEqual(next.json.adapter.taskId, closed);
  assert.equal(next.json.lifecycle, undefined);
  assert.match(next.json.task, /— continuing: Set the value to 2/);
  const linked = await taskOf(repo, next.json.adapter.taskId);
  assert.equal(linked.continues, closed);
  assert.equal(linked.continuesBy, "continue-request");
});

test("8. after a restart, a pre-fix left-over runtime task and a ledger rotation, a closed task is still judged closed", { timeout: 240_000 }, async () => {
  const repo = await fixture();
  // A closed task whose runtime task was left behind (what the pre-fix double finish produced).
  const runtimeBefore = await (async () => {
    const started = await agent(repo, ["start", "--task", TASK], { cwd: repo.linked });
    const state = await readRuntimeState(repo.root);
    await agent(repo, ["finish", "--task-id", started.json.adapter.taskId, "--status", "STOPPED", "--reason", "Paused."], { cwd: repo.linked });
    return { taskId: started.json.adapter.taskId, state };
  })();
  const stale = await readRuntimeState(repo.root);
  await writeRuntimeState(repo.root, { ...stale, currentTask: runtimeBefore.state.currentTask });
  const closed = runtimeBefore.taskId;

  // Rotation: the ledger is checkpointed; the closed task is still the ledger's closed task.
  await appendFile(repo.ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_fill_closedlc", timestamp: new Date().toISOString(), type: "FILLER_FOR_ROTATION", provenance: "DERIVED", payload: { pad: "x".repeat(2 * 1024 * 1024 + 64 * 1024) } })}\n`);
  const rotation = await rotateProjectLedger(repo.root, { force: true });
  assert.equal(rotation.status, "OK", JSON.stringify(rotation));
  assert.equal((await readLedgerRotationRecord(repo.root))?.status, "OK");
  assert.ok((await taskOf(repo, closed))?.closedAt, "closed across the rotation");

  // Finish again on the left-over: an idempotent repeat, never a second close.
  const again = await agent(repo, ["finish", "--task-id", closed, "--status", "STOPPED", "--reason", "Paused."], { cwd: repo.linked });
  assert.equal(again.json.ok, true);
  assert.equal(again.json.alreadyFinished, true);
  assert.equal((await eventsOf(repo, "TASK_CLOSED", closed)).length, 0, "no second TASK_CLOSED after the checkpoint");

  // Every command is a fresh process (a restart): the same verdicts.
  const before = await snapshot(repo);
  const fromMain = await agent(repo, ["start", "--continue", "--task", TASK], { cwd: repo.root });
  assert.equal(fromMain.json.refused, "closed_task_in_other_worktree");
  assert.deepEqual(await snapshot(repo), before);
  const continued = await agent(repo, ["start", "--continue", "--task", TASK], { cwd: repo.linked });
  assert.equal(continued.code, 0, continued.stdout);
  assert.notEqual(continued.json.adapter.taskId, closed);
  assert.equal(continued.json.lifecycle?.transition, "continued-closed");
  assert.equal((await taskOf(repo, continued.json.adapter.taskId)).continues, closed);
  await agent(repo, ["finish", "--task-id", continued.json.adapter.taskId, "--status", "STOPPED", "--reason", "Paused."], { cwd: repo.linked });

  // The left-over again, then a different request: not reported as unfinished.
  const left = await readRuntimeState(repo.root);
  await writeRuntimeState(repo.root, { ...left, sessionId: closed, currentTask: runtimeBefore.state.currentTask });
  const other = await agent(repo, ["start", "--task", "Add a README."], { cwd: repo.root });
  assert.equal(other.code, 0);
  assert.equal(other.json.lifecycle, undefined, "a closed task is never reported unfinished");
  await assertClosedIntact(repo, closed, { outcomes: ["STOPPED"], rotated: true });
});

test("9. MCP: continueCurrentTask after the task closed starts a new linked task; checks bind to it, never to the closed one", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const closed = await closedTask(repo, "STOPPED");
  const continued = await mcp(repo, repo.root, "prepare_task_context", { task: TASK, continueCurrentTask: true });
  assert.equal(continued.isError, false, JSON.stringify(continued.json));
  assert.equal(continued.json.lifecycle?.transition, "continued-closed");
  const next = (await readRuntimeState(repo.root)).sessionId;
  assert.notEqual(next, closed);
  assert.equal((await taskOf(repo, next)).continues, closed);
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 2;\n");
  const recorded = await mcp(repo, repo.root, "record_validation_result", { workingDirectory: ".", kind: "TEST", name: "value", status: "PASS", command: "node --test test/value.test.js", exitCode: 0 });
  assert.equal(recorded.json.recorded.sessionId, next);
  assert.equal(recorded.json.recorded.taskBinding, "BOUND");
  await assertClosedIntact(repo, closed, { outcomes: ["STOPPED"] });
  // An open task continued over MCP keeps its id (unchanged rule).
  const resumed = await mcp(repo, repo.root, "prepare_task_context", { task: TASK, continueCurrentTask: true });
  assert.equal(resumed.isError, false);
  assert.equal((await readRuntimeState(repo.root)).sessionId, next);
  assert.equal(resumed.json.lifecycle, undefined);
});
