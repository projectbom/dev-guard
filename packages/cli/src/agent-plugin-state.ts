/**
 * What the agents' own files say about the DevGuard plugin for one project:
 * installed (its files are there, which version), enabled (user setting,
 * then the project's), and — Codex — whether its Stop hook was trusted.
 * Four different facts: an installed plugin may be off, an enabled one's
 * hook may never run. Read-only.
 */
import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginClient } from "./plugin-integration.js";

export interface AgentPluginState {
  client: PluginClient;
  installed: Array<{ id: string; version?: string; scope?: string }>;
  /** For this project. "UNKNOWN": installed, and no setting says either way. */
  enabled: "YES" | "NO" | "UNKNOWN";
  /** The file whose setting decided `enabled`. */
  enabledBy?: string;
  /** A project setting the agent does not read, and why. */
  ignored?: string;
  /** Codex: a trusted hash is recorded for the plugin's Stop hook (Codex compares it with the hook when it runs). Claude Code has no such step. */
  hookTrust: "RECORDED" | "NOT_RECORDED" | "DISABLED" | "NOT_APPLICABLE";
}

/** The plugin serves this project as far as its files tell. */
export function pluginServes(state: AgentPluginState): boolean {
  return state.installed.length > 0 && state.enabled !== "NO";
}

export interface AgentHomes {
  claude: string;
  codex: string;
}

export function agentHomes(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME?.trim() || homedir()): AgentHomes {
  return { claude: env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), codex: env.CODEX_HOME?.trim() || join(home, ".codex") };
}

const PLUGIN_ID = /^dev-guard@/;

/** `[a."b c".d]` tables with their plain `key = value` lines (values as written). Enough for the settings read here. */
function tomlTables(text: string): Map<string, Map<string, string>> {
  const tables = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^[\]].*)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      const parts = [...header[1]!.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s."']+)/g)].map((part) => part[1] ?? part[2] ?? part[3] ?? "");
      const key = parts.join("\u0000");
      current = tables.get(key) ?? new Map();
      tables.set(key, current);
      continue;
    }
    if (line.startsWith("[")) {
      current = undefined;
      continue;
    }
    const entry = /^([A-Za-z0-9_-]+)\s*=\s*([^#]*)/.exec(line);
    if (entry && current) current.set(entry[1]!, entry[2]!.trim());
  }
  return tables;
}

const text = (path: string) => readFile(path, "utf8").catch(() => "");
const real = (path: string) => realpath(path).catch(() => resolve(path));
const dirs = (path: string) => readdir(path, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(), () => [] as string[]);

async function json(path: string): Promise<Record<string, unknown>> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function readAgentPluginState(root: string, client: PluginClient, homes: AgentHomes = agentHomes()): Promise<AgentPluginState> {
  return client === "claude" ? readClaude(root, homes.claude) : readCodex(root, homes.codex);
}

async function readClaude(root: string, home: string): Promise<AgentPluginState> {
  const projectRoot = await real(root);
  const registry = (await json(join(home, "plugins", "installed_plugins.json"))).plugins as Record<string, unknown> | undefined;
  const installed: AgentPluginState["installed"] = [];
  for (const [id, installs] of Object.entries(registry ?? {})) {
    if (!PLUGIN_ID.test(id) || !Array.isArray(installs)) continue;
    for (const install of installs as Array<{ version?: string; scope?: string; projectPath?: string }>) {
      // A project- or local-scope install serves the project it was made in.
      if (install.projectPath && (await real(install.projectPath)) !== projectRoot) continue;
      installed.push({ id, ...(install.version ? { version: install.version } : {}), ...(install.scope ? { scope: install.scope } : {}) });
    }
  }
  let enabled: AgentPluginState["enabled"] = "UNKNOWN";
  let enabledBy: string | undefined;
  // Lowest precedence first: user, project, local.
  for (const file of [join(home, "settings.json"), join(root, ".claude/settings.json"), join(root, ".claude/settings.local.json")]) {
    const plugins = (await json(file)).enabledPlugins as Record<string, unknown> | undefined;
    for (const [id, value] of Object.entries(plugins ?? {})) {
      if (!PLUGIN_ID.test(id) || typeof value !== "boolean" || (installed.length > 0 && !installed.some((install) => install.id === id))) continue;
      enabled = value ? "YES" : "NO";
      enabledBy = file;
    }
  }
  return { client: "claude", installed, enabled, ...(enabledBy ? { enabledBy } : {}), hookTrust: "NOT_APPLICABLE" };
}

async function readCodex(root: string, home: string): Promise<AgentPluginState> {
  const projectRoot = await real(root);
  const userFile = join(home, "config.toml");
  const projectFile = join(root, ".codex", "config.toml");
  const [user, project] = (await Promise.all([text(userFile), text(projectFile)])).map(tomlTables) as [Map<string, Map<string, string>>, Map<string, Map<string, string>>];
  // Installed: the plugin's files in Codex's cache (`<marketplace>/<plugin>/<version>`).
  const installed: AgentPluginState["installed"] = [];
  const cache = join(home, "plugins", "cache");
  for (const marketplace of await dirs(cache)) {
    for (const version of await dirs(join(cache, marketplace, "dev-guard"))) installed.push({ id: `dev-guard@${marketplace}`, version, scope: "user" });
  }
  const setting = (tables: Map<string, Map<string, string>>) => {
    for (const [key, table] of tables) {
      const [kind, id, ...rest] = key.split("\u0000");
      if (kind === "plugins" && id && PLUGIN_ID.test(id) && rest.length === 0) return { id, enabled: table.get("enabled") !== "false" };
    }
    return undefined;
  };
  // Codex reads a project's own config only once the project is trusted.
  let trust: string | undefined;
  for (const [key, table] of user) {
    const [kind, path, ...rest] = key.split("\u0000");
    if (kind === "projects" && path && rest.length === 0 && (await real(path)) === projectRoot) trust = table.get("trust_level")?.replace(/^["']|["']$/g, "");
  }
  const [byUser, byProject] = [setting(user), setting(project)];
  const applied = byProject && trust === "trusted" ? { ...byProject, file: projectFile } : byUser ? { ...byUser, file: userFile } : undefined;
  // A Codex that keeps its cache elsewhere: a plugin its config names is installed as far as can be told.
  const named = applied?.enabled ? applied.id : undefined;
  if (installed.length === 0 && named) installed.push({ id: named, scope: "user" });
  let hookTrust: AgentPluginState["hookTrust"] = "NOT_RECORDED";
  for (const [key, table] of user) {
    const [kind, state, id] = key.split("\u0000");
    if (kind !== "hooks" || state !== "state" || !id || !PLUGIN_ID.test(id) || !/:stop:/.test(id)) continue;
    if (table.get("enabled") === "false") hookTrust = "DISABLED";
    else if (table.get("trusted_hash")) hookTrust = "RECORDED";
  }
  return {
    client: "codex",
    installed,
    enabled: applied ? (applied.enabled ? "YES" : "NO") : "UNKNOWN",
    ...(applied ? { enabledBy: applied.file } : {}),
    ...(byProject && trust !== "trusted" ? { ignored: `${projectFile} ${byProject.enabled ? "enables" : "disables"} the plugin, but Codex reads it only for a trusted project${trust ? ` (this one is "${trust}")` : ""}` } : {}),
    hookTrust
  };
}
