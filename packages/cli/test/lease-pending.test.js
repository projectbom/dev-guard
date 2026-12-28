// 0.17.1 — a lease protects a target until its CHANGE is known to have ended.
// Before, it went when the command ended: `gcloud builds submit --async`
// returned, the lease was gone, and another task could change the same target
// while the first change was still running. Every service CLI here is a fake.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ensureDevguardWorkspace } from "../dist/runtime-state.js";
import { readProjectEvents } from "../dist/project-state.js";
import { devguardPaths } from "../dist/paths.js";
import { acquireLeases, endLeaseRun, leaseStatus, listLeases, readLease, settleLeaseRequest } from "../dist/resource-leases.js";
import { outcomeOfRun } from "../dist/external-state.js";
import { fixtureEnv } from "./support/fixture-env.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CLEAN = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", DC_REMOTE_DEVICE: "", CODEX_SANDBOX: "", CODEX_SANDBOX_NETWORK_DISABLED: "", DEV_GUARD_AGENT: "", DEV_GUARD_AGENT_PROVIDER: "", DEV_GUARD_AGENT_CLIENT: "" };
const A = { CODEX_THREAD_ID: "thread-a" };
const B = { CLAUDE_CODE_SESSION_ID: "session-b" };
const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }))));

async function fixture() {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "dg-pending-")));
  cleanup.push(parent);
  const [root, bin, home] = ["project", "bin", "home"].map((name) => join(parent, name));
  await Promise.all([root, bin, home].map((dir) => mkdir(dir)));
  await run("git", ["init", "-q", "-b", "feature"], { cwd: root, env: fixtureEnv() });
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await ensureDevguardWorkspace(root);
  await writeFile(join(root, devguardPaths.config), JSON.stringify({ policy: { mode: "guard", requireApproval: [] } }));
  await writeFile(join(bin, "gcloud"), "#!/bin/sh\n[ -n \"$FAKE_SIGNAL\" ] && kill -$FAKE_SIGNAL $$\nexit ${FAKE_EXIT:-0}\n");
  await chmod(join(bin, "gcloud"), 0o755);
  const cli = async (args, env = {}) => {
    const out = await run(process.execPath, [CLI, ...args], { cwd: root, env: fixtureEnv({ ...CLEAN, HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env }) }).then((value) => ({ code: 0, ...value }), (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
    const last = out.stdout.trim().split("\n").at(-1) ?? "";
    return { ...out, json: last.startsWith("{") ? JSON.parse(last) : undefined };
  };
  const start = async (env, ...extra) => (await cli(["agent", "start", "--task", `work of ${JSON.stringify(env)}`, ...extra], env)).json.adapter.taskId;
  const submit = (task, env, extra = {}, flags = ["--async"]) => cli(["agent", "exec", "--task-id", task, "--", "gcloud", "builds", "submit", "--project=p", ...flags], { ...env, ...extra });
  const leaseOps = async () => (await readProjectEvents(root)).filter((event) => event.type === "RESOURCE_LEASE").map((event) => `${event.payload.op}:${event.payload.reason ?? ""}:${event.payload.effect ?? ""}`);
  return { root, cli, start, submit, leaseOps };
}
const settle = (cli, request, status, env) => cli(["external", "record", "--settles", request, "--service", "p", "--action", "PRODUCTION_DEPLOY", "--status", status], env);

test("an accepted --async request keeps its target protected until it is settled by its own task", { timeout: 120_000 }, async () => {
  const { root, cli, start, submit, leaseOps } = await fixture();
  const a = await start(A);
  const b = await start(B, "--read-only");
  const sent = await submit(a, A);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stderr, /deploy:p stays protected/);
  const [lease] = await listLeases(root);
  assert.deepEqual([lease.resource, lease.status, lease.taskId], ["deploy:p", "PENDING", a]);
  const request = lease.runs[0].requests[0];

  const busy = await submit(b, B);
  assert.deepEqual([busy.code, busy.json.refused, busy.json.holders[0].status], [3, "resource_busy", "PENDING"], "the command was not run");
  assert.match(busy.json.next, /checked on the service/);

  // Not an end: another agent's word, or "still not known".
  const foreign = await settle(cli, request, "SUCCEEDED", B);
  assert.deepEqual([foreign.json.released, foreign.json.stillProtected], [undefined, ["deploy:p"]]);
  const unknown = await settle(cli, request, "UNKNOWN", A);
  assert.deepEqual(unknown.json.stillProtected, ["deploy:p"]);
  assert.equal((await cli(["lease", "release", "deploy:p", "--effect", "unknown"], A)).json.refused, "effect_unknown");
  assert.equal((await submit(b, B)).json.refused, "resource_busy");

  assert.deepEqual((await settle(cli, request, "SUCCEEDED", A)).json.released, ["deploy:p"]);
  assert.deepEqual(await listLeases(root), []);
  assert.deepEqual(await leaseOps(), ["ACQUIRED::", "PENDING:RUN_ENDED:UNKNOWN", "RELEASED:SETTLED:SUCCEEDED"]);
  assert.equal((await submit(b, B)).code, 0, "free again");
});

test("a second run of the same task never drops an earlier unsettled one", { timeout: 120_000 }, async () => {
  const { root, start, submit, cli } = await fixture();
  const a = await start(A);
  await submit(a, A);
  await submit(a, A);
  // One that waits for its change ends itself only.
  assert.equal((await submit(a, A, {}, [])).code, 0);
  const [lease] = await listLeases(root);
  assert.deepEqual(lease.runs.map((entry) => entry.state), ["PENDING", "PENDING"]);
  const [first, second] = lease.runs.map((entry) => entry.requests[0]);
  assert.deepEqual((await settle(cli, first, "FAILED", A)).json.stillProtected, ["deploy:p"]);
  assert.deepEqual((await settle(cli, second, "SUCCEEDED", A)).json.released, ["deploy:p"]);
  assert.deepEqual(await listLeases(root), []);
});

test("which ends give the target back: waited and refused do; cut off, filtered and killed do not; a person can always recover", { timeout: 120_000 }, async () => {
  const { root, start, submit, cli } = await fixture();
  const a = await start(A);
  const left = async () => (await listLeases(root)).map((lease) => lease.status).join();
  await submit(a, A, {}, []);
  assert.equal(await left(), "", "waited, exit 0");
  await submit(a, A, { FAKE_EXIT: "1" });
  assert.equal(await left(), "", "the request was refused");
  await cli(["agent", "exec", "--task-id", a, "--", "./missing/gcloud", "builds", "submit", "--async", "--project=p"], A);
  assert.equal(await left(), "", "never started");
  const recover = async (why) => {
    assert.equal(await left(), "PENDING", why);
    assert.equal((await cli(["lease", "release", "deploy:p", "--effect", "unknown"])).json.released, true, "a person, in their own terminal");
  };
  await submit(a, A, { FAKE_SIGNAL: "TERM" }, []);
  await recover("killed while waiting");
  await submit(a, A, { FAKE_EXIT: "124" }, []);
  await recover("timed out");
  await cli(["agent", "exec", "--task-id", a, "--", "sh", "-c", "gcloud builds submit --project=p | tail -1"], A);
  await recover("exit 0 of a filter");
  await cli(["agent", "run", "--task-id", a, "--kind", "BUILD", "--", "gcloud", "builds", "submit", "--async", "--project=p"], A);
  await recover("submitted as a check");
  assert.equal(outcomeOfRun(130, {}).status, "UNKNOWN");
});

test("finishing the task does not release it, and says so", { timeout: 120_000 }, async () => {
  const { root, start, submit, cli } = await fixture();
  const a = await start(A);
  await submit(a, A);
  const finished = await cli(["agent", "finish", "--task-id", a, "--status", "PASS"], A);
  assert.deepEqual(finished.json.unsettledChanges.resources, ["deploy:p (PENDING)"]);
  assert.equal((await listLeases(root)).length, 1);
  assert.equal((await submit(await start(B), B)).json.refused, "resource_busy");
});

test("store: parallel ends lose nothing, a recycled pid ends nobody's run, a damaged file and a 0.17.0 file still protect", { timeout: 60_000 }, async () => {
  const { root } = await fixture();
  const input = { taskId: "t1", actions: [{ action: "PRODUCTION_DEPLOY", target: "p" }], command: "deploy", path: "agent-exec", holderPid: process.pid };
  const runs = [];
  for (let index = 0; index < 6; index += 1) runs.push((await acquireLeases(root, input)).runId);
  await Promise.all(runs.map((id, index) => endLeaseRun(root, id, [{ resource: "deploy:p", effect: index % 2 ? "SUCCEEDED" : "UNKNOWN", requests: [`ev_${index}`] }], 0)));
  let lease = await readLease(root, "deploy:p");
  assert.deepEqual([leaseStatus(lease), lease.runs.map((entry) => entry.requests[0]).sort()], ["PENDING", ["ev_0", "ev_2", "ev_4"]]);
  assert.equal((await acquireLeases(root, { ...input, taskId: "t2" })).ok, false, "the same process id, another task");
  await Promise.all(["ev_0", "ev_2", "ev_4"].map((id) => settleLeaseRequest(root, id, "SUCCEEDED")));
  assert.equal(await readLease(root, "deploy:p"), undefined);

  // A holder that vanished mid-run beside a pending run: ORPHANED, and settling the other does not free it.
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => gone.on("exit", resolve));
  await acquireLeases(root, { ...input, holderPid: gone.pid });
  const { runId } = await acquireLeases(root, input);
  await endLeaseRun(root, runId, [{ resource: "deploy:p", effect: "SUCCEEDED" }], 0);
  lease = await readLease(root, "deploy:p");
  assert.equal(leaseStatus(lease), "ORPHANED");

  const dir = join(root, ".devguard/state/leases");
  const [name] = (await readdir(dir)).filter((entry) => entry.endsWith(".json"));
  await writeFile(join(dir, name), "{ torn");
  const blocked = await acquireLeases(root, { ...input, taskId: "t2" });
  assert.deepEqual([blocked.ok, blocked.conflicts[0].status], [false, "ORPHANED"], "what it held is unknown: not free");
  const { runs: _runs, ...old } = lease;
  await writeFile(join(dir, name), JSON.stringify(old));
  assert.deepEqual([(await acquireLeases(root, { ...input, taskId: "t2" })).ok, (await listLeases(root)).length], [false, 1]);
});
