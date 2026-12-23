#!/usr/bin/env node
// DevGuard cross-agent demo — a throwaway Git repository, real DevGuard commands.
//
//   node demo/cross-agent/run-demo.mjs [--keep]
//
// What runs for real: the dev-guard CLI (setup, agent start/run/exec, lease
// list, config set) and the DevGuard plugin launcher's Stop hook
// (plugins/claude-code/scripts/dev-guard-plugin.mjs), exactly as Claude Code
// and Codex call it. What is simulated: the agents themselves. Each "agent" is
// its thread id in the environment (CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID)
// and its Stop-hook payload; no model is called and nothing leaves the machine.
// `vercel` is a local fake script on PATH; no deploy happens.
//
// CLI: $DEV_GUARD_CLI (path to dist/index.js) if set, else `dev-guard` on PATH
// (0.17.0-rc.0 or newer). Needs Node.js 22+ and Git. Verified on macOS; the fake
// `vercel` is a POSIX shell script.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "../../plugins/claude-code/scripts/dev-guard-plugin.mjs");
const keep = process.argv.includes("--keep");
const base = realpathSync(mkdtempSync(join(tmpdir(), "devguard-demo-")));
const app = join(base, "app");
const bin = join(base, "bin");

// The demo plays several agents in one shell: start from an environment with no
// agent identity of its own, so each step's identity is exactly the one it sets.
const env = { ...process.env, DEV_GUARD_NO_BROWSER: "1", GIT_AUTHOR_NAME: "demo", GIT_AUTHOR_EMAIL: "demo@example.com", GIT_COMMITTER_NAME: "demo", GIT_COMMITTER_EMAIL: "demo@example.com", PATH: `${bin}${delimiter}${process.env.PATH}` };
for (const key of ["INIT_CWD", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_PROJECT_DIR", "CODEX_THREAD_ID", "CODEX_SANDBOX"]) delete env[key];
const cliCommand = process.env.DEV_GUARD_CLI ? [process.execPath, process.env.DEV_GUARD_CLI] : ["dev-guard"];

const CLAUDE = { CLAUDE_CODE_SESSION_ID: "11111111-2222-4333-8444-555555555555" };
const CODEX = { CODEX_THREAD_ID: "019b0000-aaaa-7bbb-8ccc-dddddddddddd" };
const CLAUDE_A = { CLAUDE_CODE_SESSION_ID: "aaaaaaaa-1111-4111-8111-111111111111" };
const CODEX_B = { CODEX_THREAD_ID: "019b0000-bbbb-7bbb-8bbb-bbbbbbbbbbbb" };

let failures = 0;
function say(text) {
  process.stdout.write(`\n== ${text}\n`);
}
function check(ok, text) {
  process.stdout.write(`   ${ok ? "PASS" : "FAIL"}  ${text}\n`);
  if (!ok) failures += 1;
}
function dg(args, { cwd = app, extra = {}, input } = {}) {
  const result = spawnSync(cliCommand[0], [...cliCommand.slice(1), ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8", input, timeout: 120_000 });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}
function json(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return {};
  }
}
function git(args, cwd = app) {
  execFileSync("git", args, { cwd, env, stdio: "ignore" });
}
function events() {
  return readFileSync(join(app, ".devguard/events/task-events.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function pluginStop(client, payload, extra = {}) {
  const cliEnv = process.env.DEV_GUARD_CLI ? { DEV_GUARD_CLI: process.env.DEV_GUARD_CLI } : {};
  return spawnSync(process.execPath, [LAUNCHER, "hook", "stop", "--client", client], { cwd: base, env: { ...env, ...cliEnv, ...extra }, input: JSON.stringify(payload), encoding: "utf8", timeout: 300_000 });
}

try {
  // 0. A small project.
  mkdirSync(join(app, "src"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(app, "src/math.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(app, "test.js"), 'import * as m from "./src/math.js";\nif (m.add(2, 3) !== 5) process.exit(1);\nif (m.subtract && m.subtract(5, 3) !== 2) process.exit(1);\nconsole.log("ok");\n');
  writeFileSync(join(app, "package.json"), `${JSON.stringify({ name: "demo", private: true, type: "module", scripts: { test: "node test.js" } })}\n`);
  writeFileSync(join(bin, "vercel"), '#!/bin/sh\necho "fake vercel $*"; sleep "${DEMO_DEPLOY_SECONDS:-0}"\n');
  chmodSync(join(bin, "vercel"), 0o755);
  git(["init", "-q", "-b", "main"]);
  git(["add", "."]);
  git(["commit", "-qm", "init"]);

  say("Setup for both plugins (no project MCP entry or Stop hook: the plugins provide them)");
  const setup = dg(["setup", "--plugin", "all"]);
  check(setup.code === 0, `dev-guard setup --plugin all → exit ${setup.code}`);
  git(["add", "."]);
  git(["commit", "-qm", "devguard setup"]);

  say("1. Claude Code starts a task");
  const start = json(dg(["agent", "start", "--task", "Add a subtract function to src/math.js", "--agent-provider", "claude"], { extra: CLAUDE }));
  const claudeTask = start.adapter?.taskId;
  check(Boolean(claudeTask), `task ${claudeTask}, caller ${start.adapter?.caller}`);
  check(start.files?.[0]?.path === "src/math.js", `first file to read: ${start.files?.[0]?.path} (${start.files?.[0]?.role})`);

  say("2. Claude edits and runs the tests through DevGuard (exit code observed)");
  appendFileSync(join(app, "src/math.js"), "export const subtract = (a, b) => a - b;\n");
  const run = dg(["agent", "run", "--kind", "TEST", "--name", "unit", "--", "npm", "test"], { extra: CLAUDE });
  check(run.code === 0 && /PASS \(exit 0\) — OBSERVED/.test(run.stderr), run.stderr.trim().split("\n").pop());

  say("3. Claude's session ends: the plugin Stop hook closes the task");
  const stop = pluginStop("claude", { session_id: CLAUDE.CLAUDE_CODE_SESSION_ID, cwd: app, hook_event_name: "Stop" }, { CLAUDE_PROJECT_DIR: app });
  const closed = events().some((event) => event.type === "TASK_CLOSED" && event.taskId === claudeTask);
  check(stop.status === 0 && closed, `plugin hook exit ${stop.status}; TASK_CLOSED for ${claudeTask}: ${closed}`);

  say("4. Codex takes over: it gets Claude's task and its check, still valid");
  const takeover = json(dg(["agent", "start", "--task", "Continue the math work: add multiply to src/math.js", "--agent-provider", "codex"], { extra: CODEX }));
  const codexTask = takeover.adapter?.taskId;
  const started = events().find((event) => event.type === "TASK_STARTED" && event.taskId === codexTask);
  check(started?.payload?.continues === claudeTask, `continues ${started?.payload?.continues} (by ${started?.payload?.continuesBy})`);
  check((takeover.state?.validations?.verified ?? []).some((line) => /TEST unit: PASS \(observed\)/.test(line)), `verified: ${JSON.stringify(takeover.state?.validations?.verified)}`);

  say("5. Codex changes the file that check covered: the old PASS turns STALE");
  appendFileSync(join(app, "src/math.js"), "export const multiply = (a, b) => a * b;\n");
  const after = json(dg(["agent", "start", "--continue", "--task", "Continue the math work: add multiply to src/math.js", "--agent-provider", "codex"], { extra: CODEX }));
  check((after.state?.validations?.verified ?? []).length === 0 && after.state?.validations?.stale === 1, `verified: ${JSON.stringify(after.state?.validations?.verified)}, stale: ${after.state?.validations?.stale}`);
  git(["add", "."]);
  git(["commit", "-qm", "math work"]);

  say("6. Two parallel tasks in separate Git worktrees");
  const wtA = join(base, "wt-a");
  const wtB = join(base, "wt-b");
  git(["worktree", "add", "-q", "-b", "feature-a", wtA]);
  git(["worktree", "add", "-q", "-b", "feature-b", wtB]);
  const a = json(dg(["agent", "start", "--task", "Feature A: add divide", "--agent-provider", "claude"], { cwd: wtA, extra: CLAUDE_A }));
  const b = json(dg(["agent", "start", "--task", "Feature B: document the math helpers", "--agent-provider", "codex"], { cwd: wtB, extra: CODEX_B }));
  check(Boolean(a.adapter?.taskId && b.adapter?.taskId && a.adapter.taskId !== b.adapter.taskId), `A ${a.adapter?.taskId} and B ${b.adapter?.taskId} are separate tasks`);
  check(Boolean(b.parallel?.note), `B: ${b.parallel?.note?.split(":")[0]}`);

  say("7. Both try to deploy the same target: guard mode refuses the second (person's terminal sets the policy)");
  dg(["config", "set", "policy.mode", "guard"]);
  dg(["config", "set", "policy.requireApproval", ""]);
  const deployA = spawn(cliCommand[0], [...cliCommand.slice(1), "agent", "exec", "--task-id", a.adapter?.taskId ?? "", "--", "vercel", "--prod"], { cwd: wtA, env: { ...env, ...CLAUDE_A, DEMO_DEPLOY_SECONDS: "6" }, stdio: "ignore" });
  const aDone = new Promise((resolve) => deployA.on("close", resolve));
  let held = {};
  for (let i = 0; i < 40 && !held.leases?.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    held = json(dg(["lease", "list", "--json"]));
  }
  check(held.leases?.[0]?.resource === "deploy:vercel" && held.leases[0].taskId === a.adapter?.taskId, `lease ${held.leases?.[0]?.resource} held by A (${held.leases?.[0]?.status})`);
  const deployB = dg(["agent", "exec", "--task-id", b.adapter?.taskId ?? "", "--", "vercel", "--prod"], { cwd: wtB, extra: CODEX_B });
  const refusal = json(deployB);
  check(deployB.code === 3 && refusal.refused === "resource_busy", `B's deploy refused: exit ${deployB.code}, ${refusal.refused}, holder ${refusal.holders?.[0]?.taskId}`);
  const aCode = await aDone;
  const released = json(dg(["lease", "list", "--json"]));
  check(aCode === 0 && (released.leases ?? []).length === 0, `A's deploy finished (exit ${aCode}) and gave the lease back`);

  process.stdout.write(`\n${failures === 0 ? "All steps passed." : `${failures} step(s) failed.`} Project: ${keep ? app : "(removed; pass --keep to inspect it)"}\n`);
} finally {
  if (!keep) rmSync(base, { recursive: true, force: true });
}
process.exitCode = failures === 0 ? 0 : 1;
