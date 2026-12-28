import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { describeTree, type ExecutionWorktree, type TreePlace } from "./execution-worktree.js";
import { observedRunsOf, stepDirectories, type ObservedCommand } from "./observed-commands.js";

/**
 * Whose code a reported check ran on. An MCP server never sees where the
 * agent's commands run, and a check of an independent clone recorded without
 * asking looks like a check of the project's main tree. In order:
 *
 * 1. the directory the matching command ran in, from the agent's own
 *    transcript (`cd`, `-C`, `--dir`, `--prefix` followed);
 * 2. the tree the caller names;
 * 3. a literal `cd /dir && …` in the reported command itself.
 *
 * Git decides which tree that directory is. Runs in several trees, a path of
 * another tree in the command, a directory no longer there, or a thread that
 * worked in a clone and reports a check whose place was not seen: UNKNOWN —
 * recorded, never counted for any tree. With no sign of another tree the
 * task's own tree is used, and the record says it was assumed.
 */
export type AttributionBasis = "OBSERVED" | "DECLARED" | "REPORTED_COMMAND" | "ASSUMED";

export interface ValidationAttribution {
  tree: "MAIN" | "LINKED" | "INDEPENDENT" | "UNKNOWN";
  basis: AttributionBasis;
  /** Project-relative, or `<outside>/<name>`. */
  path?: string;
  /** Why the place is not known, or what it is when that is another repository. */
  note?: string;
}

export interface RunPlace {
  attribution: ValidationAttribution;
  /** The linked worktree it ran in (LINKED). */
  execution?: ExecutionWorktree;
  /** The clone it ran in (INDEPENDENT): its tree, never a tree of this project. */
  independent?: { key: string; path: string; absPath: string; head?: string; branch?: string; detached: boolean };
}

export interface RunPlaceInput {
  root: string;
  command: string | undefined;
  observed: ObservedCommand[] | undefined;
  /** The tree the call resolved to (named, or inherited from the task); undefined = the main tree. */
  execution?: ExecutionWorktree;
  /** The caller named the directory the check ran in (`workingDirectory`). */
  declaredDir?: string;
  /** The caller named the tree some way (projectRoot of a worktree, `workingDirectory`). */
  declared: boolean;
  /** Runs up to here already have their own record (same command, same task). */
  recordedUntil?: string;
}

const MAX_PLACES = 12;

export async function resolveRunPlace(input: RunPlaceInput): Promise<RunPlace> {
  const known = new Map<string, Promise<TreePlace>>();
  const treeOf = (dir: string) => {
    const key = resolve(dir);
    const found = known.get(key) ?? describeTree(input.root, key);
    known.set(key, found);
    return found;
  };
  const home = input.execution ? input.execution.absPath : input.root;
  const unknown = (note: string, basis: AttributionBasis = "OBSERVED"): RunPlace => ({ attribution: { tree: "UNKNOWN", basis, note } });
  const placed = (place: TreePlace, basis: AttributionBasis): RunPlace => {
    if (place.kind === "NONE") return unknown(`${place.path} is ${place.reason}`, basis);
    if (place.kind === "INDEPENDENT") return { attribution: { tree: "INDEPENDENT", basis, path: place.path, note: "an independent Git repository, not a working tree of this project" }, independent: place };
    return place.execution
      ? { attribution: { tree: "LINKED", basis, path: place.execution.path }, execution: place.execution }
      : { attribution: { tree: "MAIN", basis } };
  };
  /** `place`, unless it is this project and the command's own path arguments lie in a clone, or in a worktree when it ran in the main tree. */
  const withArguments = async (place: TreePlace, dir: string, basis: AttributionBasis): Promise<RunPlace> => {
    for (const path of namedPaths(input.command, dir)) {
      const other = await treeOf(path);
      const elsewhere = other.kind === "INDEPENDENT" ? place.kind === "PROJECT" : other.kind === "PROJECT" && other.execution && place.kind === "PROJECT" && !place.execution;
      if (elsewhere) return unknown(`it ran in ${labelOf(place)} on files of ${labelOf(other)}: which code it checked is not known`, basis);
    }
    return placed(place, basis);
  };

  const declaredDir = input.declaredDir ? resolve(input.root, input.declaredDir) : undefined;
  const runs = input.command ? observedRunsOf(input.command, input.observed ?? []) : [];
  const fresh = input.recordedUntil ? runs.filter((run) => run.at > input.recordedUntil!) : runs;
  const candidates = (fresh.length ? fresh : runs.slice(0, 1)).slice(0, MAX_PLACES);
  if (candidates.some((run) => run.dir !== undefined)) {
    const seen = new Map<string, { place: TreePlace; dir: string }>();
    for (const run of candidates) {
      if (run.dir === undefined) continue;
      const place = await treeOf(run.dir);
      if (!seen.has(place.id)) seen.set(place.id, { place, dir: run.dir });
    }
    if (declaredDir) {
      const declared = await treeOf(declaredDir);
      const match = seen.get(declared.id);
      if (match) return withArguments(match.place, match.dir, "OBSERVED");
      return unknown(`said to have run in ${labelOf(declared)}, but it was seen running in ${[...seen.values()].map((entry) => labelOf(entry.place)).join(" and ")}`);
    }
    if (seen.size > 1) return unknown(`it ran in ${[...seen.values()].map((entry) => labelOf(entry.place)).join(" and ")} and the report does not say which run it is: pass workingDirectory`);
    const [only] = seen.values();
    return withArguments(only.place, only.dir, "OBSERVED");
  }
  if (candidates.some((run) => run.unresolved)) return unknown("the directory it ran in is only known at run time: pass workingDirectory");

  if (declaredDir) return withArguments(await treeOf(declaredDir), declaredDir, "DECLARED");
  const named = input.command ? stepDirectories(input.command, home) : undefined;
  if (named?.changes) {
    if (named.last === undefined) return unknown("the reported command changes directory in a way that cannot be followed: pass workingDirectory", "REPORTED_COMMAND");
    return withArguments(await treeOf(named.last), named.last, "REPORTED_COMMAND");
  }
  const own = await treeOf(home);
  if (input.declared) return withArguments(own, home, "DECLARED");
  // Not seen running. A thread that worked in a clone may well mean the clone.
  const dirs = new Set<string>();
  for (const command of input.observed ?? []) for (const dir of [command.cwd, ...(command.dirs ?? [])]) if (dir) dirs.add(dir);
  for (const dir of [...dirs].slice(-40)) {
    const place = await treeOf(dir);
    if (place.kind === "INDEPENDENT") return unknown(`this thread also worked in ${labelOf(place)}, and this check was not seen running: pass workingDirectory`, "ASSUMED");
  }
  const assumed = await withArguments(own, home, "ASSUMED");
  // A project without Git has one tree.
  return own.kind === "NONE" && assumed.attribution.tree === "UNKNOWN" && own.reason === "not in a Git repository" ? { attribution: { tree: "MAIN", basis: "ASSUMED" } } : assumed;
}

function labelOf(place: TreePlace): string {
  if (place.kind === "NONE") return place.path;
  if (place.kind === "INDEPENDENT") return `the independent clone ${place.path}`;
  return place.execution ? `linked worktree ${place.execution.path}` : "the project's main working tree";
}

/** Existing-looking path arguments of a command that point somewhere else than `dir` (bounded). Option values are left alone. */
function namedPaths(command: string | undefined, dir: string): string[] {
  const out = new Set<string>();
  for (const raw of command?.split(/\s+/) ?? []) {
    const token = raw.replace(/^["'(]+|["');,]+$/g, "");
    if (out.size >= 6) break;
    if (!token.includes("/") || token.startsWith("-") || token.includes("://") || /[$`*<>{}|=]/.test(token)) continue;
    const path = token.startsWith("~/") ? join(homedir(), token.slice(2)) : isAbsolute(token) ? token : resolve(dir, token);
    // Programs and system paths say nothing about the code under test.
    if (/^\/(?:usr|bin|sbin|opt|System|Library|dev|etc)\//.test(path) || /\/(?:node_modules|\.bin|_npx)\//.test(path)) continue;
    out.add(path);
  }
  return [...out];
}

