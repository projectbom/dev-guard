import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireLock } from "./governance.js";
import { appendProjectEvents } from "./project-state.js";
import type { RiskAction } from "./policy.js";

/**
 * Resource leases: one task at a time may change an external target
 * (a deployment, a database, infrastructure, a package registry).
 *
 * A lease is taken when a managed command (`agent run|exec`, the Desktop
 * Commander shell guard) that changes such a target is allowed to run, and
 * given back when DevGuard sees that run end. Leases are per target, not per
 * project: independent work in other worktrees, read-only investigation, and
 * tests/builds never take one.
 *
 * A holder that disappears (its process is gone, the run end was never seen)
 * leaves an ORPHANED lease. It is never released on time alone: whether the
 * deploy/migration took effect is unknown, so a person (or the holding task
 * itself) releases it, and the release is recorded in the ledger.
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
}

export type LeaseStatus = "HELD" | "ORPHANED";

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

/** HELD while its holder process lives on this host; ORPHANED when it is gone. Another host's lease is always HELD (its process cannot be checked here). */
export function leaseStatus(lease: ResourceLease): LeaseStatus {
  if (lease.host !== hostname()) return "HELD";
  return processAlive(lease.holderPid) === false ? "ORPHANED" : "HELD";
}

export async function readLease(root: string, resource: string): Promise<ResourceLease | undefined> {
  const text = await readFile(leaseFile(root, resource), "utf8").catch(() => undefined);
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as ResourceLease;
    return value?.version === 1 && value.resource === resource ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function listLeases(root: string): Promise<Array<ResourceLease & { status: LeaseStatus }>> {
  const names = await readdir(leaseDir(root)).catch(() => [] as string[]);
  const leases: Array<ResourceLease & { status: LeaseStatus }> = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const text = await readFile(join(leaseDir(root), name), "utf8").catch(() => undefined);
    try {
      const lease = text ? (JSON.parse(text) as ResourceLease) : undefined;
      if (lease?.version === 1) leases.push({ ...lease, status: leaseStatus(lease) });
    } catch {
      // A torn file is not a lease.
    }
  }
  return leases.sort((a, b) => a.acquiredAt.localeCompare(b.acquiredAt));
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
  | { ok: true; acquired: ResourceLease[] }
  /** `busy`: the lease store stayed locked by another DevGuard process; nothing was taken (never treated as acquired). */
  | { ok: false; conflicts: Array<ResourceLease & { status: LeaseStatus }>; busy?: boolean };

/**
 * Takes every lease the command needs, or none: a resource held by another
 * task (HELD or ORPHANED) is a conflict. The same task taking its own
 * resource again (a retry, a second step) is not.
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
    for (const entry of wanted) {
      const existing = await readLease(root, entry.resource);
      if (existing && (existing.taskId === undefined || existing.taskId !== input.taskId)) conflicts.push({ ...existing, status: leaseStatus(existing) });
    }
    if (conflicts.length) return { ok: false, conflicts };
    const acquiredAt = new Date().toISOString();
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
      ...(input.worktree ? { worktree: input.worktree } : {})
    }));
    for (const lease of acquired) {
      const file = leaseFile(root, lease.resource);
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify(lease, null, 2)}\n`);
      await rename(temp, file);
    }
    await appendProjectEvents(root, acquired.map((lease) => ({
      type: "RESOURCE_LEASE" as const,
      ...(lease.taskId ? { taskId: lease.taskId } : {}),
      provenance: "OBSERVED" as const,
      payload: { op: "ACQUIRED" as const, resource: lease.resource, actions: lease.actions, command: lease.command, path: lease.path, holderPid: lease.holderPid }
    }))).catch(() => undefined);
    return { ok: true, acquired };
  } finally {
    await release();
  }
}

export interface ReleaseInput {
  /** `RUN_ENDED`: the holder saw its run end (exit code known). `MANUAL`: a person, or the holding task, released it. */
  reason: "RUN_ENDED" | "MANUAL";
  taskId?: string;
  exitCode?: number;
  /** What the person says the effect was, for an ORPHANED lease. */
  effect?: "SUCCEEDED" | "FAILED" | "UNKNOWN";
  note?: string;
}

/** Gives a lease back, only if it is still the one described (same holder), and records it. */
export async function releaseLease(root: string, resource: string, input: ReleaseInput & { holderPid?: number }): Promise<ResourceLease | undefined> {
  const release = await acquireLock(join(leaseDir(root), ".lock"));
  try {
    const existing = await readLease(root, resource);
    if (!existing) return undefined;
    if (input.holderPid !== undefined && existing.holderPid !== input.holderPid) return undefined;
    await rm(leaseFile(root, resource), { force: true });
    await appendProjectEvents(root, [{
      type: "RESOURCE_LEASE",
      ...(existing.taskId ? { taskId: existing.taskId } : {}),
      provenance: "OBSERVED",
      payload: {
        op: "RELEASED",
        resource,
        actions: existing.actions,
        command: existing.command,
        path: existing.path,
        holderPid: existing.holderPid,
        reason: input.reason,
        ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
        ...(input.effect ? { effect: input.effect } : {}),
        ...(input.note ? { note: input.note.slice(0, 300) } : {}),
        ...(input.taskId && input.taskId !== existing.taskId ? { releasedByTask: input.taskId } : {}),
        statusAtRelease: leaseStatus(existing)
      }
    }]).catch(() => undefined);
    return existing;
  } finally {
    await release?.();
  }
}

/** Every lease the given holder process took (run end: give them all back). */
export async function releaseLeasesOfHolder(root: string, holderPid: number, input: ReleaseInput): Promise<number> {
  let released = 0;
  for (const lease of await listLeases(root)) {
    if (lease.holderPid !== holderPid || lease.host !== hostname()) continue;
    if (await releaseLease(root, lease.resource, { ...input, holderPid })) released += 1;
  }
  return released;
}
