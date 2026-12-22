import { randomBytes } from "node:crypto";
import { mkdir, stat, unlink } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { fromRoot, readJsonFile, writeFileIfMissing } from "./fs.js";
import { devguardPaths } from "./paths.js";
import { appendProjectEvents, foldEvents, readProjectEvents, type FoldedState } from "./project-state.js";
import {
  approvalState,
  boundText,
  redactArgv,
  type AgentActivityPayload,
  type ApprovalState,
  type ExternalActivityPayload,
  type FoldedApproval,
  type PolicyDecisionPayload
} from "./agent-governance.js";
import { resolvePolicy, type PolicyConfig, type PolicyEvaluation, type ResolvedPolicy, type RiskAction } from "./policy.js";

/**
 * Governance records in the project ledger: policy decisions, approvals
 * and their use, agent session activity, external-service observations.
 * Approvals are only ever granted by a person at a local terminal
 * (`dev-guard approval grant`), never by an agent's own report.
 */

export async function loadPolicy(root: string): Promise<ResolvedPolicy> {
  const config = await readJsonFile<{ policy?: PolicyConfig }>(fromRoot(root, devguardPaths.config), {});
  return resolvePolicy(config.policy);
}

export async function readFolded(root: string): Promise<FoldedState> {
  return foldEvents(await readProjectEvents(root).catch(() => []));
}

export function displayCommand(argv: readonly string[]): string {
  return boundText(redactArgv(argv).map(shellQuote).join(" "), 400);
}

function shellQuote(arg: string): string {
  return /^[\w@%+=:,./*-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

export async function recordPolicyDecision(root: string, input: { taskId?: string; evaluation: PolicyEvaluation; enforced: boolean; command: string; path: PolicyDecisionPayload["path"]; approvalId?: string; worktree?: string }): Promise<string> {
  const decisionId = newId("pol");
  await appendProjectEvents(root, [{
    type: "POLICY_DECISION",
    ...(input.taskId ? { taskId: input.taskId } : {}),
    provenance: "OBSERVED",
    payload: {
      decisionId,
      mode: input.evaluation.mode,
      verdict: input.evaluation.verdict,
      enforced: input.enforced,
      actions: [...new Set(input.evaluation.actions.map((entry) => entry.action))],
      reasons: input.evaluation.reasons.slice(0, 8).map((reason) => boundText(reason, 200)),
      command: input.command,
      candidateHash: input.evaluation.candidateHash,
      path: input.path,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      ...(input.worktree ? { worktree: input.worktree } : {})
    }
  }]);
  return decisionId;
}

/** Pending requests expire if nobody answers them within this time. */
export const APPROVAL_REQUEST_TTL_MS = 24 * 60 * 60_000;

/**
 * The approval for this exact candidate: an existing pending request is
 * reused (asking twice does not create two), otherwise a new request is
 * recorded.
 */
export async function requestApproval(root: string, input: { taskId?: string; evaluation: PolicyEvaluation; command: string; cwd: string; worktree?: string; now?: number }): Promise<{ approval: FoldedApproval; created: boolean }> {
  const now = input.now ?? Date.now();
  const folded = await readFolded(root);
  const existing = (folded.agents?.approvals ?? []).find((approval) => approval.candidateHash === input.evaluation.candidateHash && approvalState(approval, now) === "PENDING");
  if (existing) return { approval: existing, created: false };
  const approvalId = newId("apr");
  const target = [...new Set(input.evaluation.actions.filter((entry) => input.evaluation.needsApproval.includes(entry.action)).map((entry) => entry.target).filter(Boolean))].join(", ");
  const payload = {
    approvalId,
    actions: input.evaluation.needsApproval,
    command: input.command,
    candidateHash: input.evaluation.candidateHash,
    ...(target ? { target: boundText(target, 200) } : {}),
    cwd: input.cwd,
    ...(input.worktree ? { worktree: input.worktree } : {}),
    requestExpiresAt: new Date(now + APPROVAL_REQUEST_TTL_MS).toISOString()
  };
  const [event] = await appendProjectEvents(root, [{ type: "APPROVAL_REQUESTED", ...(input.taskId ? { taskId: input.taskId } : {}), provenance: "OBSERVED", timestamp: new Date(now).toISOString(), payload }]);
  return { approval: { ...payload, ...(input.taskId ? { taskId: input.taskId } : {}), requestedAt: event.timestamp, uses: 0 }, created: true };
}

export class ApprovalError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "ApprovalError";
  }
}

/** Environment markers of a shell an AI agent started. A grant from such a shell would be the agent approving itself. */
export const AGENT_SHELL_MARKERS = ["CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "DC_REMOTE_DEVICE", "DEV_GUARD_AGENT"] as const;

export function agentShellMarkers(env: NodeJS.ProcessEnv): string[] {
  return AGENT_SHELL_MARKERS.filter((key) => Boolean(env[key]?.trim()));
}

export interface GrantInput {
  approvalId: string;
  /** Approval lifetime from now; defaults to the policy's approvalTtlMinutes. */
  ttlMinutes?: number;
  maxUses?: number;
  /** The caller decides whether this is a person at a terminal; the CLI passes the real TTY state. */
  interactive: boolean;
  env: NodeJS.ProcessEnv;
  /** Asks the person to confirm; resolves to their answer. */
  confirm: (summary: string) => Promise<string>;
  now?: number;
}

/**
 * A person grants an approval. Refused from a non-interactive shell or from
 * any shell an agent started (its environment markers), so an agent cannot
 * approve its own request through DevGuard. Same-user processes can still
 * forge a terminal; this is a guard against an agent's ordinary tool use,
 * not against a hostile local process (see docs/universal-agents.md).
 */
export async function grantApproval(root: string, input: GrantInput): Promise<FoldedApproval> {
  const markers = agentShellMarkers(input.env);
  if (markers.length) throw new ApprovalError(`Refused: this shell was started by an AI agent (${markers.join(", ")}). Approve from your own terminal.`, "agent_shell");
  if (!input.interactive) throw new ApprovalError("Refused: approvals are granted only at an interactive terminal (stdin and stdout must be a TTY).", "not_interactive");
  const now = input.now ?? Date.now();
  const policy = await loadPolicy(root);
  const approval = (await readFolded(root)).agents?.approvals.find((entry) => entry.approvalId === input.approvalId);
  if (!approval) throw new ApprovalError(`No approval request ${input.approvalId} in this project.`, "unknown");
  const state = approvalState(approval, now);
  if (state !== "PENDING") throw new ApprovalError(`Approval ${input.approvalId} is ${state}, not pending.`, state.toLowerCase());
  const ttl = Math.min(Math.max(1, input.ttlMinutes ?? policy.approvalTtlMinutes), 24 * 60);
  const maxUses = Math.min(Math.max(1, Math.floor(input.maxUses ?? policy.approvalMaxUses)), 20);
  const summary = [
    `Approve ${approval.approvalId}?`,
    `  actions:  ${approval.actions.join(", ")}`,
    ...(approval.target ? [`  target:   ${approval.target}`] : []),
    `  command:  ${approval.command}`,
    `  in:       ${approval.worktree ? `worktree ${approval.worktree}, ` : ""}${approval.cwd}`,
    ...(approval.taskId ? [`  task:     ${approval.taskId}`] : []),
    `  valid:    ${ttl} min, ${maxUses} use${maxUses === 1 ? "" : "s"}, for exactly this command, directory, task and script contents`,
    `Type "yes" to approve: `
  ].join("\n");
  const answer = (await input.confirm(summary)).trim().toLowerCase();
  if (answer !== "yes") throw new ApprovalError("Not approved (the answer was not \"yes\"). Nothing was recorded.", "declined");
  const payload = { approvalId: approval.approvalId, expiresAt: new Date(now + ttl * 60_000).toISOString(), maxUses, approver: localUser(), source: "local-tty" as const };
  await appendProjectEvents(root, [{ type: "APPROVAL_GRANTED", ...(approval.taskId ? { taskId: approval.taskId } : {}), provenance: "USER_DECISION", timestamp: new Date(now).toISOString(), payload }]);
  return { ...approval, granted: { ...payload, at: new Date(now).toISOString() } };
}

export async function denyApproval(root: string, input: { approvalId: string; reason?: string; interactive: boolean; env: NodeJS.ProcessEnv }): Promise<void> {
  const markers = agentShellMarkers(input.env);
  if (markers.length) throw new ApprovalError(`Refused: this shell was started by an AI agent (${markers.join(", ")}).`, "agent_shell");
  if (!input.interactive) throw new ApprovalError("Refused: approvals are answered only at an interactive terminal.", "not_interactive");
  const approval = (await readFolded(root)).agents?.approvals.find((entry) => entry.approvalId === input.approvalId);
  if (!approval) throw new ApprovalError(`No approval request ${input.approvalId} in this project.`, "unknown");
  await appendProjectEvents(root, [{ type: "APPROVAL_DENIED", ...(approval.taskId ? { taskId: approval.taskId } : {}), provenance: "USER_DECISION", payload: { approvalId: approval.approvalId, approver: localUser(), source: "local-tty", ...(input.reason ? { reason: boundText(input.reason, 200) } : {}) } }]);
}

function localUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "local-user";
  }
}

export type ConsumeResult =
  | { ok: true; approval: FoldedApproval; use: number }
  | { ok: false; reason: "none" | "expired" | "used_up" | "denied" | "pending" | "mismatch" | "lock"; approvalId?: string; detail: string };

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/**
 * Uses one granted approval for this exact candidate. Under a project lock
 * the ledger is re-read, so two concurrent runs can never both use a
 * single-use approval.
 */
export async function consumeApproval(root: string, input: { candidateHash: string; approvalId?: string; taskId?: string; now?: number }): Promise<ConsumeResult> {
  const lockPath = fromRoot(root, devguardPaths.approvalLock);
  const release = await acquireLock(lockPath);
  if (!release) return { ok: false, reason: "lock", detail: "Another DevGuard process holds the approval lock; retry." };
  try {
    const now = input.now ?? Date.now();
    const approvals = (await readFolded(root)).agents?.approvals ?? [];
    const named = input.approvalId ? approvals.find((entry) => entry.approvalId === input.approvalId) : undefined;
    if (input.approvalId && !named) return { ok: false, reason: "none", approvalId: input.approvalId, detail: `No approval ${input.approvalId} in this project.` };
    if (named && named.candidateHash !== input.candidateHash) {
      return { ok: false, reason: "mismatch", approvalId: named.approvalId, detail: `Approval ${named.approvalId} was given for a different command, directory, task or script contents; it does not cover this one.` };
    }
    const candidates = named ? [named] : approvals.filter((entry) => entry.candidateHash === input.candidateHash);
    const usable = candidates.find((entry) => approvalState(entry, now) === "GRANTED");
    if (!usable) {
      const latest = candidates.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)).at(-1);
      if (!latest) return { ok: false, reason: "none", detail: "No approval covers this command." };
      const state = approvalState(latest, now);
      const reason = ({ EXPIRED: "expired", USED_UP: "used_up", DENIED: "denied", PENDING: "pending", GRANTED: "none" } as const)[state];
      return { ok: false, reason, approvalId: latest.approvalId, detail: `Approval ${latest.approvalId} is ${state}.` };
    }
    const use = usable.uses + 1;
    await appendProjectEvents(root, [{ type: "APPROVAL_USED", ...(input.taskId ? { taskId: input.taskId } : {}), provenance: "OBSERVED", timestamp: new Date(now).toISOString(), payload: { approvalId: usable.approvalId, candidateHash: input.candidateHash, use } }]);
    return { ok: true, approval: { ...usable, uses: use }, use };
  } finally {
    await release();
  }
}

/** A short exclusive file lock (approvals, leases); a holder that crashed is taken over after LOCK_STALE_MS. */
export async function acquireLock(path: string): Promise<(() => Promise<void>) | undefined> {
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if ((await writeFileIfMissing(path, `${process.pid} ${Date.now()}`)) === "created") return () => unlink(path).catch(() => undefined);
    const held = await stat(path).catch(() => undefined);
    if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
      await unlink(path).catch(() => undefined);
      continue;
    }
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

export interface ApprovalView {
  approvalId: string;
  state: ApprovalState;
  actions: string[];
  command: string;
  target?: string;
  cwd: string;
  worktree?: string;
  taskId?: string;
  requestedAt: string;
  expiresAt: string;
  uses: number;
  maxUses?: number;
  approver?: string;
}

export function approvalViews(approvals: readonly FoldedApproval[], now = Date.now()): ApprovalView[] {
  return approvals.map((approval) => ({
    approvalId: approval.approvalId,
    state: approvalState(approval, now),
    actions: approval.actions,
    command: approval.command,
    ...(approval.target ? { target: approval.target } : {}),
    cwd: approval.cwd,
    ...(approval.worktree ? { worktree: approval.worktree } : {}),
    ...(approval.taskId ? { taskId: approval.taskId } : {}),
    requestedAt: approval.requestedAt,
    expiresAt: approval.granted?.expiresAt ?? approval.requestExpiresAt,
    uses: approval.uses,
    ...(approval.granted ? { maxUses: approval.granted.maxUses, approver: approval.granted.approver } : approval.denied ? { approver: approval.denied.approver } : {})
  }));
}

// --- session activity ---------------------------------------------------------

/** Heartbeats closer together than this are not recorded again (the ledger stays small). */
export const HEARTBEAT_MIN_INTERVAL_MS = 60_000;

export async function recordActivity(root: string, taskId: string, payload: AgentActivityPayload, options: { provenance?: "OBSERVED" | "AGENT_REPORTED"; now?: number; folded?: FoldedState } = {}): Promise<{ recorded: boolean; lastAt?: string }> {
  const now = options.now ?? Date.now();
  if (payload.kind === "heartbeat") {
    const folded = options.folded ?? (await readFolded(root));
    const last = folded.agents?.activity.find((entry) => entry.taskId === taskId);
    if (last && now - Date.parse(last.lastAt) < HEARTBEAT_MIN_INTERVAL_MS && !last.disconnectedAt) return { recorded: false, lastAt: last.lastAt };
  }
  const [event] = await appendProjectEvents(root, [{ type: "AGENT_ACTIVITY", taskId, provenance: options.provenance ?? "OBSERVED", timestamp: new Date(now).toISOString(), payload }]);
  return { recorded: true, lastAt: event.timestamp };
}

export async function recordExternal(root: string, input: { taskId?: string; payload: ExternalActivityPayload }): Promise<string> {
  const provenance = input.payload.evidence === "AGENT_REPORTED" ? "AGENT_REPORTED" : input.payload.evidence === "NOT_OBSERVABLE" ? "DERIVED" : "OBSERVED";
  const [event] = await appendProjectEvents(root, [{ type: "EXTERNAL_ACTIVITY", ...(input.taskId ? { taskId: input.taskId } : {}), provenance, payload: { ...input.payload, ...(input.payload.detail ? { detail: boundText(input.payload.detail, 300) } : {}) } }]);
  return event.eventId;
}

export function approvalNeededActions(evaluation: PolicyEvaluation): RiskAction[] {
  return evaluation.needsApproval;
}
