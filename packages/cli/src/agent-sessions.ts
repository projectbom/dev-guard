import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { approvalState, UNKNOWN_ATTRIBUTION, type AgentAttribution, type AgentTransport, type AttributionSource, type FoldedTaskActivity, type PolicyMode } from "./agent-governance.js";
import type { FoldedState, FoldedTask } from "./project-state.js";
import { redactSensitive } from "./privacy.js";
import type { ObservedThreadIdentity } from "./thread-ownership.js";

/**
 * Agent working sessions, derived from the ledger. A session is one agent's
 * work on one DevGuard task: `sessionId` = the task id, `continuationId` =
 * the task it continues. Status is derived, never stored, so a restart of
 * watch or of an MCP server loses nothing: the ledger is the session
 * record.
 */

/**
 * COMPLETED / FAILED / STOPPED / BLOCKED: closed, by its last outcome (PASS or
 * none / FAIL / STOPPED / BLOCKED). RESUMED: left open, then continued by a
 * later task. RECONCILED: settled without `done` by `dev-guard ledger
 * reconcile` (interrupted or abandoned — never completed).
 */
export type SessionStatus = "IDLE" | "RUNNING" | "WAITING_APPROVAL" | "VALIDATING" | "COMPLETED" | "FAILED" | "STOPPED" | "BLOCKED" | "RESUMED" | "RECONCILED" | "INTERRUPTED" | "DISCONNECTED" | "UNKNOWN";
export type CapabilityLevel = "FULL" | "PARTIAL" | "UNAVAILABLE" | "UNKNOWN";

export interface CapabilityMatrix {
  DETECTION: CapabilityLevel;
  CONTEXT_INTEGRATION: CapabilityLevel;
  SESSION_TRACKING: CapabilityLevel;
  EXECUTION_CONTROL: CapabilityLevel;
  EXTERNAL_VERIFICATION: CapabilityLevel;
}

export interface SessionView {
  sessionId: string;
  taskId: string;
  continuationId?: string;
  task: string;
  status: SessionStatus;
  statusNote?: string;
  agent: AgentAttribution;
  /** "remote" when the agent's loop runs off this machine (DC remote, remote MCP). */
  location: "local" | "remote" | "unknown";
  worktree?: string;
  startedAt: string;
  lastActivityAt: string;
  completedAt?: string;
  outcome?: string;
  finishBy: "agent" | "hook-or-watch";
  /** Ran beside the current task as a parallel task (parallel-tasks.ts). */
  parallel?: "edit" | "read-only";
  validations: { observed: number; reported: number; failed: number };
  pendingApprovals: number;
  capability: CapabilityMatrix;
}

export interface SessionsOverview {
  generatedAt: string;
  current?: string;
  sessions: SessionView[];
  /** More than one session active in the activity window: they may touch the same files. */
  concurrent: { taskIds: string[]; note: string } | undefined;
  policyMode: PolicyMode;
}

/** No activity for this long: an open session is no longer treated as running. */
export const SESSION_ACTIVE_WINDOW_MS = 30 * 60_000;
/** A managed check still "running" after this long is not believed. */
const RUN_STALE_MS = 2 * 60 * 60_000;

// --- attribution ------------------------------------------------------------------

/**
 * What a shell can prove about the agent that runs it: the environment
 * markers the launching program set. Self-reported provider/client fill in
 * only what nothing observed, and stay AGENT_REPORTED.
 */
export function shellAttribution(env: NodeJS.ProcessEnv, reported: { provider?: string; client?: string } = {}): AgentAttribution {
  const remote = env.DC_REMOTE_DEVICE?.trim() === "true";
  const base: AgentAttribution = { ...UNKNOWN_ATTRIBUTION, transport: remote ? "cli-desktop-commander-remote" : "cli", transportSource: "OBSERVED" };
  if (env.CODEX_THREAD_ID?.trim()) return { ...base, provider: "codex", providerSource: "OBSERVED", client: "codex", clientSource: "OBSERVED" };
  if (env.CLAUDE_CODE_SESSION_ID?.trim() || env.CLAUDECODE?.trim() === "1") return { ...base, provider: "claude", providerSource: "OBSERVED", client: "claude-code", clientSource: "OBSERVED" };
  return withReported(base, { provider: reported.provider ?? env.DEV_GUARD_AGENT_PROVIDER, client: reported.client ?? env.DEV_GUARD_AGENT_CLIENT });
}

/**
 * Generic self-identification for any client DevGuard has no detector for:
 * `DEV_GUARD_AGENT_PROVIDER` / `DEV_GUARD_AGENT_CLIENT` in the agent's shell
 * or in its MCP server entry's `env`. Always AGENT_REPORTED (anyone can set
 * an env variable), never OBSERVED, and never above an observed marker.
 */
export function reportedIdentityFromEnv(env: NodeJS.ProcessEnv): { provider?: string; client?: string } {
  return { ...(env.DEV_GUARD_AGENT_PROVIDER?.trim() ? { provider: env.DEV_GUARD_AGENT_PROVIDER } : {}), ...(env.DEV_GUARD_AGENT_CLIENT?.trim() ? { client: env.DEV_GUARD_AGENT_CLIENT } : {}) };
}

export function mcpAttribution(input: { transport: Extract<AgentTransport, "mcp-stdio" | "mcp-http" | "mcp-tunnel">; identity?: ObservedThreadIdentity; clientInfo?: { name?: string; version?: string }; credential?: string; reported?: { provider?: string; client?: string } }): AgentAttribution {
  const base: AgentAttribution = { ...UNKNOWN_ATTRIBUTION, transport: input.transport, transportSource: "OBSERVED", ...(input.credential ? { credential: input.credential } : {}) };
  // The client's own `initialize` clientInfo is what it says it is: reported, not observed.
  const clientName = input.clientInfo?.name?.trim().slice(0, 60);
  const withClient: AgentAttribution = clientName ? { ...base, client: clientName, clientSource: "AGENT_REPORTED" } : base;
  if (input.identity?.source === "mcp-env") return { ...withClient, provider: input.identity.provider, providerSource: "OBSERVED" };
  if (input.identity) return { ...withClient, provider: input.identity.provider, providerSource: "AGENT_REPORTED" };
  const fromClient = clientName ? providerFromClientName(clientName) : undefined;
  if (fromClient) return { ...withClient, provider: fromClient, providerSource: "AGENT_REPORTED" };
  return withReported(withClient, input.reported ?? {});
}

function providerFromClientName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.includes("claude")) return "claude";
  if (lower.includes("codex")) return "codex";
  if (lower.includes("openai") || lower.includes("chatgpt")) return "openai";
  return undefined;
}

function withReported(base: AgentAttribution, reported: { provider?: string; client?: string }): AgentAttribution {
  const clean = (value: string | undefined) => value?.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40) || undefined;
  const provider = clean(reported.provider);
  const client = clean(reported.client);
  return {
    ...base,
    ...(provider && base.providerSource === "UNKNOWN" ? { provider, providerSource: "AGENT_REPORTED" as AttributionSource } : {}),
    ...(client && !base.client ? { client, clientSource: "AGENT_REPORTED" as AttributionSource } : {})
  };
}

export function locationOf(agent: AgentAttribution): SessionView["location"] {
  if (agent.transport === "cli-desktop-commander-remote" || agent.transport === "mcp-http" || agent.transport === "mcp-tunnel") return "remote";
  if (agent.transport === "unknown") return "unknown";
  return "local";
}

// --- capability ---------------------------------------------------------------------

export interface CapabilityInputs {
  watchRunning: boolean;
  policyMode: PolicyMode;
  /** Claude Code PreToolUse policy hook installed for this project. */
  claudePolicyHook: boolean;
  /** Codex PreToolUse policy hook installed for this project (enforced once the user trusted it in Codex). */
  codexPolicyHook?: boolean;
  /** Completion (Stop) hook verified for the provider. */
  stopHook?: boolean;
  externalAdapters: number;
}

/**
 * What DevGuard can actually do for an agent on this transport — never
 * FULL execution control: no managed path covers an agent's own edits.
 */
export function capabilityFor(agent: AgentAttribution, inputs: CapabilityInputs): CapabilityMatrix {
  const transport = agent.transport;
  const known = transport !== "unknown";
  const detection: CapabilityLevel = inputs.watchRunning ? (locationOf(agent) === "remote" ? "PARTIAL" : "FULL") : "UNAVAILABLE";
  const context: CapabilityLevel = known ? "FULL" : "UNAVAILABLE";
  const session: CapabilityLevel =
    transport === "mcp-stdio" ? (inputs.stopHook ? "FULL" : "PARTIAL")
      : transport === "cli" || transport === "cli-desktop-commander-remote" || transport === "mcp-http" || transport === "mcp-tunnel" ? "PARTIAL"
        : "UNAVAILABLE";
  let control: CapabilityLevel = "UNAVAILABLE";
  if (inputs.policyMode !== "observe") {
    if (transport === "cli" || transport === "cli-desktop-commander-remote") control = "PARTIAL";
    if (transport === "mcp-stdio" && agent.provider === "claude" && inputs.claudePolicyHook) control = "PARTIAL";
    if (transport === "mcp-stdio" && agent.provider === "codex" && inputs.codexPolicyHook) control = "PARTIAL";
  }
  const external: CapabilityLevel = transport === "cli" || transport === "cli-desktop-commander-remote" ? "PARTIAL" : inputs.externalAdapters > 0 ? "PARTIAL" : "UNAVAILABLE";
  return { DETECTION: detection, CONTEXT_INTEGRATION: context, SESSION_TRACKING: session, EXECUTION_CONTROL: control, EXTERNAL_VERIFICATION: external };
}

export const CAPABILITY_NOTES: Record<keyof CapabilityMatrix, string> = {
  DETECTION: "file changes seen by `dev-guard watch` (remote agents' edits are seen; who made them is not)",
  CONTEXT_INTEGRATION: "the agent receives DevGuard task context (prepare_task_context / agent start)",
  SESSION_TRACKING: "start, activity and finish are recorded (FULL only with a verified Stop hook)",
  EXECUTION_CONTROL: "policy is enforced only for commands run through a managed path (agent exec/run, the Claude Code or Codex PreToolUse hook, the Desktop Commander shell guard) — never FULL",
  EXTERNAL_VERIFICATION: "external-service changes are observed (managed command exit code, or an adapter reading the service)"
};

// --- sessions -----------------------------------------------------------------------

export interface DeriveSessionsInput {
  folded: FoldedState;
  currentTaskId?: string;
  /** The runtime's open task, if it is open by the ledger. */
  openTaskId?: string;
  capability: CapabilityInputs;
  now?: number;
  limit?: number;
}

export function deriveSessions(input: DeriveSessionsInput): SessionsOverview {
  const now = input.now ?? Date.now();
  const { folded } = input;
  const activityByTask = new Map((folded.agents?.activity ?? []).map((entry) => [entry.taskId, entry]));
  const approvals = folded.agents?.approvals ?? [];
  const tasks = [...folded.tasks].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const recent = tasks.slice(-(input.limit ?? 12));
  const laterStart = new Map<string, FoldedTask>();
  for (let index = 0; index < tasks.length - 1; index += 1) laterStart.set(tasks[index].taskId, tasks[index + 1]);
  const continuedBy = new Map<string, FoldedTask>();
  for (const task of tasks) if (task.continues && !continuedBy.has(task.continues)) continuedBy.set(task.continues, task);
  const sessions = recent.map((task) => sessionFor(task, {
    activity: activityByTask.get(task.taskId),
    pendingApprovals: approvals.filter((approval) => approval.taskId === task.taskId && approvalState(approval, now) === "PENDING").length,
    validations: folded.validations.filter((validation) => validation.taskId === task.taskId && validation.binding !== "UNBOUND"),
    isOpen: !task.closedAt && (task.taskId === input.openTaskId || Boolean(activityByTask.get(task.taskId))),
    replacedBy: !task.closedAt && task.taskId !== input.openTaskId ? laterStart.get(task.taskId) : undefined,
    continuedBy: continuedBy.get(task.taskId),
    capability: input.capability,
    now
  })).reverse();
  const active = sessions.filter((session) => ["RUNNING", "VALIDATING", "WAITING_APPROVAL"].includes(session.status));
  const concurrent = active.length > 1
    ? { taskIds: active.map((session) => session.taskId), note: `${active.length} sessions were active in the last ${SESSION_ACTIVE_WINDOW_MS / 60_000} minutes. DevGuard keeps one current task per project: checks of the others bind only with their --task-id, and their edits may overlap.` }
    : undefined;
  return { generatedAt: new Date(now).toISOString(), ...(input.currentTaskId ? { current: input.currentTaskId } : {}), sessions, concurrent, policyMode: input.capability.policyMode };
}

function sessionFor(task: FoldedTask, context: {
  activity?: FoldedTaskActivity;
  pendingApprovals: number;
  validations: FoldedState["validations"];
  isOpen: boolean;
  replacedBy?: FoldedTask;
  continuedBy?: FoldedTask;
  capability: CapabilityInputs;
  now: number;
}): SessionView {
  const agent = task.agent ?? UNKNOWN_ATTRIBUTION;
  const times = [task.startedAt, context.activity?.lastAt, ...context.validations.map((validation) => validation.recordedAt), ...task.outcomes.map((outcome) => outcome.recordedAt)].filter((value): value is string => Boolean(value));
  const lastActivityAt = times.sort().at(-1) ?? task.startedAt;
  const idleMs = context.now - Date.parse(lastActivityAt);
  const outcome = task.outcomes.at(-1)?.status;
  let status: SessionStatus;
  let statusNote: string | undefined;
  if (task.reconciled) {
    status = "RECONCILED";
    statusNote = `settled as ${task.reconciled.state.toLowerCase()} at ${task.reconciled.at} without \`done\` (${task.reconciled.reason}); not completed`;
  } else if (task.closedAt) {
    status = outcome === "BLOCKED" ? "BLOCKED" : outcome === "FAIL" ? "FAILED" : outcome === "STOPPED" ? "STOPPED" : "COMPLETED";
    statusNote = outcome ? `closed with outcome ${outcome}${outcome === "PASS" || outcome === "FAIL" ? " (agent-reported)" : ""}` : "closed without a recorded outcome";
  } else if (context.continuedBy && context.continuedBy.startedAt > task.startedAt) {
    status = "RESUMED";
    statusNote = `left open, then continued by task ${context.continuedBy.taskId} (${context.continuedBy.startedAt}); this one was never closed`;
  } else if (context.activity?.disconnectedAt && context.activity.disconnectedAt >= (context.activity.lastAt ?? "")) {
    status = "DISCONNECTED";
    statusNote = `the agent's connection closed at ${context.activity.disconnectedAt}; the task is still open, not completed`;
  } else if (context.pendingApprovals > 0) {
    status = "WAITING_APPROVAL";
    statusNote = `${context.pendingApprovals} approval request${context.pendingApprovals === 1 ? "" : "s"} waiting for the user (\`dev-guard approval list\`)`;
  } else if (context.activity?.openRun && context.now - Date.parse(context.activity.openRun.startedAt) < RUN_STALE_MS) {
    status = context.activity.openRun.runKind === "check" ? "VALIDATING" : "RUNNING";
    statusNote = `${context.activity.openRun.runKind === "check" ? "check" : "command"} running since ${context.activity.openRun.startedAt}`;
  } else if (context.replacedBy && (!context.activity || context.activity.lastAt < context.replacedBy.startedAt)) {
    status = "INTERRUPTED";
    statusNote = `left unfinished when task ${context.replacedBy.taskId} started; not completed`;
  } else if (idleMs <= SESSION_ACTIVE_WINDOW_MS) {
    status = "RUNNING";
  } else if (task.finishBy === "agent") {
    status = "INTERRUPTED";
    statusNote = `no activity for ${Math.round(idleMs / 60_000)} min and no \`agent finish\`; left open, not completed`;
  } else if (context.isOpen) {
    status = "UNKNOWN";
    statusNote = `no activity seen for ${Math.round(idleMs / 60_000)} min; it closes on the agent's Stop hook, watch auto-finalize, or \`dev-guard done\``;
  } else {
    status = "INTERRUPTED";
    statusNote = "never closed";
  }
  const observed = context.validations.filter((validation) => validation.provenance === "OBSERVED" && !validation.supersededBy).length;
  const reported = context.validations.filter((validation) => validation.provenance !== "OBSERVED" && !validation.supersededBy).length;
  const failed = context.validations.filter((validation) => validation.status === "FAIL" && !validation.supersededBy).length;
  return {
    sessionId: task.taskId,
    taskId: task.taskId,
    ...(task.continues ? { continuationId: task.continues } : {}),
    // Task text an older version stored unmasked is masked on the way out (privacy.ts).
    task: redactSensitive(task.task.length > 140 ? `${task.task.slice(0, 139)}…` : task.task),
    status,
    ...(statusNote ? { statusNote } : {}),
    agent,
    location: locationOf(agent),
    ...(task.worktree ? { worktree: task.worktree } : {}),
    startedAt: task.startedAt,
    lastActivityAt,
    ...(task.closedAt ? { completedAt: task.closedAt } : {}),
    ...(outcome ? { outcome } : {}),
    finishBy: task.finishBy === "agent" ? "agent" : "hook-or-watch",
    ...(task.parallel ? { parallel: task.parallel } : {}),
    validations: { observed, reported, failed },
    pendingApprovals: context.pendingApprovals,
    capability: capabilityFor(agent, context.capability)
  };
}

// --- Desktop Commander history (read-only) ----------------------------------------------

export interface DesktopCommanderActivity {
  available: boolean;
  path: string;
  /** Entries read (DC keeps its newest 1,000). */
  entries: number;
  since?: string;
  /** Tool calls that name this project's path. */
  projectCalls: number;
  /** Of those, how many went through `dev-guard agent …`. */
  viaDevGuard: number;
  writes: number;
  lastAt?: string;
  /**
   * Desktop Commander work on this project grouped into sessions (a gap of
   * 30 min starts a new one). Derived from Desktop Commander's own history:
   * which AI client made the calls, and whether they came from the remote
   * device or a local client, is not recorded there.
   */
  sessions?: DesktopCommanderSession[];
  note: string;
}

export interface DesktopCommanderSession {
  startedAt: string;
  lastAt: string;
  calls: number;
  /** Calls whose command ran `dev-guard …` (the managed path). */
  viaDevGuard: number;
  /** write_file / edit_block / move_file … calls inside the project. */
  writes: number;
  /** Project-relative files written by those calls (at most 12). */
  files: string[];
  /** Commands that look like a test/build/typecheck/lint check. */
  checks: number;
  /** Shell commands (start_process) that named the project. */
  commands: number;
  /** DevGuard tasks a Desktop Commander remote agent had open during the session (filled by the caller). */
  linkedTaskIds?: string[];
  /** UNMANAGED: no call went through DevGuard and no remote task was open. */
  managed?: "MANAGED" | "PARTIAL" | "UNMANAGED";
}

const DC_SESSION_GAP_MS = 30 * 60_000;
const DC_WRITE_TOOLS = /^(?:write_file|edit_block|move_file|create_directory|write_pdf)$/;
const DC_CHECK = /\b(?:(?:pnpm|npm|yarn|bun)\s+(?:[-\w=]+\s+)*(?:run\s+)?(?:test|build|typecheck|lint)\b|tsc\b|vitest\b|jest\b|pytest\b|eslint\b|node\s+--test\b|go\s+test\b|cargo\s+test\b|playwright\s+test\b)/;

export function desktopCommanderHistoryPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEV_GUARD_DC_HISTORY?.trim() || join(homedir(), ".claude-server-commander", "tool-history.jsonl");
}

const DC_MAX_BYTES = 6 * 1024 * 1024;

/**
 * Desktop Commander's own local tool history (timestamp, tool, arguments —
 * not which AI client called it, and not where a command ran unless the
 * command names the path). Read-only and bounded; only counts leave this
 * function, never command text.
 */
export async function readDesktopCommanderActivity(projectPaths: readonly string[], options: { env?: NodeJS.ProcessEnv; sinceMs?: number } = {}): Promise<DesktopCommanderActivity> {
  const path = desktopCommanderHistoryPath(options.env);
  const empty = (note: string): DesktopCommanderActivity => ({ available: false, path, entries: 0, projectCalls: 0, viaDevGuard: 0, writes: 0, note });
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return empty("Desktop Commander history not found on this machine.");
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return empty("Desktop Commander history is not readable.");
  let text: string;
  try {
    const length = Math.min(info.size, DC_MAX_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, info.size - length);
    text = buffer.toString("utf8");
  } finally {
    await handle.close();
  }
  const roots = projectPaths.filter(Boolean);
  let entries = 0;
  let projectCalls = 0;
  let viaDevGuard = 0;
  let writes = 0;
  let lastAt: string | undefined;
  let since: string | undefined;
  const sessions: DesktopCommanderSession[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: { timestamp?: string; toolName?: string; arguments?: Record<string, unknown> };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record.timestamp || !record.toolName) continue;
    if (options.sinceMs && Date.parse(record.timestamp) < options.sinceMs) continue;
    entries += 1;
    since ??= record.timestamp;
    const args = record.arguments ?? {};
    const command = typeof args.command === "string" ? args.command : "";
    const paths = [args.path, args.file_path, args.source, args.destination, ...(Array.isArray(args.paths) ? args.paths : [])].filter((value): value is string => typeof value === "string");
    const touches = roots.some((root) => command.includes(root) || paths.some((value) => value === root || value.startsWith(`${root}/`)));
    if (!touches) continue;
    projectCalls += 1;
    const managedCall = /\bdev-guard\s+(?:agent|hook)\b/.test(command);
    const isWrite = DC_WRITE_TOOLS.test(record.toolName);
    if (managedCall) viaDevGuard += 1;
    if (isWrite) writes += 1;
    lastAt = record.timestamp;
    const at = Date.parse(record.timestamp);
    let session = sessions.at(-1);
    if (!session || at - Date.parse(session.lastAt) > DC_SESSION_GAP_MS) {
      session = { startedAt: record.timestamp, lastAt: record.timestamp, calls: 0, viaDevGuard: 0, writes: 0, files: [], checks: 0, commands: 0 };
      sessions.push(session);
    }
    session.calls += 1;
    session.lastAt = record.timestamp;
    if (managedCall) session.viaDevGuard += 1;
    if (record.toolName === "start_process" && command) {
      session.commands += 1;
      if (DC_CHECK.test(command)) session.checks += 1;
    }
    if (isWrite) {
      session.writes += 1;
      for (const value of paths) {
        const root = roots.find((candidate) => value.startsWith(`${candidate}/`));
        if (!root) continue;
        const rel = value.slice(root.length + 1);
        if (session.files.length < 12 && !session.files.includes(rel)) session.files.push(rel);
      }
    }
  }
  return {
    available: true,
    path,
    entries,
    ...(since ? { since } : {}),
    projectCalls,
    viaDevGuard,
    writes,
    ...(lastAt ? { lastAt } : {}),
    sessions: sessions.slice(-10).reverse(),
    note: "Desktop Commander records tool calls, not which AI client made them, and a command's directory only when the command names it. Calls that never name this project's path are not counted."
  };
}

/**
 * Mark each Desktop Commander session MANAGED / PARTIAL / UNMANAGED against
 * the ledger: a DevGuard task started from a Desktop Commander remote shell
 * and active during the session links it. Calls through `dev-guard` count as
 * managed; everything else Desktop Commander did (its file tools, plain
 * shell commands) did not pass DevGuard's policy unless the shell guard ran.
 */
export function linkDesktopCommanderSessions(activity: DesktopCommanderActivity, folded: FoldedState, guardInstalled: boolean): DesktopCommanderActivity {
  if (!activity.sessions?.length) return activity;
  const remoteTasks = folded.tasks.filter((task) => task.agent?.transport === "cli-desktop-commander-remote");
  const lastActivity = new Map((folded.agents?.activity ?? []).map((entry) => [entry.taskId, entry.lastAt]));
  const sessions = activity.sessions.map((session) => {
    const start = Date.parse(session.startedAt) - DC_SESSION_GAP_MS;
    const end = Date.parse(session.lastAt);
    const linked = remoteTasks
      .filter((task) => {
        const taskStart = Date.parse(task.startedAt);
        const taskEnd = Date.parse(task.closedAt ?? lastActivity.get(task.taskId) ?? task.startedAt) + DC_SESSION_GAP_MS;
        return taskStart <= end && taskEnd >= start;
      })
      .map((task) => task.taskId);
    const managed: DesktopCommanderSession["managed"] =
      linked.length === 0 && session.viaDevGuard === 0 ? "UNMANAGED"
        : session.viaDevGuard === session.calls ? "MANAGED"
          : "PARTIAL";
    return { ...session, ...(linked.length ? { linkedTaskIds: linked } : {}), managed };
  });
  return {
    ...activity,
    sessions,
    note: `${activity.note}${guardInstalled ? " The Desktop Commander shell guard is installed: zsh commands from the remote device in this project passed the execution policy; file tools did not." : " The Desktop Commander shell guard is not installed (`dev-guard install-hooks --agent desktop-commander`): its commands and file tools bypass the execution policy."}`
  };
}
