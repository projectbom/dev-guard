import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BeforeAgentTask, QAExecutionResult } from "./runtime-state.js";
import type { AgentAttribution } from "./agent-governance.js";

/**
 * Parallel tasks ("lanes").
 *
 * A project has ONE current task — `runtime.json`'s `currentTask`, the task
 * the Stop hook, the watch and `done` finalize. Before 0.16 a second agent
 * that started different work in the same project replaced it: the first
 * task was left unfinished and its later checks were UNBOUND, so the CLI
 * adapter refused such a start (`active_session_conflict`) unless the user
 * accepted `--takeover`.
 *
 * A parallel task runs BESIDE the current task instead: its own record in
 * `.devguard/state/lanes/<taskId>.json`, its own baseline, checks bound to
 * it by task id, and its own finish — which closes only it. It is in the
 * same ledger (TASK_STARTED … TASK_CLOSED) as every other task. Nothing
 * about the current task changes when a lane starts, works or finishes.
 *
 * A lane is shaped like the slice of RuntimeState a task needs
 * (`sessionId`, `currentTask`, `qaResults`), so the functions that bind
 * checks and close tasks run on it unchanged.
 */
export interface ParallelTaskState {
  version: 1;
  sessionId: string;
  currentTask: BeforeAgentTask;
  qaResults?: Record<string, QAExecutionResult>;
  /** A read-only investigation: it claims no files, so it never conflicts with edits elsewhere. */
  readOnly?: boolean;
  /**
   * Moved here when another agent's task took the current slot in the SAME
   * working tree: their edits cannot be told apart, so at finish its tree's
   * changes are reported as observed, never claimed by it.
   */
  sharedTree?: boolean;
  agent?: AgentAttribution;
  startedAt: string;
  /** Last start/continue/heartbeat/check through DevGuard. */
  lastSeenAt: string;
}

const LANE_DIR = ".devguard/state/lanes";
const LANE_ID = /^sess_[A-Za-z0-9-]{8,64}$/;

function lanePath(root: string, taskId: string): string {
  return join(root, LANE_DIR, `${taskId}.json`);
}

export function isLaneId(value: string | undefined): value is string {
  return Boolean(value && LANE_ID.test(value));
}

export async function readParallelTask(root: string, taskId: string | undefined): Promise<ParallelTaskState | undefined> {
  if (!isLaneId(taskId)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(lanePath(root, taskId), "utf8")) as ParallelTaskState;
    return parsed?.version === 1 && parsed.sessionId === taskId && parsed.currentTask ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function writeParallelTask(root: string, lane: ParallelTaskState): Promise<void> {
  await mkdir(join(root, LANE_DIR), { recursive: true });
  const target = lanePath(root, lane.sessionId);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(lane)}\n`);
  await rename(temp, target);
}

export async function removeParallelTask(root: string, taskId: string): Promise<void> {
  if (!isLaneId(taskId)) return;
  await rm(lanePath(root, taskId), { force: true });
}

export async function listParallelTasks(root: string): Promise<ParallelTaskState[]> {
  const names = await readdir(join(root, LANE_DIR)).catch(() => [] as string[]);
  const lanes = await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => readParallelTask(root, name.slice(0, -5))));
  return lanes.filter((lane): lane is ParallelTaskState => Boolean(lane)).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** Touch a lane's last-seen time (heartbeat, check, continue). Best-effort. */
export async function touchParallelTask(root: string, taskId: string, at = new Date().toISOString()): Promise<void> {
  const lane = await readParallelTask(root, taskId);
  if (lane && lane.lastSeenAt < at) await writeParallelTask(root, { ...lane, lastSeenAt: at }).catch(() => undefined);
}

/** The lane an observed agent thread owns, when exactly one does. */
export async function parallelTaskOwnedBy(root: string, owner: { provider: string; threadIdHash: string } | undefined): Promise<ParallelTaskState | undefined> {
  if (!owner) return undefined;
  const owned = (await listParallelTasks(root)).filter((lane) => lane.currentTask.owner?.provider === owner.provider && lane.currentTask.owner.threadIdHash === owner.threadIdHash);
  return owned.length === 1 ? owned[0] : undefined;
}
