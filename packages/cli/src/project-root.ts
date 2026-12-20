import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * Which directory the CLI acts on.
 *
 * The working directory decides. `INIT_CWD` (set by npm/pnpm for scripts and
 * `npm exec`) only re-roots the CLI from a package directory up to the
 * directory the script was started from — `pnpm --filter <pkg> …` runs in
 * `packages/<pkg>` with INIT_CWD at the workspace root — and only when both are
 * the same working tree.
 *
 * Why: INIT_CWD is inherited by every process below the npm/pnpm command. A
 * long-lived program started with `npm exec` (Desktop Commander's remote is
 * `npx @wonderwhy-er/desktop-commander remote`) hands the directory it was
 * started from to every shell it spawns, for weeks. `cd B && dev-guard policy
 * show` in such a shell used to read project A's policy, sessions and ledger.
 *
 * INIT_CWD is ignored (and reported by `dev-guard doctor`) when:
 * - it is not an absolute existing directory;
 * - the working directory is not INIT_CWD or below it (another project);
 * - INIT_CWD is not a project itself (no `.git` / `.devguard`), e.g. a home
 *   directory an agent server was started from;
 * - a separate tree lies in between: a directory below INIT_CWD, at or above
 *   the working directory, with its own `.git` (a nested repository or linked
 *   worktree) or `.devguard/config.json` (a nested DevGuard project).
 * Paths are compared by their real path, so /tmp vs /private/tmp and
 * symlinked spellings of one directory agree.
 */

export type CliRootSource = "cwd" | "INIT_CWD";
export type IgnoredInitCwdReason = "not-absolute" | "missing" | "outside-cwd" | "not-a-project" | "separate-tree";

export interface CliRootResolution {
  /** The directory every command receives as its root. */
  root: string;
  source: CliRootSource;
  /** The process working directory as given. */
  cwd: string;
  /** INIT_CWD as inherited, when set. */
  initCwd?: string;
  /** Present when INIT_CWD was set but not used, with why. */
  ignored?: { reason: IgnoredInitCwdReason; boundary?: string };
}

function real(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function isInsideStrict(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function resolveCliRoot(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): CliRootResolution {
  const initCwd = env.INIT_CWD?.trim();
  if (!initCwd) return { root: cwd, source: "cwd", cwd };
  const ignore = (reason: IgnoredInitCwdReason, boundary?: string): CliRootResolution => ({ root: cwd, source: "cwd", cwd, initCwd, ignored: { reason, ...(boundary ? { boundary } : {}) } });
  if (!isAbsolute(initCwd)) return ignore("not-absolute");
  const initReal = real(initCwd);
  if (!initReal) return ignore("missing");
  const cwdReal = real(cwd) ?? cwd;
  // The same directory, however spelled: the working directory is the root.
  if (cwdReal === initReal) return { root: cwd, source: "cwd", cwd, initCwd };
  if (!isInsideStrict(initReal, cwdReal)) return ignore("outside-cwd");
  if (!existsSync(join(initReal, ".git")) && !existsSync(join(initReal, ".devguard"))) return ignore("not-a-project");
  for (let dir = cwdReal; dir !== initReal && isInsideStrict(initReal, dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".devguard", "config.json"))) return ignore("separate-tree", dir);
  }
  return { root: initCwd, source: "INIT_CWD", cwd, initCwd };
}

/** One line for doctor / diagnostics. */
export function describeCliRoot(resolution: CliRootResolution): string {
  if (resolution.source === "INIT_CWD") return `${resolution.root} (from INIT_CWD; working directory ${resolution.cwd} is inside it, same tree)`;
  if (!resolution.ignored) return `${resolution.root} (working directory)`;
  const why: Record<IgnoredInitCwdReason, string> = {
    "not-absolute": "it is not an absolute path",
    missing: "it does not exist",
    "outside-cwd": "the working directory is not inside it (inherited from the program that started this shell)",
    "not-a-project": "it is not a project (no .git or .devguard)",
    "separate-tree": `a separate tree lies in between (${resolution.ignored.boundary})`
  };
  return `${resolution.root} (working directory; inherited INIT_CWD=${resolution.initCwd} ignored: ${why[resolution.ignored.reason]})`;
}
