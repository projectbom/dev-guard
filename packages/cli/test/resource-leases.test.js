// Resource leases (0.16): one task at a time changes a deployment/database
// target. A managed run takes the lease and gives it back when its end is
// seen; another task's run on the same target is refused under guard and
// reported under observe; a holder that vanished leaves an ORPHANED lease
// that time alone never releases — a person does, and it is audited.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ensureDevguardWorkspace } from "../dist/runtime-state.js";
import { readProjectEvents } from "../dist/project-state.js";
import { devguardPaths } from "../dist/paths.js";
import { acquireLeases, leaseResourcesOf, listLeases, readLease } from "../dist/resource-leases.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", DC_REMOTE_DEVICE: "", DEV_GUARD_AGENT_PROVIDER: "", DEV_GUARD_AGENT_CLIENT: "", CLAUDECODE: "", CODEX_SANDBOX: "", CODEX_SANDBOX_NETWORK_DISABLED: "", CLAUDE_CODE_ENTRYPOINT: "", DEV_GUARD_AGENT: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(policy) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "devguard-lease-")));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  const bin = join(parent, "bin");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(home);
  await mkdir(bin);
  const git = (...args) => execFileAsync("git", args, { cwd: root, env: fixtureEnv(gitIdentity) });
  await git("init", "-q", "-b", "feature");
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  await writeFile(join(root, devguardPaths.config), `${JSON.stringify({ policy }, null, 2)}\n`);
  // A fake deployment CLI: never reaches a service.
  await writeFile(join(bin, "vercel"), "#!/bin/sh\nexit ${VERCEL_EXIT:-0}\n");
  await chmod(join(bin, "vercel"), 0o755);
  return { root, home, bin };
}

async function cli(repo, args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: repo.root, env: fixtureEnv({ HOME: repo.home, ...NO_THREAD, PATH: `${repo.bin}:${process.env.PATH}`, ...env }) });
    return { code: 0, stdout, stderr, json: lastJson(stdout) };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "", json: lastJson(error.stdout ?? "") };
  }
}

function lastJson(text) {
  const last = text.trim().split("\n").at(-1) ?? "";
  return last.startsWith("{") ? JSON.parse(last) : undefined;
}

const leaseEvents = async (repo) => (await readProjectEvents(repo.root)).filter((event) => event.type === "RESOURCE_LEASE");

test("leases: one resource per target and class; tests and builds take none", () => {
  assert.deepEqual(leaseResourcesOf([{ action: "PRODUCTION_DEPLOY", target: "Vercel" }, { action: "TRAFFIC_CHANGE", target: "vercel" }]).map((entry) => entry.resource), ["deploy:vercel"]);
  assert.deepEqual(leaseResourcesOf([{ action: "DB_MIGRATION", target: "prisma" }, { action: "PRODUCTION_DEPLOY", target: "prisma" }]).map((entry) => entry.resource), ["database:prisma", "deploy:prisma"]);
  assert.deepEqual(leaseResourcesOf([{ action: "GIT_FORCE_PUSH", target: "main" }, { action: "OUTSIDE_PROJECT_WRITE", target: "/x" }]), []);
});

test("leases: a managed deploy takes the lease and gives it back at its end; the same task may run it again", { timeout: 120_000 }, async () => {
  const repo = await fixture({ mode: "guard", requireApproval: [] });
  const start = await cli(repo, ["agent", "start", "--task", "Ship the banner fix."]);
  assert.equal(start.code, 0, start.stderr);
  const run = await cli(repo, ["agent", "exec", "--", "vercel", "--prod"]);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.deepEqual(await listLeases(repo.root), [], "given back when the run ended");
  const events = await leaseEvents(repo);
  assert.deepEqual(events.map((event) => event.payload.op), ["ACQUIRED", "RELEASED"]);
  assert.equal(events[1].payload.reason, "RUN_ENDED");
  assert.equal(events[1].payload.exitCode, 0);
  const again = await cli(repo, ["agent", "exec", "--", "vercel", "--prod"], { VERCEL_EXIT: "1" });
  assert.equal(again.code, 1, "the deploy's own exit code");
  assert.equal((await leaseEvents(repo)).at(-1).payload.exitCode, 1);
  assert.deepEqual(await listLeases(repo.root), []);
});

test("leases: another task's live run on the target is refused under guard, reported under observe", { timeout: 120_000 }, async () => {
  const repo = await fixture({ mode: "guard", requireApproval: [] });
  // Another task is deploying right now (a live holder process).
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const taken = await acquireLeases(repo.root, { taskId: "sess_other-task-0001", actions: [{ action: "PRODUCTION_DEPLOY", target: "vercel" }], command: "vercel --prod", path: "agent-exec", holderPid: holder.pid });
    assert.equal(taken.ok, true);
    await cli(repo, ["agent", "start", "--task", "Ship the pricing page."]);
    const busy = await cli(repo, ["agent", "exec", "--", "vercel", "--prod"]);
    assert.equal(busy.code, 3, busy.stdout + busy.stderr);
    assert.equal(busy.json.refused, "resource_busy");
    assert.equal(busy.json.holders[0].status, "HELD");
    assert.equal(busy.json.holders[0].taskId, "sess_other-task-0001");
    // A test or build is never held up by a deploy lease.
    const check = await cli(repo, ["agent", "run", "--kind", "TEST", "--name", "unit", "--", process.execPath, "-e", "process.exit(0)"]);
    assert.equal(check.code, 0, check.stderr);
    // Observe never stops a command: it says the target is held.
    await writeFile(join(repo.root, devguardPaths.config), `${JSON.stringify({ policy: { mode: "observe" } }, null, 2)}\n`);
    const observed = await cli(repo, ["agent", "exec", "--", "vercel", "--prod"]);
    assert.equal(observed.code, 0, observed.stdout + observed.stderr);
    assert.match(observed.stderr, /deploy:vercel \(HELD, task sess_other-task-0001\) is held by another task/);
    assert.equal((await readLease(repo.root, "deploy:vercel")).taskId, "sess_other-task-0001", "the holder's lease is untouched");
  } finally {
    holder.kill();
  }
});

test("leases: a vanished holder's lease is ORPHANED, never released by time; an agent shell cannot release another task's; a person can, audited", { timeout: 120_000 }, async () => {
  const repo = await fixture({ mode: "guard", requireApproval: [] });
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => gone.on("exit", resolve));
  await acquireLeases(repo.root, { taskId: "sess_crashed-task-01", actions: [{ action: "DB_MIGRATION", target: "prisma" }], command: "prisma migrate deploy", path: "agent-exec", holderPid: gone.pid });
  const [lease] = await listLeases(repo.root);
  assert.equal(lease.status, "ORPHANED");
  await cli(repo, ["agent", "start", "--task", "Add the coupon column."]);
  const blocked = await cli(repo, ["agent", "exec", "--", "npx", "prisma", "migrate", "deploy"]);
  assert.equal(blocked.json?.refused, "resource_busy", blocked.stdout + blocked.stderr);
  assert.equal(blocked.json.holders[0].status, "ORPHANED");
  assert.match(blocked.json.next, /lease release/);
  // An agent's shell may not release another task's lease.
  const byAgent = await cli(repo, ["lease", "release", "database:prisma", "--effect", "unknown"], { CODEX_THREAD_ID: "thread-x" });
  assert.equal(byAgent.json.refused, "agent_shell");
  assert.ok(await readLease(repo.root, "database:prisma"));
  // The effect must be stated.
  const noEffect = await cli(repo, ["lease", "release", "database:prisma"]);
  assert.equal(noEffect.code, 1);
  const byPerson = await cli(repo, ["lease", "release", "database:prisma", "--effect", "failed", "--note", "migration rolled back by hand"]);
  assert.equal(byPerson.json.released, true, byPerson.stdout + byPerson.stderr);
  const released = (await leaseEvents(repo)).at(-1).payload;
  assert.equal(released.op, "RELEASED");
  assert.equal(released.reason, "MANUAL");
  assert.equal(released.effect, "FAILED");
  assert.equal(released.statusAtRelease, "ORPHANED");
  assert.deepEqual(await listLeases(repo.root), []);
});

test("main integration: a push to a protected branch reads the remote tip first and says when another change got there first", { timeout: 120_000 }, async () => {
  const repo = await fixture({ mode: "observe" });
  const git = (cwd, ...args) => execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) });
  const remote = join(repo.root, "..", "remote.git");
  await execFileAsync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  await git(repo.root, "remote", "add", "origin", remote);
  await git(repo.root, "push", "-q", "origin", "feature:main");
  await git(repo.root, "fetch", "-q", "origin");
  // Another agent integrates first, from its own clone.
  const other = join(repo.root, "..", "other");
  await execFileAsync("git", ["clone", "-q", remote, other]);
  await writeFile(join(other, "src", "app.ts"), "export const value = 3;\n");
  await git(other, "commit", "-qam", "other agent's change");
  await git(other, "push", "-q", "origin", "main");
  await cli(repo, ["agent", "start", "--task", "Integrate the banner fix."]);
  const behind = await cli(repo, ["agent", "exec", "--", "git", "push", "origin", "HEAD:main"]);
  assert.notEqual(behind.code, 0, "Git itself refuses the non-fast-forward push");
  assert.match(behind.stderr, /origin\/main is at [0-9a-f]{12} \(this tree last saw [0-9a-f]{12}\), which this tree does not contain — another change was integrated first/);
  // Up to date: nothing to say.
  await git(repo.root, "fetch", "-q", "origin");
  await git(repo.root, "rebase", "-q", "origin/main");
  const current = await cli(repo, ["agent", "exec", "--", "git", "push", "origin", "HEAD:main"]);
  assert.equal(current.code, 0, current.stderr);
  assert.doesNotMatch(current.stderr, /integrated first/);
});

test("leases: concurrent acquisition by separate processes — exactly one task wins; the same task re-acquiring is not a conflict", { timeout: 120_000 }, async () => {
  const repo = await fixture({ mode: "guard", requireApproval: [] });
  const moduleUrl = new URL("../dist/resource-leases.js", import.meta.url).href;
  const script = `const { acquireLeases } = await import(${JSON.stringify(moduleUrl)});
const r = await acquireLeases(process.argv[1], { taskId: process.argv[2], actions: [{ action: "DB_MIGRATION", target: "prisma" }], command: "prisma migrate deploy", path: "agent-exec", holderPid: process.pid });
process.stdout.write(JSON.stringify({ ok: r.ok, busy: r.busy ?? false }));`;
  const contenders = Array.from({ length: 6 }, (_, index) => execFileAsync(process.execPath, ["--input-type=module", "-e", script, repo.root, `sess_contender-${index}-task`], { env: fixtureEnv({}) }).then((result) => JSON.parse(result.stdout)));
  const results = await Promise.all(contenders);
  assert.equal(results.filter((entry) => entry.ok).length, 1, JSON.stringify(results));
  assert.ok(results.filter((entry) => !entry.ok).every((entry) => entry.busy === false), "losers saw the winner's lease, not a timeout");
  const [lease] = await listLeases(repo.root);
  assert.equal((await leaseEvents(repo)).filter((event) => event.payload.op === "ACQUIRED").length, 1, "one ACQUIRED event");
  const again = await acquireLeases(repo.root, { taskId: lease.taskId, actions: [{ action: "DB_MIGRATION", target: "prisma" }], command: "retry", path: "agent-exec", holderPid: process.pid });
  assert.equal(again.ok, true, "the holding task taking its own resource again is not a conflict");
});

test("leases: an agent shell releases only its own task's lease, proven by its working tree and its agent thread — a task id it names is never proof", { timeout: 180_000 }, async () => {
  const repo = await fixture({ mode: "guard", requireApproval: [] });
  const git = (cwd, ...args) => execFileAsync("git", args, { cwd, env: fixtureEnv(gitIdentity) });
  const a = await cli(repo, ["agent", "start", "--task", "Ship the banner fix."], { CODEX_THREAD_ID: "thread-a" });
  assert.equal(a.code, 0, a.stderr);
  const taskA = a.json.adapter.taskId;
  // Task A's deploy crashed: its lease is ORPHANED.
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => gone.on("exit", resolve));
  await acquireLeases(repo.root, { taskId: taskA, actions: [{ action: "PRODUCTION_DEPLOY", target: "vercel" }], command: "vercel --prod", path: "agent-exec", holderPid: gone.pid });
  // Task B works in parallel in a linked worktree; task C reads in A's own tree.
  const wt = join(repo.root, "..", "wt-b");
  await git(repo.root, "worktree", "add", "-q", "-b", "feat-b", wt);
  const b = await cli({ ...repo, root: wt }, ["agent", "start", "--parallel", "--task", "Ship the pricing page."], { CODEX_THREAD_ID: "thread-b" });
  assert.equal(b.code, 0, b.stdout + b.stderr);
  const c = await cli(repo, ["agent", "start", "--parallel", "--read-only", "--task", "Review the banner fix."], { CODEX_THREAD_ID: "thread-c" });
  assert.equal(c.code, 0, c.stdout + c.stderr);
  const release = (root, env, extra = [], effect = "unknown") => cli({ ...repo, root }, ["lease", "release", "deploy:vercel", "--effect", effect, ...extra], env);
  const refusals = [
    ["another worktree's agent", await release(wt, { CODEX_THREAD_ID: "thread-b" }), /not open in this working tree/],
    ["another worktree's agent naming the holder", await release(wt, { CODEX_THREAD_ID: "thread-b" }, ["--task-id", taskA]), /not open in this working tree/],
    ["a lane in the same tree", await release(repo.root, { CODEX_THREAD_ID: "thread-c" }), /another agent thread/],
    ["a lane in the same tree naming the holder", await release(repo.root, { CODEX_THREAD_ID: "thread-c" }, ["--task-id", taskA]), /another agent thread/],
    ["an unknown thread in the same tree naming the holder", await release(repo.root, { CODEX_THREAD_ID: "thread-x" }, ["--task-id", taskA]), /another agent thread/],
    ["the same provider's other session id", await release(repo.root, { CLAUDE_CODE_SESSION_ID: "thread-a" }), /another agent thread/],
    ["an agent shell with no thread id", await release(repo.root, { CLAUDECODE: "1" }, ["--task-id", taskA]), /no observable thread id/]
  ];
  for (const [who, result, why] of refusals) {
    assert.equal(result.json?.refused, "agent_shell", `${who}: ${result.stdout}${result.stderr}`);
    assert.match(result.json.error, why, who);
  }
  assert.equal((await readLease(repo.root, "deploy:vercel")).taskId, taskA, "still held after every refused attempt");
  assert.deepEqual((await leaseEvents(repo)).map((event) => event.payload.op), ["ACQUIRED"], "a refusal releases nothing");
  // Task A's own agent thread, in its own tree, may release it — audited as A's.
  // It must say how its change ended: giving the protection up without knowing is the user's call.
  assert.equal((await release(repo.root, { CODEX_THREAD_ID: "thread-a" })).json?.refused, "effect_unknown");
  const asA = await release(repo.root, { CODEX_THREAD_ID: "thread-a" }, [], "failed");
  assert.equal(asA.json?.released, true, asA.stdout + asA.stderr);
  const released = (await leaseEvents(repo)).at(-1).payload;
  assert.equal(released.op, "RELEASED");
  assert.equal(released.reason, "MANUAL");
  assert.equal(released.statusAtRelease, "ORPHANED");
  assert.deepEqual(await listLeases(repo.root), []);
});

test("leases: a holding task with no recorded agent thread proves no ownership — only a person releases its lease", { timeout: 120_000 }, async () => {
  const repo = await fixture({ mode: "guard", requireApproval: [] });
  const a = await cli(repo, ["agent", "start", "--task", "Ship the banner fix."]);
  assert.equal(a.code, 0, a.stderr);
  const taskA = a.json.adapter.taskId;
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => gone.on("exit", resolve));
  await acquireLeases(repo.root, { taskId: taskA, actions: [{ action: "DB_MIGRATION", target: "prisma" }], command: "prisma migrate deploy", path: "agent-exec", holderPid: gone.pid });
  const byAgent = await cli(repo, ["lease", "release", "database:prisma", "--effect", "unknown", "--task-id", taskA], { CODEX_THREAD_ID: "thread-any" });
  assert.equal(byAgent.json?.refused, "agent_shell", byAgent.stdout + byAgent.stderr);
  assert.match(byAgent.json.error, /no recorded agent thread/);
  const byPerson = await cli(repo, ["lease", "release", "database:prisma", "--effect", "succeeded", "--note", "checked the schema by hand"]);
  assert.equal(byPerson.json?.released, true, byPerson.stdout + byPerson.stderr);
  assert.equal((await leaseEvents(repo)).at(-1).payload.effect, "SUCCEEDED");
});
