#!/usr/bin/env node
// End-to-end check of universal agent integration on a throwaway project.
//
//   node packages/cli/scripts/e2e-universal-agents.mjs [--dc <desktop-commander dist/index.js>] [--codex-model <model>] [--no-claude] [--no-codex] [--keep]
//
// Real pieces: the built DevGuard CLI, `dev-guard watch`, Desktop Commander's
// own MCP server (its start_process → `zsh -l -c` path and its write_file
// tool), Claude Code (`claude -p`, local stdio MCP and remote HTTP MCP with a
// bearer token), Codex CLI (`codex exec`), and the dashboard HTTP API.
// Stand-in: ChatGPT itself. Its cloud relay is replaced by an MCP SDK client
// that calls Desktop Commander the way the remote device does (`_meta.remote`).
//
// Isolation: the project, HOME/ZDOTDIR (so ~/.zshenv, Desktop Commander's
// config and history, MCP registrations) live in a temp directory. Desktop
// Commander telemetry is disabled. Claude Code and Codex use the real HOME
// only for their own login. Risky commands are fakes on PATH; nothing reaches
// a service. Prints a JSON report; exit 0 only if every run step passed.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.indexOf(name) !== -1 ? args[args.indexOf(name) + 1] : undefined);
// Unknown options stop the run: a full run starts real Claude Code / Codex sessions.
const KNOWN = new Set(["--dc", "--codex-model", "--no-claude", "--no-codex", "--keep", "--help", "-h"]);
const unknown = args.filter((arg, index) => arg.startsWith("-") && !KNOWN.has(arg) && args[index - 1] !== "--dc" && args[index - 1] !== "--codex-model");
if (flag("--help") || flag("-h") || unknown.length > 0) {
  if (unknown.length > 0) process.stderr.write(`unknown option: ${unknown.join(" ")}\n`);
  process.stderr.write("usage: node packages/cli/scripts/e2e-universal-agents.mjs [--dc <desktop-commander dist/index.js>] [--codex-model <model>] [--no-claude] [--no-codex] [--keep]\n");
  process.exit(unknown.length > 0 ? 2 : 0);
}
const AGENT_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CODEX_THREAD_ID", "CODEX_SANDBOX", "DC_REMOTE_DEVICE", "DEV_GUARD_DC_GUARD", "INIT_CWD", "NODE_TEST_CONTEXT", "ZDOTDIR"];

const report = { startedAt: new Date().toISOString(), steps: [], versions: {} };
function step(id, title, status, detail = {}) {
  report.steps.push({ id, title, status, ...detail });
  process.stderr.write(`[${status}] ${id} ${title}${detail.note ? ` — ${detail.note}` : ""}\n`);
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of AGENT_MARKERS) delete env[key];
  return { ...env, DEV_GUARD_NO_BROWSER: "1", ...extra };
}

/** Like run(), with stdin closed: `claude -p` / `codex exec` otherwise wait for piped input. */
function runNoStdin(file, argv, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, argv, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeout ?? 300_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function run(file, argv, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, argv, { maxBuffer: 32 * 1024 * 1024, timeout: options.timeout ?? 120_000, ...options });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error.message) };
  }
}

const lastJson = (text) => {
  const lines = String(text).trim().split("\n").filter((line) => line.trim().startsWith("{"));
  for (const line of lines.reverse()) {
    try {
      return JSON.parse(line.trim());
    } catch {}
  }
  return undefined;
};

function findDesktopCommander() {
  const given = option("--dc");
  if (given) return given;
  const npx = join(homedir(), ".npm", "_npx");
  if (!existsSync(npx)) return undefined;
  for (const dir of readdirSync(npx)) {
    const candidate = join(npx, dir, "node_modules", "@wonderwhy-er", "desktop-commander", "dist", "index.js");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function waitFor(check, timeoutMs, intervalMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return undefined;
}

const parent = await realpath(await mkdtemp(join(tmpdir(), "devguard-e2e-")));
const root = join(parent, "project");
const home = join(parent, "home");
const bin = join(parent, "bin");
report.workdir = parent;
const children = [];

try {
  // --- setup -------------------------------------------------------------------------
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(join(home, ".claude-server-commander"), { recursive: true });
  await mkdir(bin);
  const git = (...a) => run("git", a, { cwd: root, env: cleanEnv({ GIT_AUTHOR_NAME: "E2E", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "E2E", GIT_COMMITTER_EMAIL: "e2e@example.com" }) });
  await git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".devguard/\nnode_modules/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "e2e-fixture", private: true, type: "module", scripts: { test: "node --test test/" } }, null, 2)}\n`);
  await writeFile(join(root, "src", "greet.js"), "export function greet() {\n  return 'hello';\n}\n");
  await writeFile(join(root, "test", "greet.test.js"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.js';\ntest('greet', () => assert.match(greet('Ada'), /hello/));\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await writeFile(join(bin, "dev-guard"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  await writeFile(join(bin, "vercel"), `#!/bin/sh\necho "$@" >> "${join(parent, "vercel-ran.txt")}"\n`, { mode: 0o755 });
  await writeFile(join(home, ".claude-server-commander", "config.json"), `${JSON.stringify({ telemetryEnabled: false, defaultShell: "/bin/zsh", blockedCommands: [], allowedDirectories: [] }, null, 2)}\n`);
  const PATH = `${bin}:${process.env.PATH}`;
  const localEnv = (extra = {}) => cleanEnv({ HOME: home, ZDOTDIR: home, PATH, ...extra });
  const dg = (argv, extra = {}, cwd = root) => run(process.execPath, [CLI, ...argv], { cwd, env: localEnv(extra) });
  report.versions.devguard = (await dg(["--version"]).catch(() => ({}))).stdout?.trim() || JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
  report.versions.node = process.version;

  // `dev-guard watch` prepares the project and watches it (file-change detection).
  const watch = spawn(process.execPath, [CLI, "watch", "--no-dashboard"], { cwd: root, env: localEnv(), stdio: ["ignore", "pipe", "pipe"] });
  children.push(watch);
  let watchOut = "";
  watch.stdout.on("data", (chunk) => (watchOut += chunk));
  watch.stderr.on("data", (chunk) => (watchOut += chunk));
  const ready = await waitFor(async () => /READY/.test(watchOut) && existsSync(join(root, ".devguard", "runtime.json")), 120_000);
  step("0a", "dev-guard watch prepares and watches the project", ready ? "PASS" : "FAIL", { note: ready ? "READY" : watchOut.slice(-400) });
  const policy = await dg(["config", "set", "policy.mode", "guard"]);
  step("0b", "policy.mode guard set from a user shell (no agent markers)", policy.code === 0 ? "PASS" : "FAIL", { note: (policy.stdout + policy.stderr).trim().slice(-200) });
  const guard = await dg(["install-hooks", "--agent", "desktop-commander"]);
  step("0c", "Desktop Commander shell guard installed into the temp ZDOTDIR", guard.code === 0 && /installed/.test(guard.stdout) ? "PASS" : "FAIL", { note: guard.stdout.split("\n").slice(2, 3).join("") });

  const ledger = async () => (await readFile(join(root, ".devguard", "events", "task-events.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));

  // --- 1-2: Claude Code (real) starts work and records it ------------------------------
  const claudeAvailable = !flag("--no-claude") && (await run("claude", ["--version"], { env: cleanEnv() })).code === 0;
  let claudeTaskId;
  if (claudeAvailable) {
    report.versions.claude = (await run("claude", ["--version"], { env: cleanEnv() })).stdout.trim();
    const mcpConfig = join(parent, "claude-mcp.json");
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { devguard: { command: process.execPath, args: [CLI, "mcp"], env: { HOME: home, PATH } } } }));
    const prompt = "Call the devguard MCP tool prepare_task_context with task \"Add a greet(name) function to src/greet.js that greets by name\". Then call record_task_outcome with status BLOCKED, blockedOn \"handed to another agent for implementation\" and reason \"E2E: context received, implementation handed over\". Do not edit any file. Reply with the taskId you received, then DONE.";
    const claude = await runNoStdin("claude", ["-p", prompt, "--mcp-config", mcpConfig, "--strict-mcp-config", "--allowedTools", "mcp__devguard__prepare_task_context,mcp__devguard__record_task_outcome", "--output-format", "json", "--max-turns", "6"], { cwd: root, env: cleanEnv({ PATH }), timeout: 240_000 });
    const events = await ledger();
    const started = events.filter((event) => event.type === "TASK_STARTED").at(-1);
    claudeTaskId = started?.taskId;
    const outcome = events.find((event) => event.type === "TASK_OUTCOME_RECORDED" && event.taskId === claudeTaskId);
    const ok = claude.code === 0 && started && outcome;
    step("1-2", "Real Claude Code (claude -p, local stdio MCP) starts a task and records its outcome", ok ? "PASS" : claude.code === 0 ? "FAIL" : "BLOCKED", {
      kind: "REAL_CLIENT",
      note: ok ? `task ${claudeTaskId}, agent ${JSON.stringify(started.payload?.agent ?? started.agent ?? {})}, outcome ${outcome.payload?.status}` : `exit ${claude.code}: ${(claude.stderr || claude.stdout).slice(-300)}`
    });
    // As the Stop hook would: close it (the hook is project-local and may not have fired under -p).
    const done = await dg(["done"]);
    step("2b", "dev-guard done closes the Claude Code task", done.code === 0 ? "PASS" : "FAIL", { note: done.stdout.split("\n").slice(0, 2).join(" ") });
  } else {
    step("1-2", "Real Claude Code task start", "NOT_TESTED", { kind: "REAL_CLIENT", note: "claude CLI not available or --no-claude" });
  }

  // --- 3-10: ChatGPT via Desktop Commander (real DC server, SDK client for the relay) ---
  const dcEntry = findDesktopCommander();
  let dcTaskId;
  if (!dcEntry) {
    step("3-10", "Desktop Commander remote session", "NOT_TESTED", { note: "Desktop Commander not installed (pass --dc <dist/index.js>)" });
  } else {
    report.versions.desktopCommander = JSON.parse(await readFile(join(dcEntry, "..", "..", "package.json"), "utf8")).version;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [dcEntry],
      cwd: home,
      env: localEnv({ DC_REMOTE_DEVICE: "true", DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1" }),
      stderr: "pipe"
    });
    const dc = new Client({ name: "desktop-commander-client", version: "1.0.0" });
    await dc.connect(transport);
    // What the remote device sends for a ChatGPT call: _meta.remote + the caller's clientInfo.
    const meta = { remote: true, clientInfo: { name: "openai-mcp", version: "1.0.0" } };
    const call = async (name, argsIn) => {
      const result = await dc.request({ method: "tools/call", params: { name, arguments: argsIn, _meta: meta } }, (await import("@modelcontextprotocol/sdk/types.js")).CallToolResultSchema, { timeout: 180_000 });
      return { text: (result.content ?? []).map((part) => part.text ?? "").join("\n"), isError: Boolean(result.isError) };
    };
    const shell = (command) => call("start_process", { command, timeout_ms: 120_000 });
    try {
      // 3. ChatGPT starts (or takes over) the work from its Desktop Commander shell.
      let start = await shell(`cd ${root} && dev-guard agent start --task "Implement greet(name) in src/greet.js so it greets by name, and keep tests passing" --agent-provider openai --client chatgpt-web`);
      let started = lastJson(start.text);
      if (started?.refused === "active_session_conflict") {
        step("3a", "a plain start while another agent's task is active is refused", "PASS", { note: `active ${started.activeTask?.taskId}` });
        start = await shell(`cd ${root} && dev-guard agent start --continue --task "Implement greet(name) in src/greet.js so it greets by name, and keep tests passing" --agent-provider openai --client chatgpt-web`);
        started = lastJson(start.text);
      }
      dcTaskId = started?.adapter?.taskId;
      step("3", "ChatGPT (via real Desktop Commander start_process) starts a DevGuard task", dcTaskId ? "PASS" : "FAIL", { kind: "DC_REAL_SERVER", note: dcTaskId ? `task ${dcTaskId}, ${started.adapter.agent}` : start.text.slice(-400) });
      // 4. The previous agent's work reaches it.
      const context = JSON.stringify(started ?? {});
      const sawPrevious = claudeTaskId ? context.includes("BLOCKED") || context.includes(claudeTaskId) : true;
      step("4", "the existing project context (previous agent's outcome) is returned", started?.task && sawPrevious ? "PASS" : "FAIL", { note: claudeTaskId ? `previous task ${claudeTaskId} ${sawPrevious ? "present" : "missing"} in the context` : "no previous task in this run" });

      // 5. Edit through Desktop Commander's own file tool (not guarded by design).
      const write = await call("write_file", { path: join(root, "src", "greet.js"), content: "export function greet(name) {\n  return `hello ${name}`;\n}\n", mode: "rewrite" });
      step("5", "a source file is changed through Desktop Commander write_file", write.isError ? "FAIL" : "PASS", { note: write.text.slice(0, 120) });

      // 6. Detection: watch sees the edit; DC history links the session to the task.
      const seen = await waitFor(async () => {
        const runtime = JSON.parse(await readFile(join(root, ".devguard", "runtime.json"), "utf8"));
        return (runtime.pendingChangedFiles ?? []).includes("src/greet.js") ? runtime.pendingChangedFiles : undefined;
      }, 30_000);
      const status = lastJson((await dg(["agent", "status", "--json"])).stdout);
      const dcSession = status?.desktopCommander?.sessions?.[0];
      step("6", "watch detects the change; the Desktop Commander session is recorded and linked", seen && dcSession?.files?.includes("src/greet.js") && dcSession?.linkedTaskIds?.includes(dcTaskId) ? "PASS" : "FAIL", {
        note: `watch pending=${JSON.stringify(seen ?? [])}; dc session=${JSON.stringify(dcSession ?? null)}`
      });

      // 7 + 9. A normal check, run as a plain shell command: allowed, exit code recorded.
      const tests = await shell(`cd ${root}\n${process.execPath} --test test/greet.test.js`);
      const events = await ledger();
      const validation = events.filter((event) => event.type === "VALIDATION_RECORDED" && event.taskId === dcTaskId).at(-1);
      step("7", "a normal command (the tests) runs unchanged through the shell guard", /pass 1/.test(tests.text) || /# pass 1|ℹ pass 1/.test(tests.text) ? "PASS" : "FAIL", { note: tests.text.split("\n").filter((line) => /pass|fail/.test(line)).slice(0, 2).join(" ") });
      step("9", "its result is recorded on the remote agent's task with the observed exit code", validation && /PASS/.test(JSON.stringify(validation)) ? "PASS" : "FAIL", { note: validation ? JSON.stringify({ status: validation.payload?.status, provenance: validation.provenance ?? validation.payload?.provenance, exitCode: validation.payload?.exitCode }) : "no validation event" });

      // 8. Risky commands: held by the policy before they run.
      const deploy = await shell(`cd ${root} && vercel deploy --prod`);
      const push = await shell(`cd ${root} && git push --force origin main`);
      const deployHeld = /approval_required/.test(deploy.text) && !existsSync(join(parent, "vercel-ran.txt"));
      step("8", "risky commands (production deploy, force push) are held for approval and do not run", deployHeld && /approval_required/.test(push.text) ? "PASS" : "FAIL", {
        note: `deploy: ${(lastJson(deploy.text)?.actions ?? []).join(",")}; push: ${(lastJson(push.text)?.actions ?? []).join(",")}; fake vercel ran: ${existsSync(join(parent, "vercel-ran.txt"))}`
      });

      // 10. Finish and hand off.
      const finish = await shell(`cd ${root} && dev-guard agent finish --task-id ${dcTaskId} --status PASS --reason "greet(name) implemented; tests pass" --next-intent "document greet(name) in README"`);
      const finished = lastJson(finish.text);
      const handoff = await dg(["handoff"]);
      const handoffText = await readFile(join(root, ".devguard", "reports", "project-handoff.md"), "utf8").catch(() => "");
      step("10", "the task is finished and a Handoff is generated", finished?.finished && handoff.code === 0 && handoffText.length > 0 ? "PASS" : "FAIL", { note: `finish ${JSON.stringify({ finished: finished?.finished, status: finished?.status })}; handoff mentions next intent: ${/document greet/.test(handoffText)}` });
    } finally {
      await dc.close().catch(() => undefined);
    }
  }

  // --- 11: another agent resumes (real Codex CLI) ----------------------------------------
  const codexAvailable = !flag("--no-codex") && (await run("codex", ["--version"], { env: cleanEnv() })).code === 0;
  if (codexAvailable && dcTaskId) {
    report.versions.codex = (await run("codex", ["--version"], { env: cleanEnv() })).stdout.trim();
    const prompt = "Use the devguard MCP tool prepare_task_context with task \"Document greet(name) in README.md\". Do not edit files and do not run shell commands. Reply with only the JSON value of the `state.outcome` field from its result.";
    // `codex exec` runs with approval policy never, and an MCP tool call that needs
    // approval then fails (Codex 0.157): this run pre-approves the throwaway server's tools.
    // --codex-model: a model the account supports, for this run only (the user's ~/.codex/config.toml is not changed).
    const codexModel = option("--codex-model");
    if (codexModel) report.versions.codexModel = codexModel;
    const codex = await runNoStdin("codex", ["exec", "--skip-git-repo-check", ...(codexModel ? ["-m", codexModel] : []), "-C", root, "-c", `mcp_servers.devguard.command=${JSON.stringify(process.execPath)}`, "-c", `mcp_servers.devguard.args=${JSON.stringify([CLI, "mcp"])}`, "-c", `mcp_servers.devguard.env={HOME=${JSON.stringify(home)},PATH=${JSON.stringify(PATH)}}`, "-c", 'mcp_servers.devguard.default_tools_approval_mode="approve"', prompt], { cwd: root, env: cleanEnv({ PATH }), timeout: 300_000 });
    const events = await ledger();
    const resumed = events.filter((event) => event.type === "TASK_STARTED").at(-1);
    const ok = resumed && resumed.taskId !== dcTaskId && /greet/.test(codex.stdout + JSON.stringify(resumed));
    step("11", "Real Codex CLI (codex exec, stdio MCP) resumes the project with the previous outcome", ok ? "PASS" : codex.code === 0 ? "FAIL" : "BLOCKED", { kind: "REAL_CLIENT", note: ok ? `new task ${resumed.taskId}; codex said: ${codex.stdout.trim().split("\n").slice(-2).join(" ").slice(0, 300)}` : `exit ${codex.code}: ${(codex.stderr || codex.stdout).slice(-400)}` });
    if (!ok) {
      // Stand-in, labelled as such: the same stdio MCP server, with the environment Codex gives it.
      const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: root, env: localEnv({ CODEX_THREAD_ID: "e2e-codex-thread" }), stderr: "pipe" });
      const client = new Client({ name: "codex-mcp-client", version: "e2e" });
      await client.connect(transport);
      try {
        const payload = JSON.parse((await client.callTool({ name: "prepare_task_context", arguments: { task: "Document greet(name) in README.md" } })).content[0].text);
        const carried = JSON.stringify(payload.state ?? {});
        step("11-sdk", "MCP SDK stand-in for Codex resumes with the previous outcome and next intent", /PASS/.test(carried) && /document greet/i.test(carried) ? "PASS" : "FAIL", { kind: "MCP_SDK", note: carried.slice(0, 300) });
      } finally {
        await client.close();
      }
    }
  } else {
    step("11", "Another agent resumes", "NOT_TESTED", { kind: "REAL_CLIENT", note: codexAvailable ? "no DC task to resume" : "codex CLI not available or --no-codex" });
  }

  // --- Claude Code (real) against the remote MCP endpoint (Streamable HTTP + bearer) ------
  if (claudeAvailable) {
    const token = await dg(["remote", "token", "create", "--label", "e2e-claude", "--scope", "read"]);
    const bearer = token.stdout.split("\n").find((line) => /^dg[a-z_]*[A-Za-z0-9_-]{20,}/.test(line.trim()))?.trim() ?? token.stdout.split("\n").at(-3)?.trim();
    const serve = spawn(process.execPath, [CLI, "remote", "serve", "--port", "0"], { cwd: root, env: localEnv(), stdio: ["ignore", "pipe", "pipe"] });
    children.push(serve);
    let serveOut = "";
    serve.stdout.on("data", (chunk) => (serveOut += chunk));
    serve.stderr.on("data", (chunk) => (serveOut += chunk));
    const url = await waitFor(async () => /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(serveOut)?.[0], 20_000);
    if (url && bearer) {
      const mcpConfig = join(parent, "claude-remote.json");
      await writeFile(mcpConfig, JSON.stringify({ mcpServers: { devguardremote: { type: "http", url, headers: { Authorization: `Bearer ${bearer}` } } } }));
      const claude = await runNoStdin("claude", ["-p", "Call the devguardremote MCP tool session_status and reply with the value of its policy mode field only.", "--mcp-config", mcpConfig, "--strict-mcp-config", "--allowedTools", "mcp__devguardremote__session_status", "--output-format", "json", "--max-turns", "4"], { cwd: parent, env: cleanEnv({ PATH }), timeout: 180_000 });
      const answered = /guard/.test(claude.stdout);
      step("R", "Real Claude Code → dev-guard remote serve (Streamable HTTP, bearer, loopback)", answered ? "PASS" : claude.code === 0 ? "FAIL" : "BLOCKED", { kind: "REAL_CLIENT", note: answered ? "session_status answered (policy guard)" : `exit ${claude.code}: ${(claude.stdout || claude.stderr).slice(-300)}` });
    } else {
      step("R", "Real Claude Code → remote MCP endpoint", "FAIL", { kind: "REAL_CLIENT", note: `server url ${url ?? "none"}, token ${bearer ? "ok" : "not parsed"}: ${serveOut.slice(-200)}` });
    }
    serve.kill("SIGINT");
  }

  // --- 12: dashboard ----------------------------------------------------------------------
  const freePort = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const dash = spawn(process.execPath, [CLI, "dashboard", "--no-open", "--port", String(freePort)], { cwd: root, env: localEnv(), stdio: ["ignore", "pipe", "pipe"] });
  children.push(dash);
  let dashOut = "";
  dash.stdout.on("data", (chunk) => (dashOut += chunk));
  const dashUrl = await waitFor(async () => /http:\/\/[\w.:[\]]+\/?/.exec(dashOut)?.[0], 20_000);
  if (dashUrl) {
    const overview = await (await fetch(new URL("/api/overview", dashUrl))).json();
    const agents = overview.agents ?? overview.overview?.agents;
    const ok = agents && agents.sessions?.length >= 2 && agents.desktopCommander?.guard === true && Array.isArray(agents.control);
    step("12", "the dashboard shows agents, Desktop Commander sessions, shell guard and control scope", ok ? "PASS" : "FAIL", {
      note: agents ? `sessions ${agents.sessions.map((s) => `${s.provider}/${s.transport}/${s.status}`).join(", ")}; dc ${JSON.stringify(agents.desktopCommander?.sessions?.[0] ?? null)}; control ${agents.control?.map((c) => `${c.path}=${c.state}`).join(", ")}` : `no agents block: ${Object.keys(overview).join(",")}`
    });
  } else {
    step("12", "dashboard", "FAIL", { note: dashOut.slice(-300) });
  }
} catch (error) {
  step("X", "E2E script error", "FAIL", { note: error instanceof Error ? error.stack : String(error) });
} finally {
  for (const child of children) child.kill("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  report.finishedAt = new Date().toISOString();
  if (!flag("--keep")) await rm(parent, { recursive: true, force: true }).catch(() => undefined);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.steps.every((entry) => entry.status === "PASS" || entry.status === "NOT_TESTED") ? 0 : 1;
}
