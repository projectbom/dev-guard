/**
 * `dev-guard doctor --plugin [--json]`: the DevGuard agent plugins as seen
 * from this project — installed, enabled here, hook trusted, last run — and
 * the version of every DevGuard part. Read-only: the project's own files and
 * the agents' plugin files (agent-plugin-state.ts), never written.
 */
import { existsSync } from "node:fs";
import { agentHomes, pluginServes, readAgentPluginState, type AgentPluginState } from "./agent-plugin-state.js";
import { collectComponentVersions, formatComponentVersions, type ComponentVersionReport } from "./component-versions.js";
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
  /** Enabled for this project, and the file that says so. */
  enabled: AgentPluginState["enabled"];
  enabledBy?: string;
  hookTrust: AgentPluginState["hookTrust"];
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
  versions: ComponentVersionReport;
}

export async function buildPluginDoctorReport(root: string, cliVersion: string, env: NodeJS.ProcessEnv = process.env): Promise<PluginDoctorReport> {
  const setUp = existsSync(fromRoot(root, devguardPaths.config));
  const integrations = setUp ? await readIntegrations(root) : {};
  const states = setUp ? await readHookStates(root) : undefined;
  const clients: PluginClientReport[] = [];
  const homes = agentHomes(env);
  for (const client of PLUGIN_CLIENTS) {
    const integration = integrations[client] === "plugin" ? "plugin" : "project";
    const plugin = await readAgentPluginState(root, client, homes);
    const { installed } = plugin;
    const serves = pluginServes(plugin);
    const projectEntries = setUp ? (await findDevguardProjectEntries(root, [client])).map(({ kind, file }) => ({ kind, file })) : [];
    const last = states?.[client === "claude" ? "claude.stop" : "codex.stop"].last;
    const lastPluginStop = last && / via=plugin\b/.test(last) ? last : undefined;
    const findings: PluginClientReport["findings"] = [];
    const label = client === "claude" ? "Claude Code" : "Codex";
    if (!setUp) {
      findings.push({ level: "INFO", message: "This directory is not set up for DevGuard; the plugin stays inactive here (it writes nothing).", fix: `dev-guard setup --plugin ${client}` });
    } else if (serves && integration === "project") {
      const mcp = projectEntries.some((entry) => entry.kind === "mcp");
      findings.push({
        level: mcp ? "WARN" : "INFO",
        message: `The DevGuard plugin for ${label} is installed and on here, but this project is set up with project-level entries${mcp ? ": the agent sees DevGuard's tools from both (same project, same ledger)" : ""}. The plugin's Stop hook defers to the project's.`,
        fix: `dev-guard setup --plugin ${client} --prune-project-entries`
      });
    } else if (integration === "plugin" && installed.length === 0) {
      findings.push({ level: "WARN", message: `This project expects the DevGuard plugin for ${label}, but it is not installed for ${client === "claude" ? "this project" : "this user"}: ${label} has no DevGuard MCP server or Stop hook here.`, fix: client === "claude" ? "claude plugin install dev-guard@dev-guard (see docs/plugins.md), or dev-guard setup --no-plugin" : "codex plugin add dev-guard@dev-guard (see docs/plugins.md), or dev-guard setup --no-plugin" });
    } else if (integration === "plugin" && !serves) {
      findings.push({ level: "WARN", message: `The DevGuard plugin for ${label} is installed but turned off for this project (${plugin.enabledBy}): ${label} has no DevGuard MCP server or Stop hook here.`, fix: client === "claude" ? "claude plugin enable dev-guard@dev-guard" : `Set enabled = true under [plugins."${installed[0]!.id}"] in the project's .codex/config.toml (trusted project), or in Codex's own config.toml.` });
    } else if (integration === "plugin" && projectEntries.length > 0) {
      findings.push({ level: "WARN", message: `DevGuard's own project entries for ${label} still exist next to the plugin (${projectEntries.map((entry) => entry.file).join(", ")}).`, fix: `dev-guard setup --plugin ${client} --prune-project-entries` });
    } else if (integration === "plugin") {
      findings.push({ level: "OK", message: `${label} is served by the DevGuard plugin${lastPluginStop ? "; its Stop hook has run in this project" : "; no plugin Stop recorded here yet"}.` });
    }
    if (setUp && plugin.ignored) findings.push({ level: "WARN", message: `${plugin.ignored}.`, fix: "Trust this project in Codex, or set the plugin in Codex's own config.toml." });
    if (client === "codex" && integration === "plugin" && serves) {
      if (plugin.hookTrust === "DISABLED") findings.push({ level: "WARN", message: "The plugin's Stop hook is turned off in Codex: completions are not recorded.", fix: "Turn it on in Codex with /hooks." });
      else if (plugin.hookTrust === "NOT_RECORDED") findings.push({ level: lastPluginStop ? "INFO" : "WARN", message: "Codex runs plugin hooks only after you trust them, and no trust is recorded for the DevGuard Stop hook.", fix: "Open Codex and review the DevGuard Stop hook in /hooks." });
    }
    clients.push({ client, integration, installed, enabled: plugin.enabled, ...(plugin.enabledBy ? { enabledBy: plugin.enabledBy } : {}), hookTrust: plugin.hookTrust, projectEntries, ...(lastPluginStop ? { lastPluginStop } : {}), findings });
  }
  return { root, setUp, cliVersion, pluginProtocol: PLUGIN_PROTOCOL, clients, versions: await collectComponentVersions(root, { env, homes }) };
}

export function formatPluginDoctorReport(report: PluginDoctorReport): string {
  const lines = ["DevGuard plugin doctor", `  project:  ${report.root}${report.setUp ? "" : " (not set up)"}`, `  CLI:      ${report.cliVersion} (plugin protocol ${report.pluginProtocol})`];
  for (const client of report.clients) {
    const label = client.client === "claude" ? "Claude Code" : "Codex";
    lines.push("", `${label}`);
    lines.push(`  integration:     ${client.integration === "plugin" ? "plugin" : "project-level entries"}`);
    lines.push(`  plugin installed: ${client.installed.length > 0 ? client.installed.map((install) => `${install.id}${install.version ? ` ${install.version}` : ""}${install.scope ? ` (${install.scope})` : ""}`).join(", ") : "no"}`);
    if (client.installed.length > 0) lines.push(`  enabled here:    ${client.enabled === "UNKNOWN" ? "no setting found" : client.enabled.toLowerCase()}${client.enabledBy ? ` (${client.enabledBy})` : ""}`);
    if (client.client === "codex" && client.installed.length > 0) lines.push(`  Stop hook trust: ${client.hookTrust === "RECORDED" ? "recorded (Codex checks it against the hook when it runs)" : client.hookTrust === "DISABLED" ? "turned off in Codex" : "not recorded"}`);
    if (client.projectEntries.length > 0) lines.push(`  project entries: ${client.projectEntries.map((entry) => `${entry.file} (${entry.kind})`).join(", ")}`);
    if (client.lastPluginStop) lines.push(`  last plugin Stop: ${client.lastPluginStop.replace(/^timestamp=(\S+).*status=(\S+).*$/, "$1 $2")}`);
    for (const finding of client.findings) {
      lines.push(`  ${finding.level === "OK" ? "OK  " : finding.level === "WARN" ? "WARN" : "INFO"} ${finding.message}`);
      if (finding.fix) lines.push(`       fix: ${finding.fix}`);
    }
  }
  lines.push("", ...formatComponentVersions(report.versions));
  return lines.join("\n");
}
