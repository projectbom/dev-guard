/**
 * Which DevGuard build each part runs. The CLI, the agents' MCP servers, the
 * watch, the Stop hooks and the Desktop Commander shell guard are started
 * separately and each keeps the build it was started from (or was written
 * for), so an upgrade reaches them one by one. Read-only: files and `ps`.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { agentHomes, pluginServes, readAgentPluginState, type AgentHomes } from "./agent-plugin-state.js";
import { dcShellGuardState } from "./dc-shell-guard.js";
import { fromRoot } from "./fs.js";
import { readHookStates } from "./hooks.js";
import { installedBuild, pidAlive, readWatchProcessRecord } from "./watch-process.js";

const execFileAsync = promisify(execFile);

export type ComponentName = "CLI" | "CLI on PATH" | "MCP" | "Watch" | "Hook" | "Shell guard";

export interface ComponentVersion {
  component: ComponentName;
  /** Which one, when there are several (client, pid…). */
  what: string;
  /** Undefined: it does not say. */
  version?: string;
  path?: string;
  /** SAME / DIFFERENT compared with this CLI; OUTDATED: started before the installed build was written; UNKNOWN: cannot be compared. */
  state: "SAME" | "DIFFERENT" | "OUTDATED" | "UNKNOWN";
  note?: string;
  fix?: string;
}

export interface ComponentVersionReport {
  cliVersion: string;
  components: ComponentVersion[];
  /** Every component that says its version runs this CLI's. */
  consistent: boolean;
}

/** The version of the @dev-guard/cli package a `dist/*.js` file belongs to. */
export function packageVersionOf(entry: string | undefined): string | undefined {
  if (!entry) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(dirname(realpathSync(entry))), "package.json"), "utf8")) as { name?: string; version?: string };
    return parsed.name === "@dev-guard/cli" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** The `dev-guard` a shell, a plugin launcher and the generated hooks start. */
function cliOnPath(env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const bin = join(dir, "dev-guard");
    if (dir && existsSync(bin)) {
      try {
        return realpathSync(bin);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export interface McpProcess {
  pid: number;
  startedAt?: string;
  entry: string;
  cwd?: string;
}

/** Running `dev-guard mcp` servers on this machine (`ps`, and `lsof` for where they run). */
export async function runningMcpServers(): Promise<McpProcess[] | undefined> {
  if (process.platform === "win32") return undefined;
  const listed = await execFileAsync("ps", ["-Awwo", "pid=,lstart=,command="], { timeout: 3000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } }).then((out) => out.stdout, () => undefined);
  if (listed === undefined) return undefined;
  const servers = parseMcpProcesses(listed);
  if (servers.length === 0) return servers;
  const places = await execFileAsync("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", servers.map((server) => server.pid).join(",")], { timeout: 3000 }).then((out) => out.stdout, (error: { stdout?: string }) => error.stdout ?? "");
  let pid = 0;
  for (const line of places.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const server = servers.find((entry) => entry.pid === pid);
      if (server) server.cwd = line.slice(1);
    }
  }
  return servers;
}

/** `ps -o pid=,lstart=,command=` lines of node processes running this CLI's `mcp` command. */
export function parseMcpProcesses(text: string): McpProcess[] {
  const out: McpProcess[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    // Its own arguments end the line, so a path with spaces stays whole.
    const command = match && /^\S*node\S*\s+(?:--?\S+\s+)*(\/.*?(?:\/dev-guard|\/dist\/index\.js))\s+mcp(?:\s|$)/.exec(match[3]!);
    if (!match || !command) continue;
    const started = new Date(match[2]!);
    out.push({ pid: Number(match[1]), entry: command[1]!, ...(Number.isNaN(started.getTime()) ? {} : { startedAt: started.toISOString() }) });
  }
  return out;
}

export interface ComponentVersionOptions {
  env?: NodeJS.ProcessEnv;
  homes?: AgentHomes;
  /** Test seam. */
  mcpServers?: McpProcess[];
}

export async function collectComponentVersions(root: string, options: ComponentVersionOptions = {}): Promise<ComponentVersionReport> {
  const env = options.env ?? process.env;
  const homes = options.homes ?? agentHomes(env);
  const own = installedBuild();
  const components: ComponentVersion[] = [];
  const add = (entry: Omit<ComponentVersion, "state"> & { state?: ComponentVersion["state"] }) => {
    const state = entry.state ?? (entry.version === undefined || entry.version === "UNKNOWN" ? "UNKNOWN" : entry.version === own.version ? "SAME" : "DIFFERENT");
    const { fix, ...rest } = entry;
    components.push({ ...rest, state, ...(fix && state !== "SAME" && state !== "UNKNOWN" ? { fix } : {}) });
  };
  add({ component: "CLI", what: "this command", version: own.version, path: own.module });

  const onPath = cliOnPath(env);
  const pathVersion = packageVersionOf(onPath);
  if (onPath) add({ component: "CLI on PATH", what: "used by plugins, hooks and new shells", version: pathVersion, path: onPath, fix: "Install the version you mean to use: npm install -g @dev-guard/cli@<version>." });

  const servers = options.mcpServers ?? (await runningMcpServers());
  if (servers === undefined) add({ component: "MCP", what: "running servers", note: "running processes cannot be listed here" });
  for (const server of servers ?? []) {
    const version = packageVersionOf(server.entry);
    const built = builtAt(server.entry);
    // Node loaded the files that were there at its start; they have been replaced since.
    const replaced = Boolean(server.startedAt && built && server.startedAt < built);
    add({
      component: "MCP",
      what: `pid ${server.pid}${server.cwd ? ` in ${server.cwd}` : ""}`,
      path: server.entry,
      ...(replaced ? { state: "OUTDATED" as const, note: `started ${server.startedAt}, before the installed build (${version ?? "unknown version"}, ${built}): it still runs the older one` } : { version }),
      fix: "Restart that agent session (it starts a new MCP server)."
    });
  }

  const record = await readWatchProcessRecord(root).catch(() => undefined);
  if (record && !record.stoppedAt && pidAlive(record.pid) !== false) add({ component: "Watch", what: `pid ${record.pid}`, version: record.cliVersion, path: record.build.module, fix: "Restart the watch for this project (dev-guard watch, or its LaunchAgent)." });

  const hooks = await readHookStates(root).catch(() => undefined);
  for (const client of ["claude", "codex"] as const) {
    const plugin = await readAgentPluginState(root, client, homes);
    const label = client === "claude" ? "Claude Code" : "Codex";
    const last = hooks?.[client === "claude" ? "claude.stop" : "codex.stop"].last;
    if (pluginServes(plugin)) {
      for (const install of plugin.installed) add({ component: "Hook", what: `${label} plugin (installed)`, version: install.version, fix: `Update the ${label} plugin to ${own.version} (docs/plugins.md), then restart the agent.` });
      const ran = last && / plugin_version=(\S+)/.exec(last)?.[1];
      if (ran && !plugin.installed.some((install) => install.version === ran)) add({ component: "Hook", what: `${label} plugin (last Stop that ran)`, version: ran, fix: `Restart ${label} so that it loads the installed plugin.` });
    }
    const script = fromRoot(root, `.devguard/hooks/${client}-stop.sh`);
    const configured = (await readFile(join(root, client === "claude" ? ".claude/settings.json" : ".codex/hooks.json"), "utf8").catch(() => "")).includes(`.devguard/hooks/${client}-stop.sh`);
    if (configured && existsSync(script)) add({ component: "Hook", what: `${label} project Stop hook`, version: pathVersion, path: script, note: "runs the dev-guard on PATH", fix: "Install the version you mean to use: npm install -g @dev-guard/cli@<version>." });
  }

  const guard = await dcShellGuardState(env);
  if (guard.installed) {
    const reinstall = "From your own terminal: dev-guard install-hooks --agent desktop-commander (rewrites only its block in .zshenv, after a backup).";
    if (guard.cliExists === false) add({ component: "Shell guard", what: guard.file, state: "OUTDATED", path: guard.cli, note: "points at a node or dev-guard that is gone: it is off", fix: reinstall });
    else add({ component: "Shell guard", what: guard.file, version: packageVersionOf(guard.cli), path: guard.cli, fix: reinstall });
  }
  return { cliVersion: own.version, components, consistent: !components.some((entry) => entry.state === "DIFFERENT" || entry.state === "OUTDATED") };
}

function builtAt(entry: string): string | undefined {
  try {
    return statSync(realpathSync(entry)).mtime.toISOString();
  } catch {
    return undefined;
  }
}

export function formatComponentVersions(report: ComponentVersionReport): string[] {
  const lines = [`Versions: ${report.consistent ? "every part that reports one runs" : "MISMATCH — not every part runs"} ${report.cliVersion}`];
  // Several agent sessions with the installed build are one fact.
  const current = report.components.filter((entry) => entry.component === "MCP" && entry.state === "SAME");
  const grouped = current.length > 1 ? { ...current[0]!, what: `${current.length} running servers, pids ${current.map((entry) => /^pid (\d+)/.exec(entry.what)?.[1]).join(", ")}` } : undefined;
  for (const entry of report.components.flatMap((item) => (!grouped || !current.includes(item) ? [item] : item === current[0] ? [grouped] : []))) {
    const mark = entry.state === "SAME" ? "ok  " : entry.state === "UNKNOWN" ? "?   " : "DIFF";
    lines.push(`- ${mark} ${entry.component} (${entry.what}): ${entry.version ?? (entry.state === "OUTDATED" ? "older build" : "version not known")}${entry.note ? ` — ${entry.note}` : ""}`);
    if (entry.fix) lines.push(`       fix: ${entry.fix}`);
  }
  return lines;
}
