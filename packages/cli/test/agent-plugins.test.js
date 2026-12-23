// Agent plugins (0.17): the Claude Code / Codex plugins in plugins/ are thin
// launchers over this CLI. These tests pin the contract between them:
// - the generated plugin files are in sync with their single source and carry
//   no development-machine paths;
// - the launcher finds the CLI the user installed, refuses an old one with the
//   update to run, and never touches a project that is not set up;
// - `dev-guard setup --plugin …` stops writing project-level MCP/Stop entries
//   for plugin agents and prunes only DevGuard's own entries;
// - the plugin Stop hook is inert outside DevGuard projects, defers to the
//   project's own DevGuard hook, and otherwise runs `done` exactly like it;
// - `dev-guard mcp --workspace codex` binds each request to the workspace the
//   Codex thread recorded, and fails closed when that is not observable.
// Every scenario runs in temp fixtures with their own HOME / CODEX_HOME /
// CLAUDE_CONFIG_DIR; nothing here reads or writes a real agent config.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixtureEnv } from "./support/fixture-env.js";
import { PLUGIN_PROTOCOL } from "../dist/plugin-integration.js";
import { getAgentStrategyReport } from "../dist/agent-strategies.js";

process.env.LC_ALL = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const LAUNCHER = join(REPO, "plugins/shared/dev-guard-plugin.mjs");
const CLI_VERSION = JSON.parse(await readFile(join(REPO, "packages/cli/package.json"), "utf8")).version;
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const NO_THREAD = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDE_PROJECT_DIR: "" };

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

/** An isolated machine: a project repo plus its own HOME, CODEX_HOME and CLAUDE_CONFIG_DIR. */
async function machine() {
  const base = await tempDir("devguard-plugin-");
  const root = join(base, "project");
  const home = join(base, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(root, "src", "app.js"), "export const value = 1;\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, type: "module" })}\n`);
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: root, env: fixtureEnv(gitIdentity) });
  await execFileAsync("git", ["add", "."], { cwd: root, env: fixtureEnv(gitIdentity) });
  await execFileAsync("git", ["commit", "-qm", "init"], { cwd: root, env: fixtureEnv(gitIdentity) });
  const env = fixtureEnv({ ...NO_THREAD, ...gitIdentity, HOME: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude") });
  return { base, root, home, env };
}

function cli(m, args, options = {}) {
  return execFileAsync(process.execPath, [CLI, ...args], { cwd: options.cwd ?? m.root, env: { ...m.env, ...(options.env ?? {}) }, timeout: 120000 }).then(
    (result) => ({ code: 0, ...result }),
    (error) => ({ code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" })
  );
}

function runWithInput(command, args, input, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function events(root) {
  const text = await readFile(join(root, ".devguard/events/task-events.jsonl"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

// --- Generated artifacts ----------------------------------------------------

test("plugins: generated files are in sync with plugins/shared and the CLI version", async () => {
  const { stdout } = await execFileAsync(process.execPath, [join(REPO, "scripts/sync-plugins.mjs"), "--check"], { cwd: REPO, env: fixtureEnv() });
  assert.match(stdout, new RegExp(`plugins in sync \\(version ${CLI_VERSION.replace(/\./g, "\\.")}\\)`));
  for (const dir of ["plugins/claude-code", "plugins/codex"]) {
    assert.equal(await readFile(join(REPO, dir, "scripts/dev-guard-plugin.mjs"), "utf8"), await readFile(LAUNCHER, "utf8"), `${dir} carries the shared launcher verbatim`);
  }
});

test("plugins: manifests, MCP and hook configs name the launcher, the right root variable and the CLI version", async () => {
  const claude = JSON.parse(await readFile(join(REPO, "plugins/claude-code/.claude-plugin/plugin.json"), "utf8"));
  const codex = JSON.parse(await readFile(join(REPO, "plugins/codex/.codex-plugin/plugin.json"), "utf8"));
  assert.equal(claude.name, "dev-guard");
  assert.equal(codex.name, "dev-guard");
  assert.equal(claude.version, CLI_VERSION);
  assert.equal(codex.version, CLI_VERSION);
  assert.equal(codex.skills, "./skills/");
  assert.equal(codex.mcpServers, "./.mcp.json");

  const claudeMcp = JSON.parse(await readFile(join(REPO, "plugins/claude-code/.mcp.json"), "utf8")).mcpServers["dev-guard"];
  assert.deepEqual(claudeMcp.args, ["${CLAUDE_PLUGIN_ROOT}/scripts/dev-guard-plugin.mjs", "mcp", "--client", "claude"]);
  // Codex: ${PLUGIN_ROOT} is not expanded in MCP config and cwd is resolved against the plugin root.
  const codexMcp = JSON.parse(await readFile(join(REPO, "plugins/codex/.mcp.json"), "utf8")).mcpServers["dev-guard"];
  assert.deepEqual(codexMcp.args, ["./scripts/dev-guard-plugin.mjs", "mcp", "--client", "codex"]);
  assert.equal(codexMcp.cwd, ".");
  assert.deepEqual(codexMcp.env_vars, ["CODEX_HOME"]);

  const claudeStop = JSON.parse(await readFile(join(REPO, "plugins/claude-code/hooks/hooks.json"), "utf8")).hooks.Stop[0].hooks[0];
  const codexStop = JSON.parse(await readFile(join(REPO, "plugins/codex/hooks/hooks.json"), "utf8")).hooks.Stop[0].hooks[0];
  assert.equal(claudeStop.command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/dev-guard-plugin.mjs" hook stop --client claude');
  assert.equal(codexStop.command, 'node "${PLUGIN_ROOT}/scripts/dev-guard-plugin.mjs" hook stop --client codex');

  const claudeMarket = JSON.parse(await readFile(join(REPO, ".claude-plugin/marketplace.json"), "utf8"));
  const codexMarket = JSON.parse(await readFile(join(REPO, ".agents/plugins/marketplace.json"), "utf8"));
  assert.equal(claudeMarket.plugins[0].source, "./plugins/claude-code");
  assert.deepEqual(codexMarket.plugins[0].source, { source: "local", path: "./plugins/codex" });
  assert.ok(existsSync(join(REPO, claudeMarket.plugins[0].source, ".claude-plugin/plugin.json")));
  assert.ok(existsSync(join(REPO, codexMarket.plugins[0].source.path, ".codex-plugin/plugin.json")));
  for (const entry of codexMarket.plugins) {
    assert.ok(entry.policy.installation && entry.policy.authentication && entry.category, "Codex marketplace entries need policy.installation, policy.authentication and category");
  }
});

test("plugins: no development-machine paths, workspace links or non-builtin imports in what ships", async () => {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  };
  await walk(join(REPO, "plugins"));
  files.push(join(REPO, ".claude-plugin/marketplace.json"), join(REPO, ".agents/plugins/marketplace.json"));
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, /\/Users\/|\/home\/[a-z]|C:\\\\Users|workspace:\*|node_modules\/\.pnpm/, `${file} must not reference a development machine`);
  }
  const launcher = await readFile(LAUNCHER, "utf8");
  const imports = [...launcher.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.length > 0 && imports.every((name) => name.startsWith("node:")), `launcher imports only node: builtins (${imports.join(", ")})`);
  assert.doesNotMatch(launcher, /\bnpx\b|spawn(Sync)?\(\s*["']npm|https?:\/\//, "the launcher never downloads, installs or calls the network");
});

test("plugins: launcher protocol and minimum CLI version agree with this CLI", async () => {
  const launcher = await import(LAUNCHER);
  assert.equal(launcher.PLUGIN_PROTOCOL, PLUGIN_PROTOCOL);
  assert.equal(launcher.PLUGIN_VERSION, CLI_VERSION);
  assert.ok(launcher.compareVersions(launcher.MIN_CLI_VERSION, CLI_VERSION) <= 0, "this CLI satisfies the plugin's minimum");
  const { compareVersions } = launcher;
  assert.equal(compareVersions("0.17.0", "0.17.0-rc.0"), 1);
  assert.equal(compareVersions("0.17.0-rc.1", "0.17.0-rc.0"), 1);
  assert.equal(compareVersions("0.17.0-rc.10", "0.17.0-rc.9"), 1);
  assert.equal(compareVersions("0.16.0-rc.1", "0.17.0-rc.0"), -1);
  assert.equal(compareVersions("1.0.0", "0.99.99"), 1);
  assert.equal(compareVersions("0.17.0-rc.0", "0.17.0-rc.0"), 0);
  assert.equal(compareVersions("garbage", "0.17.0"), undefined);
});

// --- Launcher ---------------------------------------------------------------

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };

test("launcher: with no dev-guard CLI the MCP server explains what to install and installs nothing", async () => {
  const m = await machine();
  const input = [INIT, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dev_guard_setup_status", arguments: {} } }].map((message) => JSON.stringify(message)).join("\n") + "\n";
  const run = await runWithInput(process.execPath, [LAUNCHER, "mcp", "--client", "claude"], input, { cwd: m.root, env: { ...m.env, PATH: "/usr/bin:/bin", DEV_GUARD_CLI: "" } });
  const replies = run.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(replies[0].result.serverInfo.name, "dev-guard");
  assert.deepEqual(replies[1].result.tools.map((tool) => tool.name), ["dev_guard_setup_status"]);
  assert.match(replies[2].result.content[0].text, new RegExp(`npm install -g @dev-guard/cli@${CLI_VERSION.replace(/\./g, "\\.")}`));
  assert.match(replies[2].result.content[0].text, /never downloads or updates itself/);
  assert.equal(existsSync(join(m.root, ".devguard")), false, "nothing written to the project");
});

test("launcher: a CLI older than the plugin's minimum is refused with the update command", async () => {
  const m = await machine();
  const fake = join(m.base, "old-cli");
  await mkdir(join(fake, "dist"), { recursive: true });
  await writeFile(join(fake, "package.json"), JSON.stringify({ name: "@dev-guard/cli", version: "0.16.0-rc.1" }));
  await writeFile(join(fake, "dist", "index.js"), "process.exit(9);\n");
  const run = await runWithInput(process.execPath, [LAUNCHER, "doctor", "--client", "codex"], "", { cwd: m.root, env: { ...m.env, DEV_GUARD_CLI: join(fake, "dist", "index.js") } });
  assert.equal(run.code, 1);
  assert.match(run.stdout, /dev-guard 0\.16\.0-rc\.1 is older than/);
  assert.match(run.stdout, /Update the DevGuard CLI: npm install -g @dev-guard\/cli@/);
});

test("launcher: the hook never blocks and stays silent outside DevGuard projects when the CLI is missing", async () => {
  const m = await machine();
  const payload = JSON.stringify({ session_id: "s1", cwd: m.root, hook_event_name: "Stop" });
  const codex = await runWithInput(process.execPath, [LAUNCHER, "hook", "stop", "--client", "codex"], payload, { cwd: m.root, env: { ...m.env, PATH: "/usr/bin:/bin" } });
  assert.equal(codex.code, 0);
  assert.equal(codex.stdout.trim(), "{}");
  assert.equal(codex.stderr, "");
  const claude = await runWithInput(process.execPath, [LAUNCHER, "hook", "stop", "--client", "claude"], payload, { cwd: m.root, env: { ...m.env, PATH: "/usr/bin:/bin", CLAUDE_PROJECT_DIR: m.root } });
  assert.equal(claude.code, 0);
  assert.equal(claude.stdout, "");
});

test("launcher: DEV_GUARD_CLI selects the CLI and doctor reports its version and the plugin view", async () => {
  const m = await machine();
  const run = await runWithInput(process.execPath, [LAUNCHER, "doctor", "--client", "claude"], "", { cwd: m.root, env: { ...m.env, DEV_GUARD_CLI: CLI } });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`dev-guard CLI: ${CLI_VERSION.replace(/\./g, "\\.")} \\(DEV_GUARD_CLI`));
  assert.match(run.stdout, /DevGuard plugin doctor/);
  assert.match(run.stdout, /not set up/);
});

// --- setup --plugin -----------------------------------------------------------

test("setup --plugin claude: no project MCP/Stop entry for Claude Code, Codex entries as before; --no-plugin restores them", async () => {
  const m = await machine();
  const first = await cli(m, ["setup", "--plugin", "claude"]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Plugin integration: Claude Code \(saved in \.devguard\/config\.json\)/);
  assert.match(first.stdout, /Claude MCP:\s+provided by the DevGuard plugin/);
  assert.equal(existsSync(join(m.root, ".mcp.json")), false);
  assert.equal(existsSync(join(m.root, ".claude/settings.json")), false);
  assert.match(await readFile(join(m.root, ".codex/config.toml"), "utf8"), /\[mcp_servers\.dev-guard\]/);
  const config = JSON.parse(await readFile(join(m.root, ".devguard/config.json"), "utf8"));
  assert.deepEqual(config.integrations, { claude: "plugin" });
  assert.ok(Object.keys(config).length > 1, "the default config keys are kept next to integrations");

  const again = await cli(m, ["setup", "--plugin", "claude"]);
  assert.doesNotMatch(again.stdout, /Plugin integration:/, "an unchanged choice is not rewritten");

  const back = await cli(m, ["setup", "--no-plugin"]);
  assert.equal(back.code, 0, back.stderr);
  assert.match(back.stdout, /Plugin integration: none/);
  assert.ok(JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8")).mcpServers["dev-guard"]);
  assert.equal(JSON.parse(await readFile(join(m.root, ".devguard/config.json"), "utf8")).integrations, undefined);
});

test("setup: an unknown or missing --plugin value is a usage error that writes nothing", async () => {
  const m = await machine();
  for (const args of [["setup", "--plugin", "cursor"], ["setup", "--plugin"], ["setup", "--plugin", "claude", "--no-plugin"]]) {
    const run = await cli(m, args);
    assert.equal(run.code, 2, args.join(" "));
    assert.match(run.stderr, /Nothing was written/);
  }
  assert.equal(existsSync(join(m.root, ".devguard")), false);
});

test("setup --plugin all --prune-project-entries removes only DevGuard's own entries", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup"])).code, 0);
  assert.equal((await cli(m, ["install-hooks", "--agent", "all"])).code, 0);
  // The user's own entries next to DevGuard's.
  const mcp = JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8"));
  mcp.mcpServers.other = { command: "other-server" };
  await writeFile(join(m.root, ".mcp.json"), JSON.stringify(mcp, null, 2));
  const settings = JSON.parse(await readFile(join(m.root, ".claude/settings.json"), "utf8"));
  settings.hooks.Stop.push({ hooks: [{ type: "command", command: "./my-stop.sh" }] });
  settings.permissions = { allow: ["Bash(ls)"] };
  await writeFile(join(m.root, ".claude/settings.json"), JSON.stringify(settings, null, 2));
  await writeFile(join(m.root, ".codex/config.toml"), `${await readFile(join(m.root, ".codex/config.toml"), "utf8")}\n[mcp_servers.other]\ncommand = "other"\n`);

  const dry = await cli(m, ["setup", "--plugin", "all", "--prune-project-entries", "--dry-run"]);
  assert.match(dry.stdout, /Would remove/);
  assert.ok(JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8")).mcpServers["dev-guard"], "dry run writes nothing");

  const run = await cli(m, ["setup", "--plugin", "all", "--prune-project-entries"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /removed: \.mcp\.json/);
  const after = JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8"));
  assert.equal(after.mcpServers["dev-guard"], undefined);
  assert.deepEqual(after.mcpServers.other, { command: "other-server" });
  const afterSettings = JSON.parse(await readFile(join(m.root, ".claude/settings.json"), "utf8"));
  assert.deepEqual(afterSettings.permissions, { allow: ["Bash(ls)"] });
  assert.deepEqual(afterSettings.hooks.Stop, [{ hooks: [{ type: "command", command: "./my-stop.sh" }] }]);
  const toml = await readFile(join(m.root, ".codex/config.toml"), "utf8");
  assert.doesNotMatch(toml, /\[mcp_servers\.dev-guard\]/);
  assert.match(toml, /\[mcp_servers\.other\]\ncommand = "other"/);
  assert.doesNotMatch(await readFile(join(m.root, ".codex/hooks.json"), "utf8"), /codex-stop\.sh/);
  assert.match((await cli(m, ["setup"])).stdout, /Completion hook:\s+ready \(Claude Code via plugin, Codex via plugin\)\n/, "only the plugin hooks are reported; the emptied project files are not");

  // Rollback: --no-plugin brings back DevGuard's MCP entries and Stop hooks,
  // next to the user's own entries.
  const back = await cli(m, ["setup", "--no-plugin"]);
  assert.equal(back.code, 0, back.stderr);
  assert.match(back.stdout, /Project Stop hook restored: \.claude\/settings\.json \(updated\), \.codex\/hooks\.json \(updated\)/);
  assert.match(back.stdout, /Completion hook:\s+ready \(Claude, Codex\)/);
  const restored = JSON.parse(await readFile(join(m.root, ".claude/settings.json"), "utf8"));
  assert.deepEqual(restored.permissions, { allow: ["Bash(ls)"] });
  const restoredCommands = restored.hooks.Stop.flatMap((group) => group.hooks.map((handler) => handler.command));
  assert.ok(restoredCommands.includes("./my-stop.sh"), "the user's own Stop hook is kept");
  assert.equal(restoredCommands.filter((command) => command.includes("claude-stop.sh")).length, 1);
  assert.equal((await readFile(join(m.root, ".codex/hooks.json"), "utf8")).match(/codex-stop\.sh/g)?.length, 1);
  assert.ok(JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8")).mcpServers["dev-guard"]);
  assert.match(await readFile(join(m.root, ".codex/config.toml"), "utf8"), /\[mcp_servers\.dev-guard\]/);
  const again = await cli(m, ["setup", "--no-plugin"]);
  assert.doesNotMatch(again.stdout, /Project Stop hook restored/, "an unchanged choice restores nothing twice");
});

test("install-hooks after a plugin migration: auto/all leave the plugin agents out; a named agent still installs, with a note", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup"])).code, 0);
  assert.equal((await cli(m, ["install-hooks", "--agent", "all"])).code, 0);
  assert.equal((await cli(m, ["setup", "--plugin", "all", "--prune-project-entries"])).code, 0);
  const devguardStop = async () => ({
    claude: /claude-stop\.sh/.test(await readFile(join(m.root, ".claude/settings.json"), "utf8").catch(() => "")),
    codex: /codex-stop\.sh/.test(await readFile(join(m.root, ".codex/hooks.json"), "utf8").catch(() => ""))
  });
  assert.deepEqual(await devguardStop(), { claude: false, codex: false });

  for (const args of [["install-hooks"], ["install-hooks", "--agent", "all", "--force"]]) {
    const run = await cli(m, args);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Claude Code Stop Hook \(provided by the DevGuard plugin for Claude Code\)/, args.join(" "));
    assert.match(run.stdout, /Codex Stop Hook and notify \(provided by the DevGuard plugin for Codex\)/, args.join(" "));
    assert.deepEqual(await devguardStop(), { claude: false, codex: false }, `${args.join(" ")} must not undo the migration`);
  }

  const named = await cli(m, ["install-hooks", "--agent", "claude"]);
  assert.equal(named.code, 0, named.stderr);
  assert.match(named.stdout, /set up for the DevGuard plugin for Claude Code; its Stop hook defers/);
  assert.deepEqual(await devguardStop(), { claude: true, codex: false });
});

test("setup --prune-project-entries keeps a dev-guard MCP entry the user edited by hand", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup"])).code, 0);
  const mcp = JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8"));
  mcp.mcpServers["dev-guard"] = { command: "node", args: ["/opt/dg/index.js", "mcp"] };
  await writeFile(join(m.root, ".mcp.json"), JSON.stringify(mcp, null, 2));
  const run = await cli(m, ["setup", "--plugin", "claude", "--prune-project-entries"]);
  assert.match(run.stdout, /kept:\s+\.mcp\.json — the dev-guard server entry was changed by hand/);
  assert.deepEqual(JSON.parse(await readFile(join(m.root, ".mcp.json"), "utf8")).mcpServers["dev-guard"], { command: "node", args: ["/opt/dg/index.js", "mcp"] });
});

// --- plugin Stop hook -----------------------------------------------------------

test("hook plugin-stop: a directory not set up for DevGuard is left untouched", async () => {
  const m = await machine();
  const run = await runWithInput(process.execPath, [CLI, "hook", "plugin-stop", "--client", "codex"], JSON.stringify({ session_id: "t1", cwd: m.root }), { cwd: m.root, env: m.env });
  assert.equal(run.code, 0);
  assert.equal(run.stdout.trim(), "{}");
  assert.equal(existsSync(join(m.root, ".devguard")), false);
});

test("hook plugin-stop: defers to the project's own DevGuard Stop hook (one Stop, one completion)", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup"])).code, 0);
  assert.equal((await cli(m, ["install-hooks", "--agent", "claude"])).code, 0);
  const before = (await events(m.root)).length;
  const run = await runWithInput(process.execPath, [CLI, "hook", "plugin-stop", "--client", "claude"], JSON.stringify({ session_id: "c1", cwd: m.root }), { cwd: m.root, env: { ...m.env, CLAUDE_PROJECT_DIR: m.root } });
  assert.equal(run.code, 0);
  assert.match(await readFile(join(m.root, ".devguard/logs/claude-hook.log"), "utf8"), /hook=claude\.stop status=deferred source=agent_runtime reason=project_hook file=\.claude\/settings\.json via=plugin/);
  assert.equal(existsSync(join(m.root, ".devguard/hook-state/claude.stop.trigger")), false, "the plugin wrote no hook state; the project hook owns it");
  assert.equal((await events(m.root)).length, before, "no completion ran from the plugin");
});

test("hook plugin-stop: in plugin mode it runs done/status in the project and proves the hook like the project script", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup", "--plugin", "claude"])).code, 0);
  const cacheDir = join(m.base, "plugin-cache");
  await mkdir(cacheDir);
  const run = await runWithInput(process.execPath, [CLI, "hook", "plugin-stop", "--client", "claude", "--plugin-version", CLI_VERSION], JSON.stringify({ session_id: "c2", cwd: m.root, hook_event_name: "Stop" }), {
    cwd: cacheDir,
    env: { ...m.env, CLAUDE_PROJECT_DIR: m.root }
  });
  assert.equal(run.code, 0, run.stderr);
  const last = await readFile(join(m.root, ".devguard/hook-state/claude.stop.runtime-success"), "utf8");
  assert.match(last, /hook=claude\.stop status=success source=agent_runtime done=0 status_cmd=0 via=plugin plugin_version=/);
  assert.equal(existsSync(join(cacheDir, ".devguard")), false, "nothing lands in the plugin directory");
  const report = await getAgentStrategyReport(m.root);
  assert.equal(report.claude.installed, true);
  assert.equal(report.claude.runtimeVerified, true, "watch hands completion ownership to the plugin hook");
});

test("launcher hook: forwards the Stop payload to the CLI, finds the project from a subfolder, and starts no CLI outside DevGuard projects", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup", "--plugin", "codex"])).code, 0);
  const sub = join(m.root, "src");
  const payload = JSON.stringify({ session_id: "x1", cwd: sub, hook_event_name: "Stop" });
  // Through the launcher, as Codex runs it: payload cwd is a subfolder of the project.
  const run = await runWithInput(process.execPath, [LAUNCHER, "hook", "stop", "--client", "codex"], payload, { cwd: m.base, env: { ...m.env, DEV_GUARD_CLI: CLI } });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "{}");
  const last = await readFile(join(m.root, ".devguard/hook-state/codex.stop.runtime-success"), "utf8");
  assert.match(last, /hook=codex\.stop status=success source=agent_runtime .*via=plugin/);
  // Same subfolder with no CLI: the project still counts, so the user is told why nothing was recorded.
  const missing = await runWithInput(process.execPath, [LAUNCHER, "hook", "stop", "--client", "codex"], payload, { cwd: m.base, env: { ...m.env, PATH: "/usr/bin:/bin" } });
  assert.equal(missing.code, 0);
  assert.match(missing.stderr, /npm install -g @dev-guard\/cli@/);
  // Outside a DevGuard project the launcher stops before resolving or starting any CLI:
  // a DEV_GUARD_CLI that would fail if run proves it was never started.
  const plain = await tempDir("devguard-plain-");
  const broken = join(plain, "not-a-cli.js");
  await writeFile(broken, "process.stderr.write('started'); process.exit(9);\n");
  for (const client of ["codex", "claude"]) {
    const inert = await runWithInput(process.execPath, [LAUNCHER, "hook", "stop", "--client", client], JSON.stringify({ session_id: "x2", cwd: plain }), { cwd: plain, env: { ...m.env, DEV_GUARD_CLI: broken, CLAUDE_PROJECT_DIR: client === "claude" ? plain : "" } });
    assert.equal(inert.code, 0);
    assert.equal(inert.stderr, "");
    assert.equal(inert.stdout.trim(), client === "codex" ? "{}" : "");
  }
});

// --- MCP workspace binding -------------------------------------------------------

async function writeRollout(codexHome, threadId, cwd) {
  const dir = join(codexHome, "sessions", "2026", "12", "23");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `rollout-2026-12-23T10-00-00-${threadId}.jsonl`), `${JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: threadId, cwd } })}\n`);
}

async function mcpClient(m, args, options = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, ...args], cwd: options.cwd ?? m.root, env: { ...m.env, ...(options.env ?? {}) }, stderr: "pipe" });
  const client = new Client({ name: "agent-plugins-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("mcp --workspace codex: each request binds to the workspace the Codex thread recorded; the server's own cwd is irrelevant", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup", "--plugin", "codex"])).code, 0);
  const threadId = "01a2a084-bd75-7273-a9d9-2edf8ce4a566";
  await writeRollout(join(m.home, ".codex"), threadId, join(m.root, "src"));
  const cacheDir = join(m.base, "codex-plugin-cache");
  await mkdir(cacheDir);
  const client = await mcpClient(m, ["mcp", "--workspace", "codex", "--plugin-protocol", String(PLUGIN_PROTOCOL)], { cwd: cacheDir });
  try {
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ["prepare_task_context", "record_task_outcome", "record_user_decision", "record_validation_result"], "the plugin serves the same four tools");
    const result = await client.callTool({ name: "prepare_task_context", arguments: { task: "Set value to 2 in src/app.js" }, _meta: { threadId } });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    const started = (await events(m.root)).filter((event) => event.type === "TASK_STARTED");
    assert.equal(started.length, 1);
    assert.equal(started[0].payload.agent.provider, "codex");
    assert.ok(started[0].payload.ownerThread, "the thread from _meta owns the task");
    assert.equal(existsSync(join(cacheDir, ".devguard")), false);
  } finally {
    await client.close();
  }
});

test("mcp --workspace codex: without an observable workspace it fails closed; an absolute projectRoot is the agent-reported fallback", async () => {
  const m = await machine();
  const other = await machine();
  assert.equal((await cli(m, ["setup", "--plugin", "codex"])).code, 0);
  const client = await mcpClient(m, ["mcp", "--workspace", "codex"], { cwd: other.root });
  try {
    const refused = await client.callTool({ name: "prepare_task_context", arguments: { task: "x" }, _meta: { threadId: "99999999-9999-4999-8999-999999999999" } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /could not observe this Codex thread's workspace/);
    assert.equal(existsSync(join(other.root, ".devguard")), false);
    assert.equal((await events(m.root)).length, 0, "nothing recorded anywhere");

    const notSetUp = await client.callTool({ name: "prepare_task_context", arguments: { task: "x", projectRoot: other.root } });
    assert.equal(notSetUp.isError, true);
    assert.match(notSetUp.content[0].text, /DevGuard is not set up/);
    assert.equal(existsSync(join(other.root, ".devguard")), false, "a project that is not set up stays untouched");

    const reported = await client.callTool({ name: "prepare_task_context", arguments: { task: "Set value to 2", projectRoot: m.root } });
    assert.equal(reported.isError, undefined, reported.content?.[0]?.text);
    assert.equal((await events(m.root)).filter((event) => event.type === "TASK_STARTED").length, 1);
  } finally {
    await client.close();
  }
});

test("mcp --workspace claude: CLAUDE_PROJECT_DIR is the project even when the server starts elsewhere", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup", "--plugin", "claude"])).code, 0);
  const elsewhere = join(m.base, "cache");
  await mkdir(elsewhere);
  const client = await mcpClient(m, ["mcp", "--workspace", "claude"], { cwd: elsewhere, env: { CLAUDE_PROJECT_DIR: m.root, CLAUDE_CODE_SESSION_ID: "3c1e7d2a-0000-4000-8000-000000000001" } });
  try {
    const result = await client.callTool({ name: "prepare_task_context", arguments: { task: "Set value to 2 in src/app.js" } });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    const started = (await events(m.root)).filter((event) => event.type === "TASK_STARTED");
    assert.equal(started[0].payload.agent.provider, "claude");
    assert.equal(started[0].payload.agent.providerSource, "OBSERVED");
  } finally {
    await client.close();
  }
});

test("plugin protocol: a newer protocol than the CLI knows is refused; the hook still never blocks", async () => {
  const m = await machine();
  const mcp = await cli(m, ["mcp", "--workspace", "codex", "--plugin-protocol", String(PLUGIN_PROTOCOL + 1)]);
  assert.equal(mcp.code, 2);
  assert.match(mcp.stderr, /needs protocol \d+\. Update the CLI/);
  const bad = await cli(m, ["mcp", "--workspace", "cursor"]);
  assert.equal(bad.code, 2);
  const hook = await runWithInput(process.execPath, [CLI, "hook", "plugin-stop", "--client", "codex", "--plugin-protocol", String(PLUGIN_PROTOCOL + 1)], "{}", { cwd: m.root, env: m.env });
  assert.equal(hook.code, 0);
  assert.equal(hook.stdout.trim(), "{}");
  assert.match(hook.stderr, /needs protocol/);
});

// --- doctor --plugin ----------------------------------------------------------------

test("doctor --plugin: reads the agents' plugin registries (read-only) and flags duplicate project entries", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup"])).code, 0);
  await mkdir(join(m.home, ".claude", "plugins"), { recursive: true });
  const registry = JSON.stringify({ version: 2, plugins: { "dev-guard@dev-guard": [{ scope: "user", version: CLI_VERSION }] } });
  await writeFile(join(m.home, ".claude", "plugins", "installed_plugins.json"), registry);
  const codexConfig = '[plugins."dev-guard@dev-guard"]\nenabled = true\n';
  await writeFile(join(m.home, ".codex", "config.toml"), codexConfig);
  const run = await cli(m, ["doctor", "--plugin", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  const claude = report.clients.find((client) => client.client === "claude");
  assert.equal(claude.integration, "project");
  assert.equal(claude.installed[0].id, "dev-guard@dev-guard");
  assert.ok(claude.findings.some((finding) => finding.level === "WARN" && /tools from both/.test(finding.message)));
  assert.equal(report.clients.find((client) => client.client === "codex").installed[0].id, "dev-guard@dev-guard");
  assert.equal(await readFile(join(m.home, ".claude", "plugins", "installed_plugins.json"), "utf8"), registry, "registries are only read");
  assert.equal(await readFile(join(m.home, ".codex", "config.toml"), "utf8"), codexConfig);
});

// --- awkward paths and untrusted hook input --------------------------------------------

test("plugin hook + launcher: paths with spaces and shell characters, a symlinked project and untrusted payload fields stay data", async () => {
  const base = await tempDir("devguard plugin $(touch injected-a) ");
  const root = join(base, "my project; touch injected-b");
  const home = join(base, "home");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await writeFile(join(root, "src", "app.js"), "export const value = 1;\n");
  const env = fixtureEnv({ ...NO_THREAD, ...gitIdentity, HOME: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude") });
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: root, env });
  await execFileAsync("git", ["add", "."], { cwd: root, env });
  await execFileAsync("git", ["commit", "-qm", "init"], { cwd: root, env });
  const { symlink } = await import("node:fs/promises");
  const link = join(base, "linked project");
  await symlink(root, link);
  const m = { base, root, home, env };
  assert.equal((await cli(m, ["setup", "--plugin", "claude"])).code, 0);

  const untrusted = JSON.stringify({ session_id: "abc$(touch injected-c);`touch injected-d`\"'", cwd: join(base, "missing; touch injected-e"), hook_event_name: "Stop" });
  const run = await runWithInput(process.execPath, [LAUNCHER, "hook", "stop", "--client", "claude"], untrusted, { cwd: base, env: { ...env, CLAUDE_PROJECT_DIR: link, DEV_GUARD_CLI: CLI } });
  assert.equal(run.code, 0, run.stderr);
  const state = await readFile(join(root, ".devguard/hook-state/claude.stop.trigger"), "utf8");
  assert.match(state, / session=abctouchinjected-ctouchinjected-d via=plugin/, "the session id is reduced to a token");
  for (const dir of [base, root, process.cwd()]) {
    for (const marker of ["injected-a", "injected-b", "injected-c", "injected-d", "injected-e"]) assert.equal(existsSync(join(dir, marker)), false, `${marker} in ${dir}`);
  }
  assert.equal(existsSync(join(link, ".devguard", "config.json")), true, "the symlinked path reaches the same project");

  const oversized = await runWithInput(process.execPath, [CLI, "hook", "plugin-stop", "--client", "claude"], `{"cwd":"${root}","x":"${"y".repeat(1024 * 1024 + 10)}"}`, { cwd: base, env: { ...env, CLAUDE_PROJECT_DIR: root } });
  assert.equal(oversized.code, 0, "an oversized payload never fails the agent's turn");
});
