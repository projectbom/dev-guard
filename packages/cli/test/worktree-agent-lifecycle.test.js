// Worktree-aware agent lifecycle: an agent working in a linked Git worktree
// of a DevGuard project (e.g. PartnerFlow's `.local/<task>/source`) records
// into the project's ONE ledger, while its task, changed files, code state
// and checks are the worktree's. Every scenario runs against an isolated temp
// fixture (own HOME, no inherited provider thread ids); nothing here touches
// a real project, watch or LaunchAgent.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { ensureDevguardWorkspace, readRuntimeState } from "../dist/runtime-state.js";
import { computeProjectState, foldEvents, readProjectEvents } from "../dist/project-state.js";
import { resolveExecutionContext, locateExecutionWorktree } from "../dist/execution-worktree.js";
import { GitObserver } from "../dist/git-observer.js";
import { GitLedgerTail } from "../dist/git-watch.js";
import { devguardPaths } from "../dist/paths.js";
import { fixtureEnv } from "./support/fixture-env.js";

process.env.LC_ALL = "en-US";
process.env.LC_MESSAGES = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
/** A real check: passes only when src/app.ts (in the directory it runs in) says `value = 2`. */
const VALUE_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('value', () => assert.match(readFileSync('src/app.ts', 'utf8'), /value = 2;/));\n";
const RUN_VALUE_TEST = ["--kind", "TEST", "--name", "value", "--", process.execPath, "--test", "test/value.test.js"];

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
  const parent = await mkdtemp(join(tmpdir(), "devguard-wtlc-"));
  cleanup.push(parent);
  const root = join(parent, "fixture-main");
  const home = join(parent, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { test: "node --test test/value.test.js" } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await writeFile(join(root, "test", "value.test.js"), VALUE_TEST);
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  const real = await realpath(root);
  /** `git worktree add` under .local/<name>/source: on a new branch, or detached at HEAD. */
  const addWorktree = async (name, { branch, detach = false } = {}) => {
    const dir = join(root, ".local", name, "source");
    await mkdir(join(root, ".local", name), { recursive: true });
    await git(root, "worktree", "add", "-q", ...(detach ? ["--detach", dir, "HEAD"] : ["-b", branch ?? name, dir]));
    return realpath(dir);
  };
  return { parent, root, real, home, git, addWorktree, ledger: join(root, devguardPaths.projectEvents) };
}

async function cli(repo, args, { cwd = repo.root, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd, env: childEnv({ HOME: repo.home, ...NO_THREAD, ...env }), maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function agent(repo, args, options) {
  const result = await cli(repo, ["agent", ...args], options);
  const last = result.stdout.trim().split("\n").at(-1) ?? "";
  return { ...result, json: last.startsWith("{") ? JSON.parse(last) : undefined };
}

async function mcp(repo, cwd, name, args) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd, env: childEnv({ HOME: repo.home, ...NO_THREAD }), stderr: "pipe" });
  const client = new Client({ name: "worktree-lifecycle-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: Boolean(result.isError), json: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
}

const events = async (repo) => readProjectEvents(repo.root);
const ofType = (list, type) => list.filter((event) => event.type === type);
const folded = async (repo) => foldEvents(await events(repo));
const validationsOf = async (repo, taskId) => (await folded(repo)).validations.filter((entry) => entry.taskId === taskId);
const projectedFor = async (repo, taskId, name) => {
  const view = await computeProjectState(repo.root, { write: false });
  const all = [...view.validations.current, ...view.validations.stale, ...(view.validations.uncertain ?? [])];
  return all.find((entry) => entry.taskId === taskId && entry.identity === `TEST::${name}`);
};

// --- identity ---------------------------------------------------------------------------------

test("identity: main, linked worktree, detached HEAD, independent clone and look-alike paths are told apart by Git", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  const detached = await repo.addWorktree("detached", { detach: true });

  const main = await resolveExecutionContext(join(repo.root, "src"));
  assert.equal(main.projectRoot, repo.real);
  assert.equal(main.execution, undefined, "the main working tree is the project's own");

  const fromLinked = await resolveExecutionContext(join(linked, "src"));
  assert.equal(fromLinked.projectRoot, repo.real, "canonical project = the main worktree with DevGuard state");
  assert.equal(fromLinked.execution.absPath, linked, "execution root = the linked worktree's top level");
  assert.equal(fromLinked.execution.path, ".local/web-a/source");
  assert.equal(fromLinked.execution.branch, "web-a");
  assert.equal(fromLinked.execution.detached, false);
  assert.match(fromLinked.execution.head, /^[0-9a-f]{40}$/);

  // The same key the Git Observer gives that worktree.
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await observer.poll();
  const observedKeys = new Set(ofType(await events(repo), "GIT_ACTIVITY_OBSERVED").map((event) => event.payload.worktree?.key).filter(Boolean));
  assert.ok(observedKeys.has(fromLinked.execution.key), "task worktree identity is the Git Observer's worktree key");

  const fromDetached = await resolveExecutionContext(detached);
  assert.equal(fromDetached.execution.detached, true);
  assert.equal(fromDetached.execution.branch, undefined);
  assert.notEqual(fromDetached.execution.key, fromLinked.execution.key);

  // An independent clone (own common dir), its own linked worktree, and a
  // plain directory that merely looks like a worktree path: none are this project.
  const clone = join(repo.root, ".local", "clone", "source");
  await mkdir(join(repo.root, ".local", "clone"), { recursive: true });
  await execFileAsync("git", ["clone", "-q", repo.root, clone], { env: fixtureEnv(gitIdentity) });
  const cloneWorktree = join(repo.root, ".local", "clone-wt", "source");
  await mkdir(join(repo.root, ".local", "clone-wt"), { recursive: true });
  await repo.git(clone, "worktree", "add", "-q", "--detach", cloneWorktree);
  const lookAlike = join(repo.root, ".local", "fake", "source");
  await mkdir(lookAlike, { recursive: true });
  await writeFile(join(lookAlike, ".git"), "gitdir: /nonexistent/.git/worktrees/fake\n");
  for (const dir of [clone, cloneWorktree, lookAlike]) {
    await assert.rejects(resolveExecutionContext(dir), /not set up/, `${dir} is not attached to the project`);
    assert.equal(existsSync(join(dir, ".devguard")), false);
  }
  // Outside any repository.
  const plain = await mkdtemp(join(tmpdir(), "devguard-wtlc-plain-"));
  cleanup.push(plain);
  await assert.rejects(resolveExecutionContext(plain), /not set up/);
});

// --- the web remote path, end to end in a linked worktree ----------------------------------------

test("linked worktree E2E: start → edit → real FAIL/PASS → finish, in the main ledger, with the worktree's code state only", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  // Main has its own uncommitted work: it must never join the worktree task.
  await writeFile(join(repo.root, "src", "main-only.ts"), "export const mainOnly = true;\n");

  const start = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: linked });
  assert.equal(start.code, 0, start.stderr);
  const taskId = start.json.adapter.taskId;
  assert.equal(start.json.adapter.projectRoot, repo.real);
  assert.equal(start.json.adapter.executionRoot, linked);
  assert.equal(start.json.execution.worktree, ".local/web-a/source");
  assert.equal(existsSync(join(linked, ".devguard")), false, "no DevGuard state is created in the worktree");
  const started = ofType(await events(repo), "TASK_STARTED").find((event) => event.taskId === taskId);
  assert.equal(started.payload.execution.path, ".local/web-a/source");
  assert.equal(started.payload.execution.branch, "web-a");
  assert.equal(JSON.stringify(started.payload).includes(repo.parent), false, "no absolute path in the ledger");
  const runtime = await readRuntimeState(repo.root);
  assert.equal(runtime.currentTask.execution.absPath, linked);
  assert.deepEqual(runtime.currentTask.changedFilesAtCreation, [], "main's dirty file is not the worktree task's baseline");

  // Before the fix: the real test fails in the worktree.
  const fail = await agent(repo, ["run", "--task-id", taskId, ...RUN_VALUE_TEST], { cwd: linked });
  assert.equal(fail.code, 1);
  assert.match(fail.stderr, /recorded TEST "value" FAIL \(exit 1\) — OBSERVED in \.local\/web-a\/source, task BOUND/);
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  const pass = await agent(repo, ["run", "--task-id", taskId, ...RUN_VALUE_TEST], { cwd: join(linked, "src", "..") });
  assert.equal(pass.code, 0);

  const recorded = ofType(await events(repo), "VALIDATION_RECORDED").filter((event) => event.taskId === taskId);
  const last = recorded.at(-1).payload;
  assert.equal(last.status, "PASS");
  assert.equal(last.observedExitCode, 0);
  assert.equal(last.binding, "BOUND");
  assert.equal(last.scope.mode, "WORKTREE");
  assert.equal(last.scope.worktree, start.json.execution && runtime.currentTask.execution.key);
  assert.equal(last.execution.path, ".local/web-a/source");
  assert.match(last.execution.head, /^[0-9a-f]+$/);
  assert.equal(last.execution.detached, false);
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "CURRENT");

  const finish = await agent(repo, ["finish", "--task-id", taskId, "--status", "PASS", "--reason", "Value set to 2."], { cwd: linked });
  assert.equal(finish.json.finished, true, JSON.stringify(finish.json));
  assert.equal(finish.json.worktree, ".local/web-a/source");
  assert.deepEqual(finish.json.validations, ["TEST value: PASS (OBSERVED, in .local/web-a/source)"]);
  const closed = ofType(await events(repo), "TASK_CLOSED").find((event) => event.taskId === taskId);
  assert.deepEqual(closed.payload.taskOwnedChanges, ["src/app.ts"], "the worktree's change, not main's src/main-only.ts");

  // The same task, read from main and from the worktree.
  const fromMain = await agent(repo, ["finish", "--task-id", taskId, "--status", "PASS", "--reason", "Value set to 2."]);
  const fromWorktree = await agent(repo, ["finish", "--task-id", taskId, "--status", "PASS", "--reason", "Value set to 2."], { cwd: linked });
  assert.equal(fromMain.json.alreadyFinished, true);
  assert.equal(fromWorktree.json.alreadyFinished, true);
  assert.deepEqual(fromMain.json.validations, fromWorktree.json.validations);
  assert.equal(ofType(await events(repo), "TASK_CLOSED").filter((event) => event.taskId === taskId).length, 1, "one close");
  assert.equal(existsSync(join(linked, ".devguard")), false);
});

// --- validation code-state isolation and STALE ----------------------------------------------------

test("code-state isolation: main's checks never bind to or replace a worktree task's; edits in the worktree (not main) stale it", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  const start = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: linked });
  const taskId = start.json.adapter.taskId;
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  assert.equal((await agent(repo, ["run", ...RUN_VALUE_TEST], { cwd: linked })).code, 0);

  // The same check run in main (value is still 1 there): a real FAIL — of other code.
  const inMain = await agent(repo, ["run", ...RUN_VALUE_TEST]);
  assert.equal(inMain.code, 1);
  assert.match(inMain.stderr, /UNBOUND — ran in the project's main working tree, but the open task works in linked worktree \.local\/web-a\/source/);
  // MCP from main: the same rule.
  const viaMcp = await mcp(repo, repo.root, "record_validation_result", { workingDirectory: ".", kind: "TEST", status: "FAIL", name: "value", command: "node --test test/value.test.js", exitCode: 1 });
  assert.equal(viaMcp.json.recorded.taskBinding, "UNBOUND");

  const bound = (await validationsOf(repo, taskId)).filter((entry) => entry.binding !== "UNBOUND");
  assert.equal(bound.length, 1, "only the worktree's own check is the task's");
  assert.equal(bound[0].supersededBy, undefined, "main's FAIL did not supersede the worktree PASS");
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "CURRENT");

  // Editing main only: the worktree check is still current.
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 3;\n");
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "CURRENT", "main's edit is not the worktree's code");
  // Editing the worktree after the check: STALE.
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2; // edited after the check\n");
  const stale = await projectedFor(repo, taskId, "value");
  assert.equal(stale.lifecycle, "STALE");
  assert.match(stale.because, /\.local\/web-a\/source changed since this check/);
  assert.equal(stale.worktree, ".local/web-a/source");

  // A branch switch inside the worktree changes its code state the same way.
  await repo.git(linked, "checkout", "-q", "--", "src/app.ts");
  await repo.git(linked, "checkout", "-q", "-b", "web-a-2");
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "STALE", "value = 1 again on the new branch: not what was checked");
});

test("observed FAIL wins over an agent-reported PASS in a worktree task", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  const start = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: linked });
  await writeFile(join(linked, "src", "app.ts"), "export const value = 5;\n");
  assert.equal((await agent(repo, ["run", ...RUN_VALUE_TEST], { cwd: linked })).code, 1);
  const finish = await agent(repo, ["finish", "--task-id", start.json.adapter.taskId, "--status", "PASS", "--reason", "Done (it is not)."], { cwd: linked });
  assert.equal(finish.json.finished, true);
  assert.equal(finish.json.outcome.provenance, "AGENT_REPORTED");
  assert.deepEqual(finish.json.validations, ["TEST value: FAIL (OBSERVED, in .local/web-a/source)"]);
  assert.notEqual(finish.json.qualityVerdict, "PASS", "the observed FAIL is not overridden by the agent's word");
});

// --- concurrent agents, retries, moved and removed worktrees ---------------------------------------

test("concurrent agents in different worktrees are never one task; retries are; continuing works only from the task's own tree", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const a = await repo.addWorktree("web-a", { branch: "web-a" });
  const b = await repo.addWorktree("web-b", { branch: "web-b" });

  const startA = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: a });
  const taskA = startA.json.adapter.taskId;
  // The same request re-sent (a dropped web call retried) in the same tree: the same task.
  const retry = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: a });
  assert.equal(retry.json.adapter.taskId, taskA);
  assert.equal(retry.json.lifecycle.transition, "retry");
  // The same text from another worktree is NOT a retry: other code.
  const startB = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: b });
  const taskB = startB.json.adapter.taskId;
  assert.notEqual(taskB, taskA);
  assert.equal(startB.json.lifecycle.transition, "replaced-open");
  assert.equal(startB.json.lifecycle.unfinishedTask.worktree, ".local/web-a/source");
  assert.equal(ofType(await events(repo), "TASK_STARTED").length, 2, "one start per task, none for the retry");

  // Agent A keeps working: its check does not count for B, its finish closes nothing.
  await writeFile(join(a, "src", "app.ts"), "export const value = 2;\n");
  const runA = await agent(repo, ["run", "--task-id", taskA, ...RUN_VALUE_TEST], { cwd: a });
  assert.equal(runA.code, 0);
  assert.match(runA.stderr, /UNBOUND — ran in linked worktree \.local\/web-a\/source, but the open task works in linked worktree \.local\/web-b\/source/);
  const finishA = await agent(repo, ["finish", "--task-id", taskA, "--status", "PASS"], { cwd: a });
  assert.equal(finishA.code, 2);
  assert.equal(finishA.json.refused, "task_replaced");
  // Without its task id, agent A is refused by tree.
  const finishA2 = await agent(repo, ["finish", "--status", "PASS"], { cwd: a });
  assert.equal(finishA2.json.refused, "other_worktree_task");
  // A continue request from A while B's task is open: refused, with B's root named.
  const continueA = await agent(repo, ["start", "--task", "이어서 진행해줘"], { cwd: a });
  assert.equal(continueA.code, 2);
  assert.equal(continueA.json.refused, "open_task_in_other_worktree");
  assert.equal(continueA.json.openTaskRoot, b);
  // MCP from the main tree, explicit continue: the same refusal (one rule for both channels).
  const mcpContinue = await mcp(repo, repo.root, "prepare_task_context", { task: "Set the value to 2 in src/app.ts.", continueCurrentTask: true });
  assert.equal(mcpContinue.isError, true);
  assert.equal(mcpContinue.json.refused, "open_task_in_other_worktree");

  assert.equal((await validationsOf(repo, taskB)).filter((entry) => entry.binding !== "UNBOUND").length, 0, "A's PASS never stands in for B");
  const state = await folded(repo);
  assert.equal(state.tasks.find((task) => task.taskId === taskA).closedAt, undefined, "the replaced task is unfinished, not done");
  const finishB = await agent(repo, ["finish", "--task-id", taskB, "--status", "UNKNOWN", "--reason", "Not checked."], { cwd: b });
  assert.equal(finishB.json.finished, true);
  assert.equal(finishB.json.validationNote !== undefined, true, "B has no checks of its own");
});

test("a moved worktree keeps its task; a removed one is closed as UNKNOWN code state, never as main's", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  const start = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: linked });
  const taskId = start.json.adapter.taskId;
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");

  await mkdir(join(repo.root, ".local", "moved"), { recursive: true });
  await repo.git(repo.root, "worktree", "move", linked, join(repo.root, ".local", "moved", "source"));
  const moved = await realpath(join(repo.root, ".local", "moved", "source"));
  const located = await locateExecutionWorktree(repo.root, (await readRuntimeState(repo.root)).currentTask.execution);
  assert.equal(located.ok, true);
  assert.equal(located.absPath, moved, "found again by Git's own worktree record");
  const resumed = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: moved });
  assert.equal(resumed.json.adapter.taskId, taskId, "same worktree identity after the move: the same task");
  const run = await agent(repo, ["run", "--task-id", taskId, ...RUN_VALUE_TEST], { cwd: moved });
  assert.equal(run.code, 0);
  assert.match(run.stderr, /task BOUND/);

  // Removed (fixture only): its code state cannot be known any more.
  await repo.git(repo.root, "worktree", "remove", "--force", moved);
  assert.equal((await locateExecutionWorktree(repo.root, (await readRuntimeState(repo.root)).currentTask.execution)).ok, false);
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "STALE", "a check of a vanished worktree is not current");
  const finish = await agent(repo, ["finish", "--task-id", taskId, "--status", "BLOCKED", "--blocked-on", "The worktree was removed."]);
  assert.equal(finish.json.finished, true, JSON.stringify(finish.json));
  assert.equal(finish.json.worktreeStatus, "MISSING");
  assert.match(finish.json.codeState, /^UNKNOWN/);
  assert.equal(finish.json.changedFiles, 0, "main's working tree was not substituted");
});

// --- MCP equivalence, rotation, Git observer, CLI guard -------------------------------------------

test("MCP in a linked worktree uses the same rules: same task identity, worktree-bound validation", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("codex-a", { branch: "codex-a" });
  // Codex launched in the worktree: its MCP server's working directory is the worktree.
  const prepared = await mcp(repo, linked, "prepare_task_context", { task: "Set the value to 2 in src/app.ts." });
  assert.equal(prepared.isError, false, JSON.stringify(prepared.json));
  assert.equal(prepared.json.execution.worktree, ".local/codex-a/source");
  assert.equal(existsSync(join(linked, ".devguard")), false);
  const runtime = await readRuntimeState(repo.root);
  const viaCli = await resolveExecutionContext(linked);
  assert.equal(runtime.currentTask.execution.key, viaCli.execution.key, "MCP and the shell adapter resolve one identity");
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  const recorded = await mcp(repo, linked, "record_validation_result", { workingDirectory: linked, kind: "TEST", status: "PASS", name: "value", command: "node --test test/value.test.js", exitCode: 0 });
  assert.equal(recorded.json.recorded.taskBinding, "BOUND");
  assert.equal(recorded.json.recorded.worktree, viaCli.execution.key);
  const event = ofType(await events(repo), "VALIDATION_RECORDED").at(-1);
  assert.equal(event.payload.scope.worktree, viaCli.execution.key);
  assert.equal(event.payload.provenance ?? event.provenance, "AGENT_REPORTED", "no transcript here to observe it: the agent's word");
  // The shell adapter in the same worktree continues the very same task.
  const cont = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts.", "--continue"], { cwd: linked });
  assert.equal(cont.json.adapter.taskId, runtime.sessionId);
});

test("worktree task state survives a ledger rotation and a fresh process; Git observations stay beside it", { timeout: 180_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  const start = await agent(repo, ["start", "--task", "Set the value to 2 in src/app.ts."], { cwd: linked });
  const taskId = start.json.adapter.taskId;
  await writeFile(join(linked, "src", "app.ts"), "export const value = 2;\n");
  await appendFile(repo.ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_filler", timestamp: new Date().toISOString(), type: "FILLER_FOR_ROTATION", provenance: "DERIVED", payload: { pad: "x".repeat(2_150_000) } })}\n`);
  assert.equal((await agent(repo, ["run", ...RUN_VALUE_TEST], { cwd: linked })).code, 0);
  assert.ok(existsSync(`${repo.ledger}.1`), "rotated");
  const afterRotation = await folded(repo);
  const task = afterRotation.tasks.find((entry) => entry.taskId === taskId);
  assert.equal(task.closedAt, undefined, "open task kept");
  assert.equal(task.worktree, (await readRuntimeState(repo.root)).currentTask.execution.key, "its worktree survives the checkpoint");
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "CURRENT", "its worktree-scoped check survives the checkpoint");

  // Commits in the worktree are observed by the Git Observer — never as a task or a check.
  await repo.git(linked, "commit", "-q", "-am", "value 2");
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await observer.poll();
  const all = await events(repo);
  const git = ofType(all, "GIT_ACTIVITY_OBSERVED");
  assert.ok(git.length > 0);
  assert.ok(git.every((event) => event.taskId === undefined), "Git observations are task-unbound");
  const withoutGit = foldEvents(all.filter((event) => event.type !== "GIT_ACTIVITY_OBSERVED"));
  assert.deepEqual(foldEvents(all).tasks, withoutGit.tasks);
  assert.deepEqual(foldEvents(all).validations, withoutGit.validations);
  // Committing exactly what was checked keeps the content-addressed code state: still current.
  assert.equal((await projectedFor(repo, taskId, "value")).lifecycle, "CURRENT");

  const finish = await agent(repo, ["finish", "--task-id", taskId, "--status", "PASS", "--reason", "Committed value 2."], { cwd: linked });
  assert.equal(finish.json.finished, true);
  assert.deepEqual(finish.json.validations, ["TEST value: PASS (OBSERVED, in .local/web-a/source)"]);
});

test("state-writing CLI commands refuse in a linked worktree instead of creating a second .devguard there", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const linked = await repo.addWorktree("web-a", { branch: "web-a" });
  for (const args of [["done"], ["record-validation", "--kind", "TEST", "--status", "PASS"], ["record-outcome", "--status", "PASS"]]) {
    const result = await cli(repo, args, { cwd: linked });
    assert.equal(result.code, 2, `${args[0]} refused`);
    assert.match(result.stderr, /is a linked Git worktree of the DevGuard project/);
  }
  assert.equal(existsSync(join(linked, ".devguard")), false);
  const ledger = await readFile(repo.ledger, "utf8").catch(() => "");
  assert.equal(ledger.includes("TASK_STARTED"), false, "nothing was recorded");
});
