/**
 * Open-task reconciliation (0.15): `dev-guard ledger tasks` and
 * `dev-guard ledger reconcile [--apply] [--older-than <days>]`.
 *
 * Why open tasks pile up: a task closes only through `done` (Stop hook,
 * watch auto-finalize, agent finish). A new `prepare_task_context` while a
 * task is open leaves the old one unfinished on purpose (it was not done),
 * and an agent that disappears never closes its task. Open tasks are also
 * exempt from history retirement, so they stay in every checkpoint, count as
 * "open" forever and keep their blockers in view.
 *
 * Reconciliation settles such a task without inventing a result: one
 * TASK_RECONCILED event per task (append-only; nothing is deleted or
 * rewritten), state INTERRUPTED (later work replaced or continued it) or
 * ABANDONED (idle past the threshold). Its outcomes, checks and blockers stay
 * exactly as recorded. Never reconciled: the project's current task, a task
 * with activity inside the threshold, a task waiting for an approval or with
 * a check running. The default is a dry run.
 */
import { deriveSessions, type SessionView } from "./agent-sessions.js";
import { removeParallelTask } from "./parallel-tasks.js";
import { appendProjectEvents, foldEvents, readProjectEvents, type FoldedState, type TaskReconciledPayload } from "./project-state.js";
import { readRuntimeState, resolveCurrentTaskState } from "./runtime-state.js";

export const RECONCILE_DEFAULT_DAYS = 7;

export interface ReconcileCandidate {
  taskId: string;
  task: string;
  status: SessionView["status"];
  startedAt: string;
  lastActivityAt: string;
  state: TaskReconciledPayload["state"];
  reason: string;
  replacedBy?: string;
}

export interface ReconcileKept {
  taskId: string;
  task: string;
  status: SessionView["status"];
  why: string;
}

export interface ReconcilePlan {
  olderThanDays: number;
  /** Every task the ledger holds (by status) — the full picture, not only the open ones. */
  byStatus: Partial<Record<SessionView["status"], number>>;
  open: number;
  candidates: ReconcileCandidate[];
  kept: ReconcileKept[];
}

const NEVER: ReadonlySet<SessionView["status"]> = new Set(["WAITING_APPROVAL", "VALIDATING"]);

function sessionsOf(folded: FoldedState, openTaskId: string | undefined, now: number): SessionView[] {
  return deriveSessions({
    folded,
    ...(openTaskId ? { currentTaskId: openTaskId, openTaskId } : {}),
    capability: { watchRunning: false, policyMode: "observe", claudePolicyHook: false, externalAdapters: 0 },
    now,
    limit: folded.tasks.length
  }).sessions;
}

export function planReconciliation(folded: FoldedState, input: { openTaskId?: string; olderThanDays?: number; now?: number }): ReconcilePlan {
  const now = input.now ?? Date.now();
  const olderThanDays = Math.max(0, input.olderThanDays ?? RECONCILE_DEFAULT_DAYS);
  const threshold = now - olderThanDays * 86_400_000;
  const sessions = sessionsOf(folded, input.openTaskId, now);
  const byStatus: ReconcilePlan["byStatus"] = {};
  for (const session of sessions) byStatus[session.status] = (byStatus[session.status] ?? 0) + 1;
  const taskById = new Map(folded.tasks.map((task) => [task.taskId, task]));
  const openSessions = sessions.filter((session) => !taskById.get(session.taskId)?.closedAt);
  const candidates: ReconcileCandidate[] = [];
  const kept: ReconcileKept[] = [];
  const laterById = new Map<string, string>();
  const ordered = [...folded.tasks].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  ordered.forEach((task, index) => {
    const continuation = ordered.find((other) => other.continues === task.taskId && other.startedAt > task.startedAt);
    const next = continuation ?? ordered[index + 1];
    if (next) laterById.set(task.taskId, next.taskId);
  });
  for (const session of openSessions) {
    const base = { taskId: session.taskId, task: session.task, status: session.status };
    if (session.taskId === input.openTaskId) {
      kept.push({ ...base, why: "the project's current task — it closes with `dev-guard done` (or its agent's Stop hook)" });
      continue;
    }
    if (NEVER.has(session.status)) {
      kept.push({ ...base, why: session.status === "WAITING_APPROVAL" ? "an approval request is waiting" : "a check is running" });
      continue;
    }
    if (Date.parse(session.lastActivityAt) > threshold) {
      kept.push({ ...base, why: `activity within the last ${olderThanDays} day(s) (${session.lastActivityAt})` });
      continue;
    }
    const replaced = session.status === "INTERRUPTED" || session.status === "RESUMED";
    const replacedBy = laterById.get(session.taskId);
    candidates.push({
      ...base,
      startedAt: session.startedAt,
      lastActivityAt: session.lastActivityAt,
      state: replaced ? "INTERRUPTED" : "ABANDONED",
      reason: replaced ? session.statusNote ?? "replaced by later work without done" : `no activity since ${session.lastActivityAt}; never closed`,
      ...(replaced && replacedBy ? { replacedBy } : {})
    });
  }
  return { olderThanDays, byStatus, open: openSessions.length, candidates, kept };
}

async function openTaskOf(root: string): Promise<string | undefined> {
  const runtime = await readRuntimeState(root);
  if (!runtime.sessionId) return undefined;
  const state = await resolveCurrentTaskState(root, runtime).catch(() => undefined);
  return state?.open ? runtime.sessionId : undefined;
}

export async function planProjectReconciliation(root: string, options: { olderThanDays?: number; now?: number } = {}): Promise<ReconcilePlan> {
  const folded = foldEvents(await readProjectEvents(root));
  return planReconciliation(folded, { openTaskId: await openTaskOf(root), ...options });
}

/** Re-plans from a fresh read (nothing stale is applied) and appends one TASK_RECONCILED per candidate. */
export async function applyProjectReconciliation(root: string, options: { olderThanDays?: number; now?: number } = {}): Promise<{ plan: ReconcilePlan; appended: number }> {
  const plan = await planProjectReconciliation(root, options);
  if (plan.candidates.length === 0) return { plan, appended: 0 };
  await appendProjectEvents(root, plan.candidates.map((candidate) => ({
    type: "TASK_RECONCILED" as const,
    taskId: candidate.taskId,
    provenance: "DERIVED" as const,
    payload: { state: candidate.state, reason: candidate.reason, lastActivityAt: candidate.lastActivityAt, ...(candidate.replacedBy ? { replacedBy: candidate.replacedBy } : {}) }
  })));
  // A settled parallel task is no longer open: its lane record goes too.
  await Promise.all(plan.candidates.map((candidate) => removeParallelTask(root, candidate.taskId).catch(() => undefined)));
  return { plan, appended: plan.candidates.length };
}

export function printReconcilePlan(plan: ReconcilePlan, mode: "tasks" | "dry-run" | "applied", appended = 0): void {
  const counts = Object.entries(plan.byStatus).sort((a, b) => b[1] - a[1]).map(([status, count]) => `${status} ${count}`).join(", ");
  console.log(`DevGuard tasks — ${counts || "none"}`);
  console.log(`  Open (never closed): ${plan.open}`);
  if (mode === "tasks") {
    for (const candidate of plan.candidates) console.log(`  · ${candidate.status.padEnd(11)} ${candidate.taskId}  last ${candidate.lastActivityAt.slice(0, 10)}  ${candidate.task.slice(0, 80)}`);
    for (const keep of plan.kept) console.log(`  · ${keep.status.padEnd(11)} ${keep.taskId}  (${keep.why})  ${keep.task.slice(0, 60)}`);
    if (plan.candidates.length > 0) console.log(`  ${plan.candidates.length} can be settled: dev-guard ledger reconcile   (dry run; --apply to record)`);
    return;
  }
  console.log(`  ${mode === "applied" ? `Settled ${appended}` : `Would settle ${plan.candidates.length}`} open task(s) idle ≥ ${plan.olderThanDays} day(s) — appended as TASK_RECONCILED; outcomes, checks and blockers are kept`);
  for (const candidate of plan.candidates) console.log(`  ${mode === "applied" ? "✓" : "+"} ${candidate.state.padEnd(11)} ${candidate.taskId}  ${candidate.reason.slice(0, 100)}`);
  for (const keep of plan.kept) console.log(`  = kept ${keep.taskId}: ${keep.why}`);
  if (mode === "dry-run" && plan.candidates.length > 0) console.log("  Apply with: dev-guard ledger reconcile --apply   (appends events; deletes nothing)");
}
