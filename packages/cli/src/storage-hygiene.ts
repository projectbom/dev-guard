/**
 * Storage hygiene (0.15): leftovers DevGuard itself created and no process
 * will ever use again, removed at watch/setup start.
 *
 *  - orphaned atomic-write temp files (`<file>.<pid>.<ms>.<rand>.tmp`): a
 *    write that failed and whose cleanup failed too (e.g. ENOSPC while the
 *    disk was full). Removed once older than an hour and their writer process
 *    is gone. Never a record: the real file was either renamed into place
 *    or never written.
 *  - rotated diagnostic logs (`logs/*.log.<n>`) untouched for 30 days. A
 *    rotated generation is only replaced when the live log fills up again, so
 *    a large generation from an older, verbose log format stayed forever.
 *
 * Never touched: the event ledger and its rotated generation, history,
 * change-log and telemetry (bounded by their own retention), runtime.json,
 * reports. Task records are never deleted here.
 */
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export const HYGIENE_LIMITS = {
  tempMinAgeMs: 60 * 60_000,
  rotatedLogMaxAgeMs: 30 * 86_400_000,
  /** Directories under .devguard scanned for temp files (no recursion). */
  tempDirs: [".", "state", "reports", "memory", "context", "prompts", "events", "hook-state"]
} as const;

const TEMP_FILE = /^(.+)\.(\d+)\.(\d{10,})\.[a-z0-9]+\.tmp$/;
const ROTATED_LOG = /\.log\.\d+$/;

export interface HygieneResult {
  tempFilesRemoved: number;
  rotatedLogsRemoved: number;
  bytesFreed: number;
  /** Found but kept (writer alive or too recent). */
  tempFilesKept: number;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function sweepStaleArtifacts(root: string, options: { now?: number; dryRun?: boolean } = {}): Promise<HygieneResult> {
  const now = options.now ?? Date.now();
  const result: HygieneResult = { tempFilesRemoved: 0, rotatedLogsRemoved: 0, bytesFreed: 0, tempFilesKept: 0 };
  const devguard = join(root, ".devguard");
  for (const dir of HYGIENE_LIMITS.tempDirs) {
    const entries = await readdir(join(devguard, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = TEMP_FILE.exec(entry.name);
      if (!match) continue;
      const path = join(devguard, dir, entry.name);
      const info = await stat(path).catch(() => undefined);
      if (!info) continue;
      const writtenAt = Number(match[3]);
      const oldEnough = now - Math.max(info.mtimeMs, Number.isFinite(writtenAt) ? writtenAt : 0) >= HYGIENE_LIMITS.tempMinAgeMs;
      if (!oldEnough || processAlive(Number(match[2]))) {
        result.tempFilesKept += 1;
        continue;
      }
      if (!options.dryRun && !(await unlink(path).then(() => true, () => false))) continue;
      result.tempFilesRemoved += 1;
      result.bytesFreed += info.size;
    }
  }
  const logs = await readdir(join(devguard, "logs"), { withFileTypes: true }).catch(() => []);
  for (const entry of logs) {
    if (!entry.isFile() || !ROTATED_LOG.test(entry.name)) continue;
    const path = join(devguard, "logs", entry.name);
    const info = await stat(path).catch(() => undefined);
    if (!info || now - info.mtimeMs < HYGIENE_LIMITS.rotatedLogMaxAgeMs) continue;
    if (!options.dryRun && !(await unlink(path).then(() => true, () => false))) continue;
    result.rotatedLogsRemoved += 1;
    result.bytesFreed += info.size;
  }
  return result;
}
