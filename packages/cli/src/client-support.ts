/**
 * The client support registry: what DevGuard does for each AI client and
 * execution environment, how that is connected, and how sure we are.
 *
 * The core is provider-independent — every client reaches the same ledger
 * through one of a few adapters (stdio MCP, remote HTTP MCP, a relay such as
 * a tunnel, the `dev-guard agent` CLI, the Desktop Commander shell guard,
 * lifecycle hooks, or the watch alone). A new AI service is a new row here,
 * not a core change: it picks an adapter and, if DevGuard has no detector for
 * it, names itself with DEV_GUARD_AGENT_PROVIDER / DEV_GUARD_AGENT_CLIENT.
 *
 * Status is about evidence, never about hope:
 *  - VERIFIED: a real client run (or dogfood use) showed it working.
 *  - SUPPORTED_NOT_TESTED: the path exists and the server side is tested
 *    (often with the MCP SDK), but no real client of this kind has run it.
 *    An SDK run is never counted as a real-client PASS.
 *  - PARTIAL: works with a named gap.
 *  - UNAVAILABLE: the client or the adapter has no way to do it.
 *  - BLOCKED: possible in principle, but something outside DevGuard (plan,
 *    a missing auth method, a design rule) stops it today.
 * A row is shown as connected only by local evidence (`agent support`
 * overlays what is actually configured here), never from this table alone.
 */

export type SupportStatus = "VERIFIED" | "SUPPORTED_NOT_TESTED" | "PARTIAL" | "UNAVAILABLE" | "BLOCKED";
export type SupportCapability =
  | "FILE_CHANGES"
  | "CONTEXT"
  | "SESSION_IDENTITY"
  | "TASK_LIFECYCLE"
  | "VALIDATION_EVIDENCE"
  | "HANDOFF"
  | "POLICY_APPLIED"
  | "RISKY_ACTION_BLOCK"
  | "EXTERNAL_CHANGE_CHECK";
/**
 * REAL_CLIENT: the real client app/CLI ran it. DOGFOOD: daily use of DevGuard.
 * REAL_SERVER: the real third-party server (Desktop Commander) with a scripted
 * caller instead of the AI. SERVER_TEST: DevGuard's side tested with the MCP
 * SDK or recorded hook inputs. DOCS: the vendor's documentation only.
 */
export type EvidenceKind = "REAL_CLIENT" | "DOGFOOD" | "REAL_SERVER" | "SERVER_TEST" | "DOCS" | "NONE";
export type Adapter = "watch" | "mcp-stdio" | "mcp-http" | "mcp-tunnel" | "cli" | "dc-shell-guard" | "stop-hook" | "pretool-hook";

export interface CapabilitySupport {
  status: SupportStatus;
  evidence: EvidenceKind;
  /** Why it is not VERIFIED, or what the evidence was. */
  note?: string;
}

export interface ClientSupport {
  id: string;
  provider: string;
  client: string;
  surfaces: string[];
  adapters: Adapter[];
  location: "local" | "remote" | "both";
  /** How the client is told apart in the ledger. */
  detection: string;
  setup: string[];
  limits: string[];
  capabilities: Record<SupportCapability, CapabilitySupport>;
}

export const SUPPORT_CAPABILITIES: SupportCapability[] = ["FILE_CHANGES", "CONTEXT", "SESSION_IDENTITY", "TASK_LIFECYCLE", "VALIDATION_EVIDENCE", "HANDOFF", "POLICY_APPLIED", "RISKY_ACTION_BLOCK", "EXTERNAL_CHANGE_CHECK"];

export const CAPABILITY_MEANING: Record<SupportCapability, string> = {
  FILE_CHANGES: "edits in the project are seen (by `dev-guard watch`, whoever made them)",
  CONTEXT: "the agent receives DevGuard's task context",
  SESSION_IDENTITY: "the ledger knows which AI/client did the work",
  TASK_LIFECYCLE: "task start, activity and finish are recorded",
  VALIDATION_EVIDENCE: "build/test results are bound to the task",
  HANDOFF: "the next agent (any provider) continues from the same ledger",
  POLICY_APPLIED: "the project's execution policy is evaluated for the agent's commands",
  RISKY_ACTION_BLOCK: "a risky command is stopped before it runs (guard/strict, managed paths only)",
  EXTERNAL_CHANGE_CHECK: "changes outside the repo (deploys, cloud) are checked"
};

const c = (status: SupportStatus, evidence: EvidenceKind, note?: string): CapabilitySupport => ({ status, evidence, ...(note ? { note } : {}) });

const WATCH_FILES = c("VERIFIED", "DOGFOOD", "dev-guard watch sees every edit on this machine, whoever made it");
const REMOTE_FILES = c("PARTIAL", "DOGFOOD", "seen only when the remote agent edits files on this machine (through Desktop Commander); who made the edit is not observed");
const NO_FILES = c("UNAVAILABLE", "NONE", "the agent runs elsewhere and has no access to this machine's files unless a local bridge (Desktop Commander) is added");
const EXTERNAL_EXEC = c("PARTIAL", "DOGFOOD", "only the exit code of a managed command (agent exec/run) or a configured external adapter");
const EXTERNAL_NONE = c("UNAVAILABLE", "NONE", "the client runs no commands through DevGuard");
const NO_EXEC_TOOL = c("UNAVAILABLE", "DOCS", "DevGuard's MCP tools run no commands; the client's own actions are outside DevGuard");

export const CLIENT_SUPPORT: ClientSupport[] = [
  {
    id: "codex-cli",
    provider: "openai",
    client: "Codex CLI",
    surfaces: ["terminal"],
    adapters: ["watch", "mcp-stdio", "stop-hook", "pretool-hook", "cli"],
    location: "local",
    detection: "CODEX_THREAD_ID in the MCP server's and shell's environment (OBSERVED)",
    setup: ["dev-guard watch (registers the stdio MCP server in .codex/config.toml)", "dev-guard install-hooks --agent codex (Stop hook)", "opt-in: dev-guard install-hooks --agent codex-policy, then trust it with /hooks in Codex"],
    limits: ["`codex exec` (approval never) refuses MCP tool calls unless the server's default_tools_approval_mode is approve", "the PreToolUse hook covers Codex's Bash tool only; Codex fails open if the hook errors or times out"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("VERIFIED", "REAL_CLIENT", "real codex exec E2E 12-11 (gpt-6-sol)"),
      SESSION_IDENTITY: c("VERIFIED", "REAL_CLIENT", "CODEX_THREAD_ID observed"),
      TASK_LIFECYCLE: c("VERIFIED", "REAL_CLIENT"),
      VALIDATION_EVIDENCE: c("VERIFIED", "REAL_CLIENT"),
      HANDOFF: c("VERIFIED", "REAL_CLIENT", "real codex exec resumed with the previous agents' outcome and next intent"),
      POLICY_APPLIED: c("PARTIAL", "REAL_CLIENT", "Bash tool with the codex-policy hook trusted, or commands run through agent exec; apply_patch and MCP tools are not checked"),
      RISKY_ACTION_BLOCK: c("PARTIAL", "REAL_CLIENT", "real Codex run in guard mode: a fake deploy was refused before it ran (hook installed and trusted); without the hook nothing is stopped"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "codex-desktop",
    provider: "openai",
    client: "Codex app (desktop)",
    surfaces: ["Codex desktop app (macOS)"],
    adapters: ["watch", "mcp-stdio", "stop-hook", "pretool-hook"],
    location: "local",
    detection: "MCP clientInfo `codex-mcp-client` (AGENT_REPORTED): the app's MCP server environment carries no CODEX_THREAD_ID; the Stop hook receives the Codex session id",
    setup: ["same project files as Codex CLI: .codex/config.toml (MCP server) and .codex/hooks.json (Stop hook); approve the server and trust the hooks in the app"],
    limits: ["the provider is reported, not observed (no CODEX_THREAD_ID in the MCP server's environment)", "the codex-policy hook was not run from the app"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("VERIFIED", "DOGFOOD", "dogfood project, 12-10/11 on the 0.14 RC: Codex Desktop sessions call prepare_task_context at each task (originator `Codex Desktop` in the session record)"),
      SESSION_IDENTITY: c("PARTIAL", "DOGFOOD", "recorded as codex / mcp-stdio from the client name (AGENT_REPORTED)"),
      TASK_LIFECYCLE: c("VERIFIED", "DOGFOOD", "the app's Stop hook runs dev-guard done (DevGuard's hook log names the app's session id)"),
      VALIDATION_EVIDENCE: c("VERIFIED", "DOGFOOD", "checks matched to the app's own transcript are OBSERVED"),
      HANDOFF: c("VERIFIED", "DOGFOOD", "each task continues the previous one's outcome and next intent"),
      POLICY_APPLIED: c("SUPPORTED_NOT_TESTED", "DOCS", "the codex-policy hook is the same project hook the app reads; not installed in a dogfood project yet"),
      RISKY_ACTION_BLOCK: c("SUPPORTED_NOT_TESTED", "DOCS"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "codex-ide",
    provider: "openai",
    client: "Codex IDE extension",
    surfaces: ["VS Code / Cursor / JetBrains extension"],
    adapters: ["watch", "mcp-stdio", "stop-hook", "pretool-hook"],
    location: "local",
    detection: "MCP clientInfo (AGENT_REPORTED), as the Codex app",
    setup: ["same as Codex CLI: the extension reads the same ~/.codex/config.toml and project .codex/ files"],
    limits: ["not run against DevGuard with a real extension session yet"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("SUPPORTED_NOT_TESTED", "DOCS", "shares config.toml with the CLI and the app (OpenAI docs)"),
      SESSION_IDENTITY: c("SUPPORTED_NOT_TESTED", "DOCS"),
      TASK_LIFECYCLE: c("SUPPORTED_NOT_TESTED", "DOCS"),
      VALIDATION_EVIDENCE: c("SUPPORTED_NOT_TESTED", "DOCS"),
      HANDOFF: c("SUPPORTED_NOT_TESTED", "DOCS"),
      POLICY_APPLIED: c("SUPPORTED_NOT_TESTED", "DOCS", "the same hooks run if the extension honours project hooks"),
      RISKY_ACTION_BLOCK: c("SUPPORTED_NOT_TESTED", "DOCS"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "codex-plugin",
    provider: "openai",
    client: "Codex + DevGuard plugin",
    surfaces: ["terminal", "Codex app (desktop, not tested)"],
    adapters: ["watch", "mcp-stdio", "stop-hook", "cli"],
    location: "local",
    detection: "each tool call's _meta.threadId; the project is the workspace the thread's rollout records (OBSERVED), else an agent-reported projectRoot",
    setup: ["codex plugin marketplace add projectbom/dev-guard (or a clone of this repo), then codex plugin add dev-guard@dev-guard", "dev-guard setup --plugin codex in the project", "trust the DevGuard Stop hook once in /hooks"],
    limits: ["plugin hooks run only after the user trusts them in /hooks", "local MCP and plugin hooks do not run in cloud tasks", "`codex exec` (approval never) refuses MCP tool calls unless pre-approved; with --approve-for-me they were reviewed and ran (12-23)"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("VERIFIED", "REAL_CLIENT", "a real Codex CLI 0.157 model turn called the plugin's prepare_task_context, bound to the workspace from the thread rollout (12-23)"),
      SESSION_IDENTITY: c("PARTIAL", "REAL_CLIENT", "owner thread from _meta.threadId; provider recorded as AGENT_REPORTED"),
      TASK_LIFECYCLE: c("VERIFIED", "REAL_CLIENT", "after a real Codex CLI 0.157 model turn the trusted plugin Stop hook ran dev-guard done and closed the task (12-23); a foreign thread's Stop does not close it (server test)"),
      VALIDATION_EVIDENCE: c("VERIFIED", "REAL_CLIENT", "npm test recorded through the plugin's record_validation_result in a real Codex model turn, verification MATCHED (12-23)"),
      HANDOFF: c("PARTIAL", "REAL_CLIENT", "continued a Claude Code plugin task in the same .devguard/ through app-server (test driver, not a model)"),
      POLICY_APPLIED: c("SUPPORTED_NOT_TESTED", "DOCS", "the opt-in project hook (install-hooks --agent codex-policy) still applies; the plugin adds none"),
      RISKY_ACTION_BLOCK: c("SUPPORTED_NOT_TESTED", "DOCS"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "chatgpt-desktop-commander",
    provider: "openai",
    client: "ChatGPT + Desktop Commander",
    surfaces: ["ChatGPT web", "ChatGPT desktop", "ChatGPT mobile (drives the same remote device)"],
    adapters: ["watch", "cli", "dc-shell-guard"],
    location: "remote",
    detection: "DC_REMOTE_DEVICE=true in the shell (transport OBSERVED; which AI is behind it is not)",
    setup: ["npx @wonderwhy-er/desktop-commander remote (the user's own Desktop Commander device)", "dev-guard watch", "opt-in, from your own terminal: dev-guard install-hooks --agent desktop-commander (zsh guard in ~/.zshenv)", "a ChatGPT Project instruction that points at AGENTS.md / `dev-guard agent start`"],
    limits: ["no API key needed; the agent only follows DevGuard if it reads AGENTS.md or is told to", "the zsh guard is not a security boundary: other shells, interact_with_process and DC file tools are not checked", "auto-invocation from a plain request (no DevGuard words) is not verified", "verified from ChatGPT web; ChatGPT desktop and mobile reach the same device but are not tested"],
    capabilities: {
      FILE_CHANGES: REMOTE_FILES,
      CONTEXT: c("VERIFIED", "REAL_CLIENT", "user-run ChatGPT web session 11-19 (agent start → FAIL → PASS → finish)"),
      SESSION_IDENTITY: c("PARTIAL", "REAL_CLIENT", "remote transport observed; provider is AGENT_REPORTED (--agent-provider) or unknown"),
      TASK_LIFECYCLE: c("VERIFIED", "REAL_CLIENT", "11-19 run"),
      VALIDATION_EVIDENCE: c("VERIFIED", "REAL_CLIENT", "11-19 run (agent run)"),
      HANDOFF: c("VERIFIED", "REAL_CLIENT"),
      POLICY_APPLIED: c("PARTIAL", "DOGFOOD", "zsh commands with the guard installed: real remote Desktop Commander commands on the dogfood project were evaluated (12-11, observe mode; which AI sent them is not recorded); agent exec otherwise"),
      RISKY_ACTION_BLOCK: c("SUPPORTED_NOT_TESTED", "REAL_SERVER", "a production deploy and a force push were held through the real Desktop Commander server; a real ChatGPT session against the guard is pending"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "chatgpt-connector",
    provider: "openai",
    client: "ChatGPT custom MCP connector",
    surfaces: ["ChatGPT web (Business / Enterprise / Edu; developer mode)"],
    adapters: ["mcp-tunnel"],
    location: "remote",
    detection: "the transport and credential (mcp-tunnel / mcp-http); the client name is AGENT_REPORTED",
    setup: ["OpenAI Secure MCP Tunnel: tunnel-client with `dev-guard remote stdio --project <dir>` as its stdio command", "connector auth in ChatGPT: OAuth, No authentication, or both — tunnel access (workspace + Tunnel ID + runtime key) is a separate layer"],
    limits: ["custom connectors: Business/Enterprise/Edu plans, added on the web only", "ChatGPT cannot send a static bearer token, and DevGuard has no OAuth server: a public `dev-guard remote serve` is not usable from ChatGPT, and DevGuard never offers an unauthenticated public server", "no file access: pair with Desktop Commander or a local agent"],
    capabilities: {
      FILE_CHANGES: NO_FILES,
      CONTEXT: c("SUPPORTED_NOT_TESTED", "SERVER_TEST", "remote stdio relay tested with the MCP SDK; a real tunnel + ChatGPT run is pending (needs a workspace admin)"),
      SESSION_IDENTITY: c("PARTIAL", "SERVER_TEST", "transport observed; provider/client reported"),
      TASK_LIFECYCLE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST", "finish_task / session_status tools"),
      VALIDATION_EVIDENCE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      HANDOFF: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      POLICY_APPLIED: NO_EXEC_TOOL,
      RISKY_ACTION_BLOCK: NO_EXEC_TOOL,
      EXTERNAL_CHANGE_CHECK: EXTERNAL_NONE
    }
  },
  {
    id: "claude-code",
    provider: "anthropic",
    client: "Claude Code",
    surfaces: ["terminal", "VS Code / JetBrains", "Claude desktop app (Code tab)"],
    adapters: ["watch", "mcp-stdio", "stop-hook", "pretool-hook", "cli"],
    location: "local",
    detection: "CLAUDE_CODE_SESSION_ID / CLAUDECODE in the environment (OBSERVED)",
    setup: ["dev-guard watch (registers the stdio MCP server in .mcp.json)", "dev-guard install-hooks --agent claude (Stop hook)", "opt-in: dev-guard install-hooks --agent claude-policy (PreToolUse Bash hook)"],
    limits: ["the PreToolUse hook covers the Bash tool; Edit/Write and MCP tools are not checked"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("VERIFIED", "DOGFOOD", "used daily on this repository"),
      SESSION_IDENTITY: c("VERIFIED", "DOGFOOD"),
      TASK_LIFECYCLE: c("VERIFIED", "DOGFOOD"),
      VALIDATION_EVIDENCE: c("VERIFIED", "DOGFOOD"),
      HANDOFF: c("VERIFIED", "DOGFOOD", "its outcome was resumed by real Codex in the E2E; continues other agents' tasks daily"),
      POLICY_APPLIED: c("PARTIAL", "SERVER_TEST", "Bash tool with the claude-policy hook (tested with recorded hook inputs)"),
      RISKY_ACTION_BLOCK: c("PARTIAL", "SERVER_TEST", "guard asks, strict denies — Bash only, hook installed; no real-session block recorded yet"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "claude-code-plugin",
    provider: "anthropic",
    client: "Claude Code + DevGuard plugin",
    surfaces: ["terminal", "VS Code / JetBrains"],
    adapters: ["watch", "mcp-stdio", "stop-hook", "cli"],
    location: "local",
    detection: "CLAUDE_CODE_SESSION_ID in the plugin MCP server's environment (OBSERVED); the project comes from CLAUDE_PROJECT_DIR",
    setup: ["claude plugin marketplace add projectbom/dev-guard (or a clone of this repo), then claude plugin install dev-guard@dev-guard", "dev-guard setup --plugin claude in the project (no .mcp.json / settings Stop hook is written)"],
    limits: ["needs the dev-guard CLI on PATH (or DEV_GUARD_CLI); the plugin never installs it", "local plugins are not loaded in Claude Code on the web", "the plugin adds no PreToolUse policy hook"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("VERIFIED", "REAL_CLIENT", "real Claude Code 2.1.197 session with the installed plugin called prepare_task_context (12-23)"),
      SESSION_IDENTITY: c("VERIFIED", "REAL_CLIENT", "provider claude OBSERVED, owner thread recorded"),
      TASK_LIFECYCLE: c("VERIFIED", "REAL_CLIENT", "the plugin's Stop hook ran dev-guard done and closed the task"),
      VALIDATION_EVIDENCE: c("VERIFIED", "REAL_CLIENT", "npm test recorded as verification MATCHED (OBSERVED)"),
      HANDOFF: c("PARTIAL", "REAL_CLIENT", "continued by the Codex plugin through Codex app-server; that call came from a test driver, not a model"),
      POLICY_APPLIED: c("PARTIAL", "SERVER_TEST", "the opt-in project hook (install-hooks --agent claude-policy) still applies; the plugin adds none"),
      RISKY_ACTION_BLOCK: c("PARTIAL", "SERVER_TEST", "same as Claude Code with the claude-policy hook"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "claude-desktop",
    provider: "anthropic",
    client: "Claude Desktop (chat)",
    surfaces: ["macOS / Windows desktop app"],
    adapters: ["watch", "mcp-stdio"],
    location: "local",
    detection: "MCP clientInfo name (AGENT_REPORTED); DEV_GUARD_AGENT_PROVIDER/CLIENT in the server entry's env",
    setup: ["add a stdio server to claude_desktop_config.json: command `dev-guard` (absolute path), args [\"mcp\", \"--project\", \"/abs/path/to/project\"] — Claude Desktop has no working-directory setting", "dev-guard watch"],
    limits: ["no hooks: nothing is checked before Claude Desktop's own tools act", "no Stop hook: the agent records its outcome with record_task_outcome; the task closes when the watch auto-finalizes the settled edits, on `dev-guard done`, or when the next task starts", "one server entry per project"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("SUPPORTED_NOT_TESTED", "SERVER_TEST", "same stdio server as Claude Code; no real Desktop session run yet"),
      SESSION_IDENTITY: c("PARTIAL", "SERVER_TEST", "client name reported by the client"),
      TASK_LIFECYCLE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      VALIDATION_EVIDENCE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      HANDOFF: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      POLICY_APPLIED: NO_EXEC_TOOL,
      RISKY_ACTION_BLOCK: c("UNAVAILABLE", "DOCS", "Claude Desktop has no pre-tool hook DevGuard can use"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_NONE
    }
  },
  {
    id: "claude-connector",
    provider: "anthropic",
    client: "Claude web / mobile / Cowork connector",
    surfaces: ["claude.ai", "Claude mobile (uses connectors added on the web)", "Cowork"],
    adapters: ["mcp-http"],
    location: "remote",
    detection: "credential label (AUTHENTICATED) and client name (AGENT_REPORTED)",
    setup: ["dev-guard remote serve behind your own public HTTPS endpoint (port 443, reachable from Anthropic)", "add a custom connector with a static `Authorization: Bearer <dev-guard token>` header"],
    limits: ["needs a public HTTPS endpoint the user operates — DevGuard serves loopback by default and never opens an unauthenticated public server", "Free plan: one custom connector", "no file access: pair with a local agent"],
    capabilities: {
      FILE_CHANGES: NO_FILES,
      CONTEXT: c("SUPPORTED_NOT_TESTED", "SERVER_TEST", "the bearer HTTP server answered real Claude Code over loopback; no claude.ai connector run (needs public HTTPS)"),
      SESSION_IDENTITY: c("PARTIAL", "SERVER_TEST", "per-credential, authenticated; provider reported"),
      TASK_LIFECYCLE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      VALIDATION_EVIDENCE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      HANDOFF: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      POLICY_APPLIED: NO_EXEC_TOOL,
      RISKY_ACTION_BLOCK: NO_EXEC_TOOL,
      EXTERNAL_CHANGE_CHECK: EXTERNAL_NONE
    }
  },
  {
    id: "generic-mcp",
    provider: "any",
    client: "Any MCP client (stdio or HTTP)",
    surfaces: ["Cursor, Gemini CLI, Windsurf, custom agents, …"],
    adapters: ["watch", "mcp-stdio", "mcp-http"],
    location: "both",
    detection: "DEV_GUARD_AGENT_PROVIDER / DEV_GUARD_AGENT_CLIENT in the server entry's env, else the MCP clientInfo name (both AGENT_REPORTED)",
    setup: ["stdio: command `dev-guard`, args [\"mcp\", \"--project\", \"/abs/path/to/project\"] (or the project as the server's working directory; env DEV_GUARD_AGENT_PROVIDER=<name>)", "HTTP: dev-guard remote serve + a bearer token, if the client can send headers"],
    limits: ["DevGuard learns about the client only through what it reports", "nothing is checked before the client's own tools act"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      SESSION_IDENTITY: c("PARTIAL", "SERVER_TEST", "self-reported"),
      TASK_LIFECYCLE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      VALIDATION_EVIDENCE: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      HANDOFF: c("SUPPORTED_NOT_TESTED", "SERVER_TEST"),
      POLICY_APPLIED: NO_EXEC_TOOL,
      RISKY_ACTION_BLOCK: NO_EXEC_TOOL,
      EXTERNAL_CHANGE_CHECK: EXTERNAL_NONE
    }
  },
  {
    id: "cli-agent",
    provider: "any",
    client: "Any agent with a shell (no MCP)",
    surfaces: ["Aider, scripts, CI jobs, any terminal agent"],
    adapters: ["watch", "cli"],
    location: "local",
    detection: "--agent-provider / --client flags or DEV_GUARD_AGENT_PROVIDER / DEV_GUARD_AGENT_CLIENT (AGENT_REPORTED)",
    setup: ["dev-guard watch", "dev-guard agent start --task \"…\" → agent run / agent exec -- <command> → agent finish"],
    limits: ["the agent must call the CLI; commands it runs directly are not checked"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("VERIFIED", "DOGFOOD", "agent start prints the same context as prepare_task_context"),
      SESSION_IDENTITY: c("PARTIAL", "DOGFOOD", "self-reported"),
      TASK_LIFECYCLE: c("VERIFIED", "DOGFOOD"),
      VALIDATION_EVIDENCE: c("VERIFIED", "DOGFOOD", "agent run records the command's result (OBSERVED)"),
      HANDOFF: c("VERIFIED", "DOGFOOD"),
      POLICY_APPLIED: c("PARTIAL", "DOGFOOD", "commands run through agent exec/run"),
      RISKY_ACTION_BLOCK: c("PARTIAL", "DOGFOOD", "agent exec in guard/strict; direct commands are not stopped"),
      EXTERNAL_CHANGE_CHECK: EXTERNAL_EXEC
    }
  },
  {
    id: "watch-only",
    provider: "any",
    client: "Any editor or agent DevGuard is not connected to",
    surfaces: ["anything that edits the files"],
    adapters: ["watch"],
    location: "local",
    detection: "none — changes appear as unattributed work",
    setup: ["dev-guard watch"],
    limits: ["DevGuard sees what changed, not who changed it or why"],
    capabilities: {
      FILE_CHANGES: WATCH_FILES,
      CONTEXT: c("UNAVAILABLE", "NONE", "the agent never asks"),
      SESSION_IDENTITY: c("UNAVAILABLE", "NONE"),
      TASK_LIFECYCLE: c("PARTIAL", "DOGFOOD", "the watch infers a task from the changes"),
      VALIDATION_EVIDENCE: c("UNAVAILABLE", "NONE"),
      HANDOFF: c("PARTIAL", "DOGFOOD", "the dirty work is carried to the next agent"),
      POLICY_APPLIED: c("UNAVAILABLE", "NONE"),
      RISKY_ACTION_BLOCK: c("UNAVAILABLE", "NONE"),
      EXTERNAL_CHANGE_CHECK: c("UNAVAILABLE", "NONE")
    }
  }
];

const SHORT: Record<SupportStatus, string> = { VERIFIED: "VERIFIED", SUPPORTED_NOT_TESTED: "NOT_TESTED", PARTIAL: "PARTIAL", UNAVAILABLE: "—", BLOCKED: "BLOCKED" };
const COLUMN: Record<SupportCapability, string> = {
  FILE_CHANGES: "Files",
  CONTEXT: "Context",
  SESSION_IDENTITY: "Identity",
  TASK_LIFECYCLE: "Lifecycle",
  VALIDATION_EVIDENCE: "Validation",
  HANDOFF: "Handoff",
  POLICY_APPLIED: "Policy",
  RISKY_ACTION_BLOCK: "Block",
  EXTERNAL_CHANGE_CHECK: "External"
};

/** The markdown matrix (docs/universal-agents.md embeds exactly this). */
export function supportMatrixMarkdown(rows: ClientSupport[] = CLIENT_SUPPORT): string {
  const header = `| Client | Adapters | ${SUPPORT_CAPABILITIES.map((cap) => COLUMN[cap]).join(" | ")} |`;
  const rule = `|---|---|${SUPPORT_CAPABILITIES.map(() => "---").join("|")}|`;
  const body = rows.map((row) => `| ${row.client} | ${row.adapters.join(", ")} | ${SUPPORT_CAPABILITIES.map((cap) => SHORT[row.capabilities[cap].status]).join(" | ")} |`);
  return [header, rule, ...body, "", "VERIFIED = a real client or dogfood run showed it; NOT_TESTED = supported path, server side tested (SDK or docs), no real client run; PARTIAL = works with a named gap; — = unavailable; BLOCKED = stopped by something outside DevGuard. `dev-guard agent support --json` has the evidence and the reason for every cell."].join("\n");
}

/** Local state that turns "supported" into "configured here". */
export interface LocalSupportState {
  watchRunning: boolean;
  claudeMcp: boolean;
  codexMcp: boolean;
  claudePolicyHook: boolean;
  codexPolicyHook: boolean;
  dcShellGuard: boolean;
  remoteServer: boolean;
}

export function configuredHere(row: ClientSupport, state: LocalSupportState): { configured: boolean; missing: string[] } {
  const missing: string[] = [];
  if (row.adapters.includes("watch") && !state.watchRunning) missing.push("dev-guard watch is not running");
  if (row.id === "claude-code" && !state.claudeMcp) missing.push("the Claude Code MCP server is not registered (.mcp.json)");
  if ((row.id === "codex-cli" || row.id === "codex-desktop" || row.id === "codex-ide") && !state.codexMcp) missing.push("the Codex MCP server is not registered (.codex/config.toml)");
  if (row.id === "chatgpt-desktop-commander" && !state.dcShellGuard) missing.push("Desktop Commander shell guard not installed (commands are recorded only if the agent uses the CLI)");
  if (row.id === "claude-connector" && !state.remoteServer) missing.push("dev-guard remote serve is not running");
  if (row.id === "chatgpt-connector") missing.push("needs an OpenAI Secure MCP Tunnel set up by a workspace admin (not detectable from here)");
  if (row.id === "claude-desktop") missing.push("claude_desktop_config.json is not read by DevGuard (check it in Claude Desktop)");
  return { configured: missing.length === 0, missing };
}
