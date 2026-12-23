/**
 * `dev-guard setup --plugin …` support (0.17): DevGuard's own project-level
 * agent entries next to a plugin, and their explicit removal.
 *
 * Only entries that are byte-for-byte what DevGuard writes are ever removed:
 * the `dev-guard` server in `.mcp.json` / `[mcp_servers.dev-guard]` in
 * `.codex/config.toml` with DevGuard's command, and Stop handlers whose
 * command is DevGuard's generated hook command. Every other server, hook,
 * key and table stays exactly as it was. A file that does not parse is left
 * alone and reported.
 */
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { claudeHookCommand, codexHookCommand } from "./hooks.js";
import { DEVGUARD_MCP_COMMAND, DEVGUARD_MCP_ARGS, replaceTomlTable } from "./mcp-setup.js";
import { DEVGUARD_MCP_SERVER, projectRegistersDevguardMcp, projectRunsDevguardStopHook, type PluginClient } from "./plugin-integration.js";

export interface ProjectEntry {
  client: PluginClient;
  kind: "mcp" | "stop-hook";
  file: string;
}

/** DevGuard's own project-level entries that would run next to the plugin's. */
export async function findDevguardProjectEntries(root: string, clients: readonly PluginClient[]): Promise<ProjectEntry[]> {
  const entries: ProjectEntry[] = [];
  for (const client of clients) {
    const mcp = await projectRegistersDevguardMcp(root, client);
    if (mcp.registered) entries.push({ client, kind: "mcp", file: mcp.file });
    const hook = await projectRunsDevguardStopHook(root, client);
    if (hook.file) entries.push({ client, kind: "stop-hook", file: hook.file });
  }
  return entries;
}

export interface PruneResult {
  removed: ProjectEntry[];
  kept: Array<ProjectEntry & { reason: string }>;
  trackedFiles: string[];
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readJson(path: string): Promise<{ value?: JsonObject; text?: string; error?: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return isObject(parsed) ? { value: parsed, text } : { error: "not a JSON object" };
  } catch {
    return { error: "not valid JSON" };
  }
}

/** Removes Stop handlers whose command is exactly `command`; empties are tidied away. */
function withoutStopHandler(config: JsonObject, command: string): { next: JsonObject; removed: boolean } {
  const hooks = isObject(config.hooks) ? { ...config.hooks } : undefined;
  if (!hooks || !Array.isArray(hooks.Stop)) return { next: config, removed: false };
  let removed = false;
  const groups = hooks.Stop.flatMap((group) => {
    if (!isObject(group) || !Array.isArray(group.hooks)) return [group];
    const kept = group.hooks.filter((handler) => {
      const match = isObject(handler) && handler.command === command;
      if (match) removed = true;
      return !match;
    });
    if (kept.length === group.hooks.length) return [group];
    return kept.length > 0 ? [{ ...group, hooks: kept }] : [];
  });
  if (!removed) return { next: config, removed: false };
  if (groups.length > 0) hooks.Stop = groups;
  else delete hooks.Stop;
  const next = { ...config };
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return { next, removed: true };
}

function gitTracked(root: string, file: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", file], { cwd: root, stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function pruneDevguardProjectEntries(root: string, clients: readonly PluginClient[]): Promise<PruneResult> {
  const result: PruneResult = { removed: [], kept: [], trackedFiles: [] };
  const touched = new Set<string>();
  for (const client of clients) {
    // MCP registration.
    if (client === "claude") {
      const path = join(root, ".mcp.json");
      const read = await readJson(path);
      const servers = read.value && isObject(read.value.mcpServers) ? read.value.mcpServers : undefined;
      if (read.error) result.kept.push({ client, kind: "mcp", file: ".mcp.json", reason: `${read.error}; left unchanged` });
      else if (servers && servers[DEVGUARD_MCP_SERVER] !== undefined) {
        if (JSON.stringify(servers[DEVGUARD_MCP_SERVER]) === JSON.stringify({ command: DEVGUARD_MCP_COMMAND, args: DEVGUARD_MCP_ARGS })) {
          const { [DEVGUARD_MCP_SERVER]: _removed, ...rest } = servers;
          await writeFile(path, `${JSON.stringify({ ...read.value, mcpServers: rest }, null, 2)}\n`, "utf8");
          result.removed.push({ client, kind: "mcp", file: ".mcp.json" });
          touched.add(".mcp.json");
        } else {
          result.kept.push({ client, kind: "mcp", file: ".mcp.json", reason: "the dev-guard server entry was changed by hand; left unchanged" });
        }
      }
    } else {
      const path = join(root, ".codex", "config.toml");
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text !== undefined) {
        const header = `[mcp_servers.${DEVGUARD_MCP_SERVER}]`;
        const ours = [header, `command = "${DEVGUARD_MCP_COMMAND}"`, `args = ${JSON.stringify(DEVGUARD_MCP_ARGS)}`];
        // Same table body as DevGuard writes → replaceTomlTable returns the text unchanged.
        const unchanged = replaceTomlTable(text, header, ours);
        if (unchanged !== undefined) {
          if (unchanged === text) {
            const stripped = replaceTomlTable(text, header, []) ?? text;
            await writeFile(path, stripped.replace(/\n{3,}/g, "\n\n"), "utf8");
            result.removed.push({ client, kind: "mcp", file: ".codex/config.toml" });
            touched.add(".codex/config.toml");
          } else {
            result.kept.push({ client, kind: "mcp", file: ".codex/config.toml", reason: "the [mcp_servers.dev-guard] table was changed by hand; left unchanged" });
          }
        }
      }
    }
    // Stop hook registration.
    const command = client === "claude" ? claudeHookCommand : codexHookCommand;
    const files = client === "claude" ? [".claude/settings.json", ".claude/settings.local.json"] : [".codex/hooks.json"];
    for (const file of files) {
      const read = await readJson(join(root, file));
      if (read.error) {
        result.kept.push({ client, kind: "stop-hook", file, reason: `${read.error}; left unchanged` });
        continue;
      }
      if (!read.value) continue;
      const { next, removed } = withoutStopHandler(read.value, command);
      if (!removed) continue;
      await writeFile(join(root, file), `${JSON.stringify(next, null, 2)}\n`, "utf8");
      result.removed.push({ client, kind: "stop-hook", file });
      touched.add(file);
    }
  }
  result.trackedFiles = [...touched].filter((file) => gitTracked(root, file));
  return result;
}
