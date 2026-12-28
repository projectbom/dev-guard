/**
 * `dev-guard privacy scan [--json]` (0.15): where sensitive values still sit
 * in DevGuard's local files — counts per file and kind, never the values.
 *
 * New writes are masked (privacy.ts). Records written before 0.15 are not
 * rewritten: the ledger is append-only and its checkpoints, rotation and
 * repair compare existing lines byte for byte. Generated documents are
 * re-masked whenever they are regenerated; the scan shows what remains, so a
 * user can decide (e.g. remove a rotated `.1` generation once it is no longer
 * needed) — DevGuard deletes nothing here.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { readLedgerArchive } from "./ledger-archive.js";
import { devguardPaths } from "./paths.js";
import { findSensitive, projectPrivacyOptions, type SensitiveKind } from "./privacy.js";

const SCAN_LIMIT_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;

export interface PrivacyScanFile {
  path: string;
  bytes: number;
  counts: Partial<Record<SensitiveKind, number>>;
  truncated?: boolean;
  /** Masked again whenever it is regenerated (reports, prompts, context). */
  regenerated: boolean;
}

export interface PrivacyScanResult {
  files: PrivacyScanFile[];
  totals: Partial<Record<SensitiveKind, number>>;
}

const GENERATED = /^(reports|prompts|context)\//;

async function listFiles(dir: string, base: string, out: string[], depth = 0): Promise<void> {
  if (depth > 3) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await listFiles(path, base, out, depth + 1);
    else if (entry.isFile() && /\.(jsonl(\.\d+)?|json|md|log(\.\d+)?)$/.test(entry.name)) out.push(relative(base, path));
  }
}

async function scanFile(path: string, options: ReturnType<typeof projectPrivacyOptions>): Promise<{ counts: Partial<Record<SensitiveKind, number>>; bytes: number; truncated: boolean }> {
  const info = await stat(path);
  const counts: Partial<Record<SensitiveKind, number>> = {};
  const handle = await open(path, "r");
  try {
    let position = 0;
    let carry = "";
    const limit = Math.min(info.size, SCAN_LIMIT_BYTES);
    while (position < limit) {
      const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, limit - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const text = carry + buffer.subarray(0, bytesRead).toString("utf8");
      // Scan whole lines only; the tail waits for the next chunk.
      const cut = position < limit ? text.lastIndexOf("\n") : text.length;
      const ready = cut > 0 ? text.slice(0, cut) : "";
      carry = cut > 0 ? text.slice(cut) : text;
      for (const [kind, count] of Object.entries(findSensitive(ready, options)) as Array<[SensitiveKind, number]>) counts[kind] = (counts[kind] ?? 0) + count;
    }
    for (const [kind, count] of Object.entries(findSensitive(carry, options)) as Array<[SensitiveKind, number]>) counts[kind] = (counts[kind] ?? 0) + count;
  } finally {
    await handle.close();
  }
  return { counts, bytes: info.size, truncated: info.size > SCAN_LIMIT_BYTES };
}

export async function scanDevguardPrivacy(root: string): Promise<PrivacyScanResult> {
  const base = join(root, ".devguard");
  const options = projectPrivacyOptions(root);
  const paths: string[] = [];
  await listFiles(base, base, paths);
  const files: PrivacyScanFile[] = [];
  const totals: Partial<Record<SensitiveKind, number>> = {};
  for (const path of paths.sort()) {
    if (path.startsWith("memory/code-index")) continue; // derived from source files, not from agent text
    const result = await scanFile(join(base, path), options).catch(() => undefined);
    if (!result || Object.keys(result.counts).length === 0) continue;
    files.push({ path: `.devguard/${path}`, bytes: result.bytes, counts: result.counts, ...(result.truncated ? { truncated: true } : {}), regenerated: GENERATED.test(path) });
    for (const [kind, count] of Object.entries(result.counts) as Array<[SensitiveKind, number]>) totals[kind] = (totals[kind] ?? 0) + count;
  }
  // Archived ledger generations are the same lines, compressed.
  for await (const generation of readLedgerArchive(join(root, devguardPaths.projectEvents))) {
    const counts = generation.text ? findSensitive(generation.text, options) : {};
    if (Object.keys(counts).length === 0) continue;
    files.push({ path: `.devguard/events/archive/${generation.file}`, bytes: Buffer.byteLength(generation.text ?? ""), counts, regenerated: false });
    for (const [kind, count] of Object.entries(counts) as Array<[SensitiveKind, number]>) totals[kind] = (totals[kind] ?? 0) + count;
  }
  return { files, totals };
}

export async function runPrivacy(root: string, args: string[]): Promise<void> {
  const sub = args.find((arg) => !arg.startsWith("-")) ?? "scan";
  if (sub !== "scan") {
    console.error("Usage: dev-guard privacy scan [--json]");
    process.exitCode = 2;
    return;
  }
  const result = await scanDevguardPrivacy(root);
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log("DevGuard privacy scan (read-only; counts only, never values)");
  if (result.files.length === 0) {
    console.log("  No sensitive value found in .devguard/.");
    return;
  }
  for (const file of result.files) {
    const kinds = Object.entries(file.counts).map(([kind, count]) => `${kind} ${count}`).join(", ");
    console.log(`  ${file.path}: ${kinds}${file.truncated ? " (first 64 MB scanned)" : ""}${file.regenerated ? " — masked at its next regeneration" : ""}`);
  }
  console.log("  New records are masked when written. Records written before 0.15 are kept as they are (append-only integrity);");
  console.log("  documents generated from them are masked. A rotated generation (`*.1`) is archived as it is at its next rotation (events/archive/).");
}
