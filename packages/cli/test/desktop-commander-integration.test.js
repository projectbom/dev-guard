// Desktop Commander integration (0.14): the opt-in zsh shell guard that puts
// Desktop Commander remote commands through the execution policy and records
// them on the remote agent's task; Desktop Commander history → work sessions
// (managed / unmanaged); `dev-guard agent` flag validation; the duplicate-work
// warning; and `dev-guard remote stdio` for a relay (OpenAI Secure MCP Tunnel).
// Every scenario runs in a temp project with its own HOME/ZDOTDIR: the
// developer's ~/.zshenv and Desktop Commander history are never read or written.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { listLeases } from "../dist/resource-leases.js";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { ensureDevguardWorkspace } from "../dist/runtime-state.js";
import { appendProjectEvents, readProjectEvents } from "../dist/project-state.js";
import { devguardPaths } from "../dist/paths.js";
import { grantApproval, readFolded } from "../dist/governance.js";
import { readDesktopCommanderActivity, linkDesktopCommanderSessions } from "../dist/agent-sessions.js";
import { dcCheckKind, dcCommandDirectory, isDevGuardOnly, installDcShellGuard, dcShellGuardState, DC_GUARD_BEGIN, remoteTaskOf, topLevelSegments } from "../dist/dc-shell-guard.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CLEAN = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", DC_REMOTE_DEVICE: "", CODEX_SANDBOX: "", DEV_GUARD_AGENT: "", DEV_GUARD_DC_GUARD: "", ZDOTDIR: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const HAS_ZSH = existsSync("/bin/zsh");

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture({ policy } = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "devguard-dc-")));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  const bin = join(parent, "bin");
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(home);
  await mkdir(bin);
  const git = (...args) => execFileAsync("git", args, { cwd: root, env: fixtureEnv(gitIdentity) });
  await git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { test: "node --test test/" } })}\n`);
  await writeFile(join(root, "test", "ok.test.js"), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  if (policy) await writeFile(join(root, devguardPaths.config), `${JSON.stringify({ policy }, null, 2)}\n`);
  // A fake deploy CLI: proves whether the guarded command actually ran.
  await writeFile(join(bin, "vercel"), `#!/bin/sh\necho "$@" >> "${join(parent, "vercel-ran.txt")}"\n`, { mode: 0o755 });
  return { parent, root, home, bin, ranMarker: join(parent, "vercel-ran.txt") };
}

function env(repo, extra = {}) {
  const value = fixtureEnv({ ...CLEAN, HOME: repo.home, ZDOTDIR: repo.home, PATH: `${repo.bin}:${process.env.PATH}`, ...extra });
  // A nested `node --test` that inherits this runner's context reports to it and exits 0.
  delete value.NODE_TEST_CONTEXT;
  return value;
}

async function run(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, ...options });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

const cli = (repo, args, extra = {}, cwd = repo.root) => run(process.execPath, [CLI, ...args], { cwd, env: env(repo, extra) });
/** What Desktop Commander does for start_process: `<shell> -l -c '<command>'`, with DC_REMOTE_DEVICE=true inherited. */
const dcShell = (repo, script, extra = {}) => run("/bin/zsh", ["-l", "-c", script], { cwd: repo.home, env: env(repo, { DC_REMOTE_DEVICE: "true", ...extra }) });
const lastJson = (stdout) => {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return line.startsWith("{") ? JSON.parse(line) : undefined;
};

test("shell-guard parsing: target directory, segments, managed-only and check detection", () => {
  assert.equal(dcCommandDirectory("cd /srv/app\nls", "/home/u"), "/srv/app");
  assert.equal(dcCommandDirectory("cd '/srv/my app' && ls", "/home/u"), "/srv/my app");
  assert.equal(dcCommandDirectory("cd ~/p; ls", "/x", "/home/u"), "/home/u/p");
  assert.equal(dcCommandDirectory("cd $DIR && ls", "/home/u"), "/home/u", "dynamic cd: the shell's own directory");
  assert.equal(dcCommandDirectory("ls -la", "/home/u"), "/home/u");
  assert.deepEqual(topLevelSegments("cd /a && echo 'x; y' || true\nls"), ["cd /a", "echo 'x; y'", "true", "ls"]);
  assert.equal(isDevGuardOnly("cd /a && dev-guard agent status --json"), true);
  assert.equal(isDevGuardOnly("cd /a && dev-guard agent status && git push"), false);
  assert.equal(dcCheckKind("cd /a && pnpm test"), "TEST");
  assert.equal(dcCheckKind("cd /a && pnpm --filter web run build"), "BUILD");
  assert.equal(dcCheckKind("cd /a\npnpm typecheck"), "TYPECHECK");
  assert.equal(dcCheckKind("cd /a && pnpm test | tail -5"), undefined, "piped: the exit status would be tail's");
  assert.equal(dcCheckKind("pnpm test && git push"), undefined, "the last command is not the check");
  assert.equal(dcCheckKind("git status"), undefined);
  assert.equal(dcCheckKind("/opt/homebrew/bin/node --test test/a.test.js"), "TEST");
});

test("install/uninstall of the shell guard: marked block, idempotent, backup, other lines kept", async () => {
  const repo = await fixture();
  const file = join(repo.home, ".zshenv");
  await writeFile(file, "export FOO=1\n");
  const envFor = { HOME: repo.home, ZDOTDIR: repo.home };
  const first = await installDcShellGuard({ env: envFor, node: "/usr/bin/node", cli: "/opt/dg/index.js" });
  assert.equal(first.action, "installed");
  assert.ok(first.backup && existsSync(first.backup), "the previous file is backed up");
  const text = await readFile(file, "utf8");
  assert.ok(text.startsWith("export FOO=1\n"));
  assert.ok(text.includes(DC_GUARD_BEGIN));
  assert.match(text, /DC_REMOTE_DEVICE" == "true"/);
  assert.equal((await installDcShellGuard({ env: envFor, node: "/usr/bin/node", cli: "/opt/dg/index.js" })).action, "unchanged");
  assert.equal((await installDcShellGuard({ env: envFor, node: "/usr/bin/node", cli: "/opt/dg2/index.js" })).action, "updated");
  assert.equal(((await readFile(file, "utf8")).match(/>>> dev-guard/g) ?? []).length, 1, "one block, never duplicated");
  const state = await dcShellGuardState(envFor);
  assert.equal(state.installed, true);
  assert.equal(state.cliExists, false, "a guard pointing at a missing CLI is reported as stale");
  // An existing CLI behind a node path that is gone (a node upgrade) is off as well.
  const realCli = fileURLToPath(new URL("../dist/dc-shell-hook.js", import.meta.url));
  await installDcShellGuard({ env: envFor, node: join(repo.home, "gone", "node"), cli: realCli });
  const noNode = await dcShellGuardState(envFor);
  assert.equal(noNode.node, join(repo.home, "gone", "node"));
  assert.equal(noNode.cliExists, false, "a guard whose node is missing never runs: stale");
  await installDcShellGuard({ env: envFor, node: process.execPath, cli: realCli });
  assert.equal((await dcShellGuardState(envFor)).cliExists, true);
  assert.equal((await installDcShellGuard({ env: envFor, uninstall: true })).action, "removed");
  assert.equal(await readFile(file, "utf8"), "export FOO=1\n");
  assert.equal((await installDcShellGuard({ env: envFor, uninstall: true })).action, "absent");

  // From an agent shell the install is refused (it changes what the policy covers).
  const refused = await cli(repo, ["install-hooks", "--agent", "desktop-commander"], { CLAUDECODE: "1" });
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr + refused.stdout, /Refused/);
});

test("shell guard (guard mode): a risky Desktop Commander command is held before it runs; the approved retry runs once", { skip: !HAS_ZSH && "zsh not installed", timeout: 120_000 }, async () => {
  const repo = await fixture({ policy: { mode: "guard" } });
  const installed = await cli(repo, ["install-hooks", "--agent", "desktop-commander"]);
  assert.equal(installed.code, 0, installed.stderr);
  const deploy = `cd ${repo.root} && vercel deploy --prod`;

  const held = await dcShell(repo, deploy);
  assert.equal(held.code, 3, held.stderr);
  const refusal = lastJson(held.stdout);
  assert.equal(refusal.refused, "approval_required");
  assert.ok(refusal.actions.includes("PRODUCTION_DEPLOY"));
  assert.equal(existsSync(repo.ranMarker), false, "the command did not run");

  const decision = (await readFolded(repo.root)).agents.policy.at(-1);
  assert.equal(decision.path, "dc-shell");
  assert.equal(decision.enforced, true);

  // The user approves in their own terminal (no agent markers); the identical command then runs once.
  await grantApproval(repo.root, { approvalId: refusal.approvalId, interactive: true, env: {}, confirm: async () => "yes" });
  const ran = await dcShell(repo, deploy);
  assert.equal(ran.code, 0, ran.stderr);
  assert.match(await readFile(repo.ranMarker, "utf8"), /deploy --prod/);
  assert.match(ran.stderr, /approval apr_[0-9a-f]+ used/);
  const again = await dcShell(repo, deploy);
  assert.equal(again.code, 3, "a single-use approval is not reused");

  // Ordinary commands are never held, and are unaffected outside DC remote shells or outside the project.
  assert.equal((await dcShell(repo, `cd ${repo.root} && git status --short`)).code, 0);
  assert.equal((await dcShell(repo, "cd / && vercel deploy --prod")).code, 0, "outside a DevGuard project: not DevGuard's to judge");
  const local = await run("/bin/zsh", ["-l", "-c", deploy], { cwd: repo.home, env: env(repo) });
  assert.equal(local.code, 0, "no DC_REMOTE_DEVICE: the guard does nothing");
  // A dev-guard command itself is not double-evaluated.
  const status = await dcShell(repo, `cd ${repo.root} && dev-guard agent status --json --no-desktop-commander`, { PATH: `${repo.bin}:${process.env.PATH}` });
  assert.notEqual(status.code, 3);
});

test("shell guard (observe): nothing is stopped; with a remote task open, activity and a check's real exit code are recorded on it", { skip: !HAS_ZSH && "zsh not installed", timeout: 120_000 }, async () => {
  const repo = await fixture();
  assert.equal((await cli(repo, ["install-hooks", "--agent", "desktop-commander"])).code, 0);

  // No DevGuard task yet: the command runs; no task activity is invented.
  const before = (await readProjectEvents(repo.root)).length;
  const plain = await dcShell(repo, `cd ${repo.root} && vercel deploy --prod`);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stderr, /policy observe/);
  const afterPlain = await readProjectEvents(repo.root);
  assert.deepEqual(afterPlain.slice(before).map((event) => event.type), ["POLICY_DECISION", "RESOURCE_LEASE", "RESOURCE_LEASE"], "observe records the risky command and its target's lease, nothing else");
  assert.deepEqual(afterPlain.slice(before).filter((event) => event.type === "RESOURCE_LEASE").map((event) => `${event.payload.op}:${event.payload.resource}:${event.payload.reason ?? ""}`), ["ACQUIRED:deploy:vercel:", "RELEASED:deploy:vercel:RUN_ENDED"], "the shell's EXIT trap gives the deploy lease back");

  // A deploy it does not wait for: the shell's end does not end the change.
  await dcShell(repo, `cd ${repo.root} && vercel deploy --prod --no-wait`);
  assert.deepEqual((await listLeases(repo.root)).map((lease) => [lease.resource, lease.status, lease.runs[0].requests.length]), [["deploy:vercel", "PENDING", 1]]);
  assert.equal((await cli(repo, ["lease", "release", "deploy:vercel", "--effect", "succeeded"])).code, 0);
  assert.deepEqual(await listLeases(repo.root), []);

  // ChatGPT starts a task through Desktop Commander (as the managed instructions say).
  const started = lastJson((await dcShell(repo, `cd ${repo.root} && ${process.execPath} ${CLI} agent start --task "fix the unit tests" --agent-provider openai`)).stdout);
  assert.ok(started?.adapter?.taskId, "agent start through the DC shell");
  const taskId = started.adapter.taskId;

  // Then it simply runs the tests — no dev-guard wrapper — and the result is recorded anyway.
  const nodeTest = (files) => `cd ${repo.root}\n${process.execPath} --test ${files}`;
  const pass = await dcShell(repo, nodeTest("test/ok.test.js"));
  assert.equal(pass.code, 0, pass.stderr);
  await writeFile(join(repo.root, "test", "bad.test.js"), "import { test } from 'node:test';\ntest('bad', () => { throw new Error('x'); });\n");
  const fail = await dcShell(repo, nodeTest("test/ok.test.js test/bad.test.js"));
  assert.notEqual(fail.code, 0, "the check's own exit status reaches Desktop Commander unchanged");

  const folded = await readFolded(repo.root);
  const checks = folded.validations.filter((entry) => entry.taskId === taskId);
  assert.ok(checks.length >= 1, JSON.stringify(folded.validations));
  const latest = checks.filter((entry) => !entry.supersededBy).at(-1);
  assert.equal(latest.status, "FAIL");
  assert.equal(latest.provenance, "OBSERVED");
  const activity = folded.agents.activity.find((entry) => entry.taskId === taskId);
  assert.equal(activity.transport, "cli-desktop-commander-remote");

  // Another agent's open task is never borrowed: a Codex-started task gets no DC activity.
  const codex = lastJson((await cli(repo, ["agent", "start", "--task", "codex work", "--takeover"], { CODEX_THREAD_ID: "t-codex" })).stdout);
  const eventsBefore = (await readProjectEvents(repo.root)).length;
  assert.equal((await dcShell(repo, nodeTest("test/ok.test.js"))).code, 0);
  const added = (await readProjectEvents(repo.root)).slice(eventsBefore);
  assert.equal(added.filter((event) => event.taskId === codex.adapter.taskId).length, 0);
});

test("shell guard fast path: remote task from the ledger tail, full-fold fallback past 512 KB, heartbeats rate-limited", { skip: !HAS_ZSH && "zsh not installed", timeout: 120_000 }, async () => {
  const repo = await fixture();
  assert.equal((await cli(repo, ["install-hooks", "--agent", "desktop-commander"])).code, 0);
  const started = lastJson((await dcShell(repo, `cd ${repo.root} && ${process.execPath} ${CLI} agent start --task "tidy the readme" --agent-provider openai`)).stdout);
  const taskId = started?.adapter?.taskId;
  assert.ok(taskId);
  assert.equal((await remoteTaskOf(repo.root))?.taskId, taskId, "found in the tail");

  // Two plain commands in a row: at most one heartbeat, the second is rate-limited.
  const heartbeats = async () => (await readProjectEvents(repo.root)).filter((event) => event.type === "AGENT_ACTIVITY" && event.taskId === taskId && event.payload?.kind === "heartbeat").length;
  const h0 = await heartbeats();
  assert.equal((await dcShell(repo, `cd ${repo.root} && true`)).code, 0);
  const h1 = await heartbeats();
  assert.ok(h1 - h0 <= 1);
  assert.equal((await dcShell(repo, `cd ${repo.root} && true`)).code, 0);
  assert.equal(await heartbeats(), h1, "second command within a minute: no new heartbeat");

  // Push the task's start out of the last 512 KB: the full projection still finds it.
  const filler = Array.from({ length: 1800 }, (_, index) => ({ type: "EXTERNAL_ACTIVITY", provenance: "OBSERVED", payload: { service: "filler", action: "pad", evidence: "OBSERVED", status: "UNKNOWN", observedAt: new Date().toISOString(), adapter: "test", detail: `padding ${index} ${"x".repeat(240)}` } }));
  await appendProjectEvents(repo.root, filler);
  const ledger = await readFile(join(repo.root, devguardPaths.projectEvents));
  const startAt = ledger.indexOf(Buffer.from(`"type":"TASK_STARTED"`));
  assert.ok(startAt >= 0 && ledger.length - startAt > 512 * 1024, `start ${ledger.length - startAt} bytes from the end`);
  assert.equal((await remoteTaskOf(repo.root))?.taskId, taskId, "found by the fallback");

  // A closed task is never picked up again.
  assert.equal((await cli(repo, ["agent", "finish", "--task-id", taskId, "--status", "PASS", "--reason", "done"], { DC_REMOTE_DEVICE: "true" })).code, 0);
  assert.equal(await remoteTaskOf(repo.root), undefined);
});

test("Desktop Commander history → work sessions, linked to remote tasks; MANAGED / PARTIAL / UNMANAGED", async () => {
  const repo = await fixture();
  const history = join(repo.parent, "tool-history.jsonl");
  const at = (minutes) => new Date(Date.parse("2026-12-10T10:00:00.000Z") + minutes * 60_000).toISOString();
  const lines = [
    { timestamp: at(0), toolName: "start_process", arguments: { command: `cd ${repo.root}\ngit status` } },
    { timestamp: at(2), toolName: "write_file", arguments: { path: `${repo.root}/src/a.ts`, content: "x" } },
    { timestamp: at(3), toolName: "start_process", arguments: { command: `cd ${repo.root} && pnpm test` } },
    { timestamp: at(4), toolName: "read_file", arguments: { path: "/elsewhere/file" } },
    // 2 h later: a new session, all through DevGuard.
    { timestamp: at(120), toolName: "start_process", arguments: { command: `cd ${repo.root} && dev-guard agent start --task "x"` } }
  ];
  await writeFile(history, `${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot json\n`);
  const activity = await readDesktopCommanderActivity([repo.root], { env: { DEV_GUARD_DC_HISTORY: history } });
  assert.equal(activity.projectCalls, 4);
  assert.equal(activity.sessions.length, 2);
  const [recent, older] = activity.sessions;
  assert.deepEqual({ calls: older.calls, writes: older.writes, checks: older.checks, commands: older.commands, files: older.files }, { calls: 3, writes: 1, checks: 1, commands: 2, files: ["src/a.ts"] });
  assert.equal(recent.viaDevGuard, 1);
  assert.doesNotMatch(JSON.stringify(activity), /git status|content/, "no command text or file content leaves the reader");

  const folded = { tasks: [], validations: [], agents: { activity: [], approvals: [], policy: [], external: [] } };
  const linked = linkDesktopCommanderSessions(activity, folded, false);
  assert.equal(linked.sessions[1].managed, "UNMANAGED");
  assert.equal(linked.sessions[0].managed, "MANAGED");
  assert.match(linked.note, /not installed/);
  const withTask = linkDesktopCommanderSessions(activity, { ...folded, tasks: [{ taskId: "sess_dc", startedAt: at(-1), closedAt: at(10), agent: { transport: "cli-desktop-commander-remote" } }] }, true);
  assert.deepEqual(withTask.sessions[1].linkedTaskIds, ["sess_dc"]);
  assert.equal(withTask.sessions[1].managed, "PARTIAL");
});

test("agent flags: an unknown option or stray word is refused before anything is recorded; near-duplicate requests are flagged", { timeout: 60_000 }, async () => {
  const repo = await fixture();
  const before = (await readProjectEvents(repo.root)).length;
  for (const args of [["start", "--taks", "x"], ["start", "fix", "the", "bug"], ["finish", "--status", "PASS", "now"], ["status", "--jsn"], ["run", "--knd", "TEST", "--", "true"]]) {
    const result = await cli(repo, ["agent", ...args]);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stdout}`);
    assert.match(lastJson(result.stdout).error, /Unknown option|Unexpected argument/);
  }
  assert.equal((await readProjectEvents(repo.root)).length, before, "nothing recorded");

  const first = lastJson((await cli(repo, ["agent", "start", "--task", "add the monthly fee settlement export to the admin page"])).stdout);
  // Every documented finish flag is accepted (--resolves / --supersedes included).
  const finish = lastJson((await cli(repo, ["agent", "finish", "--task-id", first.adapter.taskId, "--status", "PASS", "--resolves", "blk_none", "--supersedes", "TEST::none"])).stdout);
  assert.doesNotMatch(String(finish?.error ?? ""), /Unknown option/);
  const second = lastJson((await cli(repo, ["agent", "start", "--task", "add monthly fee settlement export to the admin page"])).stdout);
  assert.equal(second.duplicateWarning?.taskId, first.adapter.taskId);
});

test("remote stdio (relay / Secure MCP Tunnel): remote tool set over stdio, tasks attributed mcp-tunnel, finish only by the same relay label", { timeout: 60_000 }, async () => {
  const repo = await fixture();
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "remote", "stdio", "--project", repo.root, "--label", "openai-tunnel"], cwd: repo.home, env: env(repo), stderr: "pipe" });
  // Started from elsewhere (as tunnel-client starts it), --project names the project.
  const client = new Client({ name: "openai-mcp", version: "1.0.0" });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.ok(tools.includes("prepare_task_context") && tools.includes("session_status") && tools.includes("finish_task"), tools.join(","));
    assert.ok(!tools.some((name) => /exec|shell|run_command/.test(name)), "no command-execution tool");
    const prepared = JSON.parse((await client.callTool({ name: "prepare_task_context", arguments: { task: "review the release notes" } })).content[0].text);
    assert.ok(prepared.task);
    const folded = await readFolded(repo.root);
    const task = folded.tasks.at(-1);
    assert.equal(task.agent.transport, "mcp-tunnel");
    assert.equal(task.agent.credential, "openai-tunnel");
    assert.equal(task.agent.provider, "openai");
    assert.equal(task.agent.providerSource, "AGENT_REPORTED");
    const finished = JSON.parse((await client.callTool({ name: "finish_task", arguments: { taskId: task.taskId, status: "PASS", reason: "reviewed" } })).content[0].text);
    assert.equal(finished.ok, true, JSON.stringify(finished));
  } finally {
    await client.close();
  }
  const interactive = await cli(repo, ["remote", "stdio", "--scope", "admin"]);
  assert.notEqual(interactive.code, 0);
});
