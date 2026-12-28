/**
 * Ledger archive: every rotated generation (`task-events.jsonl.1`) that a
 * rotation is about to replace is kept here first, byte for byte, compressed.
 *
 * A checkpoint carries what current state needs; the archive is what makes
 * dropping finished detail from it lossless — each generation holds its raw
 * events and the checkpoint it started from. Order of a rotation:
 *   write to a temporary file → fsync → read back, decompress and compare the
 *   hash → rename into place → only then may `.1` be replaced.
 * The name carries the content hash, so a retry after a crash finds the file
 * already there and writes nothing twice. Nothing here is ever deleted or
 * rewritten by DevGuard, and no older build reads or touches the directory.
 *
 * Restore: `gunzip -c <file>` is exactly the old `.1`.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const LEDGER_ARCHIVE_DIR = "archive";
const NAME = /^task-events\.(\d{8}T\d{6}Z|unknown)\.([0-9a-f]{64})\.jsonl\.gz$/;
/** A temporary file this old belongs to a process that is gone. */
const TEMP_STALE_MS = 10 * 60_000;

export interface ArchivedGeneration {
  file: string;
  /** SHA-256 of the uncompressed generation. */
  sha256: string;
  bytes: number;
  compressedBytes: number;
  /** It was already archived (an earlier attempt got this far). */
  existing?: boolean;
}

export function ledgerArchiveDir(ledgerPath: string): string {
  return join(dirname(ledgerPath), LEDGER_ARCHIVE_DIR);
}

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function verified(path: string, sha256: string): Promise<boolean> {
  try {
    return sha(await gunzipAsync(await readFile(path))) === sha256;
  } catch {
    return false;
  }
}

/** Keeps `content` (a whole generation). Throws when it could not be written AND verified. */
export async function archiveGeneration(ledgerPath: string, content: Buffer, lastEventAt?: string): Promise<ArchivedGeneration> {
  const dir = ledgerArchiveDir(ledgerPath);
  await mkdir(dir, { recursive: true });
  await removeStaleTemps(dir);
  const sha256 = sha(content);
  const at = lastEventAt && Number.isFinite(Date.parse(lastEventAt)) ? new Date(lastEventAt).toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "") : "unknown";
  const file = `task-events.${at}.${sha256}.jsonl.gz`;
  const path = join(dir, file);
  const present = await stat(path).catch(() => undefined);
  if (present && (await verified(path, sha256))) return { file, sha256, bytes: content.length, compressedBytes: present.size, existing: true };
  const temp = join(dir, `${file}.${process.pid}.tmp`);
  try {
    const packed = await gzipAsync(content);
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(packed);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!(await verified(temp, sha256))) throw Object.assign(new Error("ledger archive: the written copy does not match"), { code: "EVERIFY" });
    await rename(temp, path);
    return { file, sha256, bytes: content.length, compressedBytes: packed.length };
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function removeStaleTemps(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith(".tmp")) continue;
    const info = await stat(join(dir, name)).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > TEMP_STALE_MS) await unlink(join(dir, name)).catch(() => undefined);
  }
}

export interface LedgerArchiveSummary {
  dir: string;
  generations: number;
  compressedBytes: number;
  /** Compressed bytes archived in the last 7 days. */
  recentBytes: number;
  newest?: string;
}

export async function summarizeLedgerArchive(ledgerPath: string, now = Date.now()): Promise<LedgerArchiveSummary> {
  const dir = ledgerArchiveDir(ledgerPath);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => NAME.test(name)).sort();
  let compressedBytes = 0;
  let recentBytes = 0;
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => undefined);
    compressedBytes += info?.size ?? 0;
    if (info && now - info.mtimeMs < ARCHIVE_GROWTH_WINDOW_MS) recentBytes += info.size;
  }
  return { dir, generations: names.length, compressedBytes, recentBytes, ...(names.length ? { newest: names[names.length - 1] } : {}) };
}

/** Past either, the user is told. DevGuard itself never deletes or moves an archived generation. */
export const LEDGER_ARCHIVE_WARN = { totalBytes: 64 * 1024 * 1024, recentBytes: 16 * 1024 * 1024 } as const;
const ARCHIVE_GROWTH_WINDOW_MS = 7 * 86_400_000;

export interface LedgerArchiveWarning {
  reasons: Array<"SIZE" | "GROWTH">;
  generations: number;
  compressedBytes: number;
  recentBytes: number;
}

/** Whether the archive is large, or grows fast, and how much of it there is; undefined while there is nothing to say. */
export async function ledgerArchiveWarning(ledgerPath: string, limits: { totalBytes: number; recentBytes: number } = LEDGER_ARCHIVE_WARN): Promise<LedgerArchiveWarning | undefined> {
  const { generations, compressedBytes, recentBytes } = await summarizeLedgerArchive(ledgerPath);
  const reasons: LedgerArchiveWarning["reasons"] = [...(compressedBytes >= limits.totalBytes ? ["SIZE" as const] : []), ...(recentBytes >= limits.recentBytes ? ["GROWTH" as const] : [])];
  return reasons.length ? { reasons, generations, compressedBytes, recentBytes } : undefined;
}

const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

export function describeArchiveWarning(warning: LedgerArchiveWarning, korean = false): string {
  const { generations, compressedBytes, recentBytes } = warning;
  return korean
    ? `원장 보관본 용량 경고: .devguard/events/archive에 ${generations}개, ${mib(compressedBytes)} (최근 7일 ${mib(recentBytes)} 증가). DevGuard는 이 감사 기록을 삭제하지 않습니다. 공간이 필요하면 직접 다른 저장소로 옮기세요. 현재 상태에는 영향이 없습니다.`
    : `Ledger archive size: .devguard/events/archive holds ${generations} file(s), ${mib(compressedBytes)} (${mib(recentBytes)} added in the last 7 days). DevGuard never deletes this audit history. If you need the space, move the files to other storage yourself; current state does not depend on them.`;
}

/** Archived generations, oldest first, decompressed (privacy scan, recovery). A damaged one is reported, never skipped silently. */
export async function* readLedgerArchive(ledgerPath: string): AsyncGenerator<{ file: string; text?: string; intact: boolean }> {
  const dir = ledgerArchiveDir(ledgerPath);
  for (const name of (await readdir(dir).catch(() => [] as string[])).sort()) {
    const match = NAME.exec(name);
    if (!match) continue;
    try {
      const data = await gunzipAsync(await readFile(join(dir, name)));
      yield { file: name, text: data.toString("utf8"), intact: sha(data) === match[2] };
    } catch {
      yield { file: name, intact: false };
    }
  }
}
