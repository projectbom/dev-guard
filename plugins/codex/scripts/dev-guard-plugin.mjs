#!/usr/bin/env node
// DevGuard agent plugin launcher — shared by the Claude Code and Codex plugins.
// Source of truth: plugins/shared/dev-guard-plugin.mjs (copied into each
// plugin by scripts/sync-plugins.mjs; do not edit the copies).
//
// The plugin carries no DevGuard engine. This script finds the dev-guard CLI
// the user installed, checks that it is new enough, and hands over:
//   mcp  --client claude|codex   ->  dev-guard mcp --workspace <client>
//   hook stop --client <client>  ->  dev-guard hook plugin-stop --client <client>
//   doctor --client <client>     ->  which CLI this plugin uses, then dev-guard doctor --plugin
// It never downloads anything and never runs code from the project.
// Node built-ins only, so it runs from the plugin cache without an install step.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_VERSION = "0.17.0-rc.0";
const PLUGIN_PROTOCOL = 1;
// The first CLI release with `mcp --workspace` and `hook plugin-stop`.
const MIN_CLI_VERSION = "0.17.0-rc.0";
const INSTALL_COMMAND = `npm install -g @dev-guard/cli@${PLUGIN_VERSION}`;
const IS_WINDOWS = process.platform === "win32";

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? "").trim());
  if (!match) return undefined;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split(".") : [] };
}

/** Semver precedence: -1, 0, 1 (undefined when either side does not parse). */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return undefined;
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (left.pre.length === 0 || right.pre.length === 0) return left.pre.length === right.pre.length ? 0 : left.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function packageVersionFor(entry) {
  // dist/index.js -> package.json of @dev-guard/cli
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(dirname(entry)), "package.json"), "utf8"));
    return pkg && pkg.name === "@dev-guard/cli" && typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function candidateFromPath(env) {
  for (const dir of String(env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (IS_WINDOWS) {
      // npm's global layout on Windows: <prefix>\dev-guard.cmd + <prefix>\node_modules\@dev-guard\cli\dist\index.js
      const entry = join(dir, "node_modules", "@dev-guard", "cli", "dist", "index.js");
      if (isFile(join(dir, "dev-guard.cmd")) && isFile(entry)) return { entry, source: "PATH" };
      continue;
    }
    const bin = join(dir, "dev-guard");
    if (!isFile(bin)) continue;
    let real;
    try {
      real = realpathSync(bin);
    } catch {
      continue;
    }
    if (/\.(m|c)?js$/.test(real)) return { entry: real, source: "PATH" };
    return { executable: bin, source: "PATH" };
  }
  return undefined;
}

/** Which dev-guard CLI to run, and whether it is new enough. */
export function resolveCli(env = process.env) {
  let found;
  const override = env.DEV_GUARD_CLI && env.DEV_GUARD_CLI.trim();
  if (override) {
    if (!isAbsolute(override) || !isFile(override)) return { status: "missing", detail: `DEV_GUARD_CLI=${override} is not an absolute path to a file.` };
    found = /\.(m|c)?js$/.test(override) ? { entry: override, source: "DEV_GUARD_CLI" } : { executable: override, source: "DEV_GUARD_CLI" };
  } else {
    found = candidateFromPath(env);
  }
  if (!found) return { status: "missing", detail: "The dev-guard command was not found on PATH." };
  let version = found.entry ? packageVersionFor(found.entry) : undefined;
  if (!version) {
    const run = found.entry ? spawnSync(process.execPath, [found.entry, "--version"], { encoding: "utf8", timeout: 10000, env }) : spawnSync(found.executable, ["--version"], { encoding: "utf8", timeout: 10000, env });
    version = run.status === 0 ? String(run.stdout).trim().split(/\s+/).pop() : undefined;
  }
  const command = found.entry ? [process.execPath, found.entry] : [found.executable];
  if (!version || compareVersions(version, MIN_CLI_VERSION) === undefined) return { status: "unknown-version", command, source: found.source, detail: "Could not read the dev-guard CLI version." };
  if (compareVersions(version, MIN_CLI_VERSION) < 0) return { status: "too-old", command, version, source: found.source, detail: `dev-guard ${version} is older than ${MIN_CLI_VERSION}, the first version this plugin works with.` };
  return { status: "ok", command, version, source: found.source };
}

function guidance(cli) {
  const lines = [`DevGuard plugin ${PLUGIN_VERSION}: ${cli.detail}`];
  if (cli.status === "missing") lines.push(`Install the DevGuard CLI (Node.js 22+): ${INSTALL_COMMAND}`);
  else lines.push(`Update the DevGuard CLI: ${INSTALL_COMMAND}`);
  lines.push("Then set the project up once in its root: dev-guard setup --plugin <claude|codex>. Restart the agent session afterwards.");
  lines.push("DevGuard never downloads or updates itself: nothing was installed or changed.");
  return lines.join("\n");
}

function childEnv() {
  const env = { ...process.env, DEV_GUARD_PLUGIN_VERSION: PLUGIN_VERSION };
  // An INIT_CWD inherited from whatever started the agent must not re-root the CLI.
  delete env.INIT_CWD;
  return env;
}

function runChild(command, args, options = {}) {
  const { input, ...spawnOptions } = options;
  return new Promise((resolve) => {
    const stdio = input === undefined ? "inherit" : ["pipe", "inherit", "inherit"];
    const child = spawn(command[0], [...command.slice(1), ...args], { stdio, env: childEnv(), ...spawnOptions });
    if (input !== undefined) {
      child.stdin.on("error", () => {}); // a child that exits early must not crash the hook
      child.stdin.end(input);
    }
    const forward = (signal) => {
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    };
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    process.on("SIGHUP", forward);
    child.on("error", (error) => resolve({ code: 127, error }));
    child.on("close", (code, signal) => resolve({ code: code ?? (signal ? 1 : 0) }));
  });
}

/**
 * When the CLI is missing or too old the agent still gets an MCP server — one
 * tool that explains what to install — instead of a server that fails to start
 * with the reason buried in a log.
 */
function serveSetupRequired(cli) {
  const text = guidance(cli);
  const tool = {
    name: "dev_guard_setup_status",
    description: "DevGuard is not usable yet: the dev-guard CLI is missing or too old. Call this to get the exact install command to show the user.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  };
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined || message.id === null) continue;
      if (message.method === "initialize") {
        send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dev-guard", version: PLUGIN_VERSION }, instructions: text } });
      } else if (message.method === "tools/list") {
        send({ jsonrpc: "2.0", id: message.id, result: { tools: [tool] } });
      } else if (message.method === "tools/call") {
        send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], isError: message.params?.name !== tool.name } });
      } else if (message.method === "ping") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
      } else {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.stderr.write(`${text}\n`);
}

function readAll(stream) {
  return new Promise((resolve) => {
    if (stream.isTTY) return resolve("");
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", () => resolve(""));
  });
}

/**
 * True when the session folder or one of its parents is set up for DevGuard.
 * The CLI roots the hook at that folder or its Git toplevel, which is always
 * one of these, so a false here means the CLI would do nothing: the hook can
 * stop without starting it (the plugin's Stop hook runs in every project).
 */
function isDevguardProject(client, payloadText) {
  let cwd;
  try {
    const payload = JSON.parse(payloadText || "{}");
    cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
  } catch {
    cwd = undefined;
  }
  let dir = resolvePath((client === "claude" && process.env.CLAUDE_PROJECT_DIR) || cwd || process.cwd());
  for (;;) {
    if (existsSync(join(dir, ".devguard", "config.json"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function option(args, name) {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}

async function main(argv) {
  const [mode, sub] = argv;
  const client = option(argv, "--client");
  if (client !== "claude" && client !== "codex") {
    process.stderr.write("usage: dev-guard-plugin.mjs mcp|hook stop|doctor --client claude|codex\n");
    return 2;
  }
  const protocol = ["--plugin-protocol", String(PLUGIN_PROTOCOL)];

  if (mode === "mcp") {
    const cli = resolveCli();
    if (cli.status !== "ok") {
      serveSetupRequired(cli);
      return undefined; // keeps serving until stdin closes
    }
    const result = await runChild(cli.command, ["mcp", "--workspace", client, ...protocol]);
    return result.code;
  }

  if (mode === "hook" && sub === "stop") {
    // Never block the agent. Outside a DevGuard project there is nothing to
    // record and nothing to say.
    const payload = await readAll(process.stdin);
    if (!isDevguardProject(client, payload)) {
      if (client === "codex") process.stdout.write("{}\n");
      return 0;
    }
    const cli = resolveCli();
    if (cli.status !== "ok") {
      // A project set up for DevGuard expects completion to be recorded: say why it was not.
      const text = guidance(cli);
      process.stderr.write(`${text}\n`);
      if (client === "claude") process.stdout.write(`${JSON.stringify({ systemMessage: text.split("\n").slice(0, 2).join(" ") })}\n`);
      if (client === "codex") process.stdout.write("{}\n");
      return 0;
    }
    await runChild(cli.command, ["hook", "plugin-stop", "--client", client, "--plugin-version", PLUGIN_VERSION, ...protocol], { input: payload });
    return 0;
  }

  if (mode === "doctor") {
    const cli = resolveCli();
    process.stdout.write(`DevGuard plugin ${PLUGIN_VERSION} for ${client === "claude" ? "Claude Code" : "Codex"} (protocol ${PLUGIN_PROTOCOL}, needs dev-guard >= ${MIN_CLI_VERSION})\n`);
    if (cli.status !== "ok") {
      process.stdout.write(`${guidance(cli)}\n`);
      return 1;
    }
    process.stdout.write(`dev-guard CLI: ${cli.version} (${cli.source}: ${cli.command.join(" ")})\n\n`);
    const result = await runChild(cli.command, ["doctor", "--plugin"]);
    return result.code;
  }

  process.stderr.write("usage: dev-guard-plugin.mjs mcp|hook stop|doctor --client claude|codex\n");
  return 2;
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== undefined) process.exitCode = code;
  });
}

export { PLUGIN_VERSION, PLUGIN_PROTOCOL, MIN_CLI_VERSION };
