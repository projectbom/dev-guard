/**
 * MCP binding diagnostics (0.15): `dev-guard doctor --mcp`.
 *
 * A DevGuard MCP server records into exactly one project: the directory it
 * was started in, or the one `--project` names. Each client decides that
 * directory from its own configuration, so a registration copied from
 * another project, or a user-level registration pinned with `--project`,
 * silently sends every task of one workspace into another project's ledger
 * (context mixing across projects). The server itself is fail-closed for a
 * request naming a different root, but it cannot see a registration that
 * points it at the wrong project from the start.
 *
 * This module reads the registrations (never writes them), resolves the
 * project each one records into, and reports what is wrong with the fix.
 */
import { agentHomes, pluginServes, readAgentPluginState, type AgentPluginState } from "./agent-plugin-state.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type McpClient = "claude-code" | "codex" | "claude-desktop";
export type McpScope = "project" | "user";
export type McpFindingLevel = "ERROR" | "WARN" | "OK";

export interface McpRegistration {
  client: McpClient;
  scope: McpScope;
  /** Config file the entry was read from (absolute). */
  source: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  /** The project this server records into; "WORKSPACE" when the client's workspace decides it. */
  target: string | "WORKSPACE";
}

export interface McpFinding {
  level: McpFindingLevel;
  code: "CROSS_PROJECT" | "USER_LEVEL_PINNED" | "TARGET_MISSING" | "TARGET_NOT_DEVGUARD" | "SHADOWED" | "NOT_REGISTERED" | "DEV_CHECKOUT" | "BOUND_HERE" | "PLUGIN";
  client?: McpClient;
  source?: string;
  message: string;
  fix?: string;
}

export interface McpBindingReport {
  root: string;
  registrations: McpRegistration[];
  findings: McpFinding[];
  /** The dev-guard build this process runs, and whether it is a development checkout. */
  build: { module: string; devCheckout?: string };
  ok: boolean;
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isDevguardServer(command: string, args: readonly string[]): boolean {
  const all = [command, ...args].join(" ");
  return /(^|[\s/\\])dev-guard(\.js)?(\s|$)/.test(all) || /@dev-guard\/cli/.test(all) || /packages\/cli\/dist\/index\.js/.test(all);
}

function projectFlag(args: readonly string[]): string | undefined {
  const index = args.indexOf("--project");
  if (index >= 0 && args[index + 1]) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith("--project="));
  return inline ? inline.slice("--project=".length) : undefined;
}

/** Minimal TOML reader for `[mcp_servers.<name>]` tables: command, args (JSON-style array), cwd. */
export function parseCodexMcpServers(text: string): Array<{ name: string; command: string; args: string[]; cwd?: string }> {
  const servers: Array<{ name: string; command: string; args: string[]; cwd?: string }> = [];
  let current: { name: string; command: string; args: string[]; cwd?: string } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[mcp_servers\.("?)([^\]"]+)\1\]$/.exec(line);
    if (header) {
      current = { name: header[2], command: "", args: [] };
      servers.push(current);
      continue;
    }
    if (line.startsWith("[")) {
      current = undefined;
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    try {
      if (key === "command") current.command = JSON.parse(value);
      else if (key === "cwd") current.cwd = JSON.parse(value);
      else if (key === "args") current.args = (JSON.parse(value) as unknown[]).map(String);
    } catch {
      // A value this reader does not understand is skipped, never guessed.
    }
  }
  return servers;
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function jsonServers(value: unknown): Array<{ name: string; command: string; args: string[]; cwd?: string }> {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([name, entry]) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as { command?: unknown; args?: unknown; cwd?: unknown };
    if (typeof record.command !== "string") return [];
    return [{ name, command: record.command, args: Array.isArray(record.args) ? record.args.map(String) : [], ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}) }];
  });
}

/** The project an entry records into, given where the client starts it. */
function targetOf(entry: { args: string[]; cwd?: string }, scope: McpScope, projectRoot: string): string | "WORKSPACE" {
  const base = entry.cwd ? (isAbsolute(entry.cwd) ? entry.cwd : resolve(projectRoot, entry.cwd)) : scope === "project" ? projectRoot : undefined;
  const flag = projectFlag(entry.args);
  if (flag) return real(isAbsolute(flag) ? flag : resolve(base ?? projectRoot, flag));
  return base ? real(base) : "WORKSPACE";
}

export interface McpBindingOptions {
  home?: string;
  /** Override the running module path (tests). */
  modulePath?: string;
}

export async function collectMcpRegistrations(root: string, options: McpBindingOptions = {}): Promise<McpRegistration[]> {
  const home = options.home ?? homedir();
  const projectRoot = real(root);
  const out: McpRegistration[] = [];
  const add = (client: McpClient, scope: McpScope, source: string, entries: Array<{ name: string; command: string; args: string[]; cwd?: string }>) => {
    for (const entry of entries) {
      if (!isDevguardServer(entry.command, entry.args)) continue;
      out.push({ client, scope, source, name: entry.name, command: entry.command, args: entry.args, ...(entry.cwd ? { cwd: entry.cwd } : {}), target: targetOf(entry, scope, projectRoot) });
    }
  };
  const projectMcp = join(projectRoot, ".mcp.json");
  const projectJson = await readJson(projectMcp);
  if (projectJson) add("claude-code", "project", projectMcp, jsonServers(projectJson.mcpServers));
  const projectCodex = join(projectRoot, ".codex", "config.toml");
  const projectToml = await readFile(projectCodex, "utf8").catch(() => undefined);
  if (projectToml !== undefined) add("codex", "project", projectCodex, parseCodexMcpServers(projectToml));
  const userCodex = join(home, ".codex", "config.toml");
  const userToml = await readFile(userCodex, "utf8").catch(() => undefined);
  if (userToml !== undefined) add("codex", "user", userCodex, parseCodexMcpServers(userToml));
  const claudeJsonPath = join(home, ".claude.json");
  const claudeJson = await readJson(claudeJsonPath);
  if (claudeJson) {
    add("claude-code", "user", claudeJsonPath, jsonServers(claudeJson.mcpServers));
    const projects = claudeJson.projects as Record<string, { mcpServers?: unknown }> | undefined;
    for (const [path, project] of Object.entries(projects ?? {})) {
      if (real(path) !== projectRoot) continue;
      // Claude Code's per-project (local) servers start in that project.
      for (const entry of jsonServers(project?.mcpServers)) {
        if (!isDevguardServer(entry.command, entry.args)) continue;
        out.push({ client: "claude-code", scope: "project", source: `${claudeJsonPath} (projects["${path}"])`, name: entry.name, command: entry.command, args: entry.args, ...(entry.cwd ? { cwd: entry.cwd } : {}), target: targetOf(entry, "project", projectRoot) });
      }
    }
  }
  const desktop = join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  const desktopJson = await readJson(desktop);
  if (desktopJson) add("claude-desktop", "user", desktop, jsonServers(desktopJson.mcpServers));
  return out;
}

/** The dev-guard checkout a build runs from, when it is a development checkout (a Git work tree with the workspace manifest). */
export function developmentCheckoutOf(modulePath: string): string | undefined {
  let dir = dirname(modulePath);
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) && existsSync(join(dir, ".git")) && existsSync(join(dir, "packages", "cli"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function isDevguardProject(dir: string): boolean {
  try {
    return statSync(join(dir, ".devguard")).isDirectory();
  } catch {
    return false;
  }
}

export async function diagnoseMcpBinding(root: string, options: McpBindingOptions = {}): Promise<McpBindingReport> {
  const projectRoot = real(root);
  const registrations = await collectMcpRegistrations(projectRoot, options);
  const findings: McpFinding[] = [];
  const label = (registration: McpRegistration) => `${registration.client} ${registration.scope}-level "${registration.name}" (${registration.source})`;
  for (const registration of registrations) {
    const { target } = registration;
    if (target === "WORKSPACE") continue;
    if (!existsSync(target)) {
      findings.push({ level: "ERROR", code: "TARGET_MISSING", client: registration.client, source: registration.source, message: `${label(registration)} points at ${target}, which does not exist: the server refuses every call.`, fix: registration.scope === "project" ? "Run `dev-guard setup` in this project to rewrite its registration." : "Fix or remove the `--project`/`cwd` of this user-level entry." });
      continue;
    }
    if (!isDevguardProject(target)) {
      findings.push({ level: "ERROR", code: "TARGET_NOT_DEVGUARD", client: registration.client, source: registration.source, message: `${label(registration)} points at ${target}, which is not a DevGuard project (no .devguard/).`, fix: `Run \`dev-guard watch\` (or \`dev-guard setup\`) in ${target}, or point the entry at the intended project.` });
      continue;
    }
    if (registration.scope === "project" && target !== projectRoot) {
      findings.push({ level: "ERROR", code: "CROSS_PROJECT", client: registration.client, source: registration.source, message: `${label(registration)} records into ${target}, not into this project: tasks of this workspace would be mixed into another project's ledger and reports.`, fix: "Run `dev-guard setup` here: it rewrites only the dev-guard entry to start in this project (no `--project`)." });
      continue;
    }
    if (registration.scope === "user") {
      findings.push({
        level: target === projectRoot ? "WARN" : "ERROR",
        code: "USER_LEVEL_PINNED",
        client: registration.client,
        source: registration.source,
        message: `${label(registration)} is pinned to ${target}: EVERY workspace of ${registration.client} that has no project-level entry records into that one project${target === projectRoot ? "" : " — including this one"}.`,
        fix: registration.client === "claude-desktop" ? "Claude Desktop has no workspace: keep one entry per project with a distinct name, and use it only for that project." : "Remove `--project`/`cwd` from the user-level entry (or delete it) and rely on each project's own registration (`dev-guard setup`)."
      });
      continue;
    }
    findings.push({ level: "OK", code: "BOUND_HERE", client: registration.client, source: registration.source, message: `${label(registration)} records into this project.` });
  }
  // A user-level entry with the same name as the project entry: which one wins is the client's choice.
  for (const client of ["claude-code", "codex"] as const) {
    const project = registrations.filter((registration) => registration.client === client && registration.scope === "project");
    const user = registrations.filter((registration) => registration.client === client && registration.scope === "user");
    for (const entry of user) {
      const sameName = project.find((candidate) => candidate.name === entry.name);
      if (sameName && entry.target !== "WORKSPACE" && entry.target !== sameName.target) {
        findings.push({ level: "WARN", code: "SHADOWED", client, source: entry.source, message: `${client} has a user-level "${entry.name}" (→ ${entry.target}) and a project-level one (→ ${sameName.target}) with the same name: which one runs is decided by the client.`, fix: "Give the user-level entry another name or remove it." });
      }
    }
    // The agent's DevGuard plugin brings its own MCP server, for the workspace the agent works in.
    const plugin = await readAgentPluginState(projectRoot, client === "codex" ? "codex" : "claude", options.home ? agentHomes({}, options.home) : agentHomes()).catch((): AgentPluginState | undefined => undefined);
    if (plugin && pluginServes(plugin)) {
      findings.push({ level: "OK", code: "PLUGIN", client, message: `${client}: the DevGuard plugin (${plugin.installed.map((install) => `${install.id}${install.version ? ` ${install.version}` : ""}`).join(", ")}) provides the MCP server here.` });
      continue;
    }
    if (project.length === 0 && user.every((entry) => entry.target !== "WORKSPACE")) {
      findings.push({ level: "WARN", code: "NOT_REGISTERED", client, message: `${client}: no DevGuard MCP entry starts in this project, so agents here get no prepare_task_context (or another project's).`, fix: "Run `dev-guard setup` in this project." });
    }
  }
  const modulePath = options.modulePath ?? fileURLToPath(new URL("./index.js", import.meta.url));
  const devCheckout = developmentCheckoutOf(modulePath);
  if (devCheckout) {
    findings.push({ level: "WARN", code: "DEV_CHECKOUT", message: `This dev-guard runs from a development checkout (${devCheckout}): rebuilding it changes the MCP servers, hooks and watch of every project immediately, mid-task.`, fix: "For projects in daily use, install a released version (npm i -g dev-guard@<version>) and develop DevGuard in a separate checkout or worktree." });
  }
  return { root: projectRoot, registrations, findings, build: { module: modulePath, ...(devCheckout ? { devCheckout } : {}) }, ok: !findings.some((finding) => finding.level === "ERROR") };
}

export function printMcpBindingReport(report: McpBindingReport): void {
  console.log("DevGuard MCP binding");
  console.log(`Project: ${report.root}`);
  if (report.registrations.length === 0) console.log("- no dev-guard MCP registration found (project or user level)");
  for (const registration of report.registrations) {
    console.log(`- ${registration.client} (${registration.scope}) "${registration.name}": ${registration.command} ${registration.args.join(" ")} → ${registration.target === "WORKSPACE" ? "the client's current workspace" : registration.target}`);
  }
  console.log("");
  for (const finding of report.findings) {
    console.log(`${finding.level === "ERROR" ? "✗" : finding.level === "WARN" ? "!" : "✓"} ${finding.code}: ${finding.message}`);
    if (finding.fix) console.log(`  fix: ${finding.fix}`);
  }
  console.log("");
  console.log(report.ok ? "Result: no cross-project binding found." : "Result: at least one registration records into the wrong project — fix it before the next task.");
}
