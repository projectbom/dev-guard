// 0.17.1 — a command that ended, a request a service accepted, and a change
// that finished are three facts. 0.17.0 wrote SUCCEEDED for `gcloud builds
// submit --async` because its exit code was 0 (PartnerFlow, 2026-12-28).
// Every CLI here is a fake on PATH; no service is reached.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ensureDevguardWorkspace } from "../dist/runtime-state.js";
import { appendProjectEvents, checkpointEvent, foldEvents, planCheckpoint, readProjectEvents } from "../dist/project-state.js";
import { classifyCommand, resolvePolicy } from "../dist/policy.js";
import { serviceActionsOf } from "../dist/agent-gateway.js";
import { externalStateOf, outcomeOfRun } from "../dist/external-state.js";
import { reconcileExternal } from "../dist/external-adapters.js";
import { commandKey, matchReportedValidation, normalizeCommand } from "../dist/observed-commands.js";
import { fixtureEnv } from "./support/fixture-env.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CLEAN = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", DC_REMOTE_DEVICE: "", CODEX_SANDBOX: "", DEV_GUARD_AGENT: "", DEV_GUARD_AGENT_PROVIDER: "", DEV_GUARD_AGENT_CLIENT: "" };
const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }))));

async function fixture() {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "dg-external-")));
  cleanup.push(parent);
  const [root, bin, home] = ["project", "bin", "home"].map((name) => join(parent, name));
  await Promise.all([root, bin, home].map((dir) => mkdir(dir)));
  await run("git", ["init", "-q", "-b", "feature"], { cwd: root, env: fixtureEnv() });
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await ensureDevguardWorkspace(root);
  for (const name of ["gcloud", "vercel"]) {
    await writeFile(join(bin, name), "#!/bin/sh\nexit ${FAKE_EXIT:-0}\n");
    await chmod(join(bin, name), 0o755);
  }
  const cli = (args, env = {}) => run(process.execPath, [CLI, ...args], { cwd: root, env: fixtureEnv({ ...CLEAN, HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env }) }).then((out) => ({ code: 0, ...out }), (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  const records = async () => (await readProjectEvents(root)).filter((event) => event.type === "EXTERNAL_ACTIVITY");
  return { root, cli, records };
}

test("managed run: an accepted --async request is REQUESTED, a waited one SUCCEEDED, a failed one FAILED; its end is recorded apart", async () => {
  const { root, cli, records } = await fixture();
  const submitted = await cli(["agent", "exec", "--", "gcloud", "builds", "submit", "--async", "--project=p"]);
  assert.equal(submitted.code, 0, submitted.stderr);
  assert.match(submitted.stderr, /REQUESTED/);
  await cli(["agent", "exec", "--", "vercel", "deploy", "--prod", "--no-wait"]);
  await cli(["agent", "exec", "--", "gcloud", "run", "deploy", "api", "--project=p"]);
  await cli(["agent", "exec", "--", "gcloud", "run", "deploy", "api", "--project=p", "--async"], { FAKE_EXIT: "1" });
  await cli(["agent", "exec", "--", "sh", "-c", "gcloud run deploy api --project=p | tail -5"]);
  const written = await records();
  assert.deepEqual(written.map(({ payload }) => [payload.status, payload.exitCode, payload.completion]), [
    ["REQUESTED", 0, "NOT_OBSERVED"],
    ["REQUESTED", 0, "NOT_OBSERVED"],
    ["SUCCEEDED", 0, "REPORTED_BY_COMMAND"],
    ["FAILED", 1, "NOT_OBSERVED"],
    ["UNKNOWN", 0, "NOT_OBSERVED"]
  ]);

  const request = written[0].eventId;
  assert.equal((await cli(["external", "record", "--service", "p", "--action", "PRODUCTION_DEPLOY", "--status", "SUCCEEDED", "--settles", "ev_none"])).code, 2);
  await cli(["external", "record", "--service", "p", "--action", "PRODUCTION_DEPLOY", "--status", "FAILED", "--settles", request]);
  const status = JSON.parse((await cli(["agent", "status", "--json", "--no-desktop-commander"])).stdout);
  const shown = status.external.find((entry) => entry.eventId === request);
  assert.deepEqual([shown.status, shown.recordedStatus], ["FAILED", "REQUESTED"]);
  assert.equal((await records())[0].payload.status, "REQUESTED", "the request's own record is unchanged");
  assert.ok(root);
});

test("a check that only submits a job has no result: UNKNOWN, never PASS; a reported PASS of it is not confirmed by exit 0", async () => {
  const { root, cli } = await fixture();
  await cli(["agent", "run", "--kind", "BUILD", "--name", "cloud", "--", "gcloud", "builds", "submit", "--async"]);
  const [check] = (await readProjectEvents(root)).filter((event) => event.type === "VALIDATION_RECORDED");
  assert.equal(check.payload.status, "UNKNOWN");
  const command = "gcloud builds submit --async --project p";
  const ran = (text) => [{ command: normalizeCommand(text), key: commandKey(text), exitCode: 0, at: new Date().toISOString(), provider: "codex", thread: "t" }];
  assert.deepEqual([matchReportedValidation({ command, status: "PASS" }, ran(command)).provenance, matchReportedValidation({ command, status: "PASS" }, ran(command)).note], ["AGENT_REPORTED", "request-only"]);
  assert.equal(matchReportedValidation({ command: "pnpm test", status: "PASS" }, ran("pnpm test")).verification, "MATCHED");
});

test("what an exit code proves about one step of a script", async () => {
  const { root } = await fixture();
  const status = async (script, exitCode = 0, shell = ["bash", "-c"]) => {
    const evaluation = await classifyCommand([...shell, script], { treeRoot: root, cwd: root, policy: resolvePolicy({ mode: "guard" }) });
    return serviceActionsOf(evaluation).map((entry) => outcomeOfRun(exitCode, entry.run ?? {}).status).join();
  };
  const deploy = "gcloud run deploy api --project p";
  for (const [script, expected] of [
    [deploy, "SUCCEEDED"], [`cd . && ${deploy}`, "SUCCEEDED"], [`${deploy} && echo ok`, "SUCCEEDED"], [`set -e\n${deploy}\necho ok\n`, "SUCCEEDED"], [`set -o pipefail; ${deploy} | tail -3`, "SUCCEEDED"], [`ID=$(${deploy})`, "SUCCEEDED"], [`${deploy};`, "SUCCEEDED"],
    [`${deploy}; echo ok`, "UNKNOWN"], [`${deploy} | tail -3`, "UNKNOWN"], [`${deploy} || true`, "UNKNOWN"], [`true || ${deploy}`, "UNKNOWN"], [`if true; then ${deploy}; fi`, "UNKNOWN"], [`echo $(${deploy})`, "UNKNOWN"], [`(${deploy}) | tail`, "UNKNOWN"],
    [`${deploy} &`, "REQUESTED"], [`${deploy} --async && echo ok`, "REQUESTED"], [`ID=$(${deploy} --async)`, "REQUESTED"]
  ]) assert.equal(await status(script), expected, script);
  assert.equal(await status(`${deploy}; echo ok`, 0, ["bash", "-e", "-c"]), "SUCCEEDED");
  assert.equal(await status(deploy, 1), "FAILED");
  assert.equal(await status(`${deploy} && curl -f x`, 1), "UNKNOWN", "the later step may be what failed");
  assert.equal(await status("kubectl apply -f x.yaml"), "REQUESTED");
  assert.equal(await status("helm upgrade a b --wait"), "SUCCEEDED");
});

test("old exit-code-only records: shown for what they support, corrected by appended evidence, never rewritten; survives a checkpoint", async () => {
  const { root, cli } = await fixture();
  const suffix = " — the command's exit code, not the service's state";
  const old = (detail, status = "SUCCEEDED") => ({ type: "EXTERNAL_ACTIVITY", provenance: "OBSERVED", taskId: "t", payload: { service: "p", action: "PRODUCTION_DEPLOY", evidence: "CONTROLLED", status, observedAt: "2026-12-23T00:00:00.000Z", adapter: "managed-command", exitCode: status === "FAILED" ? 1 : 0, detail } });
  await appendProjectEvents(root, [
    old(`gcloud builds submit . --async --project=p${suffix}`),
    old(`/x/bin/vercel deploy --no-wait --prod ${"a".repeat(200)}…`),
    old(`gcloud run deploy api ${"b".repeat(250)}…`),
    old(`gcloud run deploy api --project=p${suffix}`),
    old(`gcloud builds submit . --async${suffix}`, "FAILED")
  ]);
  const ledger = join(root, ".devguard/events/task-events.jsonl");
  const before = await readFile(ledger, "utf8");
  const states = async () => foldEvents(await readProjectEvents(root)).agents.external.map((entry) => externalStateOf(entry).status);
  const expected = ["REQUESTED", "REQUESTED", "UNKNOWN", "SUCCEEDED", "FAILED"];
  assert.deepEqual(await states(), expected, "read correctly even before any correction");

  assert.equal((await reconcileExternal(root, { apply: false })).corrections.length, 3);
  assert.equal(await readFile(ledger, "utf8"), before, "a dry run writes nothing");
  const applied = JSON.parse((await cli(["external", "reconcile", "--apply"])).stdout);
  assert.deepEqual([applied.applied, applied.corrections.length], [true, 3]);
  assert.ok((await readFile(ledger, "utf8")).startsWith(before), "the old records are byte for byte what they were");
  assert.deepEqual((await reconcileExternal(root, { apply: true })).corrections, [], "a second run has nothing to correct");

  const folded = foldEvents(await readProjectEvents(root));
  assert.equal(folded.agents.external.length, 5);
  assert.deepEqual([folded.agents.external[0].status, externalStateOf(folded.agents.external[0]).source], ["SUCCEEDED", "CORRECTION"]);
  const reread = foldEvents([checkpointEvent(planCheckpoint(folded), { events: 1 })]);
  assert.deepEqual(reread.agents.external.map((entry) => externalStateOf(entry).status), expected);
});
