import { existsSync } from "node:fs";
import { copyFile, mkdir, open as openFile, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shellAttribution } from "./agent-sessions.js";
import { finishLeasedRun, gateCommand, recordManagedRunEnd, recordManagedRunStart, requestOnlyOf, serviceActionsOf, type ServiceAction } from "./agent-gateway.js";
import { HEARTBEAT_MIN_INTERVAL_MS, loadPolicy, readFolded, recordActivity } from "./governance.js";
import { emptyFolded } from "./project-state.js";
import { devguardPaths } from "./paths.js";
import { fromRoot } from "./fs.js";
import { resolveExecutionContext, type ExecutionContext } from "./execution-worktree.js";
import { readRuntimeState, recordQAExecutionResult, resolveCurrentTaskState, type ValidationEvidenceKind } from "./runtime-state.js";
import { redactText } from "./agent-governance.js";

/**
 * Desktop Commander shell guard (opt-in, `install-hooks --agent desktop-commander`).
 *
 * Desktop Commander runs every `start_process` command as `<shell> -l -c
 * '<command>'` and its remote device marks the server it spawns with
 * DC_REMOTE_DEVICE=true, which every shell inherits. A login zsh reads
 * `~/.zshenv` first and exposes the whole command as $ZSH_EXECUTION_STRING.
 * A guarded block there hands that command to `dev-guard hook dc-shell
 * start` BEFORE it runs:
 *
 * - outside a DevGuard project, or for a `dev-guard …` command, nothing happens;
 * - the execution policy of the project the commands run in is applied
 *   (observe records, guard/strict hold a risky command until the user
 *   approves it) — exit 3 stops the shell before the command runs. Every
 *   top-level `cd` is followed; a script that spans projects, or changes
 *   directory in a way that cannot be followed, is stopped when any project
 *   involved is guard/strict (dcCommandTargets, ambiguousTarget);
 * - when the remote agent has an open DevGuard task (`dev-guard agent start`
 *   from Desktop Commander), activity is recorded on it automatically, and a
 *   check (test/build/typecheck/lint) gets its real exit code recorded by an
 *   EXIT trap (`hook dc-shell end`).
 *
 * Desktop Commander itself is never modified. What this does NOT cover:
 * Desktop Commander's file tools (write_file, edit_block, move_file), a
 * `shell` other than zsh, input sent to a running process
 * (interact_with_process), and anyone who edits ~/.zshenv.
 */

export const DC_GUARD_BEGIN = "# >>> dev-guard desktop-commander shell guard >>>";
export const DC_GUARD_END = "# <<< dev-guard desktop-commander shell guard <<<";
/** Exit code that tells the zsh block to stop the command. */
export const DC_GUARD_STOP = 3;

const CHECK_PATTERN = /(?:^|\s)(?:\S*\/)?(?:(?:pnpm|npm|yarn|bun)(?:\s+(?:-[-\w=]+|--filter\s+\S+|-C\s+\S+))*\s+(?:run\s+)?(?:test|build|typecheck|type-check|lint|check)(?::\S+)?|npx\s+(?:tsc|vitest|jest|eslint|playwright\s+test)|tsc|vitest|jest|pytest|eslint|ruff|go\s+test|cargo\s+(?:test|build|check)|playwright\s+test|node\s+--test)(?=\s|$)/;

/** The directory a Desktop Commander command works in: its leading `cd`, else the shell's own. */
export function dcCommandDirectory(script: string, cwd: string, home = homedir()): string {
  const match = /^\s*cd\s+(?:'([^']*)'|"([^"$`\\]*)"|([^\s;&|<>()$`'"\\]+))\s*(?:$|\n|;|&&)/.exec(script);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!raw) return cwd;
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/**
 * Where a Desktop Commander script's commands run, following every top-level
 * `cd` (not only a leading one): the shell's start directory decides nothing
 * about a command that runs after `cd` into another project.
 */
export interface DcCommandTargets {
  /** Directories (as written, not yet real paths) that commands other than `cd` run in, first seen first. */
  directories: string[];
  /** The first directory change that cannot be followed statically (`cd $X`, `cd -`, pushd/popd, a `cd` in a subshell, pipeline or condition). */
  dynamic?: string;
  /** Directories such a change names (a literal path, or an exported variable's value): not followed, but their projects are involved. */
  reached?: string[];
}

/** A directory-changing command in command position inside a segment (subshell, group, pipeline, condition…). */
const NESTED_CD = /(?:^|[(|{!&`]|\$\(|\b(?:then|do|else|if|elif|while|until|time|exec|nohup)\s)\s*(?:builtin\s+|command\s+)?(?:cd|chdir|pushd|popd)(?=\s|$|[;&|)}])/;
const LEADING_CD = /^(?:builtin\s+)?(?:cd|chdir)(?:\s+([\s\S]*))?$/;

/** The segment with every quoted string emptied: a `cd` inside a message is not a `cd`. */
function unquotedText(segment: string): string {
  let out = "";
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') index += 1;
      else if (char === quote) {
        quote = undefined;
        out += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    out += char;
  }
  return out;
}

/** A `cd` argument DevGuard can follow without running the shell, else undefined. */
function literalCdTarget(argument: string, current: string | undefined, home: string, env: NodeJS.ProcessEnv): string | undefined {
  let rest = argument.trim();
  while (/^(?:-[PLsq]+|--)(?:\s+|$)/.test(rest)) rest = rest.replace(/^(?:-[PLsq]+|--)(?:\s+|$)/, "");
  if (!rest) return home;
  const match = /^(?:'([^']*)'|"([^"$`\\]*)"|([^\s;&|<>()$`'"\\*?[\]{}]+))$/.exec(rest);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  if (raw === undefined || raw === "") return undefined; // variables, substitutions, globs, two arguments (zsh `cd old new`)
  if (/^[-+]\d*$/.test(raw)) return undefined; // `cd -`, directory stack
  if (raw.startsWith("~") && raw !== "~" && !raw.startsWith("~/")) return undefined; // ~user, named directories
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
  if (isAbsolute(expanded)) return resolve(expanded);
  // CDPATH can send a bare relative name elsewhere.
  if (env.CDPATH?.trim() && !/^\.\.?(?:\/|$)/.test(expanded)) return undefined;
  return current === undefined ? undefined : resolve(current, expanded);
}

const NESTED_CD_ALL = new RegExp(NESTED_CD.source, "g");
const SCOPED_CD = /(?:^\(|[^$]\(|\$\()\s*(?:builtin\s+)?(?:cd|chdir)\s+('[^']*'|"[^"`\\]*"|[^\s;&|<>()`'"\\]+)\s*(?:&&|;)/g;

/**
 * The directories of a segment whose every nested `cd` is a literal one right
 * at the start of a subshell or command substitution; undefined otherwise
 * (no nested `cd`, or one DevGuard cannot follow).
 */
function scopedCdTargets(segment: string, current: string | undefined, home: string, env: NodeJS.ProcessEnv): string[] | undefined {
  const nested = unquotedText(segment).match(NESTED_CD_ALL)?.length ?? 0;
  if (nested === 0) return undefined;
  const targets: string[] = [];
  for (const match of segment.matchAll(SCOPED_CD)) {
    const target = literalCdTarget(match[1]!, current, home, env);
    if (target === undefined) return undefined;
    targets.push(target);
  }
  return targets.length === nested ? targets : undefined;
}

/** Every directory-change argument in a segment, in command position (quotes kept). */
const CD_ARGUMENT = /(?:^|[(|{!&`]|\$\(|\b(?:then|do|else|if|elif|while|until|time|exec|nohup)\s)\s*(?:builtin\s+|command\s+)?(?:cd|chdir|pushd)\s+('[^']*'|"[^"`\\]*"|[^\s;&|<>()`'"\\]+)/g;

/** Where an unfollowable `cd` argument points, when that is still knowable: a literal path, or an exported `$VAR` / `${VAR}`. */
function reachedDirectory(argument: string, current: string | undefined, home: string, env: NodeJS.ProcessEnv): string | undefined {
  const variable = /^"?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"?$/.exec(argument);
  if (variable) {
    const value = env[variable[1]!];
    return value && isAbsolute(value) ? resolve(value) : undefined;
  }
  return literalCdTarget(argument, current, home, env);
}

export function dcCommandTargets(script: string, cwd: string, home = homedir(), env: NodeJS.ProcessEnv = {}): DcCommandTargets {
  const directories: string[] = [];
  const reached: string[] = [];
  let current: string | undefined = cwd;
  let dynamic: string | undefined;
  const note = (list: string[], directory: string | undefined) => {
    if (directory !== undefined && !list.includes(directory)) list.push(directory);
  };
  for (const segment of topLevelSegments(script)) {
    const cd = LEADING_CD.exec(segment);
    if (cd) {
      const next = literalCdTarget(cd[1] ?? "", current, home, env);
      if (next === undefined) {
        dynamic ??= segment;
        note(reached, reachedDirectory((cd[1] ?? "").trim(), current, home, env));
      }
      current = next;
      continue;
    }
    // `(cd /x && …)` / `$(cd /x && …)`: a literal `cd` scoped to a subshell runs
    // those commands in /x and leaves the shell where it was.
    const scoped = scopedCdTargets(segment, current, home, env);
    if (scoped) {
      if (!/^\([\s\S]*\)$/.test(segment.trim())) note(directories, current);
      for (const directory of scoped) note(directories, directory);
      continue;
    }
    // The segment starts where the shell is; a nested `cd` moves it somewhere DevGuard cannot follow.
    note(directories, current);
    if (NESTED_CD.test(unquotedText(segment))) {
      dynamic ??= segment;
      for (const match of segment.matchAll(CD_ARGUMENT)) note(reached, reachedDirectory(match[1]!, current, home, env));
      current = undefined;
    }
  }
  return { directories, ...(dynamic ? { dynamic } : {}), ...(reached.length ? { reached } : {}) };
}

/** The shell's start directory: $PWD (logical, for `cd ..`) only when it really is the process's directory. */
async function shellDirectory(env: NodeJS.ProcessEnv, cwdInput: string): Promise<string> {
  const actual = await realpath(cwdInput).catch(() => cwdInput);
  if (env.PWD && isAbsolute(env.PWD) && (await realpath(env.PWD).catch(() => undefined)) === actual) return env.PWD;
  return actual;
}

/** Split a script into its top-level command segments (newline, `;`, `&&`, `||`), quotes respected. */
export function topLevelSegments(script: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  /** Open `(` / `$(`: a subshell or substitution stays one segment. */
  let depth = 0;
  /** Here-documents whose bodies start after the current line: data, not commands. */
  const pending: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') {
        current += char + (script[index + 1] ?? "");
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\\") {
      current += char + (script[index + 1] ?? "");
      index += 1;
      continue;
    }
    const two = script.slice(index, index + 2);
    if (two === "<<" && script[index + 2] !== "<") {
      const head = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/.exec(script.slice(index, index + 200));
      if (head) {
        pending.push({ delimiter: head[2] ?? head[3] ?? head[4]!, stripTabs: head[1] === "-" });
        current += head[0];
        index += head[0].length - 1;
        continue;
      }
    }
    if (char === "(") depth += 1;
    if (char === ")" && depth > 0) depth -= 1;
    if (char === "\n" && pending.length) {
      // Skip each here-document body through its delimiter line.
      let cursor = index + 1;
      for (const doc of pending.splice(0)) {
        while (cursor < script.length) {
          const end = script.indexOf("\n", cursor);
          const line = script.slice(cursor, end === -1 ? script.length : end);
          cursor = end === -1 ? script.length : end + 1;
          if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
        }
      }
      if (current.trim()) segments.push(current.trim());
      current = "";
      depth = 0;
      index = cursor - 1;
      continue;
    }
    if (depth === 0 && (char === "\n" || char === ";" || two === "&&" || two === "||")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      if (two === "&&" || two === "||") index += 1;
      continue;
    }
    current += char;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/** True when every command of the script is a `cd` or DevGuard itself: the managed path already applies. */
export function isDevGuardOnly(script: string): boolean {
  const segments = topLevelSegments(script).filter((segment) => !/^cd(\s|$)/.test(segment));
  return segments.length > 0 && segments.every((segment) => /^(?:\S*\/)?dev-guard(?:\s|$)/.test(segment) || /^(?:pnpm|npx)\s+(?:--silent\s+)?dev-guard(?:\s|$)/.test(segment));
}

/**
 * The check a script is, when its exit status is the check's: the LAST top-level
 * command must be the check and not piped into another program (then the
 * status would be the pipe's last program's).
 */
export function dcCheckKind(script: string): ValidationEvidenceKind | undefined {
  const last = topLevelSegments(script).at(-1);
  if (!last || /(^|[^|])\|([^|]|$)/.test(last) || /&\s*$/.test(last)) return undefined;
  if (!CHECK_PATTERN.test(` ${last}`)) return undefined;
  if (/\b(typecheck|type-check|tsc)\b/.test(last)) return "TYPECHECK";
  if (/\b(lint|eslint|biome|ruff)\b/.test(last)) return "LINT";
  if (/\bbuild\b/.test(last) && !/\btest\b/.test(last)) return "BUILD";
  return "TEST";
}

interface StartResult {
  exitCode: number;
  /** What the zsh block reads from stdout: refusal JSON (exit 3) or `track:<token>`. */
  stdout?: string;
}

/**
 * `dev-guard hook dc-shell start` — before Desktop Commander's command runs.
 * Never throws: an internal error lets the command run (fail-open) and says so
 * on stderr, because a broken guard must not lock the user out of their machine.
 */
export async function dcShellStart(env: NodeJS.ProcessEnv = process.env, cwdInput = process.cwd()): Promise<StartResult> {
  if (env.DC_REMOTE_DEVICE?.trim() !== "true") return { exitCode: 0 };
  const script = env.DEV_GUARD_DC_COMMAND ?? "";
  if (!script.trim() || isDevGuardOnly(script)) return { exitCode: 0 };
  const start = await shellDirectory(env, cwdInput);
  const targets = dcCommandTargets(script, start, env.HOME || homedir(), env);
  // Every project a command of this script runs in, by real path (/tmp = /private/tmp, symlinks).
  const byProject = new Map<string, { context: ExecutionContext; directory: string }>();
  let unresolved = false;
  for (const written of targets.directories) {
    const directory = await realpath(written).catch(() => undefined);
    if (!directory) {
      unresolved = true; // a `cd` into a directory that does not exist: where the rest runs is unknown
      continue;
    }
    const found = await resolveExecutionContext(directory).catch(() => undefined);
    if (found && !byProject.has(found.projectRoot)) byProject.set(found.projectRoot, { context: found, directory });
  }
  if (targets.dynamic || unresolved || byProject.size > 1) {
    const reachedProjects = new Set<string>();
    for (const written of targets.reached ?? []) {
      const directory = await realpath(written).catch(() => undefined);
      const found = directory ? await resolveExecutionContext(directory).catch(() => undefined) : undefined;
      if (found) reachedProjects.add(found.projectRoot);
    }
    return ambiguousTarget(start, byProject, reachedProjects, targets.dynamic);
  }
  const only = [...byProject.values()][0];
  if (!only) return { exitCode: 0 }; // not a DevGuard project: unmanaged, not ours to judge
  const { context, directory } = only;
  const cwd = directory;
  const project = context.projectRoot;
  const execution = context.execution;
  const tree = execution?.absPath ?? project;
  const shell = basename(env.DEV_GUARD_DC_SHELL?.replace(/^-/, "") || "zsh");
  const argv = [shell, "-l", "-c", script];

  const remote = await remoteTaskOf(project);
  const taskId = remote?.taskId;
  // gateCommand writes the refusal JSON to stdout and sets process.exitCode;
  // capture it so the zsh block decides what the agent sees.
  const capture = captureStdout();
  let gate: Awaited<ReturnType<typeof gateCommand>>;
  const previousExit = process.exitCode;
  try {
    // The guarded zsh runs the command: its end settles the leases (EXIT trap → `hook dc-shell end`).
    gate = await gateCommand({ project, ...(execution ? { execution } : {}), cwd, tree, argv, display: redactText(script), ...(taskId ? { taskId } : {}), path: "dc-shell", taskResolved: true, holderPid: process.ppid });
  } finally {
    capture.restore();
  }
  process.exitCode = previousExit;
  if (!gate.proceed) {
    return { exitCode: DC_GUARD_STOP, stdout: capture.text().trim() };
  }
  const lease: LeasedRun | undefined = gate.leaseRunId && gate.leases?.length ? { runId: gate.leaseRunId, resources: gate.leases, services: serviceActionsOf(gate.evaluation), command: gate.command } : undefined;
  const leaseToken = () => ({ exitCode: 0, stdout: `track:${Buffer.from(JSON.stringify({ project, ...(taskId ? { taskId } : {}), lease, startedAt: Date.now() })).toString("base64url")}` });
  if (!taskId) return lease ? leaseToken() : { exitCode: 0 };
  const transport = shellAttribution(env).transport;
  // Rate-limited like `agent heartbeat`, from the ledger tail already read (no full fold).
  if (!remote?.lastActivityAt || Date.now() - Date.parse(remote.lastActivityAt) >= HEARTBEAT_MIN_INTERVAL_MS) {
    // The interval was checked above, so recordActivity gets an empty projection instead of folding again.
    await recordActivity(project, taskId, { kind: "heartbeat", transport }, { folded: emptyFolded() }).catch(() => undefined);
  }
  const kind = dcCheckKind(script);
  if (!kind) return lease ? leaseToken() : { exitCode: 0 };
  const runId = await recordManagedRunStart(project, taskId, "check", gate.command);
  if (!runId) return lease ? leaseToken() : { exitCode: 0 };
  const requestOnly = requestOnlyOf(gate.evaluation);
  const token = Buffer.from(JSON.stringify({ project, taskId, runId, kind, ...(requestOnly ? { requestOnly } : {}), startedAt: Date.now(), ...(execution ? { worktree: execution.absPath } : {}), ...(lease ? { lease } : {}) })).toString("base64url");
  return { exitCode: 0, stdout: `track:${token}` };
}

/**
 * A script whose commands run in more than one project, or somewhere DevGuard
 * cannot work out without running it. Any involved project — those its
 * commands run in, those an unfollowable `cd` names, plus the shell's start
 * directory's (where they run if a `cd` fails) — under guard/strict: stopped before anything runs, because
 * applying one project's policy (or none) to another project's command is
 * exactly the mix-up this prevents. All observe (or unmanaged): it runs, and
 * it is recorded in no project's ledger, for the same reason.
 */
async function ambiguousTarget(start: string, byProject: Map<string, { context: ExecutionContext; directory: string }>, reachedProjects: Set<string>, dynamic: string | undefined): Promise<StartResult> {
  const involved = new Set([...byProject.keys(), ...reachedProjects]);
  const startContext = await resolveExecutionContext(start).catch(() => undefined);
  if (startContext) involved.add(startContext.projectRoot);
  const projects = await Promise.all([...involved].map(async (project) => ({ project, mode: (await loadPolicy(project).catch(() => undefined))?.mode ?? "unknown" })));
  const reason = dynamic
    ? `it changes directory in a way DevGuard cannot follow without running it (${redactText(dynamic.length > 80 ? `${dynamic.slice(0, 79)}…` : dynamic)})`
    : byProject.size > 1
      ? "its commands run in more than one DevGuard project"
      : "it changes into a directory that does not exist, so where the rest runs is unknown";
  if (projects.some((entry) => entry.mode !== "observe")) {
    const refusal = {
      ok: false,
      refused: "ambiguous_project",
      projects,
      error: `DevGuard could not tell which project's policy applies to this command: ${reason}. It was not run.`,
      next: "Run one command per project, starting with a literal `cd /absolute/path/of/that/project && …` (no variables, no `cd -`, no subshell `cd`)."
    };
    return { exitCode: DC_GUARD_STOP, stdout: JSON.stringify(refusal) };
  }
  if (projects.length) process.stderr.write(`dev-guard dc-shell: not recorded in any project — ${reason}.\n`);
  return { exitCode: 0 };
}

/** What the end of a guarded shell needs to settle the leases its start took. */
interface LeasedRun {
  runId: string;
  resources: string[];
  services: ServiceAction[];
  command: string;
}

/** `dev-guard hook dc-shell end` — from the zsh EXIT trap of a tracked check. */
export async function dcShellEnd(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const token = env.DEV_GUARD_DC_RUN;
  const exitText = env.DEV_GUARD_DC_EXIT;
  const script = env.DEV_GUARD_DC_COMMAND ?? "";
  if (!token) return;
  let run: { project: string; taskId?: string; runId?: string; kind?: ValidationEvidenceKind; startedAt: number; worktree?: string; lease?: LeasedRun; requestOnly?: string };
  try {
    run = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return;
  }
  const exitCode = exitText !== undefined && /^\d+$/.test(exitText) ? Number(exitText) : undefined;
  if (run.lease) {
    const services = await recordManagedRunEnd(run.project, run.taskId, undefined, exitCode, run.lease.services, run.lease.command, { onlyOpen: true });
    const kept = await finishLeasedRun(run.project, run.lease.runId, run.lease.resources, services, exitCode);
    if (kept.length) process.stderr.write(`dev-guard dc-shell: ${kept.join(", ")} stays protected until it is known how this change ended (dev-guard lease list).\n`);
  }
  if (!run.taskId || !run.runId || !run.kind) return;
  await recordManagedRunEnd(run.project, run.taskId, run.runId, exitCode);
  const completedAt = new Date();
  const command = redactText(script || "(desktop commander command)");
  const execution = run.worktree ? (await resolveExecutionContext(run.worktree).catch(() => undefined))?.execution : undefined;
  await recordQAExecutionResult(
    run.project,
    {
      name: command.length > 80 ? `${command.slice(0, 79)}…` : command,
      kind: run.kind,
      status: exitCode === 0 ? (run.requestOnly ? "UNKNOWN" : "PASS") : exitCode !== undefined ? "FAIL" : "UNKNOWN",
      command,
      startedAt: new Date(run.startedAt).toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: completedAt.getTime() - run.startedAt,
      source: "devguard-run",
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(exitCode === 0 && run.requestOnly ? { reason: `request accepted, result not observed (${run.requestOnly})` } : {}),
      summary: exitCode !== undefined ? `exit ${exitCode} observed by the Desktop Commander shell guard` : "exit status not seen"
    },
    undefined,
    { taskId: run.taskId, ...(execution ? { execution } : {}) }
  ).catch(() => undefined);
}

const TAIL_BYTES = 512 * 1024;

/**
 * The open task a Desktop Commander remote agent started, if any. Another
 * agent's open task is not borrowed. Fast path: the runtime's current task
 * looked up in the ledger's last 512 KB (a task's start is almost always
 * there); only when it is not, the full projection is read.
 */
export async function remoteTaskOf(project: string): Promise<{ taskId: string; lastActivityAt?: string } | undefined> {
  const runtime = await readRuntimeState(project);
  const sessionId = runtime.sessionId;
  if (!sessionId) return undefined;
  const tail = await ledgerTail(project, sessionId);
  if (tail.found) {
    if (tail.closed || tail.transport !== "cli-desktop-commander-remote") return undefined;
    return { taskId: sessionId, ...(tail.lastActivityAt ? { lastActivityAt: tail.lastActivityAt } : {}) };
  }
  const state = await resolveCurrentTaskState(project, runtime);
  if (!state.open) return undefined;
  const folded = await readFolded(project);
  const task = folded.tasks.find((entry) => entry.taskId === sessionId);
  if (!task || task.closedAt || task.agent?.transport !== "cli-desktop-commander-remote") return undefined;
  const last = folded.agents?.activity.find((entry) => entry.taskId === sessionId)?.lastAt;
  return { taskId: sessionId, ...(last ? { lastActivityAt: last } : {}) };
}

async function ledgerTail(project: string, taskId: string): Promise<{ found: boolean; closed?: boolean; transport?: string; lastActivityAt?: string }> {
  const path = fromRoot(project, devguardPaths.projectEvents);
  const info = await stat(path).catch(() => undefined);
  if (!info) return { found: false };
  const length = Math.min(info.size, TAIL_BYTES);
  const handle = await openFile(path, "r");
  let text: string;
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, info.size - length);
    text = buffer.toString("utf8");
  } finally {
    await handle.close();
  }
  let found = false;
  let closed = false;
  let transport: string | undefined;
  let lastActivityAt: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes(taskId)) continue;
    let event: { type?: string; taskId?: string; timestamp?: string; payload?: { agent?: { transport?: string }; status?: string } };
    try {
      event = JSON.parse(line);
    } catch {
      continue; // the first, cut line
    }
    if (event.taskId !== taskId) continue;
    if (event.type === "TASK_STARTED") {
      found = true;
      transport = event.payload?.agent?.transport;
    } else if (event.type === "TASK_CLOSED") {
      closed = true;
    } else if (event.type === "AGENT_ACTIVITY" && event.timestamp) {
      lastActivityAt = event.timestamp;
    }
  }
  return { found, ...(found ? { closed, ...(transport ? { transport } : {}), ...(lastActivityAt ? { lastActivityAt } : {}) } : {}) };
}


function captureStdout(): { restore: () => void; text: () => string } {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const callback = rest.find((value) => typeof value === "function") as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write;
  return { restore: () => { process.stdout.write = original; }, text: () => chunks.join("") };
}

export async function runDcShellHook(args: string[]): Promise<void> {
  const phase = args[0];
  if (phase === "end") {
    await dcShellEnd().catch(() => undefined);
    return;
  }
  if (phase !== "start") {
    process.stderr.write("Usage: dev-guard hook dc-shell start|end   (called by the Desktop Commander shell guard in ~/.zshenv)\n");
    process.exitCode = 2;
    return;
  }
  try {
    const result = await dcShellStart();
    if (result.stdout) process.stdout.write(`${result.stdout}\n`);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`dev-guard: the Desktop Commander shell guard could not evaluate this command (${error instanceof Error ? error.message : String(error)}); it runs unguarded.\n`);
    process.exitCode = 0;
  }
}

// --- install ----------------------------------------------------------------------

export interface DcGuardInstallResult {
  file: string;
  action: "installed" | "updated" | "unchanged" | "removed" | "absent";
  backup?: string;
  node: string;
  cli: string;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function dcGuardBlock(node: string, cli: string): string {
  const n = shellSingleQuote(node);
  const c = shellSingleQuote(cli);
  return [
    DC_GUARD_BEGIN,
    "# Installed by `dev-guard install-hooks --agent desktop-commander`; remove with",
    "# `dev-guard install-hooks --agent desktop-commander --uninstall`.",
    "# Runs only in `zsh -c` shells that Desktop Commander's remote device starts",
    "# (DC_REMOTE_DEVICE=true). Outside a DevGuard project it does nothing.",
    `if [[ "$DC_REMOTE_DEVICE" == "true" && -n "$ZSH_EXECUTION_STRING" && -z "$DEV_GUARD_DC_GUARD" && -x ${n} && -f ${c} ]]; then`,
    "  export DEV_GUARD_DC_GUARD=1",
    `  __dg_out="$(DEV_GUARD_DC_COMMAND="$ZSH_EXECUTION_STRING" DEV_GUARD_DC_SHELL="$0" ${n} ${c} start)"`,
    "  __dg_rc=$?",
    `  if (( __dg_rc == ${DC_GUARD_STOP} )); then print -r -- "$__dg_out"; exit ${DC_GUARD_STOP}; fi`,
    '  if [[ "$__dg_out" == track:* ]]; then',
    '    __dg_run="${__dg_out#track:}"',
    `    __dg_end() { DEV_GUARD_DC_RUN="$__dg_run" DEV_GUARD_DC_EXIT="$1" DEV_GUARD_DC_COMMAND="$ZSH_EXECUTION_STRING" ${n} ${c} end >/dev/null 2>&1; }`,
    "    trap '__dg_status=$?; __dg_end $__dg_status; exit $__dg_status' EXIT",
    "  fi",
    "  unset __dg_out __dg_rc",
    "fi",
    DC_GUARD_END
  ].join("\n");
}

export function zshenvPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.ZDOTDIR?.trim() || env.HOME?.trim() || homedir();
  return join(base, ".zshenv");
}

/** The slim hook entry this module ships with (dist/dc-shell-hook.js): no full CLI import graph. */
export function bundledCliPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "dc-shell-hook.js");
}

export async function installDcShellGuard(options: { env?: NodeJS.ProcessEnv; uninstall?: boolean; node?: string; cli?: string; now?: Date } = {}): Promise<DcGuardInstallResult> {
  const env = options.env ?? process.env;
  const file = zshenvPath(env);
  const node = options.node ?? process.execPath;
  const cli = options.cli ?? (await realpath(bundledCliPath()).catch(() => bundledCliPath()));
  const current = existsSync(file) ? await readFile(file, "utf8") : undefined;
  const begin = current?.indexOf(DC_GUARD_BEGIN) ?? -1;
  const end = current?.indexOf(DC_GUARD_END) ?? -1;
  const hasBlock = current !== undefined && begin !== -1 && end > begin;
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const backup = async (): Promise<string | undefined> => {
    if (current === undefined) return undefined;
    const target = `${file}.devguard-backup-${stamp}`;
    await copyFile(file, target);
    return target;
  };
  if (options.uninstall) {
    if (!hasBlock) return { file, action: "absent", node, cli };
    const saved = await backup();
    const before = current!.slice(0, begin).replace(/\n+$/, "");
    const after = current!.slice(end + DC_GUARD_END.length).replace(/^\n+/, "");
    const next = [before, after].filter(Boolean).join("\n");
    await writeFile(file, next ? `${next}\n` : "");
    return { file, action: "removed", ...(saved ? { backup: saved } : {}), node, cli };
  }
  const block = dcGuardBlock(node, cli);
  if (hasBlock && current!.slice(begin, end + DC_GUARD_END.length) === block) return { file, action: "unchanged", node, cli };
  const saved = await backup();
  let next: string;
  if (hasBlock) {
    next = `${current!.slice(0, begin)}${block}${current!.slice(end + DC_GUARD_END.length)}`;
  } else {
    next = current ? `${current.replace(/\n*$/, "\n")}\n${block}\n` : `${block}\n`;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, next);
  return { file, action: hasBlock ? "updated" : "installed", ...(saved ? { backup: saved } : {}), node, cli };
}

/**
 * Installed state for doctor/status: the block present, and pointing at a node
 * and a CLI that exist. The block's own `-x node && -f cli` test skips the guard
 * (commands run unguarded) when either is gone, e.g. after a node upgrade
 * removed a versioned Homebrew path: `cliExists` is false then too.
 */
export async function dcShellGuardState(env: NodeJS.ProcessEnv = process.env): Promise<{ installed: boolean; file: string; cli?: string; node?: string; cliExists?: boolean }> {
  const file = zshenvPath(env);
  const text = await readFile(file, "utf8").catch(() => "");
  if (!text.includes(DC_GUARD_BEGIN)) return { installed: false, file };
  const cli = /'([^']+)'(?: hook dc-shell)? start\)/.exec(text)?.[1];
  const node = /-x '([^']+)'/.exec(text)?.[1];
  const runnable = (cli ? existsSync(cli) : true) && (node ? existsSync(node) : true);
  return { installed: true, file, ...(cli ? { cli } : {}), ...(node ? { node } : {}), ...(cli || node ? { cliExists: runnable } : {}) };
}
