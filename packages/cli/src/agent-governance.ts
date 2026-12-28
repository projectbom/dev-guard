/**
 * Agent governance facts in the project ledger: who an agent is (and how
 * DevGuard knows), what its working session is doing, what the execution
 * policy decided, which approvals exist and were used, and what happened in
 * external services. Like Git activity (git-activity.ts) this is a fact
 * stream of its own, folded into `FoldedState.agents`; it never creates a
 * task, an outcome or a validation, and older builds ignore these events.
 *
 * Every attribution keeps its source apart:
 * - OBSERVED: DevGuard saw it in its own process (an environment marker the
 *   launching program set, the transport the call arrived on).
 * - AUTHENTICATED: the remote MCP credential the request carried.
 * - AGENT_REPORTED: the agent (or its client) said so; never promoted.
 * - UNKNOWN: nothing observable — never guessed from file changes.
 */

export type AttributionSource = "OBSERVED" | "AUTHENTICATED" | "AGENT_REPORTED" | "UNKNOWN";

/** How the agent reached DevGuard. */
export type AgentTransport =
  /** Local stdio MCP server started by the agent's client (Codex, Claude Code, desktop apps). */
  | "mcp-stdio"
  /** DevGuard's Streamable HTTP MCP endpoint (`dev-guard remote serve`). */
  | "mcp-http"
  /** `dev-guard remote stdio` behind a relay such as OpenAI's Secure MCP Tunnel (as tunnel-client's stdio MCP command). */
  | "mcp-tunnel"
  /** `dev-guard agent …` run in a local shell. */
  | "cli"
  /** `dev-guard agent …` run in a shell that Desktop Commander's remote device started (DC_REMOTE_DEVICE=true). */
  | "cli-desktop-commander-remote"
  | "unknown";

export interface AgentAttribution {
  /** codex | claude | openai | anthropic | … | unknown */
  provider: string;
  providerSource: AttributionSource;
  /** e.g. codex-cli, claude-code, chatgpt-web — only when observed or reported. */
  client?: string;
  clientSource?: AttributionSource;
  transport: AgentTransport;
  transportSource: "OBSERVED" | "UNKNOWN";
  /** Remote MCP: the label of the credential the request authenticated with (never the secret). */
  credential?: string;
}

export const UNKNOWN_ATTRIBUTION: AgentAttribution = { provider: "unknown", providerSource: "UNKNOWN", transport: "unknown", transportSource: "UNKNOWN" };

// --- event payloads ---------------------------------------------------------

export type AgentActivityKind = "heartbeat" | "run-start" | "run-end" | "disconnected" | "reconnected";

export interface AgentActivityPayload {
  kind: AgentActivityKind;
  /** run-start / run-end: the managed run this belongs to. */
  runId?: string;
  /** run-start: what is running (a check is VALIDATING, an action is RUNNING). */
  runKind?: "check" | "action";
  /** run-start: the (redacted, bounded) command. */
  command?: string;
  exitCode?: number;
  transport?: AgentTransport;
  note?: string;
}

export type PolicyMode = "observe" | "guard" | "strict";
export type PolicyVerdict = "ALLOW" | "WARN" | "REQUIRE_APPROVAL" | "BLOCK";

export interface PolicyDecisionPayload {
  decisionId: string;
  mode: PolicyMode;
  verdict: PolicyVerdict;
  /** Did DevGuard actually stop (or hold) the command? Observe mode never does. */
  enforced: boolean;
  actions: string[];
  reasons: string[];
  /** Redacted and bounded. */
  command: string;
  candidateHash: string;
  /** Which managed path evaluated it. */
  path: "agent-exec" | "agent-run" | "claude-pretool" | "codex-pretool" | "dc-shell";
  approvalId?: string;
  worktree?: string;
}

export interface ApprovalRequestedPayload {
  approvalId: string;
  actions: string[];
  /** Redacted and bounded. */
  command: string;
  /** Binds the approval to exactly this command, working directory, tree, task and script body. */
  candidateHash: string;
  target?: string;
  /** Project-relative working directory ('.' = project root). */
  cwd: string;
  worktree?: string;
  requestExpiresAt: string;
}

export type ApprovalSource = "local-tty";

export interface ApprovalGrantedPayload {
  approvalId: string;
  expiresAt: string;
  maxUses: number;
  /** Local OS account that approved (a name, not a secret). */
  approver: string;
  source: ApprovalSource;
}

export interface ApprovalDeniedPayload {
  approvalId: string;
  approver: string;
  source: ApprovalSource;
  reason?: string;
}

export interface ApprovalUsedPayload {
  approvalId: string;
  candidateHash: string;
  use: number;
}

/** How DevGuard knows about an external-service change (see external-adapters.ts). */
export type ExternalEvidence =
  /** Ran through DevGuard's managed path: the command and its exit code were observed. */
  | "CONTROLLED"
  /** Read back from the service's own API / audit log by an adapter. */
  | "API_OBSERVED"
  /** The agent said so. */
  | "AGENT_REPORTED"
  /** DevGuard can neither observe nor control it. */
  | "NOT_OBSERVABLE";

export interface ExternalActivityPayload {
  service: string;
  action: string;
  target?: string;
  evidence: ExternalEvidence;
  /** REQUESTED: the service accepted the request; whether the change finished is not known (external-state.ts). */
  status: "SUCCEEDED" | "FAILED" | "UNKNOWN" | "REQUESTED";
  /** Whether the service took the request. */
  request?: "ACCEPTED" | "UNKNOWN";
  /** Who, if anyone, said the change itself finished. Absent on records from before 0.17.1. */
  completion?: "REPORTED_BY_COMMAND" | "NOT_OBSERVED";
  /** Why this status, in a few words. */
  basis?: string;
  /** This record tells how an earlier request (its eventId) ended. */
  settles?: string;
  /** This record corrects an earlier one (its eventId), which stays as written. */
  corrects?: string;
  /** When the service state was true (a moment — never "current"). */
  observedAt: string;
  adapter: string;
  exitCode?: number;
  /** Bounded, redacted. */
  detail?: string;
  /** Service-side reference (deployment id, run id…). */
  ref?: string;
}

// --- folded state -----------------------------------------------------------

export interface FoldedTaskActivity {
  taskId: string;
  lastAt: string;
  lastKind: AgentActivityKind;
  heartbeats: number;
  openRun?: { runId: string; runKind: "check" | "action"; startedAt: string; command?: string };
  disconnectedAt?: string;
  transport?: AgentTransport;
}

export interface FoldedApproval extends ApprovalRequestedPayload {
  taskId?: string;
  requestedAt: string;
  granted?: ApprovalGrantedPayload & { at: string };
  denied?: ApprovalDeniedPayload & { at: string };
  uses: number;
  lastUsedAt?: string;
}

export interface FoldedPolicyDecision extends PolicyDecisionPayload {
  taskId?: string;
  at: string;
}

export interface FoldedExternal extends ExternalActivityPayload {
  eventId: string;
  taskId?: string;
  recordedAt: string;
  /** A later record of how this request ended. */
  settled?: ExternalNote & { evidence: ExternalEvidence };
  /** A later correction of this record. */
  correction?: ExternalNote & { basis: string };
}

export interface ExternalNote {
  eventId: string;
  status: ExternalActivityPayload["status"];
  at: string;
}

export interface FoldedAgentState {
  activity: FoldedTaskActivity[];
  approvals: FoldedApproval[];
  policy: FoldedPolicyDecision[];
  external: FoldedExternal[];
}

export const AGENT_FOLD_KEEP = { activity: 60, approvalsSettled: 40, policy: 60, external: 60 } as const;

export function emptyAgentState(): FoldedAgentState {
  return { activity: [], approvals: [], policy: [], external: [] };
}

interface GovernanceEvent {
  type: string;
  eventId: string;
  timestamp: string;
  taskId?: string;
  payload: unknown;
}

export const AGENT_EVENT_TYPES = new Set([
  "AGENT_ACTIVITY",
  "POLICY_DECISION",
  "APPROVAL_REQUESTED",
  "APPROVAL_GRANTED",
  "APPROVAL_DENIED",
  "APPROVAL_USED",
  "EXTERNAL_ACTIVITY"
]);

/** Applies one governance event; returns the state unchanged for any other event. */
export function applyAgentEvent(current: FoldedAgentState | undefined, event: GovernanceEvent): FoldedAgentState | undefined {
  if (!AGENT_EVENT_TYPES.has(event.type)) return current;
  const state = current ?? emptyAgentState();
  switch (event.type) {
    case "AGENT_ACTIVITY": {
      if (!event.taskId) break;
      const payload = event.payload as AgentActivityPayload;
      let entry = state.activity.find((candidate) => candidate.taskId === event.taskId);
      if (!entry) {
        entry = { taskId: event.taskId, lastAt: event.timestamp, lastKind: payload.kind, heartbeats: 0 };
        state.activity.push(entry);
      }
      if (event.timestamp >= entry.lastAt) {
        entry.lastAt = event.timestamp;
        entry.lastKind = payload.kind;
      }
      if (payload.transport) entry.transport = payload.transport;
      if (payload.kind === "heartbeat") entry.heartbeats += 1;
      if (payload.kind === "run-start" && payload.runId) entry.openRun = { runId: payload.runId, runKind: payload.runKind ?? "action", startedAt: event.timestamp, ...(payload.command ? { command: payload.command } : {}) };
      if (payload.kind === "run-end" && entry.openRun && (!payload.runId || entry.openRun.runId === payload.runId)) delete entry.openRun;
      if (payload.kind === "disconnected") entry.disconnectedAt = event.timestamp;
      if (payload.kind === "reconnected" || payload.kind === "heartbeat" || payload.kind === "run-start") delete entry.disconnectedAt;
      // Most recent first out of the bound.
      if (state.activity.length > AGENT_FOLD_KEEP.activity) {
        state.activity.sort((a, b) => a.lastAt.localeCompare(b.lastAt));
        state.activity = state.activity.slice(-AGENT_FOLD_KEEP.activity);
      }
      break;
    }
    case "POLICY_DECISION": {
      state.policy.push({ ...(event.payload as PolicyDecisionPayload), ...(event.taskId ? { taskId: event.taskId } : {}), at: event.timestamp });
      if (state.policy.length > AGENT_FOLD_KEEP.policy) state.policy = state.policy.slice(-AGENT_FOLD_KEEP.policy);
      break;
    }
    case "APPROVAL_REQUESTED": {
      const payload = event.payload as ApprovalRequestedPayload;
      if (state.approvals.some((approval) => approval.approvalId === payload.approvalId)) break;
      state.approvals.push({ ...payload, ...(event.taskId ? { taskId: event.taskId } : {}), requestedAt: event.timestamp, uses: 0 });
      break;
    }
    case "APPROVAL_GRANTED": {
      const payload = event.payload as ApprovalGrantedPayload;
      const approval = state.approvals.find((candidate) => candidate.approvalId === payload.approvalId);
      // A grant never revives a denial, and only the first grant counts.
      if (approval && !approval.denied && !approval.granted) approval.granted = { ...payload, at: event.timestamp };
      break;
    }
    case "APPROVAL_DENIED": {
      const payload = event.payload as ApprovalDeniedPayload;
      const approval = state.approvals.find((candidate) => candidate.approvalId === payload.approvalId);
      if (approval && !approval.denied) approval.denied = { ...payload, at: event.timestamp };
      break;
    }
    case "APPROVAL_USED": {
      const payload = event.payload as ApprovalUsedPayload;
      const approval = state.approvals.find((candidate) => candidate.approvalId === payload.approvalId);
      if (approval) {
        approval.uses += 1;
        approval.lastUsedAt = event.timestamp;
      }
      break;
    }
    case "EXTERNAL_ACTIVITY": {
      const payload = event.payload as ExternalActivityPayload;
      const note = { eventId: event.eventId, status: payload.status, at: payload.observedAt ?? event.timestamp };
      if (payload.corrects) {
        const target = state.external.find((entry) => entry.eventId === payload.corrects);
        if (target) target.correction = { ...note, basis: payload.basis ?? "" };
        break;
      }
      const settled = payload.settles ? state.external.find((entry) => entry.eventId === payload.settles) : undefined;
      // What a service said is not undone by a later report of an agent.
      if (settled && !(settled.settled?.evidence === "API_OBSERVED" && payload.evidence !== "API_OBSERVED")) settled.settled = { ...note, evidence: payload.evidence };
      state.external.push({ ...(event.payload as ExternalActivityPayload), eventId: event.eventId, ...(event.taskId ? { taskId: event.taskId } : {}), recordedAt: event.timestamp });
      if (state.external.length > AGENT_FOLD_KEEP.external) state.external = state.external.slice(-AGENT_FOLD_KEEP.external);
      break;
    }
  }
  pruneApprovals(state, undefined);
  return state;
}

export type ApprovalState = "PENDING" | "GRANTED" | "USED_UP" | "EXPIRED" | "DENIED";

export function approvalState(approval: FoldedApproval, nowMs = Date.now()): ApprovalState {
  if (approval.denied) return "DENIED";
  if (approval.granted) {
    if (approval.uses >= approval.granted.maxUses) return "USED_UP";
    if (Date.parse(approval.granted.expiresAt) <= nowMs) return "EXPIRED";
    return "GRANTED";
  }
  return Date.parse(approval.requestExpiresAt) <= nowMs ? "EXPIRED" : "PENDING";
}

const SETTLED: readonly ApprovalState[] = ["USED_UP", "EXPIRED", "DENIED"];

/**
 * Keeps every approval that can still change (pending, granted with uses
 * left) and the newest settled ones. `nowMs` undefined: only approvals that
 * are settled whatever the time (used up / denied) are retired.
 */
function pruneApprovals(state: FoldedAgentState, nowMs: number | undefined): void {
  const settled = state.approvals.filter((approval) => {
    const value = approvalState(approval, nowMs ?? Number.NEGATIVE_INFINITY);
    return nowMs === undefined ? value === "USED_UP" || value === "DENIED" : SETTLED.includes(value);
  });
  if (settled.length <= AGENT_FOLD_KEEP.approvalsSettled) return;
  const drop = new Set(settled.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)).slice(0, settled.length - AGENT_FOLD_KEEP.approvalsSettled));
  state.approvals = state.approvals.filter((approval) => !drop.has(approval));
}

/** What a checkpoint carries: live approvals in full, settled history bounded. */
export function compactAgentsForCheckpoint(state: FoldedAgentState, nowMs = Date.now()): FoldedAgentState {
  const next = structuredClone(state);
  pruneApprovals(next, nowMs);
  return next;
}

// --- redaction ---------------------------------------------------------------

const SECRET_FLAG = /^--?(?:[\w-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth)[\w-]*)$/i;
const SECRET_ASSIGNMENT = /^((?:[A-Za-z_][\w.-]*)?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)[\w.-]*)=(.+)$/i;
const SECRET_INLINE_FLAG = /^(--?[\w-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth)[\w-]*)=(.+)$/i;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const KNOWN_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|sbp_[A-Za-z0-9]{20,}|dgr_[A-Za-z0-9_-]{20,})\b/g;

/** argv with secret values masked: flags named like secrets, KEY=VALUE secrets, URL credentials, bearer and well-known token shapes. */
export function redactArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (SECRET_FLAG.test(arg) && index + 1 < argv.length) {
      out.push(arg, "***");
      index += 1;
      continue;
    }
    const inline = SECRET_INLINE_FLAG.exec(arg);
    if (inline) {
      out.push(`${inline[1]}=***`);
      continue;
    }
    const assignment = SECRET_ASSIGNMENT.exec(arg);
    if (assignment) {
      out.push(`${assignment[1]}=***`);
      continue;
    }
    out.push(redactText(arg));
  }
  return out;
}

/** Free text with credentials masked (URL userinfo, bearer tokens, known token shapes, KEY=VALUE secrets). */
export function redactText(text: string): string {
  return text
    .replace(URL_CREDENTIALS, "$1***:***@")
    .replace(BEARER, "$1 ***")
    .replace(KNOWN_TOKEN, "***")
    .replace(/\b((?:[A-Za-z_][\w.-]*)?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL)[\w.-]*)=(\S+)/gi, "$1=***")
    .replace(/(--?[\w-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential)[\w-]*)(=|\s+)(?!-)(\S+)/gi, "$1$2***");
}

export function boundText(text: string, max = 400): string {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
