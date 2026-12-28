// 0.17.1 — a check counts only for the tree it ran in. 0.17.0 recorded what
// ran in an independent clone as the project's main-tree check (PartnerFlow,
// 2026-12-28): the clone's code and the project's were taken for each other.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { startAgentTask } from "../dist/agent-lifecycle.js";
import { resolveExecutionContext } from "../dist/execution-worktree.js";
import { computeWorkingTreeContentHash } from "../dist/git.js";
import { observedRunsOf, resetObservedCommandCache, stepDirectories } from "../dist/observed-commands.js";
import { appendProjectEvents, computeProjectState, foldEvents, readProjectEvents } from "../dist/project-state.js";
import { reconcileQualityReport } from "../dist/quality-reconcile.js";
import { ensureDevguardWorkspace, readRuntimeState, recordValidationEvidence } from "../dist/runtime-state.js";
import { fixtureEnv } from "./support/fixture-env.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const identity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }))));
beforeEach(() => resetObservedCommandCache());

let serial = 0;
async function fixture() {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "dg-place-")));
  cleanup.push(parent);
  const root = join(parent, "project");
  await mkdir(join(root, "src"), { recursive: true });
  const git = (cwd, ...args) => run("git", args, { cwd, env: fixtureEnv(identity) });
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".devguard/\n.local/\n");
  await writeFile(join(root, "src/app.ts"), "export const a = 1;\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-qm", "init");
  await git(root, "clone", "-q", root, ".local/clone");
  await git(root, "worktree", "add", "-q", "-b", "side", ".local/side");
  await ensureDevguardWorkspace(root);
  const threadId = `session-${process.pid}-${(serial += 1)}`;
  const claude = join(parent, "claude");
  await mkdir(join(claude, "projects/p"), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude;
  const caller = { provider: "claude", threadId, source: "test" };
  const start = (task, extra = {}) => startAgentTask({ root, task, caller, channel: "mcp", agent: { provider: "claude", providerSource: "OBSERVED", transport: "mcp-stdio" }, ...extra });
  let tool = 0;
  /** The thread ran `command` in `cwd` (as Claude Code logs it). */
  const ran = async (command, cwd = root, exit = 0) => {
    const id = `tool_${(tool += 1)}`;
    const at = new Date().toISOString();
    await appendFile(join(claude, "projects/p", `${threadId}.jsonl`), [
      { timestamp: at, cwd, message: { content: [{ type: "tool_use", name: "Bash", id, input: { command } }] } },
      { timestamp: at, cwd, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: exit !== 0, content: exit ? `Exit code ${exit}` : "ok" }] } }
    ].map((line) => `${JSON.stringify(line)}\n`).join(""));
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const record = (command, extra = {}) => recordValidationEvidence({ root, kind: "TEST", status: "PASS", name: command, command, source: "mcp-agent", caller, ...extra });
  const last = async () => (await readProjectEvents(root)).filter((event) => event.type === "VALIDATION_RECORDED").at(-1).payload;
  return { parent, root, clone: join(root, ".local/clone"), side: join(root, ".local/side"), git, start, ran, record, last };
}
const seen = (entry) => [entry.attribution.tree, entry.attribution.basis, entry.taskBinding];

test("a check that ran in an independent clone is the clone's: its fingerprint, never the main tree's evidence", async () => {
  const { root, clone, start, ran, record, last } = await fixture();
  await start("change src/app.ts");
  await writeFile(join(clone, "src/app.ts"), "export const a = 2;\n");
  for (const [command, cwd] of [["npm test", clone], [`cd ${clone} && npm run a`, root], ["cd .local/clone && npm run b", root], [`npm --prefix ${clone} run c`, root], [`X=1\ncd "${clone}"\nnpm run d`, root]]) {
    await ran(command, cwd);
    const reported = command.replace(/^.*(?:&&|\n)\s*/s, "");
    const recorded = await record(reported);
    assert.deepEqual(seen(recorded), ["INDEPENDENT", "OBSERVED", "UNBOUND"], command);
    assert.match(recorded.bindingNote, /independent clone \.local\/clone/);
    const payload = await last();
    assert.equal(payload.scope.codeStateHash, await computeWorkingTreeContentHash(clone));
    assert.notEqual(payload.scope.codeStateHash, await computeWorkingTreeContentHash(root));
    assert.equal(payload.execution.path, ".local/clone");
  }
  const view = await computeProjectState(root, { write: false });
  assert.deepEqual([view.validations.counts.current, view.validations.counts.unattributed], [0, 5]);
  // The same check run in the main tree counts, and neither replaces the other.
  await ran("npm test", root);
  assert.deepEqual(seen(await record("npm test")), ["MAIN", "OBSERVED", "BOUND"]);
  assert.equal(Object.values((await readRuntimeState(root)).qaResults).filter((entry) => entry.name === "npm test").length, 2);
  assert.equal((await computeProjectState(root, { write: false, codeStateHash: await computeWorkingTreeContentHash(root) })).validations.counts.current, 1);
});

test("what cannot be attributed is undetermined; naming the directory settles it", async () => {
  const { root, clone, start, ran, record, last } = await fixture();
  await start("change src/app.ts");
  // Before the thread touches a clone: nothing seen running, the task's own tree is assumed: said so, and no PASS rests on it.
  assert.deepEqual(seen(await record("npm run unseen")), ["MAIN", "ASSUMED", "UNBOUND"]);

  await ran("npm test", clone);
  await ran("npm test", root);
  const both = await record("npm test");
  assert.deepEqual(seen(both), ["UNKNOWN", "OBSERVED", "UNBOUND"]);
  assert.match(both.bindingNote, /does not say which/);
  assert.deepEqual((await last()).scope, { mode: "WORKTREE" }, "no fingerprint is claimed");
  assert.deepEqual(seen(await record("npm test", { workingDirectory: "." })), ["MAIN", "OBSERVED", "BOUND"]);

  await ran('cd "$DIR" && npm run x', root);
  assert.equal((await record("npm run x")).attribution.tree, "UNKNOWN");
  await ran(`node --test ${clone}/src/app.test.js`, root);
  assert.equal((await record(`node --test ${clone}/src/app.test.js`)).attribution.tree, "UNKNOWN", "ran here, on the clone's files");
  assert.equal((await record("npm run other")).attribution.tree, "UNKNOWN", "not seen, by a thread that works in a clone");
  assert.deepEqual(seen(await record("npm run other", { workingDirectory: clone })), ["INDEPENDENT", "DECLARED", "UNBOUND"]);
  assert.deepEqual(seen(await record(`cd ${clone} && npm run more`)), ["INDEPENDENT", "REPORTED_COMMAND", "UNBOUND"]);
  await ran("npm run lie", clone);
  assert.equal((await record("npm run lie", { workingDirectory: root })).attribution.tree, "UNKNOWN", "seen elsewhere than said");
  await ran("npm run gone", join(root, ".local/removed-clone"));
  assert.match((await record("npm run gone")).bindingNote, /no longer there/);
});

test("linked worktrees: a worktree task's checks stay its own; one that ran in the main tree does not count for it", async () => {
  const { root, side, start, ran, record } = await fixture();
  const { execution } = await resolveExecutionContext(side);
  await start("change the side worktree", { execution });
  await ran("npm test", side);
  assert.deepEqual(seen(await record("npm test", { execution })), ["LINKED", "OBSERVED", "BOUND"]);
  assert.deepEqual(seen(await record("npm run unseen", { execution })), ["LINKED", "ASSUMED", "UNBOUND"]);
  await ran("npm run main", root);
  const main = await record("npm run main", { execution });
  assert.deepEqual(seen(main), ["MAIN", "OBSERVED", "UNBOUND"]);
  assert.match(main.bindingNote, /main working tree/);
});

test("a check recorded before 0.17.1 whose command names a known clone is no longer current evidence", async () => {
  const { root } = await fixture();
  const now = new Date().toISOString();
  const hash = await computeWorkingTreeContentHash(root);
  const check = (name, command) => ({ type: "VALIDATION_RECORDED", provenance: "OBSERVED", taskId: "t", payload: { identity: `TEST::${name}`, kind: "TEST", name, status: "PASS", command, verification: "MATCHED", binding: "BOUND", completedAt: now, scope: { mode: "WORKTREE", codeStateHash: hash } } });
  await appendProjectEvents(root, [
    { type: "TASK_STARTED", provenance: "OBSERVED", taskId: "t", lineageId: "t", payload: { task: "old" } },
    { type: "GIT_ACTIVITY_OBSERVED", provenance: "OBSERVED", payload: { activity: "WORKTREE_DISCOVERED", activityId: "a1", source: "WORKTREE_LIST", worktree: { key: "c/main", repo: "c", kind: "CLONE", path: ".local/clone", detached: false }, observedAt: now, mode: "LIVE" } },
    check("clone", `node --test ${root}/.local/clone/a.test.js`), check("near", "node --test .local/clone-notes/a.test.js"), check("own", "npm test")
  ]);
  const folded = foldEvents(await readProjectEvents(root));
  assert.ok(folded.git?.worktrees.some((worktree) => worktree.kind === "CLONE"), "the fixture's clone is known");
  const view = await computeProjectState(root, { write: false, codeStateHash: hash });
  assert.deepEqual(view.validations.current.map((entry) => entry.identity).sort(), ["TEST::near", "TEST::own"]);
  assert.match(view.validations.uncertain[0].because, /independent clone \.local\/clone/);
});

test("stepDirectories follows what the text says and nothing else", () => {
  const last = (text) => stepDirectories(text, "/p").last;
  assert.equal(last("npm test"), "/p");
  assert.equal(last("cd a && cd b && npm test"), "/p/a/b");
  assert.equal(last("D=/x; cd $D && npm test"), "/x");
  assert.equal(last("pnpm -C /q test"), "/q");
  assert.equal(last("cd - && npm test"), undefined);
  assert.equal(last("(cd a && true); npm test"), undefined);
  assert.equal(last("if true; then cd a; fi; npm test"), undefined);
  assert.deepEqual(observedRunsOf("npm test", [{ command: "npm test", key: "k", at: "1", provider: "codex", thread: "t", cwd: "/p" }]), [{ at: "1", dir: "/p" }]);
});

test("MCP: record_validation_result takes the clone as workingDirectory; prepare still refuses it", { timeout: 60_000 }, async () => {
  const { parent, root } = await fixture();
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: root, env: fixtureEnv({ HOME: parent, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "" }) }));
  try {
    const call = async (name, args) => { const out = await client.callTool({ name, arguments: args }); return { error: out.isError, body: JSON.parse(out.content[0].text) }; };
    assert.equal((await call("prepare_task_context", { task: "x", workingDirectory: ".local/clone" })).error, true);
    await call("prepare_task_context", { task: "change src/app.ts" });
    const { body } = await call("record_validation_result", { kind: "TEST", status: "PASS", command: "npm test", workingDirectory: ".local/clone" });
    assert.deepEqual(seen(body.recorded), ["INDEPENDENT", "DECLARED", "UNBOUND"]);
  } finally {
    await client.close();
  }
});

test("an ASSUMED pass is no evidence: it neither clears a failure, nor replaces a confirmed pass, nor makes a report pass; an assumed failure counts", async () => {
  const { root, start, ran, record } = await fixture();
  await start("change src/app.ts");
  await writeFile(join(root, "src/app.ts"), "export const a = 3;\n");
  const view = async () => (await computeProjectState(root, { write: false })).validations;
  const report = async () => reconcileQualityReport({ verdict: "PASS", why: [], checklist: [], codeChanged: true, qaResults: {}, taskId: (await readRuntimeState(root)).sessionId }, await computeProjectState(root, { write: false }));

  const alone = await record("npm run check");
  assert.match(alone.bindingNote, /not confirmed.*workingDirectory/);
  assert.deepEqual([(await view()).counts.current, (await view()).counts.verified, (await report()).verdict], [0, 0, "NEEDS_REVIEW"]);

  await ran("npm test", root, 1);
  await record("npm test", { status: "FAIL" });
  // The transcript is not readable for this one: only the agent's word, no place.
  await record("npm test", { caller: undefined });
  assert.deepEqual((await view()).current.map((entry) => entry.status), ["FAIL"], "the failure stands");
  assert.equal((await report()).verdict, "BLOCKED");

  await ran("npm test", root);
  assert.deepEqual(seen(await record("npm test")), ["MAIN", "OBSERVED", "BOUND"]);
  await record("npm test", { caller: undefined });
  assert.deepEqual((await view()).current.map((entry) => [entry.status, entry.provenance]), [["PASS", "OBSERVED"]], "the confirmed pass stands");
  assert.equal((await report()).verdict, "PASS");
  assert.deepEqual(Object.values((await readRuntimeState(root)).qaResults).filter((entry) => entry.name === "npm test").map((entry) => entry.taskBinding).sort(), ["BOUND", "UNBOUND"]);

  assert.deepEqual(seen(await record("npm run other", { status: "FAIL" })), ["MAIN", "ASSUMED", "BOUND"]);
  assert.equal((await report()).verdict, "BLOCKED");
  assert.deepEqual(seen(await record("npm run check", { workingDirectory: "." })), ["MAIN", "DECLARED", "BOUND"], "naming the directory confirms it");
});
