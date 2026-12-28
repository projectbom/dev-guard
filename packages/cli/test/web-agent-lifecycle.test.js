// Web / PC unified agent lifecycle: an agent that can only run shell commands
// on this machine (a cloud-orchestrated ChatGPT / Codex "Local Work" session)
// uses `dev-guard agent start|run|finish`, which goes through the same
// lifecycle functions as the MCP tools. Every scenario runs against an
// isolated temp fixture (own HOME, no inherited provider thread ids).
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

import { ensureDevguardWorkspace, processDoneEvent, readRuntimeState, recordValidationEvidence } from "../dist/runtime-state.js";
import { foldEvents, isContinueRequest, readProjectEvents } from "../dist/project-state.js";
import { GitObserver } from "../dist/git-observer.js";
import { GitLedgerTail } from "../dist/git-watch.js";
import { devguardPaths } from "../dist/paths.js";
import { decideAgentStart, inferCheckKind } from "../dist/agent-lifecycle.js";
import { fixtureEnv } from "./support/fixture-env.js";

process.env.LC_ALL = "en-US";
process.env.LC_MESSAGES = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
/** No provider thread identity leaks from the developer's own agent session. */
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixtureRepo({ devguard = true } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "devguard-weblc-"));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(home);
  const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".local/\n.devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { build: "true", test: "true" } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await writeFile(join(root, "test", "app.test.js"), "import test from 'node:test';\ntest('app', () => {});\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "init");
  await mkdir(join(root, ".local"), { recursive: true });
  const linked = join(root, ".local", "web-worktree", "source");
  await git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
  if (devguard) await ensureDevguardWorkspace(root);
  return { parent, root, real: await realpath(root), home, git, linked, ledger: join(root, devguardPaths.projectEvents) };
}

/** `dev-guard <args>` as a separate process (the way a remote shell runs it). Never throws on exit codes. */
async function cli(repo, args, { cwd = repo.root, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd, env: fixtureEnv({ HOME: repo.home, ...NO_THREAD, ...env }), maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

const lastJson = (stdout) => JSON.parse(stdout.trim().split("\n").at(-1));

async function agent(repo, args, options) {
  const result = await cli(repo, ["agent", ...args], options);
  // `agent run` passes the check's own output through; only start/finish/errors end in JSON.
  const last = result.stdout.trim().split("\n").at(-1) ?? "";
  return { ...result, json: last.startsWith("{") ? lastJson(result.stdout) : undefined };
}

async function mcp(repo, name, args, env = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.root, env: fixtureEnv({ HOME: repo.home, ...NO_THREAD, ...env }), stderr: "pipe" });
  const client = new Client({ name: "web-lifecycle-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  } finally {
    await client.close();
  }
}

const events = async (repo) => readProjectEvents(repo.root);
const ofType = (list, type) => list.filter((event) => event.type === type);
const folded = async (repo) => foldEvents(await events(repo));
const taskIdOf = async (repo) => (await readRuntimeState(repo.root)).sessionId;

/** The context contract minus the adapter's own block and per-ledger ids. */
function contract(payload) {
  const { adapter: _adapter, ...rest } = payload;
  const copy = structuredClone(rest);
  if (copy.state) delete copy.state.revision;
  return copy;
}

// --- 1, 2, 3: MCP start and web-adapter start return one contract --------------------------

test("1+2+3. Codex MCP start and the web adapter start return the same context contract", { timeout: 120_000 }, async () => {
  const [a, b] = await Promise.all([fixtureRepo(), fixtureRepo()]);
  const task = "Add a second export to src/app.ts and cover it in test/app.test.js.";
  const viaMcp = await mcp(a, "prepare_task_context", { task });
  assert.equal(viaMcp.error, undefined, `MCP failed: ${viaMcp.error}`);
  const viaWeb = await agent(b, ["start", "--task", task]);
  assert.equal(viaWeb.code, 0, viaWeb.stdout + viaWeb.stderr);

  assert.deepEqual(contract(viaWeb.json), contract(viaMcp), "same payload on both channels");
  assert.equal(viaMcp.lifecycle, undefined, "a plain new task adds nothing to the MCP payload");
  assert.equal(viaMcp.adapter, undefined);
  assert.equal(viaWeb.json.adapter.channel, "cli-adapter");
  assert.equal(viaWeb.json.adapter.projectRoot, b.real);
  assert.equal(viaWeb.json.adapter.taskId, await taskIdOf(b));
  assert.match(viaWeb.json.adapter.caller, /^unknown/, "no thread id is invented for the web shell");

  // Both channels write the same ledger facts: one TASK_STARTED, one open task.
  for (const repo of [a, b]) {
    const started = ofType(await events(repo), "TASK_STARTED");
    assert.equal(started.length, 1);
    assert.equal(started[0].payload.task, task);
  }
  // The one channel difference: the adapter task ends only by its agent's finish.
  assert.equal((await readRuntimeState(a.root)).currentTask.finishBy, undefined);
  assert.equal((await readRuntimeState(b.root)).currentTask.finishBy, "agent");
});

// --- 4, 15: duplicate start prevention and retry idempotency --------------------------------

test("4+15. a re-sent start keeps the open task (across channels); after a record it is a new task", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const task = "Rename the exported value in src/app.ts.";
  await mcp(repo, "prepare_task_context", { task });
  const first = await taskIdOf(repo);
  const retry = await agent(repo, ["start", "--task", task]);
  assert.equal(retry.json.lifecycle.transition, "retry");
  assert.equal(retry.json.adapter.taskId, first, "the same task, not a second one");
  const again = await agent(repo, ["start", "--task", task]);
  assert.equal(again.json.adapter.taskId, first);
  assert.equal(ofType(await events(repo), "TASK_STARTED").length, 1, "one TASK_STARTED for three identical starts");

  // The same check run twice is one current validation (the later run supersedes).
  await agent(repo, ["run", "--kind", "TEST", "--name", "unit", "--", process.execPath, "-e", "process.exit(0)"]);
  await agent(repo, ["run", "--kind", "TEST", "--name", "unit", "--", process.execPath, "-e", "process.exit(0)"]);
  const state = await folded(repo);
  assert.equal(state.validations.filter((entry) => entry.taskId === first && !entry.supersededBy).length, 1);

  // Something was recorded: the identical text is now a genuinely new task (contract unchanged).
  const next = await agent(repo, ["start", "--task", task]);
  assert.equal(next.json.lifecycle.transition, "replaced-open");
  assert.notEqual(next.json.adapter.taskId, first);
  assert.equal(next.json.lifecycle.unfinishedTask.taskId, first);
  // An explicit --continue is never a new task.
  const continued = await agent(repo, ["start", "--task", task, "--continue"]);
  assert.equal(continued.json.adapter.taskId, next.json.adapter.taskId);
  assert.equal(continued.json.lifecycle, undefined, "plain continuation: nothing extra to say");
});

test("4b. retry rule is narrow: other text, other inputs, another owner or an old task are not retries", async () => {
  const now = Date.parse("2026-11-18T10:00:00.000Z");
  const runtime = { sessionId: "sess_x", qaResults: {}, currentTask: { text: "Fix src/app.ts", createdAt: "2026-11-18T09:58:00.000Z", explicitInputs: ["src/app.ts"] } };
  const root = (await fixtureRepo()).root;
  const decide = (input, rt = runtime) => decideAgentStart(root, rt, { now, ...input });
  assert.equal((await decide({ task: "Fix src/app.ts" })).transition, "retry");
  assert.equal((await decide({ task: "Fix src/app.ts", explicitInputs: ["src/app.ts"] })).transition, "retry");
  assert.equal((await decide({ task: "Fix src/app.ts", explicitInputs: ["src/other.ts"] })).transition, "replaced-open");
  assert.equal((await decide({ task: "Fix src/other.ts" })).transition, "replaced-open");
  assert.equal((await decide({ task: "Fix src/app.ts", caller: { provider: "codex", threadId: "t-1", source: "mcp-env" } })).transition, "replaced-open", "a different (observed) agent is not retrying");
  assert.equal((await decide({ task: "Fix src/app.ts" }, { ...runtime, currentTask: { ...runtime.currentTask, createdAt: "2026-11-18T09:00:00.000Z" } })).transition, "replaced-open", "an hour later it is a new task");
  assert.equal((await decide({ task: "Fix src/app.ts" }, { ...runtime, qaResults: { "TEST::unit": { sessionId: "sess_x", taskBinding: "BOUND" } } })).transition, "replaced-open", "evidence exists: not a retry");
  assert.equal((await decide({ task: "Fix src/app.ts", continueCurrentTask: true })).transition, "continued");
  assert.equal((await decide({ task: "Fix src/app.ts" }, { sessionId: "sess_x" })).transition, "new");
});

// --- 5: continuation of existing work --------------------------------------------------------

test("5. continue requests: an open task is resumed in place; a finished one is continued as a linked new task", { timeout: 120_000 }, async () => {
  assert.equal(isContinueRequest("PartnerFlow 다음 작업 이어서 진행해줘"), true);
  assert.equal(isContinueRequest("partner-flow 이어서 진행해줘"), true);
  assert.equal(isContinueRequest("계속 진행해줘"), true);
  assert.equal(isContinueRequest("로그인 이어서 고쳐줘"), false, "a topic word is not a project prefix");
  assert.equal(isContinueRequest("PartnerFlow 결제 모듈을 리팩터링하고 테스트를 추가해줘"), false);

  const repo = await fixtureRepo();
  const goal = "Implement the discount rule in src/app.ts.";
  const first = await agent(repo, ["start", "--task", goal]);
  const resumed = await agent(repo, ["start", "--task", "계속 진행해줘"]);
  assert.equal(resumed.json.lifecycle.transition, "resumed-open");
  assert.equal(resumed.json.adapter.taskId, first.json.adapter.taskId);
  assert.equal(resumed.json.task, goal, "the open task keeps its own goal");
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 1;\nexport const discount = 0.1;\n");
  await agent(repo, ["run", "--kind", "TEST", "--", process.execPath, "--test", "test/app.test.js"]);
  const finished = await agent(repo, ["finish", "--status", "PASS", "--reason", "Discount rule added.", "--next-intent", "Apply the discount at checkout."]);
  assert.equal(finished.json.finished, true);

  const next = await agent(repo, ["start", "--task", "PartnerFlow 다음 작업 이어서 진행해줘"]);
  assert.notEqual(next.json.adapter.taskId, first.json.adapter.taskId, "a finished task is not reopened");
  assert.match(next.json.task, /— continuing: Implement the discount rule/);
  const linked = (await folded(repo)).tasks.find((task) => task.taskId === next.json.adapter.taskId);
  assert.equal(linked.continues, first.json.adapter.taskId);
  assert.equal(linked.continuesBy, "continue-request");
  assert.match(JSON.stringify(next.json.state ?? {}), /Apply the discount at checkout/, "the previous nextIntent reaches the next agent");
});

// --- 6, 18: project isolation, root resolution, no state contamination ---------------------

test("6+18. projects never mix: subdirectories resolve to their project; independent clones and plain dirs are refused without creating state", { timeout: 120_000 }, async () => {
  const [a, b] = await Promise.all([fixtureRepo(), fixtureRepo()]);
  const startA = await agent(a, ["start", "--task", "Work in project A src/app.ts."]);
  const ledgerA = (await readFile(a.ledger, "utf8")).length;
  const startB = await agent(b, ["start", "--task", "Work in project B src/app.ts."]);
  assert.equal(startB.json.adapter.projectRoot, b.real);
  assert.equal(await taskIdOf(a), startA.json.adapter.taskId, "B's start leaves A's task alone");
  assert.equal((await readFile(a.ledger, "utf8")).length, ledgerA, "nothing of B in A's ledger");

  // From a subdirectory of A: still A's lifecycle (same task, a retry).
  const fromSub = await agent(a, ["start", "--task", "Work in project A src/app.ts."], { cwd: join(a.root, "src") });
  assert.equal(fromSub.json.adapter.projectRoot, a.real);
  assert.equal(fromSub.json.adapter.taskId, startA.json.adapter.taskId);

  // An independent clone inside A (its own Git common dir) is another
  // repository: refused, nothing written there or into A. (A linked worktree
  // of A is A's — see worktree-agent-lifecycle.test.js.)
  const clone = join(a.root, ".local", "independent-clone");
  await execFileAsync("git", ["clone", "-q", a.root, clone], { env: fixtureEnv(gitIdentity) });
  const fromClone = await agent(a, ["start", "--task", "Work in the clone."], { cwd: clone });
  assert.equal(fromClone.code, 2);
  assert.equal(fromClone.json.ok, false);
  assert.match(fromClone.json.error, /not set up/);
  assert.equal(existsSync(join(clone, ".devguard")), false, "no DevGuard state created in the clone");
  const runInClone = await agent(a, ["run", "--", process.execPath, "-e", "0"], { cwd: clone });
  assert.equal(runInClone.code, 2, "a check in the clone is not recorded into A");

  // A directory without DevGuard at all.
  const plain = await mkdtemp(join(tmpdir(), "devguard-weblc-plain-"));
  cleanup.push(plain);
  const fromPlain = await agent(a, ["start", "--task", "Anything."], { cwd: plain });
  assert.equal(fromPlain.code, 2);
  assert.match(fromPlain.json.error, /not set up/);
  assert.equal(existsSync(join(plain, ".devguard")), false);
  assert.equal(await taskIdOf(a), startA.json.adapter.taskId, "refusals changed nothing in A");
});

// --- 7, 8, 9: PASS, FAIL, not run --------------------------------------------------------------

test("7+8+9. checks the adapter ran are OBSERVED with their real exit code; unrun checks stay NOT_RECORDED", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const start = await agent(repo, ["start", "--task", "Fix the value in src/app.ts."]);
  const taskId = start.json.adapter.taskId;
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 2;\n");

  const pass = await agent(repo, ["run", "--kind", "TEST", "--name", "unit", "--", process.execPath, "--test", "test/app.test.js"]);
  assert.equal(pass.code, 0);
  assert.match(pass.stderr, /recorded TEST "unit" PASS \(exit 0\) — OBSERVED, task BOUND/);
  const fail = await agent(repo, ["run", "--kind", "BUILD", "--name", "build", "--", process.execPath, "-e", "process.exit(4)"]);
  assert.equal(fail.code, 4, "the check's exit code is passed through unchanged");
  const missing = await agent(repo, ["run", "--kind", "LINT", "--", "devguard-no-such-command-xyz"]);
  assert.equal(missing.code, 1);
  // Arguments after `--` belong to the check, not to DevGuard's --help.
  const withHelp = await agent(repo, ["run", "--kind", "CUSTOM", "--name", "help-arg", "--", process.execPath, "-e", "process.exit(0)", "--", "--help"]);
  assert.equal(withHelp.code, 0);
  assert.doesNotMatch(withHelp.stdout, /Getting Started/);

  const validations = ofType(await events(repo), "VALIDATION_RECORDED").filter((event) => event.taskId === taskId);
  const by = (name) => validations.find((event) => event.payload.name === name);
  assert.equal(by("unit").payload.status, "PASS");
  assert.equal(by("unit").provenance, "OBSERVED");
  assert.equal(by("unit").payload.binding, "BOUND");
  assert.equal(by("unit").payload.reportedExitCode, 0);
  assert.equal(by("build").payload.status, "FAIL");
  assert.equal(by("build").provenance, "OBSERVED");
  assert.equal(by("build").payload.reportedExitCode, 4);
  const lint = validations.find((event) => event.payload.kind === "LINT");
  assert.equal(lint.payload.status, "UNKNOWN", "a command that never ran is not PASS or FAIL");
  assert.equal(lint.provenance, "AGENT_REPORTED", "no exit code seen: not OBSERVED");
  assert.equal(validations.some((event) => event.payload.kind === "TYPECHECK"), false, "a check not run is never recorded");

  // The agent's word alone (no local transcript for a web agent) stays AGENT_REPORTED.
  const reported = await cli(repo, ["record-validation", "--kind", "TYPECHECK", "--status", "PASS", "--command", "pnpm typecheck"]);
  assert.equal(reported.code, 0);
  const typecheck = ofType(await events(repo), "VALIDATION_RECORDED").find((event) => event.payload.kind === "TYPECHECK");
  assert.equal(typecheck.provenance, "AGENT_REPORTED", "agent reported success ≠ test execution verified");

  // An agent PASS over an observed FAIL is not a verified success.
  const finished = await agent(repo, ["finish", "--status", "PASS", "--reason", "Value fixed."]);
  assert.equal(finished.json.outcome.provenance, "AGENT_REPORTED");
  assert.notEqual(finished.json.qualityVerdict, "PASS");
  assert.ok(finished.json.validations.includes("BUILD build: FAIL (OBSERVED)"));

  // A task finished with no check at all: NOT_RECORDED, said out loud.
  const bare = await fixtureRepo();
  await agent(bare, ["start", "--task", "Edit src/app.ts comment."]);
  await writeFile(join(bare.root, "src", "app.ts"), "// note\nexport const value = 1;\n");
  const bareFinish = await agent(bare, ["finish", "--status", "PASS", "--reason", "Comment added."]);
  assert.deepEqual(bareFinish.json.validations, []);
  assert.match(bareFinish.json.validationNote, /NOT_RECORDED/);
  assert.notEqual(bareFinish.json.qualityVerdict, "PASS", "no evidence: no PASS verdict");
  assert.equal(ofType(await events(bare), "VALIDATION_RECORDED").length, 0);
});

// --- 10, 17: interrupted web session; hooks old and new -----------------------------------------

test("10+17. an interrupted web task is never auto-done; MCP tasks keep the existing hook behaviour", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const start = await agent(repo, ["start", "--task", "Refactor src/app.ts exports."]);
  const taskId = start.json.adapter.taskId;
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 3;\n");
  // The connection drops: no finish. Watch idles, an unverified Stop hook fires.
  for (const options of [{ completionSource: "watch-auto-finalize" }, { completionSource: "hook-codex-stop" }, { completionSource: "hook-claude-stop", sourceThreadId: "some-other-session" }]) {
    const result = await processDoneEvent(repo.root, options);
    assert.equal(result.ignored?.reason, "awaiting_agent_finish", options.completionSource);
  }
  assert.equal(await taskIdOf(repo), taskId);
  assert.equal((await readRuntimeState(repo.root)).currentTask.text, "Refactor src/app.ts exports.");
  assert.equal(ofType(await events(repo), "TASK_CLOSED").length, 0, "no TASK_DONE for an interrupted session");

  // The next web session starts something else: the old task is reported, left unfinished.
  const next = await agent(repo, ["start", "--task", "Write the release note for src/app.ts."]);
  assert.equal(next.json.lifecycle.transition, "replaced-open");
  assert.equal(next.json.lifecycle.unfinishedTask.taskId, taskId);
  const old = (await folded(repo)).tasks.find((task) => task.taskId === taskId);
  assert.equal(old.closedAt, undefined, "interrupted stays interrupted");
  assert.equal(old.outcomes.length, 0);

  // A manual `dev-guard done` (the user's own command) still closes it.
  const manual = await cli(repo, ["done"]);
  assert.equal(manual.code, 0);
  assert.equal(ofType(await events(repo), "TASK_CLOSED").length, 1);

  // An MCP-started task: an (old-style, unverified) hook still closes it as before.
  const mcpRepo = await fixtureRepo();
  await mcp(mcpRepo, "prepare_task_context", { task: "Tweak src/app.ts." });
  await writeFile(join(mcpRepo.root, "src", "app.ts"), "export const value = 4;\n");
  const hooked = await processDoneEvent(mcpRepo.root, { completionSource: "hook-codex-stop" });
  assert.equal(hooked.ignored, undefined);
  assert.equal(ofType(await events(mcpRepo), "TASK_CLOSED").length, 1);

  // An adapter task whose owner thread is observable: its own hook may close it; a stranger may not finish it.
  const owned = await fixtureRepo();
  const ownedStart = await agent(owned, ["start", "--task", "Owned task in src/app.ts."], { env: { CODEX_THREAD_ID: "thread-owner-1" } });
  assert.match(ownedStart.json.adapter.caller, /^codex/);
  const stranger = await agent(owned, ["finish", "--status", "PASS"], { env: { CODEX_THREAD_ID: "thread-other-2" } });
  assert.equal(stranger.code, 2);
  assert.equal(stranger.json.refused, "foreign_owner");
  const anonymous = await agent(owned, ["finish", "--status", "PASS"]);
  assert.equal(anonymous.json.refused, "foreign_owner", "an unidentifiable shell does not close an owned task");
  await writeFile(join(owned.root, "src", "app.ts"), "export const value = 5;\n");
  const ownHook = await processDoneEvent(owned.root, { completionSource: "hook-codex-stop", sourceThreadId: "thread-owner-1" });
  assert.equal(ownHook.ignored, undefined, "the owner's own hook closes it");
  assert.equal(ofType(await events(owned), "TASK_CLOSED").length, 1);

  // The user explicitly resumes another thread's open task from the web: the resumer carries it.
  const handover = await fixtureRepo();
  const desktop = await agent(handover, ["start", "--task", "Desktop task in src/app.ts."], { env: { CODEX_THREAD_ID: "thread-desktop-1" } });
  const web = await agent(handover, ["start", "--task", "이어서 진행해줘"]);
  assert.equal(web.json.lifecycle.transition, "resumed-open");
  assert.equal(web.json.adapter.taskId, desktop.json.adapter.taskId);
  assert.equal((await readRuntimeState(handover.root)).currentTask.owner, undefined, "an unprovable owner is not inherited");
  const webFinish = await agent(handover, ["finish", "--status", "PASS", "--reason", "Resumed and done."]);
  assert.equal(webFinish.json.finished, true);
});

// --- 11, 12: Git observation only, and concurrently with task records ---------------------------

test("11+12. Git observations never become tasks or validations, even when they land between task records", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const observer = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await observer.poll();
  let state = await folded(repo);
  assert.ok(ofType(await events(repo), "GIT_ACTIVITY_OBSERVED").length > 0, "the observer recorded the init commit");
  assert.equal(state.tasks.length, 0, "Git activity alone creates no task");
  assert.equal(state.validations.length, 0);

  const start = await agent(repo, ["start", "--task", "Review src/app.ts after the external commits."]);
  assert.equal(start.json.gitActivity?.taskAssociation, "UNKNOWN", "observed beside the task, never owned by it");
  const gitIds = ofType(await events(repo), "GIT_ACTIVITY_OBSERVED").map((event) => event.eventId);
  assert.ok(!gitIds.includes(start.json.adapter.taskId), "task id and Git observation ids are independent");

  // A commit in the linked worktree observed while a validation is being recorded.
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 1100));
  await repo.git(repo.linked, "commit", "-q", "--allow-empty", "-m", "web commit");
  await Promise.all([observer.poll(), recordValidationEvidence({ root: repo.root, workingDirectory: ".", kind: "TEST", status: "PASS", name: "mcp-reported", command: "pnpm test", source: "mcp-agent" })]);
  const all = await events(repo);
  state = foldEvents(all);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.validations.length, 1);
  assert.equal(state.validations[0].provenance, "AGENT_REPORTED");
  const withoutGit = foldEvents(all.filter((event) => event.type !== "GIT_ACTIVITY_OBSERVED"));
  assert.deepEqual(state.tasks, withoutGit.tasks, "Git events change no task");
  assert.deepEqual(state.validations, withoutGit.validations, "Git events change no validation");
  assert.equal(state.tasks[0].closedAt, undefined, "a commit is not a task completion");
});

// --- 13, 14: duplicate finish; finish across a ledger rotation ----------------------------------

test("13+14. finish is idempotent and survives a ledger rotation", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  const start = await agent(repo, ["start", "--task", "Bump the value in src/app.ts."]);
  const taskId = start.json.adapter.taskId;
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 6;\n");
  // Push the live ledger past its rotation size; the next append (this check) rotates it.
  await appendFile(repo.ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_filler", timestamp: new Date().toISOString(), type: "FILLER_FOR_ROTATION", provenance: "DERIVED", payload: { pad: "x".repeat(2_150_000) } })}\n`);
  const run = await agent(repo, ["run", "--kind", "TEST", "--name", "unit", "--", process.execPath, "--test", "test/app.test.js"]);
  assert.equal(run.code, 0);
  assert.ok(existsSync(`${repo.ledger}.1`), "rotated");
  assert.equal((await folded(repo)).tasks.find((task) => task.taskId === taskId)?.closedAt, undefined, "the open task survives the checkpoint");

  const finish = await agent(repo, ["finish", "--status", "PASS", "--reason", "Value bumped."]);
  assert.equal(finish.json.finished, true);
  assert.equal(finish.json.taskId, taskId);
  assert.deepEqual(finish.json.validations, ["TEST unit: PASS (OBSERVED)"], "evidence recorded before the rotation still belongs to the task");
  const twice = await agent(repo, ["finish", "--status", "PASS", "--reason", "Value bumped."]);
  assert.equal(twice.json.alreadyFinished, true);
  const task = (await folded(repo)).tasks.find((entry) => entry.taskId === taskId);
  assert.equal(task.outcomes.length, 1, "one outcome");
  assert.equal(ofType(await events(repo), "TASK_CLOSED").filter((event) => event.taskId === taskId).length, 1, "one close");
  // A late, different outcome for the task just closed is attached to it (no second close).
  const late = await agent(repo, ["finish", "--status", "BLOCKED", "--blocked-on", "Release approval."]);
  assert.equal(late.json.outcomeRecordedForClosedTask, true);
  assert.equal(ofType(await events(repo), "TASK_CLOSED").filter((event) => event.taskId === taskId).length, 1);
});

// --- 16 + instructions: no new process, no watch state; the instruction fallback --------------

test("16. the adapter starts no process and touches no watch state; instructions carry the shell fallback", { timeout: 120_000 }, async () => {
  const repo = await fixtureRepo();
  await agent(repo, ["start", "--task", "Small change in src/app.ts."]);
  await agent(repo, ["run", "--", process.execPath, "-e", "0"]);
  await agent(repo, ["finish", "--status", "UNKNOWN", "--reason", "Stopped early."]);
  for (const file of ["watch.lock", "watch-process.json"]) assert.equal(existsSync(join(repo.root, ".devguard", "state", file)), false, `${file} untouched`);

  await cli(repo, ["install-agent-instructions"]);
  const agents = await readFile(join(repo.root, "AGENTS.md"), "utf8");
  assert.match(agents, /No DevGuard MCP tools in this session/);
  assert.match(agents, /dev-guard agent start --task/);
  assert.match(agents, /dev-guard agent run --task-id <taskId> --kind/);
  assert.match(agents, /dev-guard agent finish --task-id <taskId> --status/);
  assert.match(agents, /a linked Git worktree of this project is fine/);
  assert.match(agents, /never create DevGuard state yourself/);
  assert.match(agents, /Do not start the same task again/);
  assert.match(agents, /dev-guard agent start --continue --task/);
  assert.match(agents, /interrupted, failed or unverified work is FAIL, STOPPED, BLOCKED or UNKNOWN, never PASS/);

  assert.equal(inferCheckKind("pnpm -r build"), "BUILD");
  assert.equal(inferCheckKind("pnpm exec tsc --noEmit"), "TYPECHECK");
  assert.equal(inferCheckKind("pnpm lint"), "LINT");
  assert.equal(inferCheckKind("pnpm --filter @dev-guard/cli test"), "TEST");
});
