import { appendFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { recordFileRead } from "./mem-debug.js";
import { perfMark } from "./perf-debug.js";
import { redactGeneratedDocument } from "./privacy.js";

export async function readTextFile(path: string, fallback = ""): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    recordFileRead(path, Buffer.byteLength(text, "utf8"));
    return text;
  } catch (error) {
    if (isMissingFileError(error)) {
      return fallback;
    }

    throw error;
  }
}

// Generous default: DevGuard's own JSON state/cache files (runtime.json,
// state.json, code-index.json, project-index.json, etc.) are all generated,
// bounded data structures — none of them should legitimately need to be
// this large. A file past this size is treated as corrupted/runaway rather
// than parsed, so a pathological file from a past bug (or external
// tampering) can't take down the whole process; the caller's fallback
// triggers a clean rebuild instead.
const DEFAULT_MAX_JSON_FILE_BYTES = 50 * 1024 * 1024;

export async function readJsonFile<T>(path: string, fallback: T, options: { maxBytes?: number } = {}): Promise<T> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_FILE_BYTES;
  try {
    const info = await stat(path);
    if (info.size > maxBytes) {
      logOversizedFileWarning(path, info.size, maxBytes);
      return fallback;
    }
  } catch (error) {
    if (isMissingFileError(error)) return fallback;
    // Non-ENOENT stat failure (e.g. permissions) — fall through and let
    // readTextFile's own error handling decide; do not fail the size check
    // silently in a way that masks a real problem.
  }
  const text = await readTextFile(path);
  if (!text.trim()) {
    return fallback;
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    console.error(`dev-guard: ${path} contains invalid JSON; using defaults and rebuilding it.`);
    return fallback;
  }
}

function logOversizedFileWarning(path: string, actualBytes: number, maxBytes: number): void {
  const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  console.error(`dev-guard: ${path} is ${mb(actualBytes)}, exceeding the ${mb(maxBytes)} safety limit; treating it as invalid and rebuilding it instead of loading it into memory.`);
}

/**
 * Reads only the tail of a file, bounded to at most `maxBytes` from the end
 * — for append-only logs (e.g. history.jsonl) that can grow unbounded over
 * a long-lived project, where only the most recent lines are ever needed.
 * Never reads more than `maxBytes` into memory regardless of file size. The
 * first returned line may be a truncated fragment of a longer line when the
 * read started mid-file, so callers should tolerate/drop unparsable lines.
 */
export async function readTailLines(path: string, maxBytes: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, "r");
    const info = await handle.stat();
    const start = Math.max(0, info.size - maxBytes);
    const length = info.size - start;
    if (length <= 0) return [];
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const text = buffer.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (start > 0) lines.shift();
    return lines;
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// Generous default for a single generated markdown/text artifact
// (quality-report.md, handoff, etc.) — these are structured, template-
// generated documents with their own internal bounds (fixed-size lists,
// slice(0, N) caps), never user-uploaded or externally-sourced content, so
// this is a safety ceiling against a future generator bug producing a
// runaway document, not a tuned "typical size" budget.
const DEFAULT_MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Like readTextFile, but refuses to load a pathologically oversized file
 * into memory at all — returns `fallback` instead (mirrors readJsonFile's
 * existing size-guard policy, so text and JSON artifacts fail the same
 * way). Use this for any `.devguard`-generated text artifact a *polling*
 * code path (dashboard, watch refresh) re-reads on every tick; a one-off
 * CLI read of a file the user explicitly asked to see can keep using the
 * unbounded readTextFile.
 */
export async function readTextFileCapped(path: string, fallback = "", options: { maxBytes?: number } = {}): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TEXT_FILE_BYTES;
  try {
    const info = await stat(path);
    if (info.size > maxBytes) {
      logOversizedFileWarning(path, info.size, maxBytes);
      return fallback;
    }
  } catch (error) {
    if (isMissingFileError(error)) return fallback;
  }
  return readTextFile(path, fallback);
}

/**
 * Reads only the first `maxBytes` of a file — for callers that only ever
 * display a short preview (e.g. a dashboard card showing the first ~1800
 * characters of a generated report) and have no legitimate reason to pull
 * the whole file into memory just to slice it afterward. Unlike
 * readTextFileCapped, this never refuses to read a large file — it simply
 * never reads past the prefix, so cost is bounded by `maxBytes` regardless
 * of actual file size.
 */
export async function readTextFilePrefix(path: string, maxBytes: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const length = Math.min(maxBytes, (await handle.stat()).size);
    if (length <= 0) return "";
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    return buffer.toString("utf8");
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function writeFileIfMissing(path: string, content: string): Promise<"created" | "exists"> {
  await mkdir(dirname(path), { recursive: true });

  try {
    await writeFile(path, content, { flag: "wx" });
    return "created";
  } catch (error) {
    if (isAlreadyExistsError(error)) {
      return "exists";
    }

    throw error;
  }
}

/**
 * Appends line-oriented text (JSONL ledgers, history, logs). A write that
 * failed part-way (ENOSPC mid-append) leaves a torn last line without its
 * newline; appending straight after it would glue the next, successful
 * record onto the fragment and lose that record too. So a line append to a
 * file that does not end in a newline starts with one: the fragment stays
 * its own (skipped) line. One 1-byte read per append.
 */
export async function appendTextFile(path: string, content: string): Promise<void> {
  perfMark(`appendTextFile:${path}:mkdir-start`);
  await mkdir(dirname(path), { recursive: true });
  perfMark(`appendTextFile:${path}:mkdir-done`);
  const text = content.endsWith("\n") && (await endsWithoutNewline(path)) ? `\n${content}` : content;
  await appendFile(path, text, "utf8");
  perfMark(`appendTextFile:${path}:append-done`);
}

async function endsWithoutNewline(path: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return false;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  perfMark(`writeTextFile:${path}:mkdir-start`);
  await mkdir(dirname(path), { recursive: true });
  perfMark(`writeTextFile:${path}:mkdir-done`);
  // Generated reports/prompts/context never carry sensitive values (privacy.ts),
  // including ones an older version stored in the ledger.
  await writeFile(path, redactGeneratedDocument(path, content), "utf8");
  perfMark(`writeTextFile:${path}:write-done`);
}

export async function fileMetadata(path: string): Promise<{ size: number; lastModified: string }> {
  const metadata = await stat(path);
  return {
    size: metadata.size,
    lastModified: metadata.mtime.toISOString()
  };
}

export function fromRoot(root: string, path: string): string {
  return join(root, path);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}
