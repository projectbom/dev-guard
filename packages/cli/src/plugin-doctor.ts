/**
 * `dev-guard doctor --plugin [--json]` (0.17): the DevGuard agent plugins as
 * seen from this project. Read-only: it reads the project's own files and,
 * to say whether a plugin is installed, the agents' plugin registries
 * (`~/.claude/plugins/installed_plugins.json`, `~/.codex/config.toml`
 * `[plugins."dev-guard@…"]`) — never writes them.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readHookStates } from "./hooks.js";
import { PLUGIN_CLIENTS, PLUGIN_PROTOCOL, readIntegrations, type PluginClient } from "./plugin-integration.js";
import { findDevguardProjectEntries } from "./plugin-setup.js";
import { fromRoot } from "./fs.js";
import { devguardPaths } from "./paths.js";

export type PluginFindingLevel = "OK" | "WARN" | "INFO";

export interface PluginClientReport {
  client: PluginClient;
  /** How this project serves the agent: through the plugin or project-level entries. */
  integration: "plugin" | "project";
  /** Installed DevGuard plugin(s) for this agent on this machine (id → version), from the agent's registry. */
  installed: Array<{ id: string; version?: string; scope?: string }>;
  projectEntries: Array<{ kind: "mcp" | "stop-hook"; file: string }>;
  /** Last Stop recorded by the plugin's hook in this project (hook-state line), if any. */
  lastPluginStop?: string;
  findings: Array<{ level: PluginFindingLevel; message: string; fix?: string }>;
}

export interface PluginDoctorReport {
  root: string;
  setUp: boolean;
  cliVersion: string;
  pluginProtocol: number;
  clients: PluginClientReport[];
}

async function claudeInstalled(env: NodeJS.ProcessEnv): Promise<PluginClientReport["installed"]> {
  const base = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  try {
    const parsed = JSON.parse(await readFile(join(base, "plugins", "installed_plugins.json"), "utf8")) as { plugins?: Record<string, Array<{ version?: string; scope?: string }>> };
    return Object.entries(parsed.plugins ?? {})
      .filter(([id]) => id.startsWith("dev-guard@"))
      .flatMap(([id, installs]) => (Array.isArray(installs) ? installs : []).map((install) => ({ id, ...(install.version ? { version: install.version } : {}), ...(install.scope ? { scope: install.scope } : {}) })));
  } catch {
    return [];
  }
}

async function codexInstalled(env: NodeJS.ProcessEnv): Promise<PluginClientReport["installed"]> {
  const base = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const text = await readFile(join(base, "config.toml"), "utf8").catch(() => "");
  const found: PluginClientReport["installed"] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\[plugins\."(dev-guard@[^"]+)"\]\s*$/.exec(lines[i]!.trim());
    if (!match) continue;
    let enabled = true;
    for (let j = i + 1; j < lines.length && !lines[j]!.startsWith("["); j += 1) {
      if (/^enabled\s*=\s*false\b/.test(lines[j]!.trim())) enabled = false;
    }
    if (enabled) found.push({ id: match[1]!, scope: "user" });
  }
  return found;
}

export async function buildPluginDoctorReport(root: string, cliVersion: string, env: NodeJS.ProcessEnv = process.env): Promise<PluginDoctorReport> {
  const setUp = existsSync(fromRoot(root, devguardPaths.config));
  const integrations = setUp ? await readIntegrations(root) : {};
  const states = setUp ? await readHookStates(root) : undefined;
  const clients: PluginClientReport[] = [];
  for (const client of PLUGIN_CLIENTS) {
    const integration = integrations[client] === "plugin" ? "plugin" : "project";
    const installed = client === "claude" ? await claudeInstalled(env) : await codexInstalled(env);
    const projectEntries = setUp ? (await findDevguardProjectEntries(root, [client])).map(({ kind, file }) => ({ kind, file })) : [];
    const last = states?.[client === "claude" ? "claude.stop" : "codex.stop"].last;
    const lastPluginStop = last && / via=plugin\b/.test(last) ? last : undefined;
    const findings: PluginClientReport["findings"] = [];
    const label = client === "claude" ? "Claude Code" : "Codex";
    if (!setUp) {
      findings.push({ level: "INFO", message: "This directory is not set up for DevGuard; the plugin stays inactive here (it writes nothing).", fix: `dev-guard setup --plugin ${client}` });
    } else if (installed.length > 0 && integration === "project") {
      const mcp = projectEntries.some((entry) => entry.kind === "mcp");
      findings.push({
        level: mcp ? "WARN" : "INFO",
        message: `The DevGuard plugin for ${label} is installed, but this project is set up with project-level entries${mcp ? ": the agent sees DevGuard's tools from both (same project, same ledger)" : ""}. The plugin's Stop hook defers to the project's.`,
        fix: `dev-guard setup --plugin ${client} --prune-project-entries`
      });
    } else if (integration === "plugin" && installed.length === 0) {
      findings.push({ level: "WARN", message: `This project expects the DevGuard plugin for ${label}, but it is not installed for this user: ${label} has no DevGuard MCP server or Stop hook here.`, fix: client === "claude" ? "claude plugin install dev-guard@dev-guard (see docs/plugins.md), or dev-guard setup --no-plugin" : "codex plugin add dev-guard@dev-guard (see docs/plugins.md), or dev-guard setup --no-plugin" });
    } else if (integration === "plugin" && projectEntries.length > 0) {
      findings.push({ level: "WARN", message: `DevGuard's own project entries for ${label} still exist next to the plugin (${projectEntries.map((entry) => entry.file).join(", ")}).`, fix: `dev-guard setup --plugin ${client} --prune-project-entries` });
    } else if (integration === "plugin") {
      findings.push({ level: "OK", message: `${label} is served by the DevGuard plugin${lastPluginStop ? "; its Stop hook has run in this project" : "; no plugin Stop recorded here yet"}.` });
    }
    if (client === "codex" && integration === "plugin" && !lastPluginStop) {
      findings.push({ level: "INFO", message: "Codex runs plugin hooks only after you trust them: open Codex and review the DevGuard Stop hook in /hooks." });
    }
    clients.push({ client, integration, installed, projectEntries, ...(lastPluginStop ? { lastPluginStop } : {}), findings });
  }
  return { root, setUp, cliVersion, pluginProtocol: PLUGIN_PROTOCOL, clients };
}

export function formatPluginDoctorReport(report: PluginDoctorReport): string {
  const lines = ["DevGuard plugin doctor", `  project:  ${report.root}${report.setUp ? "" : " (not set up)"}`, `  CLI:      ${report.cliVersion} (plugin protocol ${report.pluginProtocol})`];
  for (const client of report.clients) {
    const label = client.client === "claude" ? "Claude Code" : "Codex";
    lines.push("", `${label}`);
    lines.push(`  integration:     ${client.integration === "plugin" ? "plugin" : "project-level entries"}`);
    lines.push(`  plugin installed: ${client.installed.length > 0 ? client.installed.map((install) => `${install.id}${install.version ? ` ${install.version}` : ""}${install.scope ? ` (${install.scope})` : ""}`).join(", ") : "no"}`);
    if (client.projectEntries.length > 0) lines.push(`  project entries: ${client.projectEntries.map((entry) => `${entry.file} (${entry.kind})`).join(", ")}`);
    if (client.lastPluginStop) lines.push(`  last plugin Stop: ${client.lastPluginStop.replace(/^timestamp=(\S+).*status=(\S+).*$/, "$1 $2")}`);
    for (const finding of client.findings) {
      lines.push(`  ${finding.level === "OK" ? "OK  " : finding.level === "WARN" ? "WARN" : "INFO"} ${finding.message}`);
      if (finding.fix) lines.push(`       fix: ${finding.fix}`);
    }
  }
  return lines.join("\n");
}
