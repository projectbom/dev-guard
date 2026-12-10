import { existsSync } from "node:fs";
import { buildAgentOverview, claudePolicyHookInstalled } from "./agent-gateway.js";
import { desktopCommanderHistoryPath, shellAttribution } from "./agent-sessions.js";
import { getHookStatus } from "./hooks.js";
import { ensureMcpSetup } from "./mcp-setup.js";
import { remoteStatus } from "./remote-mcp.js";
import { execFileSync } from "node:child_process";
import { dcShellGuardState } from "./dc-shell-guard.js";

/**
 * Doctor section for universal agent integration: what is connected, what
 * is tracked, what is enforced — and what is not. Read-only (the MCP check
 * is a dry run; nothing is registered or rewritten).
 */
export interface GovernanceDiagnostics {
  watch: "RUNNING" | "NOT_RUNNING";
  localMcp: { claude: string; codex: string };
  remoteMcp: { credentials: number; server: string; oauth: "NOT_IMPLEMENTED" };
  desktopCommander: { history: "FOUND" | "NOT_FOUND"; remoteProcess: "RUNNING" | "NOT_SEEN" | "UNKNOWN"; thisShell: boolean; shellGuard: "INSTALLED" | "NOT_INSTALLED" | "STALE"; shellGuardFile: string };
  sessions: { total: number; open: number; waitingApproval: number; concurrent: boolean };
  policy: { mode: string; claudePolicyHook: boolean; pendingApprovals: number };
  hooks: { claudeStop: string; codexStop: string };
  auth: string;
  uncontrolled: string[];
  next: string[];
}

export async function collectGovernanceDiagnostics(root: string, env: NodeJS.ProcessEnv = process.env): Promise<GovernanceDiagnostics> {
  const [overview, mcp, remote, hooks, policyHook, guard] = await Promise.all([
    buildAgentOverview(root, { includeDesktopCommander: false }),
    ensureMcpSetup(root, { dryRun: true }).catch(() => undefined),
    remoteStatus(root),
    getHookStatus(root).catch(() => undefined),
    claudePolicyHookInstalled(root),
    dcShellGuardState(env)
  ]);
  const shellGuard = !guard.installed ? "NOT_INSTALLED" : guard.cliExists === false ? "STALE" : "INSTALLED";
  const activeCredentials = remote.tokens.filter((token) => token.state === "ACTIVE").length;
  const pendingApprovals = overview.approvals.filter((approval) => approval.state === "PENDING").length;
  const open = overview.sessions.filter((session) => !["COMPLETED", "BLOCKED"].includes(session.status)).length;
  const mcpState = (value: string | undefined) => (value === "already_configured" ? "REGISTERED" : value === "created" || value === "updated" ? "NOT_REGISTERED (dev-guard watch/setup registers it)" : value === "warning" ? "WARNING" : "UNKNOWN");
  const hookState = (installed: boolean | undefined, success: boolean | undefined) => (!installed ? "NOT_INSTALLED" : success === undefined ? "INSTALLED (never fired)" : success ? "OK" : "LAST_RUN_FAILED");
  const next: string[] = [];
  if (!overview.watchRunning) next.push("Start `dev-guard watch` so file changes (also from remote agents) are detected.");
  if (pendingApprovals) next.push(`${pendingApprovals} approval request(s) wait for you: \`dev-guard approval list\` (answer from your own terminal).`);
  if (overview.policy.mode === "observe") next.push("Policy is observe: nothing is stopped. To hold risky commands run through `dev-guard agent exec`, set `dev-guard config set policy.mode guard` (from your own terminal).");
  const dcHistory = existsSync(desktopCommanderHistoryPath(env));
  if (dcHistory && shellGuard !== "INSTALLED") next.push(shellGuard === "STALE" ? "The Desktop Commander shell guard points at a node or dev-guard that no longer exists (so it is off): re-run `dev-guard install-hooks --agent desktop-commander` from your own terminal." : "Desktop Commander is used on this machine but its shell commands bypass DevGuard: `dev-guard install-hooks --agent desktop-commander` (opt-in, from your own terminal) puts them through the policy and records them on the remote agent's task.");
  if (overview.policy.mode !== "observe" && !policyHook) next.push("Claude Code's own Bash tool is not checked by the policy: `dev-guard install-hooks --agent claude-policy` (opt-in).");
  return {
    watch: overview.watchRunning ? "RUNNING" : "NOT_RUNNING",
    localMcp: { claude: mcpState(mcp?.claude), codex: mcpState(mcp?.codex) },
    remoteMcp: { credentials: activeCredentials, server: remote.server.running ? `RUNNING ${remote.server.url}${remote.server.loopbackOnly ? " (loopback)" : " (NOT loopback)"}` : "NOT_RUNNING", oauth: "NOT_IMPLEMENTED" },
    desktopCommander: {
      history: existsSync(desktopCommanderHistoryPath(env)) ? "FOUND" : "NOT_FOUND",
      remoteProcess: desktopCommanderRemoteRunning(),
      thisShell: shellAttribution(env).transport === "cli-desktop-commander-remote",
      shellGuard,
      shellGuardFile: guard.file
    },
    sessions: { total: overview.sessions.length, open, waitingApproval: overview.sessions.filter((session) => session.status === "WAITING_APPROVAL").length, concurrent: Boolean(overview.concurrent) },
    policy: { mode: overview.policy.mode, claudePolicyHook: policyHook, pendingApprovals },
    hooks: { claudeStop: hookState(hooks?.claudeInstalled, hooks?.claudeLastSuccess), codexStop: hookState(hooks?.codexInstalled, hooks?.codexLastSuccess) },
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
  console.log(`- watch: ${diag.watch}`);
  console.log(`- local MCP (stdio): Claude ${diag.localMcp.claude}, Codex ${diag.localMcp.codex}`);
  console.log(`- remote MCP (HTTP): ${diag.remoteMcp.server}, ${diag.remoteMcp.credentials} active credential(s), OAuth ${diag.remoteMcp.oauth}`);
  console.log("- remote MCP (relay): `dev-guard remote stdio` for OpenAI Secure MCP Tunnel (as tunnel-client's stdio MCP command, with `--project <dir>`); access is decided by the tunnel and workspace, not DevGuard");
  console.log(`- Desktop Commander: history ${diag.desktopCommander.history}, remote device ${diag.desktopCommander.remoteProcess}${diag.desktopCommander.thisShell ? ", this shell was started by it" : ""}, shell guard ${diag.desktopCommander.shellGuard} (${diag.desktopCommander.shellGuardFile})`);
  console.log(`- sessions: ${diag.sessions.total} recent, ${diag.sessions.open} open, ${diag.sessions.waitingApproval} waiting for approval${diag.sessions.concurrent ? ", CONCURRENT activity" : ""}`);
  console.log(`- policy: ${diag.policy.mode}${diag.policy.mode !== "observe" ? ` (enforced on dev-guard agent exec/run${diag.policy.claudePolicyHook ? ", Claude Code Bash" : ""}${diag.desktopCommander.shellGuard === "INSTALLED" ? ", Desktop Commander zsh commands" : ""})` : " (records only)"}, ${diag.policy.pendingApprovals} pending approval(s)`);
  console.log(`- stop hooks: Claude ${diag.hooks.claudeStop}, Codex ${diag.hooks.codexStop}`);
  console.log(`- auth: ${diag.auth}`);
  console.log("- not controlled:");
  for (const line of diag.uncontrolled) console.log(`    ${line}`);
  for (const line of diag.next) console.log(`Next: ${line}`);
}
