import { existsSync } from "node:fs";
import { describeArchiveWarning, ledgerArchiveWarning } from "./ledger-archive.js";
import { fromRoot } from "./fs.js";
import { devguardPaths } from "./paths.js";
import { agentHomes, pluginServes, readAgentPluginState, type AgentPluginState } from "./agent-plugin-state.js";
import { collectComponentVersions, formatComponentVersions, type ComponentVersionReport } from "./component-versions.js";
import { buildAgentOverview, claudePolicyHookInstalled, codexPolicyHookInstalled } from "./agent-gateway.js";
import { CLIENT_SUPPORT, CAPABILITY_MEANING, SUPPORT_CAPABILITIES, configuredHere, supportMatrixMarkdown, type LocalSupportState } from "./client-support.js";
import { desktopCommanderHistoryPath, shellAttribution } from "./agent-sessions.js";
import { findDevguardProjectEntries } from "./plugin-setup.js";
import { getHookStatus } from "./hooks.js";
import { ensureMcpSetup } from "./mcp-setup.js";
import { remoteStatus } from "./remote-mcp.js";
import { execFileSync } from "node:child_process";
import { dcShellGuardState } from "./dc-shell-guard.js";
import { resolveExecutionContext } from "./execution-worktree.js";
import { describeCliRoot, resolveCliRoot } from "./project-root.js";

/**
 * Doctor section for universal agent integration: what is connected, what
 * is tracked, what is enforced — and what is not. Read-only (the MCP check
 * is a dry run; nothing is registered or rewritten).
 */
export interface GovernanceDiagnostics {
  /** Which project this answer is about, and how it was found from the working directory. */
  project: { root: string; resolvedFrom: string; devguardProject: string; worktree?: string };
  watch: "RUNNING" | "NOT_RUNNING";
  localMcp: { claude: string; codex: string };
  remoteMcp: { credentials: number; server: string; oauth: "NOT_IMPLEMENTED" };
  desktopCommander: { history: "FOUND" | "NOT_FOUND"; remoteProcess: "RUNNING" | "NOT_SEEN" | "UNKNOWN"; thisShell: boolean; shellGuard: "INSTALLED" | "NOT_INSTALLED" | "STALE"; shellGuardFile: string };
  sessions: { total: number; open: number; waitingApproval: number; concurrent: boolean };
  policy: { mode: string; claudePolicyHook: boolean; codexPolicyHook: boolean; pendingApprovals: number };
  hooks: { claudeStop: string; codexStop: string };
  /** Which DevGuard build each part runs. */
  versions: ComponentVersionReport;
  auth: string;
  uncontrolled: string[];
  next: string[];
}

export async function collectGovernanceDiagnostics(root: string, env: NodeJS.ProcessEnv = process.env): Promise<GovernanceDiagnostics> {
  const homes = agentHomes(env);
  const [overview, mcp, remote, hooks, policyHook, codexHook, guard, claudePlugin, codexPlugin, versions] = await Promise.all([
    buildAgentOverview(root, { includeDesktopCommander: false }),
    ensureMcpSetup(root, { dryRun: true }).catch(() => undefined),
    remoteStatus(root),
    getHookStatus(root).catch(() => undefined),
    claudePolicyHookInstalled(root),
    codexPolicyHookInstalled(root),
    dcShellGuardState(env),
    readAgentPluginState(root, "claude", homes),
    readAgentPluginState(root, "codex", homes),
    collectComponentVersions(root, { env, homes })
  ]);
  const shellGuard = !guard.installed ? "NOT_INSTALLED" : guard.cliExists === false ? "STALE" : "INSTALLED";
  const activeCredentials = remote.tokens.filter((token) => token.state === "ACTIVE").length;
  const pendingApprovals = overview.approvals.filter((approval) => approval.state === "PENDING").length;
  const open = overview.sessions.filter((session) => !["COMPLETED", "BLOCKED"].includes(session.status)).length;
  const mcpState = (value: string | undefined, plugin: AgentPluginState) => (value === "plugin" ? (pluginServes(plugin) ? "PLUGIN" : "PLUGIN EXPECTED, BUT NOT INSTALLED OR OFF (dev-guard doctor --plugin)") : value !== "already_configured" && pluginServes(plugin) ? "PLUGIN" : value === "already_configured" ? "REGISTERED" : value === "created" || value === "updated" ? "NOT_REGISTERED (dev-guard watch/setup registers it)" : value === "warning" ? "WARNING" : "UNKNOWN");
  const hookState = (installed: boolean | undefined, success: boolean | undefined, plugin: AgentPluginState) => (!installed && pluginServes(plugin) ? `PLUGIN (${plugin.hookTrust === "DISABLED" ? "turned off in Codex" : success === undefined ? (plugin.hookTrust === "NOT_RECORDED" ? "not trusted in Codex yet" : "never fired") : success ? "OK" : "last run failed"})` : !installed ? "NOT_INSTALLED" : success === undefined ? "INSTALLED (never fired)" : success ? "OK" : "LAST_RUN_FAILED");
  // The hook files may exist for other hooks: what counts is DevGuard's Stop entry.
  const entries = await findDevguardProjectEntries(root, ["claude", "codex"]).catch(() => []);
  const hasStop = (dir: string) => entries.some((entry) => entry.kind === "stop-hook" && entry.file.includes(dir));
  const [claudeConfigured, codexConfigured] = [hasStop(".claude"), hasStop(".codex")];
  const next: string[] = [];
  const archive = await ledgerArchiveWarning(fromRoot(root, devguardPaths.projectEvents)).catch(() => undefined);
  if (!versions.consistent) next.push("Some DevGuard parts run another version (see Versions above; each line says how to update it).");
  if (!overview.watchRunning) next.push("Start `dev-guard watch` so file changes (also from remote agents) are detected.");
  if (archive) next.push(describeArchiveWarning(archive));
  const unsettled = overview.leases.filter((lease) => lease.status !== "HELD");
  if (unsettled.length) next.push(`${unsettled.map((lease) => `${lease.resource} (${lease.status})`).join(", ")}: it is not known whether the change finished, so other tasks are kept off. Check the target, then: dev-guard lease release <resource> --effect succeeded|failed|unknown`);
  if (pendingApprovals) next.push(`${pendingApprovals} approval request(s) wait for you: \`dev-guard approval list\` (answer from your own terminal).`);
  if (overview.policy.mode === "observe") next.push("Policy is observe: nothing is stopped. To hold risky commands run through `dev-guard agent exec`, set `dev-guard config set policy.mode guard` (from your own terminal).");
  const dcHistory = existsSync(desktopCommanderHistoryPath(env));
  if (dcHistory && shellGuard !== "INSTALLED") next.push(shellGuard === "STALE" ? "The Desktop Commander shell guard points at a node or dev-guard that no longer exists (so it is off): re-run `dev-guard install-hooks --agent desktop-commander` from your own terminal." : "Desktop Commander is used on this machine but its shell commands bypass DevGuard: `dev-guard install-hooks --agent desktop-commander` (opt-in, from your own terminal) puts them through the policy and records them on the remote agent's task.");
  if (overview.policy.mode !== "observe" && !policyHook) next.push("Claude Code's own Bash tool is not checked by the policy: `dev-guard install-hooks --agent claude-policy` (opt-in).");
  if (overview.policy.mode !== "observe" && !codexHook) next.push("Codex's own Bash tool is not checked by the policy: `dev-guard install-hooks --agent codex-policy` (opt-in), then trust it with /hooks in Codex.");
  const located = await resolveExecutionContext(root).catch(() => undefined);
  return {
    project: {
      root,
      resolvedFrom: describeCliRoot(resolveCliRoot(env)),
      devguardProject: located?.projectRoot ?? "NOT_A_PROJECT",
      ...(located?.execution ? { worktree: located.execution.absPath } : {})
    },
    watch: overview.watchRunning ? "RUNNING" : "NOT_RUNNING",
    localMcp: { claude: mcpState(mcp?.claude, claudePlugin), codex: mcpState(mcp?.codex, codexPlugin) },
    remoteMcp: { credentials: activeCredentials, server: remote.server.running ? `RUNNING ${remote.server.url}${remote.server.loopbackOnly ? " (loopback)" : " (NOT loopback)"}` : "NOT_RUNNING", oauth: "NOT_IMPLEMENTED" },
    desktopCommander: {
      history: existsSync(desktopCommanderHistoryPath(env)) ? "FOUND" : "NOT_FOUND",
      remoteProcess: desktopCommanderRemoteRunning(),
      thisShell: shellAttribution(env).transport === "cli-desktop-commander-remote",
      shellGuard,
      shellGuardFile: guard.file
    },
    sessions: { total: overview.sessions.length, open, waitingApproval: overview.sessions.filter((session) => session.status === "WAITING_APPROVAL").length, concurrent: Boolean(overview.concurrent) },
    policy: { mode: overview.policy.mode, claudePolicyHook: policyHook, codexPolicyHook: codexHook, pendingApprovals },
    hooks: { claudeStop: hookState(claudeConfigured, hooks?.claudeLastSuccess, claudePlugin), codexStop: hookState(codexConfigured, hooks?.codexLastSuccess, codexPlugin) },
    versions,
    auth: activeCredentials ? `${activeCredentials} active remote credential(s), bearer only; approvals only from a local terminal` : "no remote credentials; approvals only from a local terminal",
    uncontrolled: overview.policy.uncontrolled,
    next
  };
}

/** `ps` only, read-only; UNKNOWN where ps is not available. */
function desktopCommanderRemoteRunning(): "RUNNING" | "NOT_SEEN" | "UNKNOWN" {
  if (process.platform === "win32") return "UNKNOWN";
  try {
    const out = execFileSync("ps", ["-Ao", "command"], { encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    return /desktop-commander[^\n]*\bremote\b/.test(out) ? "RUNNING" : "NOT_SEEN";
  } catch {
    return "UNKNOWN";
  }
}

export function printGovernanceDiagnostics(diag: GovernanceDiagnostics): void {
  console.log("Agents & governance:");
  console.log(`- project: ${diag.project.devguardProject}${diag.project.worktree ? ` (worktree ${diag.project.worktree})` : ""}`);
  console.log(`- project root: ${diag.project.resolvedFrom}`);
  console.log(`- watch: ${diag.watch}`);
  console.log(`- local MCP (stdio): Claude ${diag.localMcp.claude}, Codex ${diag.localMcp.codex}`);
  console.log(`- remote MCP (HTTP): ${diag.remoteMcp.server}, ${diag.remoteMcp.credentials} active credential(s), OAuth ${diag.remoteMcp.oauth}`);
  console.log("- remote MCP (relay): `dev-guard remote stdio` for OpenAI Secure MCP Tunnel (as tunnel-client's stdio MCP command, with `--project <dir>`); access is decided by the tunnel and workspace, not DevGuard");
  console.log(`- Desktop Commander: history ${diag.desktopCommander.history}, remote device ${diag.desktopCommander.remoteProcess}${diag.desktopCommander.thisShell ? ", this shell was started by it" : ""}, shell guard ${diag.desktopCommander.shellGuard} (${diag.desktopCommander.shellGuardFile})`);
  console.log(`- sessions: ${diag.sessions.total} recent, ${diag.sessions.open} open, ${diag.sessions.waitingApproval} waiting for approval${diag.sessions.concurrent ? ", CONCURRENT activity" : ""}`);
  console.log(`- policy: ${diag.policy.mode}${diag.policy.mode !== "observe" ? ` (enforced on dev-guard agent exec/run${diag.policy.claudePolicyHook ? ", Claude Code Bash" : ""}${diag.policy.codexPolicyHook ? ", Codex Bash (once trusted)" : ""}${diag.desktopCommander.shellGuard === "INSTALLED" ? ", Desktop Commander zsh commands" : ""})` : " (records only)"}, ${diag.policy.pendingApprovals} pending approval(s)`);
  console.log(`- stop hooks: Claude ${diag.hooks.claudeStop}, Codex ${diag.hooks.codexStop}`);
  const [summary, ...parts] = formatComponentVersions(diag.versions);
  console.log(`- ${summary}`);
  for (const line of parts) console.log(`  ${line}`);
  console.log(`- auth: ${diag.auth}`);
  console.log("- not controlled:");
  for (const line of diag.uncontrolled) console.log(`    ${line}`);
  console.log("- clients: `dev-guard agent support` shows what each AI client gets, how sure that is, and what is set up here");
  for (const line of diag.next) console.log(`Next: ${line}`);
}

export async function collectLocalSupportState(root: string, env: NodeJS.ProcessEnv = process.env): Promise<LocalSupportState> {
  const homes = agentHomes(env);
  const [overview, mcp, remote, claudeHook, codexHook, guard, claudePlugin, codexPlugin] = await Promise.all([
    buildAgentOverview(root, { includeDesktopCommander: false }),
    ensureMcpSetup(root, { dryRun: true }).catch(() => undefined),
    remoteStatus(root),
    claudePolicyHookInstalled(root),
    codexPolicyHookInstalled(root),
    dcShellGuardState(env),
    readAgentPluginState(root, "claude", homes),
    readAgentPluginState(root, "codex", homes)
  ]);
  return {
    watchRunning: overview.watchRunning,
    claudeMcp: mcp?.claude === "already_configured" || pluginServes(claudePlugin),
    codexMcp: mcp?.codex === "already_configured" || pluginServes(codexPlugin),
    claudePolicyHook: claudeHook,
    codexPolicyHook: codexHook,
    dcShellGuard: guard.installed && guard.cliExists !== false,
    remoteServer: remote.server.running
  };
}

/** `dev-guard agent support [--json|--markdown]`: the client support matrix, read-only. */
export async function runAgentSupport(root: string, args: string[]): Promise<void> {
  const unknown = args.filter((arg) => arg !== "--json" && arg !== "--markdown");
  if (unknown.length) throw new Error(`Unknown option for agent support: ${unknown.join(" ")} (use --json or --markdown)`);
  if (args.includes("--markdown")) {
    console.log(supportMatrixMarkdown());
    return;
  }
  const state = await collectLocalSupportState(root);
  const rows = CLIENT_SUPPORT.map((row) => ({ ...row, here: configuredHere(row, state) }));
  if (args.includes("--json")) {
    console.log(JSON.stringify({ capabilities: CAPABILITY_MEANING, local: state, clients: rows }, null, 2));
    return;
  }
  console.log(supportMatrixMarkdown());
  console.log("");
  console.log("Set up here:");
  for (const row of rows) console.log(`- ${row.client}: ${row.here.configured ? "configured" : `not configured — ${row.here.missing.join("; ")}`}`);
  console.log("");
  console.log(`Capabilities: ${SUPPORT_CAPABILITIES.map((cap) => `${cap} = ${CAPABILITY_MEANING[cap]}`).join("; ")}.`);
}
