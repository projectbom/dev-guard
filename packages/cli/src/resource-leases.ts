import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { acquireLock } from "./governance.js";
import { appendProjectEvents, type ResourceLeasePayload } from "./project-state.js";
import type { RiskAction } from "./policy.js";

/**
 * Resource leases: one task at a time may change an external target
 * (a deployment, a database, infrastructure, a package registry).
 *
 * A lease is taken when a managed command (`agent run|exec`, the Desktop
 * Commander shell guard) that changes such a target is allowed to run. Leases
 * are per target, not per project: independent work in other worktrees,
 * read-only investigation, and tests/builds never take one.
 *
 * What gives it back is the END OF THE CHANGE, not of the command. A command
 * that waits for its change and exits says how it ended; one that only
 * submitted it (`--async`), or whose exit says nothing about it, leaves the
 * lease PENDING. A holder that disappears leaves it ORPHANED. Neither is ever
 * released by time or by another run: only by a record of how the change
 * ended (`external record --settles`) or by `lease release`, from a person or
 * the holding task itself; each is recorded in the ledger.
 *
 * One lease holds every run of its task on that target (`runs`), so a retry
 * or a second step never drops the protection of an earlier unsettled one.
 */

export type LeaseClass = "deploy" | "database" | "infrastructure" | "publish";

export interface ResourceLease {
  version: 1;
  /** `<class>:<target>` — the resource, e.g. `deploy:partnerflow-pilot`. */
  resource: string;
  leaseClass: LeaseClass;
  target: string;
  actions: RiskAction[];
  taskId?: string;
  command: string;
  path: string;
  /** The process whose end gives the lease back (the managed run, or the guarded shell). */
  holderPid: number;
  host: string;
  acquiredAt: string;
  worktree?: string;
  /** Every run that still protects the target. Absent in files of 0.17.0 and older: the fields above are the one run. */
  runs?: LeaseRun[];
}

export interface LeaseRun {
  id: string;
  /** PENDING: the command ended, whether its change did is not known. */
  state: "RUNNING" | "PENDING";
  command: string;
  holderPid: number;
  host: string;
  at: string;
  /** PENDING: why the end is not known. */
  because?: string;
  /** PENDING: the external records (event ids) whose settling ends this run. */
  requests?: string[];
}

/** HELD: a run is going on. PENDING: every run ended, at least one change is not known to have. ORPHANED: a holder vanished mid-run. */
export type LeaseStatus = "HELD" | "PENDING" | "ORPHANED";

const CLASS_OF: Partial<Record<RiskAction, LeaseClass>> = {
  PRODUCTION_DEPLOY: "deploy",
  TRAFFIC_CHANGE: "deploy",
  SERVICE_SHUTDOWN: "deploy",
  DB_MIGRATION: "database",
  PRODUCTION_DB: "database",
  INFRA_CHANGE: "infrastructure",
  IAM_CHANGE: "infrastructure",
  SECRET_CHANGE: "infrastructure",
  PACKAGE_PUBLISH: "publish"
};

/** The resources a command's service actions change, one per class and target. */
export function leaseResourcesOf(actions: ReadonlyArray<{ action: RiskAction; target?: string }>): Array<{ resource: string; leaseClass: LeaseClass; target: string; actions: RiskAction[] }> {
  const byResource = new Map<string, { resource: string; leaseClass: LeaseClass; target: string; actions: RiskAction[] }>();
  for (const entry of actions) {
    const leaseClass = CLASS_OF[entry.action];
    if (!leaseClass) continue;
    const target = (entry.target ?? "unknown").trim().toLowerCase() || "unknown";
    const resource = `${leaseClass}:${target}`;
    const found = byResource.get(resource) ?? { resource, leaseClass, target, actions: [] };
    if (!found.actions.includes(entry.action)) found.actions.push(entry.action);
    byResource.set(resource, found);
  }
  return [...byResource.values()];
}

function leaseDir(root: string): string {
  return join(root, ".devguard/state/leases");
}

function leaseFile(root: string, resource: string): string {
  return join(leaseDir(root), `${createHash("sha256").update(resource).digest("hex").slice(0, 24)}.json`);
}

function processAlive(pid: number): boolean | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM" ? true : false;
  }
}

/** The runs a lease protects; one written by 0.17.0 or older is a single run. */
export function leaseRuns(lease: ResourceLease): LeaseRun[] {
  return lease.runs?.length ? lease.runs : [{ id: "legacy", state: "RUNNING", command: lease.command, holderPid: lease.holderPid, host: lease.host, at: lease.acquiredAt }];
}

/** Another host's running holder counts as alive (its process cannot be checked here). */
export function leaseStatus(lease: ResourceLease): LeaseStatus {
  const running = leaseRuns(lease).filter((run) => run.state === "RUNNING");
  const gone = (run: LeaseRun) => run.holderPid <= 0 || (run.host === hostname() && processAlive(run.holderPid) === false);
  if (running.some((run) => !gone(run))) return "HELD";
  return running.length ? "ORPHANED" : "PENDING";
}

/** A lease file that cannot be read still protects its target: what it held is unknown. */
function unreadableLease(resource: string): ResourceLease {
  return { version: 1, resource, leaseClass: "deploy", target: resource, actions: [], command: "(the lease file cannot be read)", path: "unknown", holderPid: 0, host: hostname(), acquiredAt: new Date(0).toISOString() };
}

async function readLeaseFile(path: string): Promise<ResourceLease | "UNREADABLE" | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "UNREADABLE";
  }
  try {
    const value = JSON.parse(text) as ResourceLease;
    return value?.version === 1 && typeof value.resource === "string" ? value : "UNREADABLE";
  } catch {
    return "UNREADABLE";
  }
}

export async function readLease(root: string, resource: string): Promise<ResourceLease | undefined> {
  const lease = await readLeaseFile(leaseFile(root, resource));
  return lease === "UNREADABLE" || (lease && lease.resource !== resource) ? unreadableLease(resource) : lease;
}

export async function listLeases(root: string): Promise<Array<ResourceLease & { status: LeaseStatus }>> {
  const names = await readdir(leaseDir(root)).catch(() => [] as string[]);
  const leases: Array<ResourceLease & { status: LeaseStatus }> = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const read = await readLeaseFile(join(leaseDir(root), name));
    if (!read) continue;
    const lease = read === "UNREADABLE" ? unreadableLease(`unreadable:${name}`) : read;
    leases.push({ ...lease, status: leaseStatus(lease) });
  }
  return leases.sort((a, b) => a.acquiredAt.localeCompare(b.acquiredAt));
}

/** Durable before it takes effect: a crash leaves the old lease or the new one. */
async function writeLease(root: string, lease: ResourceLease): Promise<void> {
  const file = leaseFile(root, lease.resource);
  const temp = `${file}.${process.pid}.tmp`;
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(`${JSON.stringify(lease, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file).catch(async (error) => {
    await unlink(temp).catch(() => undefined);
    throw error;
  });
}

export interface AcquireInput {
  taskId?: string;
  actions: ReadonlyArray<{ action: RiskAction; target?: string }>;
  command: string;
  path: string;
  holderPid: number;
  worktree?: string;
}

export type AcquireResult =
  /** `runId` names this run in every lease it took: only its own end may end it. */
  | { ok: true; acquired: ResourceLease[]; runId?: string }
  /** `busy`: the lease store stayed locked by another DevGuard process; nothing was taken (never treated as acquired). */
  | { ok: false; conflicts: Array<ResourceLease & { status: LeaseStatus }>; busy?: boolean };

/**
 * Takes every lease the command needs, or none: a resource held by another
 * task (whatever its status) is a conflict. The same task taking its own
 * resource again (a retry, a second step) is not: its run joins the lease,
 * and earlier runs that are not settled stay in it.
 */
export async function acquireLeases(root: string, input: AcquireInput): Promise<AcquireResult> {
  const wanted = leaseResourcesOf(input.actions);
  if (!wanted.length) return { ok: true, acquired: [] };
  await mkdir(leaseDir(root), { recursive: true });
  const release = await acquireLock(join(leaseDir(root), ".lock"));
  if (!release) {
    // Another DevGuard process is changing leases right now: report what is known instead of guessing.
    const held = (await Promise.all(wanted.map((entry) => readLease(root, entry.resource)))).filter((lease): lease is ResourceLease => Boolean(lease) && lease!.taskId !== input.taskId);
    return { ok: false, conflicts: held.map((lease) => ({ ...lease, status: leaseStatus(lease) })), busy: true };
  }
  try {
    const conflicts: Array<ResourceLease & { status: LeaseStatus }> = [];
    const mine = new Map<string, ResourceLease>();
    for (const entry of wanted) {
      const existing = await readLease(root, entry.resource);
      if (existing) mine.set(entry.resource, existing);
      if (existing && (existing.taskId === undefined || existing.taskId !== input.taskId)) conflicts.push({ ...existing, status: leaseStatus(existing) });
    }
    if (conflicts.length) return { ok: false, conflicts };
    const acquiredAt = new Date().toISOString();
    const run: LeaseRun = { id: `lr_${randomBytes(8).toString("hex")}`, state: "RUNNING", command: input.command.slice(0, 300), holderPid: input.holderPid, host: hostname(), at: acquiredAt };
    const acquired: ResourceLease[] = wanted.map((entry) => ({
      version: 1,
      resource: entry.resource,
      leaseClass: entry.leaseClass,
      target: entry.target,
      actions: entry.actions,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      command: input.command.slice(0, 300),
      path: input.path,
      holderPid: input.holderPid,
      host: hostname(),
      acquiredAt,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      runs: [...(mine.has(entry.resource) ? leaseRuns(mine.get(entry.resource)!) : []), run]
    }));
    for (const lease of acquired) await writeLease(root, lease);
    await appendProjectEvents(root, acquired.map((lease) => ({
      type: "RESOURCE_LEASE" as const,
      ...(lease.taskId ? { taskId: lease.taskId } : {}),
      provenance: "OBSERVED" as const,
      payload: { op: "ACQUIRED" as const, resource: lease.resource, actions: lease.actions, command: lease.command, path: lease.path, holderPid: lease.holderPid }
    }))).catch(() => undefined);
    return { ok: true, acquired, runId: run.id };
  } finally {
    await release();
  }
}

/** How a run's change on one resource ended, as far as its command can say. */
export interface RunEnd {
  resource: string;
  /** SUCCEEDED/FAILED give the lease back; UNKNOWN keeps it PENDING. */
  effect: "SUCCEEDED" | "FAILED" | "UNKNOWN";
  because?: string;
  requests?: string[];
}

const releasedEvent = (lease: ResourceLease, payload: Partial<ResourceLeasePayload>) => ({
  type: "RESOURCE_LEASE" as const,
  ...(lease.taskId ? { taskId: lease.taskId } : {}),
  provenance: "OBSERVED" as const,
  payload: { op: "RELEASED" as const, resource: lease.resource, actions: lease.actions, command: lease.command, path: lease.path, holderPid: lease.holderPid, ...payload }
});

/** Without the lock nothing is touched: a lease kept too long is safe, one dropped by a race is not. */
async function withLeaseLock<T>(root: string, change: () => Promise<T>): Promise<T> {
  await mkdir(leaseDir(root), { recursive: true });
  const release = await acquireLock(join(leaseDir(root), ".lock"));
  if (!release) throw new Error("another DevGuard process is changing leases; nothing was changed. Try again.");
  try {
    return await change();
  } finally {
    await release();
  }
}

/** The lease without the runs `ended` accepts: written back, or removed when none is left. */
async function dropRuns(root: string, lease: ResourceLease, ended: (run: LeaseRun) => boolean): Promise<{ dropped: number; left: number }> {
  const runs = leaseRuns(lease);
  const left = runs.filter((run) => !ended(run));
  if (left.length === runs.length) return { dropped: 0, left: left.length };
  if (left.length === 0) await rm(leaseFile(root, lease.resource), { force: true });
  else {
    // The top-level fields are what 0.17.0 and older read: the newest run left.
    const last = left[left.length - 1];
    await writeLease(root, { ...lease, command: last.command, holderPid: last.holderPid, host: last.host, runs: left });
  }
  return { dropped: runs.length - left.length, left: left.length };
}

/**
 * The end of a managed run, seen by its holder. A resource whose change is
 * known to have ended is given back; any other stays, PENDING, until it is
 * settled. If this fails the run stays RUNNING with a dead holder: ORPHANED.
 */
export async function endLeaseRun(root: string, runId: string, ends: readonly RunEnd[], exitCode?: number): Promise<{ released: string[]; pending: string[] }> {
  const result = { released: [] as string[], pending: [] as string[] };
  await withLeaseLock(root, async () => {
    for (const end of ends) {
      const lease = await readLease(root, end.resource);
      const run = lease?.runs?.find((entry) => entry.id === runId);
      if (!lease || !run) continue;
      const exit = exitCode !== undefined ? { exitCode } : {};
      if (end.effect === "UNKNOWN") {
        const because = (end.because ?? "how the change ended is not known").slice(0, 300);
        await writeLease(root, { ...lease, runs: lease.runs!.map((entry) => (entry.id === runId ? { ...entry, state: "PENDING" as const, because, ...(end.requests?.length ? { requests: end.requests } : {}) } : entry)) });
        await appendProjectEvents(root, [releasedEvent(lease, { op: "PENDING", command: run.command, holderPid: run.holderPid, reason: "RUN_ENDED", ...exit, effect: "UNKNOWN", note: because })]).catch(() => undefined);
        result.pending.push(end.resource);
        continue;
      }
      const { left } = await dropRuns(root, lease, (entry) => entry.id === runId);
      await appendProjectEvents(root, [releasedEvent(lease, { command: run.command, holderPid: run.holderPid, reason: "RUN_ENDED", ...exit, effect: end.effect, statusAtRelease: "HELD", ...(left ? { runsLeft: left } : {}) })]).catch(() => undefined);
      (left ? result.pending : result.released).push(end.resource);
    }
  });
  return result;
}

/**
 * An external record said how a request ended (SUCCEEDED/FAILED): the run that
 * waited for it ends once all its requests are settled. The caller has checked
 * who is asking (governance-cli.ts, external-adapters.ts).
 */
export async function settleLeaseRequest(root: string, request: string, effect: "SUCCEEDED" | "FAILED", taskId?: string): Promise<{ released: string[]; stillHeld: string[] }> {
  const result = { released: [] as string[], stillHeld: [] as string[] };
  await withLeaseLock(root, async () => {
    for (const lease of await listLeases(root)) {
      const run = lease.runs?.find((entry) => entry.state === "PENDING" && entry.requests?.includes(request));
      if (!run) continue;
      const { status, ...stored } = lease;
      const open = run.requests!.filter((entry) => entry !== request);
      if (open.length) {
        await writeLease(root, { ...stored, runs: lease.runs!.map((entry) => (entry.id === run.id ? { ...entry, requests: open } : entry)) });
        result.stillHeld.push(lease.resource);
        continue;
      }
      const { left } = await dropRuns(root, stored, (entry) => entry.id === run.id);
      await appendProjectEvents(root, [releasedEvent(stored, { command: run.command, holderPid: run.holderPid, reason: "SETTLED", effect, settledBy: request, statusAtRelease: status, ...(taskId && taskId !== lease.taskId ? { releasedByTask: taskId } : {}), ...(left ? { runsLeft: left } : {}) })]).catch(() => undefined);
      (left ? result.stillHeld : result.released).push(lease.resource);
    }
  });
  return result;
}

/** The leases an external request still protects. */
export async function leasesWaitingFor(root: string, request: string): Promise<ResourceLease[]> {
  return (await listLeases(root)).filter((lease) => lease.runs?.some((run) => run.requests?.includes(request)));
}

/** The explicit recovery: a person, or the holding task, says how it ended. Gives back the whole lease and records it. */
export async function releaseLease(root: string, resource: string, input: { effect: "SUCCEEDED" | "FAILED" | "UNKNOWN"; taskId?: string; note?: string }): Promise<ResourceLease | undefined> {
  return withLeaseLock(root, async () => {
    const existing = await readLease(root, resource);
    if (!existing) return undefined;
    await rm(leaseFile(root, resource), { force: true });
    await appendProjectEvents(root, [releasedEvent(existing, {
      reason: "MANUAL",
      effect: input.effect,
      ...(input.note ? { note: input.note.slice(0, 300) } : {}),
      ...(input.taskId && input.taskId !== existing.taskId ? { releasedByTask: input.taskId } : {}),
      statusAtRelease: leaseStatus(existing),
      ...(leaseRuns(existing).length > 1 ? { runsReleased: leaseRuns(existing).length } : {})
    })]).catch(() => undefined);
    return existing;
  });
}
