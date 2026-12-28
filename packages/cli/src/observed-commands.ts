/**
 * Observed command executions — the OBSERVED half of validation provenance.
 *
 * An agent's `record_validation_result` is AGENT_REPORTED: DevGuard cannot
 * prove it. The agent's own local transcript can: Codex rollouts record
 * every `CommandExecution` with its `exit_code`, and Claude Code transcripts
 * record each Bash `tool_use` with a `tool_result` (`is_error`, "Exit code N").
 * This module reads those records for one thread and time window, reduces
 * each command to a normalized identity plus exit code (no output is kept),
 * and matches a reported validation against them.
 *
 * Matching is deliberately strict: a reported command is OBSERVED only when
 * the transcript holds the same normalized command (or the same command as
 * one `&&`, `;` or newline step of a script) with an exit code that decides
 * the reported result. A pipeline into `tail`/`head`/`grep` reports the
 * filter's exit code, not the command's, so it can never confirm a result on
 * its own. When runs of the command conflict and the evidence cannot say
 * which one the report describes, the result is AMBIGUOUS — never MATCHED.
 */
import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { returnsBeforeDone } from "./external-state.js";
import { joinsOf, parseShell } from "./policy.js";
import { hashThreadId, type ObservedThreadIdentity } from "./thread-ownership.js";

export interface ObservedCommand {
  /** Normalized command text (bounded) — see normalizeCommand. */
  command: string;
  /** Stable identity of the normalized command. */
  key: string;
  exitCode?: number;
  /** ISO timestamp the provider logged for the completed command. */
  at: string;
  provider: "codex" | "claude";
  /** Owner hash of the thread (thread-ownership.ts). */
  thread: string;
  /** The exit code belongs to an output filter (`| tail`), not the command. */
  filtered?: boolean;
  /** Steps of a compound command or script (bounded): `command` alone is cut at MAX_COMMAND_CHARS. */
  steps?: string[];
  /** Steps are `;`/newline-joined: only the last one decides the exit code. */
  sequential?: boolean;
  /** Steps piped into an output filter: their exit code was never seen. */
  filteredSteps?: string[];
  /**
   * Where it ran: the provider's working directory for the command (absolute),
   * when the transcript records one. Used only to see which working tree a
   * task's commands touched (never to match a validation).
   */
  cwd?: string;
  /** Other directories the command itself names (`cd X`, `pushd X`, `git -C X`), resolved against `cwd` (bounded). */
  dirs?: string[];
  /**
   * Where each step ran, for a command that changes directory itself
   * (normalized step → absolute directory, null = only known at run time).
   * Absent: every step ran in `cwd`.
   */
  stepDirs?: Record<string, string | null>;
}

export type Verification = "MATCHED" | "MISMATCH" | "UNVERIFIED" | "AMBIGUOUS";
export type CommandProvenance = "OBSERVED" | "AGENT_REPORTED";

export interface ValidationMatch {
  provenance: CommandProvenance;
  verification: Verification;
  /** Why it is UNVERIFIED/MISMATCH — a short code, see matchReportedValidation. */
  note?: "no-command" | "transcript-unavailable" | "not-observed" | "exit-inconclusive" | "status-disagrees" | "exit-code-disagrees" | "unknown-reported" | "fail-judged-from-output" | "later-run-inconclusive" | "runs-conflict" | "request-only";
  observed?: { key: string; exitCode?: number; at: string };
}

const MAX_COMMAND_CHARS = 200;
const MAX_STEPS = 12;
const FILTER_COMMANDS = /^(?:tail|head|grep|egrep|rg|tee|sed|awk|cut|sort|uniq|wc|less|more|cat|jq|column)\b/;

/**
 * Normalized command identity: whitespace collapsed, quotes dropped, leading
 * `cd …&&` steps, env assignments and `env`, trailing `2>&1` / `; echo $?`
 * and output filters (`| tail -n 40`) removed. Two spellings of the same
 * run normalize to the same text; the exit-code effect of a removed filter
 * is reported separately (see splitCommand).
 */
export function normalizeCommand(command: string): string {
  return splitCommand(command).core;
}

export function commandKey(command: string): string {
  const normalized = normalizeCommand(command);
  return normalized ? createHash("sha256").update(normalized).digest("hex").slice(0, 12) : "";
}

interface SplitCommand {
  core: string;
  /** `&&`-joined steps of core (each normalized). */
  steps: string[];
  /** A `;`-joined last step decides the exit code: true when core had `;` joins. */
  sequential: boolean;
  /** An output filter was removed: the observed exit code is the filter's. */
  filtered: boolean;
  /** Steps with their own output filter (`a | tail; b`). */
  filteredSteps: string[];
}

/**
 * A multi-line script as one line of `;`-joined statements: heredoc bodies
 * are dropped (they are data, not commands) and newlines outside quotes
 * become statement separators. Agents routinely rerun a check at the end of
 * such a script; flattened whitespace would hide that step.
 */
function flattenScript(raw: string): string {
  if (!raw.includes("\n")) return raw;
  const out: string[] = [];
  let heredoc: string | undefined;
  let quote: string | undefined;
  for (const line of raw.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    if (heredoc) {
      if (line.trim() === heredoc) heredoc = undefined;
      continue;
    }
    let text = line;
    if (!quote) {
      const marker = /<<-?\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/.exec(line);
      if (marker) {
        heredoc = marker[1];
        text = line.replace(marker[0], " ");
      }
    }
    for (const char of text) {
      if (quote) {
        if (char === quote) quote = undefined;
      } else if (char === "'" || char === '"') {
        quote = char;
      }
    }
    const previous = out.at(-1);
    // Still inside a quoted string, or a line that continues an operator.
    if (previous !== undefined && previous.endsWith("\u0000")) out[out.length - 1] = `${previous.slice(0, -1)} ${text}`;
    else out.push(text);
    if (quote) out[out.length - 1] = `${out[out.length - 1]}\u0000`;
  }
  return out.map((line) => line.replace(/\u0000$/, "")).filter((line) => line.trim() && !line.trim().startsWith("#")).join(" ; ").replace(/&&\s*;/g, "&&").replace(/\|\|\s*;/g, "||");
}

function splitCommand(raw: string): SplitCommand {
  const multiLine = raw.includes("\n");
  let text = flattenScript(raw).replace(/\\\r?\n/g, " ").replace(/\s+/g, " ").trim();
  const pipefail = /set -o pipefail|pipefail/.test(text);
  // Trailing exit-code echoes and redirections never change what ran, but
  // after an echo the recorded exit code is the echo's, not the command's.
  const withoutEcho = text.replace(/(?:\s*;\s*echo\s+["']?[^;|&]*\$\?["']?)+$/i, "");
  let filtered = withoutEcho !== text;
  text = withoutEcho.replace(/\s+2>&1/g, "").replace(/\s+>\s*\/dev\/null/g, "").trim();
  // Output filters at the end of a pipeline.
  for (;;) {
    const index = text.lastIndexOf(" | ");
    if (index < 0) break;
    const tail = text.slice(index + 3).trim();
    if (!FILTER_COMMANDS.test(tail)) break;
    text = text.slice(0, index).trim();
    if (!pipefail) filtered = true;
  }
  // `set -e` stops at the first failure, so exit 0 proves every step passed.
  const errexit = /(?:^|[;&\s])set -[a-z]*e[a-z]*\b/.test(text);
  const sequential = !errexit && /\s;\s|;\s/.test(text.replace(/set -o pipefail;?/g, ""));
  const filteredSteps: string[] = [];
  const steps = text
    .split(/\s*&&\s*|\s*;\s*/)
    .map((step) => {
      const pipe = step.lastIndexOf(" | ");
      if (multiLine && pipe > 0 && FILTER_COMMANDS.test(step.slice(pipe + 3).trim())) {
        const inner = normalizeStep(step.slice(0, pipe));
        if (!pipefail) filteredSteps.push(inner);
        return inner;
      }
      return normalizeStep(step);
    })
    .filter((step) => step && !/^cd\b/.test(step) && !/^set\b/.test(step) && !/^export\b/.test(step));
  const core = steps.join(" && ").slice(0, MAX_COMMAND_CHARS);
  return { core, steps, sequential, filtered, filteredSteps };
}

function normalizeStep(step: string): string {
  let text = step.trim().replace(/["']/g, "");
  // `env A=1 B=2 cmd`, `A=1 cmd`
  text = text.replace(/^env\s+(?:-\S+\s+)*/, "");
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(text)) text = text.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "");
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Match one reported validation against observed commands. The latest run of
 * the command decides. Cases (the release contract):
 *   reported PASS + observed exit 0      → OBSERVED / MATCHED
 *   reported FAIL + observed non-zero    → OBSERVED / MATCHED
 *   reported PASS + observed non-zero    → AGENT_REPORTED / MISMATCH
 *   reported exit code ≠ observed one    → AGENT_REPORTED / MISMATCH
 *   reported FAIL + observed exit 0      → AGENT_REPORTED / UNVERIFIED (a
 *     script that exits 0 and prints a failing verdict: plausible, not proven)
 *   no observed command / inconclusive   → AGENT_REPORTED / UNVERIFIED
 *   a later run the exit code cannot judge, over an earlier run that
 *     contradicts the report             → AGENT_REPORTED / AMBIGUOUS
 *   the latest run contradicts the report, an earlier decisive run agrees
 *     (reported FAIL only: a PASS must hold on the latest run)
 *                                        → AGENT_REPORTED / AMBIGUOUS
 * Nothing is ever invented: without transcript evidence the agent's report
 * stays AGENT_REPORTED, and no near-miss command is ever promoted to OBSERVED.
 */
export function matchReportedValidation(
  reported: { command?: string; status: "PASS" | "FAIL" | "UNKNOWN"; exitCode?: number },
  observed: ObservedCommand[] | undefined
): ValidationMatch {
  const command = reported.command?.trim();
  if (!command) return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "no-command" };
  if (!observed) return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "transcript-unavailable" };
  const wanted = splitCommand(command);
  if (!wanted.core) return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "no-command" };
  const runs: Array<{ candidate: ObservedCommand; decisive: boolean; ref: NonNullable<ValidationMatch["observed"]> }> = [];
  for (const candidate of [...observed].sort((a, b) => b.at.localeCompare(a.at))) {
    const seen = candidateShape(candidate);
    const exact = seen.core === wanted.core;
    const asStep = !exact && wanted.steps.length === 1 && seen.steps.includes(wanted.core);
    if (!exact && !asStep) continue;
    const ref = { key: candidate.key, ...(candidate.exitCode !== undefined ? { exitCode: candidate.exitCode } : {}), at: candidate.at };
    let decisive = candidate.exitCode !== undefined && !candidate.filtered;
    // One step of a longer chain: exit 0 proves every `&&` step passed; a
    // failure could be any step (only the first step's failure is decisive).
    // `;`/newline-joined scripts report the last step only.
    if (decisive && asStep) {
      const position = seen.steps.indexOf(wanted.core);
      decisive = !seen.filteredSteps.includes(wanted.core) && (seen.sequential ? position === seen.steps.length - 1 : candidate.exitCode === 0 || position === 0);
    }
    runs.push({ candidate, decisive, ref });
  }
  const latest = runs[0];
  if (!latest) return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "not-observed" };
  const agrees = (run: { candidate: ObservedCommand }) => (reported.status === "PASS") === (run.candidate.exitCode === 0) && (reported.exitCode === undefined || reported.exitCode === run.candidate.exitCode);
  const earlierDecisive = runs.slice(1).filter((run) => run.decisive);
  if (!latest.decisive) {
    // The newest run cannot judge the report. An older run that contradicts
    // it no longer decides either: the agent may have fixed the failure.
    const previous = reported.status === "UNKNOWN" ? undefined : earlierDecisive[0];
    if (previous && !agrees(previous)) return { provenance: "AGENT_REPORTED", verification: "AMBIGUOUS", note: "later-run-inconclusive", observed: latest.ref };
    // A script that merely contains the command and exited 0 does not undo
    // the decisive run before it. A filtered or failing newer run might have.
    if (previous && latest.candidate.exitCode === 0 && !latest.candidate.filtered) return { provenance: "OBSERVED", verification: "MATCHED", observed: previous.ref };
    return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "exit-inconclusive", observed: latest.ref };
  }
  const exitCode = latest.candidate.exitCode;
  // A FAIL recorded after a fix: an earlier run really did fail like this.
  const earlierFailureAgrees = reported.status === "FAIL" && earlierDecisive.some(agrees);
  if (reported.exitCode !== undefined && reported.exitCode !== exitCode) {
    return earlierFailureAgrees
      ? { provenance: "AGENT_REPORTED", verification: "AMBIGUOUS", note: "runs-conflict", observed: latest.ref }
      : { provenance: "AGENT_REPORTED", verification: "MISMATCH", note: "exit-code-disagrees", observed: latest.ref };
  }
  if (reported.status === "UNKNOWN") return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "unknown-reported", observed: latest.ref };
  // Exit 0 of a request that is not waited for (`--async`) is its acceptance, not its result.
  if (reported.status === "PASS" && exitCode === 0 && wanted.steps.some(isRequestOnly)) return { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "request-only", observed: latest.ref };
  if ((reported.status === "PASS") === (exitCode === 0)) return { provenance: "OBSERVED", verification: "MATCHED", observed: latest.ref };
  if (reported.status === "FAIL") {
    return earlierFailureAgrees
      ? { provenance: "AGENT_REPORTED", verification: "AMBIGUOUS", note: "runs-conflict", observed: latest.ref }
      : { provenance: "AGENT_REPORTED", verification: "UNVERIFIED", note: "fail-judged-from-output", observed: latest.ref };
  }
  return { provenance: "AGENT_REPORTED", verification: "MISMATCH", note: "status-disagrees", observed: latest.ref };
}

export interface ObservedRun {
  at: string;
  /** The directory it ran in, when the transcript says. */
  dir?: string;
  /** It changed directory in a way the text does not tell. */
  unresolved?: boolean;
}

/** Every observed run of a reported command (the matching rule of matchReportedValidation), newest first, with where it ran. */
export function observedRunsOf(command: string, observed: readonly ObservedCommand[]): ObservedRun[] {
  const wanted = splitCommand(command);
  if (!wanted.core) return [];
  const step = wanted.steps.at(-1) ?? wanted.core;
  const runs: ObservedRun[] = [];
  for (const candidate of [...observed].sort((a, b) => b.at.localeCompare(a.at))) {
    const seen = candidateShape(candidate);
    if (seen.core !== wanted.core && !(wanted.steps.length === 1 && seen.steps.includes(wanted.core))) continue;
    const dir = candidate.stepDirs ? candidate.stepDirs[step.slice(0, MAX_COMMAND_CHARS)] ?? candidate.stepDirs["*"] : candidate.cwd;
    runs.push({ at: candidate.at, ...(dir ? { dir } : {}), ...(candidate.stepDirs && !dir ? { unresolved: true } : {}) });
  }
  return runs;
}

const CHANGES_DIR = /(?:^|[\s;&|(])(?:cd|pushd|popd)(?:\s|$)|\s(?:-C|--dir|--prefix|--cwd|--directory)[\s=]/;
const DIR_FLAGS: Record<string, readonly string[]> = {
  pnpm: ["-C", "--dir"], npm: ["--prefix", "-C"], yarn: ["--cwd"], bun: ["--cwd"], git: ["-C"], make: ["-C", "--directory"], cargo: ["-C"], go: ["-C"], uv: ["--directory", "--project"], poetry: ["-C", "--directory"], turbo: ["--cwd"], vercel: ["--cwd"]
};

/**
 * Where each step of a shell text runs, starting in `cwd`: literal `cd`,
 * `pushd` and the directory flags of common tools are followed. `changes`
 * is false when the text never leaves `cwd`. `last` = the last real step's.
 */
export function stepDirectories(text: string, cwd: string | undefined): { changes: boolean; dirs: Record<string, string | null>; last?: string } {
  if (!CHANGES_DIR.test(text)) return { changes: false, dirs: {}, ...(cwd ? { last: cwd } : {}) };
  const parsed = parseShell(text);
  const { links, branches } = joinsOf(parsed);
  const dirs: Record<string, string | null> = {};
  const at = (from: string | undefined, raw: string | undefined): string | undefined => {
    if (!raw || raw === "-" || /[$`*]/.test(raw)) return undefined;
    const path = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
    return isAbsolute(path) ? resolve(path) : from ? resolve(from, path) : undefined;
  };
  let here = cwd;
  let moved = false;
  let last: string | undefined;
  for (const [index, { words }] of parsed.commands.entries()) {
    const [head, ...args] = words;
    if (head === "cd" || head === "pushd") {
      const target = args.find((arg) => !arg.startsWith("-") || arg === "-");
      // `cd x || …`, or one inside an `if`: whether it happened is not known.
      here = branches || links[index]?.end === "||" ? undefined : at(here, target ?? (head === "cd" ? "~" : undefined));
      moved = true;
    } else if (head === "popd") {
      here = undefined;
    } else if (head) {
      const start = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && word !== "env");
      const program = words[start]?.slice(words[start].lastIndexOf("/") + 1) ?? "";
      let dir = here;
      const rest = words.slice(start + 1);
      for (const flag of DIR_FLAGS[program] ?? []) {
        const position = rest.indexOf(flag);
        const inline = rest.find((word) => flag.startsWith("--") && word.startsWith(`${flag}=`));
        if (position !== -1) dir = at(here, rest[position + 1]);
        else if (inline) dir = at(here, inline.slice(flag.length + 1));
      }
      if (program !== "set" && program !== "export" && program !== "echo") {
        last = dir;
        const step = normalizeStep(words.join(" ")).slice(0, MAX_COMMAND_CHARS);
        // The same step in two places of one script: not told apart.
        dirs[step] = step in dirs && dirs[step] !== (dir ?? null) ? null : dir ?? null;
      }
    }
    // A subshell's `cd` ends with it; where that leaves the rest is not followed.
    if (links[index]?.closes && moved) here = undefined;
  }
  return { changes: true, dirs, ...(last ? { last } : {}) };
}

/** Step directories worth keeping on an observed command (only for one that changes directory). */
function stepDirFields(text: string, cwd: string | undefined): Pick<ObservedCommand, "stepDirs"> {
  const { changes, dirs, last } = stepDirectories(text, cwd);
  if (!changes) return {};
  const kept = Object.entries(dirs).slice(-MAX_STEPS);
  // "*": a step whose text the two parsers spell differently, when all ran in one place.
  const same = last !== undefined && kept.every(([, dir]) => dir === last);
  return { stepDirs: { ...Object.fromEntries(kept), ...(same ? { "*": last } : {}) } };
}

const SERVICE_PROGRAMS = /^(?:gcloud|vercel|vc|railway|kubectl|oc|helm|aws|az|fly|flyctl|netlify|eas)$/;

function isRequestOnly(step: string): boolean {
  const [head, ...args] = step.split(" ");
  const program = head.slice(head.lastIndexOf("/") + 1);
  return SERVICE_PROGRAMS.test(program) && returnsBeforeDone(program, args) !== undefined;
}

/** A candidate's steps: recorded ones when present (its `command` text is cut at MAX_COMMAND_CHARS). */
function candidateShape(candidate: ObservedCommand): SplitCommand {
  const seen = splitCommand(candidate.command);
  return candidate.steps ? { ...seen, steps: candidate.steps, sequential: Boolean(candidate.sequential), filteredSteps: candidate.filteredSteps ?? [] } : seen;
}

/** The step fields worth keeping on an observed command (compound commands only). */
function stepFields(split: SplitCommand): Pick<ObservedCommand, "steps" | "sequential" | "filteredSteps"> {
  if (split.steps.length < 2) return {};
  return {
    // The tail of a long script is what decides its exit code.
    steps: split.steps.slice(-MAX_STEPS).map((step) => step.slice(0, MAX_COMMAND_CHARS)),
    ...(split.sequential ? { sequential: true } : {}),
    ...(split.filteredSteps.length ? { filteredSteps: split.filteredSteps.slice(-MAX_STEPS).map((step) => step.slice(0, MAX_COMMAND_CHARS)) } : {})
  };
}

// --- transcript readers -------------------------------------------------

export interface ObserveCommandsInput {
  root: string;
  /** Only commands completed at/after this instant (task start). */
  sinceIso: string;
  /** The calling thread, when observable (MCP env/meta). */
  caller?: ObservedThreadIdentity;
  /** The task owner's thread hash (thread-ownership.ts), when known. */
  ownerThreadHash?: string;
  /** The owner's provider; a Claude owner is found by hash among this project's own transcripts. */
  ownerProvider?: "codex" | "claude";
  codexSessionsDir?: string;
  claudeProjectsDir?: string;
}

/**
 * Commands the task's own thread executed since `sinceIso`, or undefined
 * when no transcript for that thread can be found (unobservable — never an
 * empty "nothing ran"). Codex is located by owner hash; Claude Code by the
 * session id the MCP server sees in its environment.
 */
export async function observeCommands(input: ObserveCommandsInput): Promise<ObservedCommand[] | undefined> {
  const sinceMs = Date.parse(input.sinceIso);
  if (!Number.isFinite(sinceMs)) return undefined;
  if (input.caller?.provider === "claude") {
    return readClaudeCommands(input.caller.threadId, sinceMs, input.claudeProjectsDir);
  }
  if (!input.caller && input.ownerProvider === "claude" && input.ownerThreadHash) {
    const sessionId = await claudeSessionByHash(input.root, input.ownerThreadHash, input.claudeProjectsDir);
    return sessionId ? readClaudeCommands(sessionId, sinceMs, input.claudeProjectsDir) : undefined;
  }
  const ownerHash = input.caller?.provider === "codex" ? hashThreadId("codex", input.caller.threadId) : input.ownerThreadHash;
  if (!ownerHash) return undefined;
  return readCodexCommands(input.root, ownerHash, sinceMs, input.codexSessionsDir);
}

/** Per-file incremental read state, so a long-lived MCP server parses only new bytes. */
interface TranscriptCache {
  offset: number;
  size: number;
  partial: string;
  matches?: boolean;
  owner?: string;
  commands: ObservedCommand[];
  /** Claude only: pending tool_use ids → command. */
  pending?: Map<string, { command: string; at: string; cwd?: string }>;
}

const transcriptCache = new Map<string, TranscriptCache>();
const MAX_COMMANDS_PER_FILE = 4000;
const READ_CHUNK = 4 * 1024 * 1024;

async function readIncrementally(path: string, onLine: (line: string, state: TranscriptCache) => void): Promise<TranscriptCache | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  let state = transcriptCache.get(path);
  if (!state || info.size < state.size) {
    state = { offset: 0, size: 0, partial: "", commands: [] };
    transcriptCache.set(path, state);
  }
  if (state.matches === false || info.size === state.offset) return state;
  const handle = await open(path, "r");
  try {
    while (state.offset < info.size) {
      const length = Math.min(READ_CHUNK, info.size - state.offset);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, state.offset);
      state.offset += length;
      const lines = (state.partial + buffer.toString("utf8")).split("\n");
      state.partial = lines.pop() ?? "";
      for (const line of lines) {
        onLine(line, state);
        if ((state.matches as boolean | undefined) === false) {
          state.offset = info.size;
          state.partial = "";
          break;
        }
      }
    }
  } finally {
    await handle.close();
  }
  state.size = info.size;
  if (state.commands.length > MAX_COMMANDS_PER_FILE) state.commands.splice(0, state.commands.length - MAX_COMMANDS_PER_FILE);
  return state;
}

function normalizeDir(path: string): string {
  return path.replace(/\/+$/, "");
}

/** Codex rollouts for `root` whose thread hashes to `ownerHash`, from the last two days of session folders. */
async function readCodexCommands(root: string, ownerHash: string, sinceMs: number, sessionsDir?: string): Promise<ObservedCommand[] | undefined> {
  const base = sessionsDir ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const files = await listCodexRollouts(base, sinceMs);
  let found = false;
  const commands: ObservedCommand[] = [];
  for (const file of files) {
    const state = await readIncrementally(file, (line, current) => ingestCodexLine(line, current, root)).catch(() => undefined);
    if (!state?.matches || state.owner !== ownerHash) continue;
    found = true;
    for (const command of state.commands) if (Date.parse(command.at) >= sinceMs) commands.push(command);
  }
  return found ? commands : undefined;
}

export async function listCodexRollouts(base: string, sinceMs: number, nowMs = Date.now()): Promise<string[]> {
  const days = new Set<string>();
  for (let time = sinceMs - 86_400_000; time <= nowMs + 86_400_000; time += 86_400_000) {
    const date = new Date(time);
    days.add(join(base, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")));
  }
  const files: string[] = [];
  for (const dir of days) {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const modified = await stat(join(dir, name)).then((info) => info.mtimeMs, () => 0);
      if (modified >= sinceMs) files.push(join(dir, name));
    }
  }
  return files;
}

function ingestCodexLine(line: string, state: TranscriptCache, root: string): void {
  if (state.matches === undefined) {
    if (!line.includes('"session_meta"')) return;
  } else if (!line.includes('"CommandExecution"') || !line.includes('"item_completed"')) {
    return;
  }
  let entry: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  const payload = entry.payload ?? {};
  if (entry.type === "session_meta") {
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    state.matches = normalizeDir(cwd) === normalizeDir(root);
    if (state.matches) state.owner = hashThreadId("codex", String(payload.id ?? payload.session_id ?? ""));
    return;
  }
  if (!state.matches || payload.type !== "item_completed") return;
  const command = codexCommandFromItem((payload.item ?? {}) as Record<string, unknown>, entry.timestamp ?? "", state.owner ?? "");
  if (command) state.commands.push(command);
}

/** Pure mapping of a Codex `item_completed.item` CommandExecution to an observed command. */
export function codexCommandFromItem(item: Record<string, unknown>, at: string, thread: string): ObservedCommand | undefined {
  if (item.type !== "CommandExecution") return undefined;
  const argv = Array.isArray(item.command) ? item.command.map(String) : typeof item.command === "string" ? [item.command] : [];
  const text = argv.length >= 3 && /sh$/.test(argv[0]) && argv[1].startsWith("-") ? argv[2] : argv.join(" ");
  const split = splitCommand(text);
  if (!split.core) return undefined;
  const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
  const cwd = typeof item.cwd === "string" ? fileUrlPath(item.cwd) : undefined;
  return {
    command: split.core,
    key: commandKey(text),
    ...(exitCode !== undefined ? { exitCode } : {}),
    at,
    provider: "codex",
    thread,
    ...(split.filtered ? { filtered: true } : {}),
    ...stepFields(split),
    ...placeFields(text, cwd),
    ...stepDirFields(text, cwd)
  };
}

/** Claude Code keeps a project's sessions in projects/<root with "/" and "." as "-">/<session>.jsonl. */
async function claudeSessionByHash(root: string, ownerHash: string, projectsDir?: string): Promise<string | undefined> {
  const base = projectsDir ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const names = await readdir(join(base, root.replace(/[/.]/g, "-"))).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (hashThreadId("claude", sessionId) === ownerHash) return sessionId;
  }
  return undefined;
}

async function readClaudeCommands(sessionId: string, sinceMs: number, projectsDir?: string): Promise<ObservedCommand[] | undefined> {
  const base = projectsDir ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const thread = hashThreadId("claude", sessionId);
  for (const dir of await readdir(base).catch(() => [] as string[])) {
    const path = join(base, dir, `${sessionId}.jsonl`);
    const state = await readIncrementally(path, (line, current) => ingestClaudeLine(line, current, thread)).catch(() => undefined);
    if (!state) continue;
    return state.commands.filter((command) => Date.parse(command.at) >= sinceMs);
  }
  return undefined;
}

function ingestClaudeLine(line: string, state: TranscriptCache, thread: string): void {
  state.matches = true;
  const isUse = line.includes('"tool_use"') && line.includes('"Bash"');
  const isResult = line.includes('"tool_result"');
  if (!isUse && !isResult) return;
  let entry: { timestamp?: string; cwd?: unknown; message?: { content?: unknown } };
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  const content = Array.isArray(entry.message?.content) ? (entry.message?.content as Array<Record<string, unknown>>) : [];
  state.pending ??= new Map();
  const lineCwd = typeof entry.cwd === "string" && isAbsolute(entry.cwd) ? entry.cwd : undefined;
  for (const part of content) {
    if (part.type === "tool_use" && part.name === "Bash") {
      const input = (part.input ?? {}) as { command?: unknown };
      if (typeof input.command === "string" && typeof part.id === "string") state.pending.set(part.id, { command: input.command, at: entry.timestamp ?? "", ...(lineCwd ? { cwd: lineCwd } : {}) });
    } else if (part.type === "tool_result" && typeof part.tool_use_id === "string") {
      const use = state.pending.get(part.tool_use_id);
      if (!use) continue;
      state.pending.delete(part.tool_use_id);
      const command = claudeCommandFromResult(use.command, part, entry.timestamp ?? use.at, thread, use.cwd);
      if (command) state.commands.push(command);
    }
  }
  // Unanswered tool uses never grow without bound.
  if (state.pending.size > 200) state.pending.clear();
}

/** A Claude Bash tool_result → observed command. Background starts and interrupted calls carry no exit code. */
export function claudeCommandFromResult(command: string, result: Record<string, unknown>, at: string, thread: string, cwd?: string): ObservedCommand | undefined {
  const split = splitCommand(command);
  if (!split.core) return undefined;
  const text = typeof result.content === "string"
    ? result.content
    : Array.isArray(result.content)
      ? (result.content as Array<{ text?: unknown }>).map((part) => (typeof part.text === "string" ? part.text : "")).join("\n")
      : "";
  let exitCode: number | undefined;
  if (result.is_error === true) {
    const match = /^Exit code (\d+)/.exec(text.trimStart());
    exitCode = match ? Number(match[1]) : undefined;
  } else if (!/running in (?:the )?background|Command running in background/i.test(text)) {
    exitCode = 0;
  }
  return {
    command: split.core,
    key: commandKey(command),
    ...(exitCode !== undefined ? { exitCode } : {}),
    at,
    provider: "claude",
    thread,
    ...(split.filtered ? { filtered: true } : {}),
    ...stepFields(split),
    ...placeFields(command, cwd),
    ...stepDirFields(command, cwd)
  };
}

const MAX_NAMED_DIRS = 3;
const NAMED_DIR = /(?:^|&&|\|\||;|\n|\()\s*(?:cd|pushd)\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)|\bgit\s+-C\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)/g;

/** `file:///a/b` → `/a/b`; a plain absolute path stays; anything else is unknown. */
function fileUrlPath(value: string): string | undefined {
  if (value.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(value).pathname);
    } catch {
      return undefined;
    }
  }
  return isAbsolute(value) ? value : undefined;
}

/**
 * Where a command ran (`cwd`) and the directories it names itself
 * (`cd X && …`, `pushd X`, `git -C X …`), resolved against `cwd`. A relative
 * name without a known `cwd`, `-`, or a variable is skipped: only what the
 * text says for certain.
 */
export function placeFields(text: string, cwd: string | undefined): Pick<ObservedCommand, "cwd" | "dirs"> {
  const dirs = new Set<string>();
  for (const match of text.matchAll(NAMED_DIR)) {
    if (dirs.size >= MAX_NAMED_DIRS) break;
    const raw = (match[1] ?? match[2] ?? "").replace(/^["']|["']$/g, "");
    if (!raw || raw === "-" || raw.includes("$") || raw.includes("`")) continue;
    const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
    if (isAbsolute(expanded)) dirs.add(resolve(expanded));
    else if (cwd) dirs.add(resolve(cwd, expanded));
  }
  return { ...(cwd ? { cwd } : {}), ...(dirs.size ? { dirs: [...dirs] } : {}) };
}

/** Test seam: forget incremental transcript state. */
export function resetObservedCommandCache(): void {
  transcriptCache.clear();
}
