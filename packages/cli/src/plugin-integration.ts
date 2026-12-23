/**
 * Agent plugins (0.17): the Claude Code and Codex plugins in `plugins/` are
 * thin launchers. They carry no analyzer, ledger or policy of their own: they
 * find this CLI and call two entry points, `dev-guard mcp --workspace <client>`
 * and `dev-guard hook plugin-stop --client <client>`. Everything they record
 * goes through the same engine, into the same `.devguard/` of the project the
 * agent works in — never into the plugin's install directory.
 *
 * This module holds what those entry points and `dev-guard setup` share:
 * - which agents a project serves through a plugin (`.devguard/config.json`
 *   → `integrations`), so setup/watch stop writing project-level MCP and Stop
 *   hook entries that would run a second time next to the plugin's;
 * - detection of DevGuard's own project-level entries (and only those), for
 *   the plugin Stop hook's "defer to the project hook" rule and for pruning;
 * - the Codex workspace lookup: a Codex plugin MCP server runs in the plugin
 *   cache directory with no project in its environment, and Codex sends no
 *   MCP roots. Each tool call's `_meta.threadId` is observed, and the thread's
 *   rollout file records the working directory (session_meta.cwd).
 */
import { existsSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fromRoot, readJsonFile, writeTextFile } from "./fs.js";
import { devguardPaths } from "./paths.js";
import { codexSessionsDir } from "./thread-ownership.js";

/** Bumped only when the launcher ↔ CLI interface changes incompatibly. */
export const PLUGIN_PROTOCOL = 1;

export type PluginClient = "claude" | "codex";
export const PLUGIN_CLIENTS: readonly PluginClient[] = ["claude", "codex"];
export type IntegrationMode = "project" | "plugin";
export type Integrations = Partial<Record<PluginClient, IntegrationMode>>;

/** What DevGuard writes into project agent configs (see mcp-setup.ts / hooks.ts). */
export const DEVGUARD_MCP_SERVER = "dev-guard";
const CLAUDE_STOP_SCRIPT = ".devguard/hooks/claude-stop.sh";
const CODEX_STOP_SCRIPT = ".devguard/hooks/codex-stop.sh";

/**
 * `--plugin-protocol <n>`: the launcher states which interface it speaks.
 * A newer protocol than this CLI knows is refused with the update to run;
 * an older or absent one is fine (the CLI keeps older protocols working).
 */
export function checkPluginProtocol(argv: readonly string[]): string | undefined {
  const index = argv.indexOf("--plugin-protocol");
  if (index === -1) return undefined;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 1) return `--plugin-protocol must be a positive integer (got ${argv[index + 1] ?? "nothing"}).`;
  if (value > PLUGIN_PROTOCOL) {
    return `this dev-guard speaks plugin protocol ${PLUGIN_PROTOCOL}, but the DevGuard plugin needs protocol ${value}. Update the CLI: npm install -g @dev-guard/cli@next (or the version the plugin names).`;
  }
  return undefined;
}

export function isPluginClient(value: string | undefined): value is PluginClient {
  return value === "claude" || value === "codex";
}

/** `--plugin claude,codex` / `all`. Unknown names are returned in `invalid`. */
export function parsePluginClients(value: string | undefined): { clients: PluginClient[]; invalid: string[] } {
  const words = (value ?? "").split(",").map((word) => word.trim().toLowerCase()).filter(Boolean);
  const clients = new Set<PluginClient>();
  const invalid: string[] = [];
  for (const word of words) {
    if (word === "all") PLUGIN_CLIENTS.forEach((client) => clients.add(client));
    else if (word === "claude" || word === "claude-code") clients.add("claude");
    else if (word === "codex") clients.add("codex");
    else invalid.push(word);
  }
  return { clients: [...clients], invalid };
}

interface ConfigWithIntegrations {
  integrations?: unknown;
  [key: string]: unknown;
}

export async function readIntegrations(root: string): Promise<Integrations> {
  const config = await readJsonFile<ConfigWithIntegrations>(fromRoot(root, devguardPaths.config), {});
  const raw = config && typeof config === "object" ? config.integrations : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Integrations = {};
  for (const client of PLUGIN_CLIENTS) {
    const mode = (raw as Record<string, unknown>)[client];
    if (mode === "plugin" || mode === "project") result[client] = mode;
  }
  return result;
}

export function servedByPlugin(integrations: Integrations, client: PluginClient): boolean {
  return integrations[client] === "plugin";
}

/**
 * Sets `integrations` in `.devguard/config.json`, keeping every other key
 * byte-for-byte as parsed. A config file that exists but does not parse is
 * left alone (the caller reports it) rather than replaced.
 */
export async function writeIntegrations(root: string, changes: Integrations): Promise<{ changed: boolean; integrations: Integrations }> {
  const path = fromRoot(root, devguardPaths.config);
  let current: ConfigWithIntegrations = {};
  if (existsSync(path)) {
    const text = await readFile(path, "utf8");
    if (text.trim()) {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${devguardPaths.config} is not a JSON object; left unchanged.`);
      current = parsed as ConfigWithIntegrations;
    }
  }
  const before = await readIntegrations(root);
  const next: Integrations = { ...before };
  for (const client of PLUGIN_CLIENTS) {
    const mode = changes[client];
    if (mode === "project") delete next[client];
    else if (mode === "plugin") next[client] = "plugin";
  }
  const changed = PLUGIN_CLIENTS.some((client) => (before[client] ?? "project") !== (next[client] ?? "project"));
  if (!changed) return { changed: false, integrations: next };
  const { integrations: _previous, ...rest } = current;
  const written = Object.keys(next).length > 0 ? { ...rest, integrations: next } : rest;
  await writeTextFile(path, `${JSON.stringify(written, null, 2)}\n`);
  return { changed: true, integrations: next };
}

// --- DevGuard's own project-level entries --------------------------------

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readJsonObject(path: string): Promise<JsonObject | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Stop handler commands in a Claude/Codex hooks object (`{ hooks: { Stop: [...] } }`). */
function stopCommands(config: JsonObject | undefined): string[] {
  const hooks = config && isObject(config.hooks) ? config.hooks : undefined;
  const groups = hooks && Array.isArray(hooks.Stop) ? hooks.Stop : [];
  const commands: string[] = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks)) continue;
    for (const handler of group.hooks) {
      if (isObject(handler) && typeof handler.command === "string") commands.push(handler.command);
    }
  }
  return commands;
}

export const projectHookFiles: Record<PluginClient, string[]> = {
  claude: [".claude/settings.json", ".claude/settings.local.json"],
  codex: [".codex/hooks.json"]
};

/**
 * True when the project's own agent config already runs DevGuard's generated
 * Stop hook script for this client — the plugin's Stop hook then defers, so
 * one Stop produces one completion run. Only entries pointing at DevGuard's
 * own script count; a user's other Stop hooks are irrelevant here.
 */
export async function projectRunsDevguardStopHook(root: string, client: PluginClient): Promise<{ registered: boolean; file?: string }> {
  const script = client === "claude" ? CLAUDE_STOP_SCRIPT : CODEX_STOP_SCRIPT;
  for (const file of projectHookFiles[client]) {
    const commands = stopCommands(await readJsonObject(join(root, file)));
    if (commands.some((command) => command.includes(script))) {
      return { registered: existsSync(join(root, script)), file };
    }
  }
  return { registered: false };
}

/** DevGuard's own project-level MCP registration for this client, if any. */
export async function projectRegistersDevguardMcp(root: string, client: PluginClient): Promise<{ registered: boolean; file: string }> {
  if (client === "claude") {
    const config = await readJsonObject(join(root, ".mcp.json"));
    const servers = config && isObject(config.mcpServers) ? config.mcpServers : undefined;
    return { registered: Boolean(servers && servers[DEVGUARD_MCP_SERVER]), file: ".mcp.json" };
  }
  const text = await readFile(join(root, ".codex", "config.toml"), "utf8").catch(() => "");
  return { registered: text.split("\n").some((line) => line.trim() === `[mcp_servers.${DEVGUARD_MCP_SERVER}]`), file: ".codex/config.toml" };
}

// --- Codex workspace from the thread's rollout ----------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Day folders scanned for a thread's rollout (newest first). */
const ROLLOUT_DAY_SCAN_LIMIT = 400;
const SESSION_META_READ_BYTES = 64 * 1024;
const workspaceCache = new Map<string, string>();

/**
 * The working directory Codex recorded for `threadId` (first line of
 * `sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`, `session_meta`).
 * Undefined when the id is not a UUID, the rollout does not exist (an
 * ephemeral thread, another CODEX_HOME) or its first line has no cwd.
 */
export async function codexThreadWorkspace(threadId: string | undefined, options: { sessionsDir?: string } = {}): Promise<string | undefined> {
  const id = threadId?.trim().toLowerCase();
  if (!id || !UUID.test(id)) return undefined;
  const sessionsDir = options.sessionsDir ?? codexSessionsDir();
  const cacheKey = `${sessionsDir}\u0000${id}`;
  const cached = workspaceCache.get(cacheKey);
  if (cached) return cached;
  const file = await findRollout(sessionsDir, id);
  if (!file) return undefined;
  const cwd = await sessionMetaCwd(file);
  if (cwd) workspaceCache.set(cacheKey, cwd);
  return cwd;
}

async function sortedDirs(dir: string, pattern: RegExp): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => pattern.test(name)).sort().reverse();
}

async function findRollout(sessionsDir: string, id: string): Promise<string | undefined> {
  const suffix = `-${id}.jsonl`;
  let scanned = 0;
  for (const year of await sortedDirs(sessionsDir, /^\d{4}$/)) {
    for (const month of await sortedDirs(join(sessionsDir, year), /^\d{2}$/)) {
      for (const day of await sortedDirs(join(sessionsDir, year, month), /^\d{2}$/)) {
        if (++scanned > ROLLOUT_DAY_SCAN_LIMIT) return undefined;
        const dir = join(sessionsDir, year, month, day);
        const names = await readdir(dir).catch(() => [] as string[]);
        const match = names.find((name) => name.startsWith("rollout-") && name.toLowerCase().endsWith(suffix));
        if (match) return join(dir, match);
      }
    }
  }
  return undefined;
}

async function sessionMetaCwd(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(Math.min(SESSION_META_READ_BYTES, info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    const first = newline >= 0 ? text.slice(0, newline) : text;
    const parsed = JSON.parse(first) as { type?: unknown; payload?: { cwd?: unknown } };
    const cwd = parsed.payload?.cwd;
    return typeof cwd === "string" && cwd.trim() ? cwd : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** Thread id from an MCP request `_meta` (Codex sends `{ threadId }`). */
export function threadIdFromMeta(meta: unknown): string | undefined {
  if (!isObject(meta)) return undefined;
  const value = meta.threadId ?? meta.thread_id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
