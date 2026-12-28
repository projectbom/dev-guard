import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PolicyMode, PolicyVerdict } from "./agent-governance.js";
import { listLinkedWorktrees } from "./execution-worktree.js";
import { returnsBeforeDone, type RunFacts } from "./external-state.js";

/**
 * Execution policy for DevGuard's managed execution path (`dev-guard agent
 * exec|run`, the Claude Code PreToolUse hook). Deterministic: the same
 * command, tree and configuration always give the same decision, and no
 * model is asked.
 *
 * What it is NOT: a sandbox. It decides about commands that go THROUGH a
 * managed path. An agent's own shell, its editor writes, Desktop Commander's
 * file tools, a service console or another credential never pass here and
 * are not controlled (see `uncontrolledPaths`). Pattern-based classification
 * cannot see inside code a command runs; whatever it cannot see is
 * classified UNVERIFIABLE instead of being assumed safe.
 */

const execFileAsync = promisify(execFile);

export type RiskAction =
  | "GIT_FORCE_PUSH"
  | "PROTECTED_BRANCH_PUSH"
  | "PROTECTED_BRANCH_COMMIT"
  | "MASS_DELETE"
  | "OUTSIDE_PROJECT_WRITE"
  | "DB_MIGRATION"
  | "PRODUCTION_DB"
  | "PRODUCTION_DEPLOY"
  | "PACKAGE_PUBLISH"
  | "IAM_CHANGE"
  | "SECRET_CHANGE"
  | "INFRA_CHANGE"
  | "SERVICE_SHUTDOWN"
  | "TRAFFIC_CHANGE"
  /** The command runs code or shell text whose effect cannot be read from the command line. */
  | "UNVERIFIABLE"
  /** Strict mode: the entry command is not on the allow list. */
  | "NOT_ALLOWLISTED";

export const RISK_ACTIONS: readonly RiskAction[] = [
  "GIT_FORCE_PUSH",
  "PROTECTED_BRANCH_PUSH",
  "PROTECTED_BRANCH_COMMIT",
  "MASS_DELETE",
  "OUTSIDE_PROJECT_WRITE",
  "DB_MIGRATION",
  "PRODUCTION_DB",
  "PRODUCTION_DEPLOY",
  "PACKAGE_PUBLISH",
  "IAM_CHANGE",
  "SECRET_CHANGE",
  "INFRA_CHANGE",
  "SERVICE_SHUTDOWN",
  "TRAFFIC_CHANGE",
  "UNVERIFIABLE",
  "NOT_ALLOWLISTED"
];

/** `.devguard/config.json` → `policy` (all optional). */
export interface PolicyConfig {
  mode?: PolicyMode;
  protectedBranches?: string[];
  /** Actions that need a user approval in guard/strict mode. */
  requireApproval?: RiskAction[];
  /** Actions that are refused outright in guard/strict mode (no approval can allow them). */
  block?: RiskAction[];
  /** A recursive delete touching at least this many files is a mass delete. */
  massDeleteThreshold?: number;
  /** Strict mode: entry executables that may run (basename). */
  allow?: string[];
  /** Absolute directories outside the project that writes may target (temp dirs are always allowed). */
  writableOutside?: string[];
  approvalTtlMinutes?: number;
  approvalMaxUses?: number;
}

export const DEFAULT_REQUIRE_APPROVAL: readonly RiskAction[] = [
  "GIT_FORCE_PUSH",
  "PROTECTED_BRANCH_PUSH",
  "MASS_DELETE",
  "OUTSIDE_PROJECT_WRITE",
  "DB_MIGRATION",
  "PRODUCTION_DB",
  "PRODUCTION_DEPLOY",
  "PACKAGE_PUBLISH",
  "IAM_CHANGE",
  "SECRET_CHANGE",
  "INFRA_CHANGE",
  "SERVICE_SHUTDOWN",
  "TRAFFIC_CHANGE"
];

export const DEFAULT_STRICT_ALLOW: readonly string[] = [
  "node", "npm", "pnpm", "yarn", "bun", "npx", "tsc", "git", "vitest", "jest", "mocha", "eslint", "prettier", "biome",
  "pytest", "python", "python3", "ruff", "mypy", "go", "cargo", "make", "ls", "cat", "echo", "true", "false", "test",
  "grep", "rg", "sed", "awk", "head", "tail", "wc", "sort", "diff", "mkdir", "touch", "cp", "mv", "rm", "dev-guard"
];

export interface ResolvedPolicy {
  mode: PolicyMode;
  protectedBranches: string[];
  requireApproval: RiskAction[];
  block: RiskAction[];
  massDeleteThreshold: number;
  allow: string[];
  writableOutside: string[];
  approvalTtlMinutes: number;
  approvalMaxUses: number;
}

export function resolvePolicy(config: PolicyConfig | undefined): ResolvedPolicy {
  const mode = config?.mode === "guard" || config?.mode === "strict" ? config.mode : "observe";
  const known = (list: readonly string[] | undefined) => (list ?? []).filter((value): value is RiskAction => RISK_ACTIONS.includes(value as RiskAction));
  return {
    mode,
    protectedBranches: config?.protectedBranches?.length ? [...config.protectedBranches] : ["main", "master", "production", "release"],
    requireApproval: config?.requireApproval ? known(config.requireApproval) : [...DEFAULT_REQUIRE_APPROVAL],
    block: known(config?.block),
    massDeleteThreshold: config?.massDeleteThreshold && config.massDeleteThreshold > 0 ? Math.floor(config.massDeleteThreshold) : 20,
    allow: config?.allow?.length ? [...config.allow] : [...DEFAULT_STRICT_ALLOW],
    writableOutside: (config?.writableOutside ?? []).filter((entry) => isAbsolute(entry)),
    approvalTtlMinutes: config?.approvalTtlMinutes && config.approvalTtlMinutes > 0 ? Math.min(config.approvalTtlMinutes, 24 * 60) : 30,
    approvalMaxUses: config?.approvalMaxUses && config.approvalMaxUses > 0 ? Math.min(Math.floor(config.approvalMaxUses), 20) : 1
  };
}

// --- classification -----------------------------------------------------------

export interface ClassifiedAction {
  action: RiskAction;
  /** What it acts on (branch, path, service…) when known. */
  target?: string;
  /** Why, in a few words. */
  because: string;
  /** What the command's exit code can say about this action (external-state.ts). */
  run?: RunFacts;
}

export interface Classification {
  actions: ClassifiedAction[];
  /** Package-script bodies, shell files and branch names the decision depended on (part of the candidate hash). */
  resolved: string[];
}

export interface ClassifyContext {
  /** Real path of the project (or execution worktree) the command must stay inside. */
  treeRoot: string;
  /** Real path the command runs in. */
  cwd: string;
  policy: ResolvedPolicy;
  /** Test seam / override: the current branch in `cwd`. */
  currentBranch?: () => Promise<string | undefined>;
  env?: NodeJS.ProcessEnv;
  /**
   * Real paths of the same project's other trees (its main tree and linked
   * worktrees): a write there stays inside the project, e.g. an agent in a
   * Codex worktree writing the main tree's `.local/`.
   */
  projectTrees?: readonly string[];
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const WRAPPERS = new Set(["time", "nice", "nohup", "command", "builtin", "exec", "caffeinate", "stdbuf", "timeout", "xcrun"]);
const EVAL_FLAGS: Record<string, string[]> = { node: ["-e", "--eval", "-p", "--print"], python: ["-c"], python3: ["-c"], perl: ["-e", "-E"], ruby: ["-e"], deno: ["eval"], bun: ["-e", "--eval"], php: ["-r"] };
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** pnpm/yarn/bun builtins that are not package scripts. */
const PM_BUILTINS = new Set(["install", "i", "add", "remove", "rm", "uninstall", "update", "up", "upgrade", "outdated", "list", "ls", "why", "link", "unlink", "exec", "dlx", "create", "init", "config", "store", "audit", "info", "view", "pack", "publish", "version", "help", "-v", "--version", "import", "fetch", "prune", "rebuild", "root", "bin", "env", "setup", "patch", "patch-commit", "dedupe", "licenses", "server", "doctor", "ci", "cache", "whoami", "login", "logout", "deploy", "workspaces", "workspace", "test", "t"]);
const MAX_DEPTH = 4;

export async function classifyCommand(argv: readonly string[], context: ClassifyContext): Promise<Classification> {
  const out: Classification = { actions: [], resolved: [] };
  await classifyArgv([...argv], context, out, 0, context.cwd);
  // One entry per action+target.
  const seen = new Map<string, ClassifiedAction>();
  out.actions = out.actions.filter((entry) => {
    const key = `${entry.action}|${entry.target ?? ""}`;
    const first = seen.get(key);
    // Two steps on one target: the exit code says only what holds for both.
    if (first) {
      if (entry.run) first.run = { ...first.run, ...entry.run };
      return false;
    }
    seen.set(key, entry);
    return true;
  });
  return out;
}

async function classifyArgv(argvIn: string[], context: ClassifyContext, out: Classification, depth: number, cwd: string, inheritedProduction = false, stdin?: string): Promise<void> {
  if (depth > MAX_DEPTH) {
    out.actions.push({ action: "UNVERIFIABLE", because: "nested too deeply to follow" });
    return;
  }
  let argv = argvIn.filter((arg) => arg !== "");
  const env: Record<string, string> = {};
  // Leading KEY=VALUE assignments and wrapper programs.
  for (;;) {
    if (argv.length === 0) return;
    const head = argv[0];
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(head);
    if (assignment) {
      env[assignment[1]] = assignment[2];
      argv = argv.slice(1);
      continue;
    }
    const name = basename(head);
    if (name === "env") {
      argv = argv.slice(1);
      while (argv.length && (argv[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]))) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(argv[0]);
        if (match) env[match[1]] = match[2];
        argv = argv.slice(argv[0] === "-u" ? 2 : 1);
      }
      continue;
    }
    if (name === "sudo" || name === "doas") {
      argv = argv.slice(1);
      while (argv.length && argv[0].startsWith("-")) argv = argv.slice(argv[0] === "-u" || argv[0] === "-g" ? 2 : 1);
      continue;
    }
    if (WRAPPERS.has(name)) {
      argv = argv.slice(1);
      if (name === "timeout") while (argv.length && (argv[0].startsWith("-") || /^\d/.test(argv[0]))) argv = argv.slice(1);
      else while (argv.length && argv[0].startsWith("-")) argv = argv.slice(1);
      continue;
    }
    break;
  }
  const program = basename(argv[0]);
  const args = argv.slice(1);
  const productionContext = inheritedProduction || Object.entries(env).some(([key, value]) => isProductionAssignment(key, value));

  // Shell with inline script.
  if (SHELLS.has(program)) {
    const inline = shellInlineScript(args);
    if (inline !== undefined) {
      const flags = args.slice(0, args.indexOf(inline));
      await classifyScript(inline, context, out, depth + 1, cwd, "shell -c", productionContext, { errexit: flags.some((arg) => /^-[a-z]*e/.test(arg)), pipefail: flags.includes("pipefail") });
      return;
    }
    const file = args.find((arg) => !arg.startsWith("-"));
    if (file) {
      await classifyScriptFile(resolve(cwd, file), context, out, depth, cwd, productionContext);
      return;
    }
    // `bash <<'SH' … SH`: the here-document is the script; it is classified like `-c` text.
    if (stdin !== undefined) {
      await classifyScript(stdin, context, out, depth + 1, cwd, `${program} here-document`, productionContext);
      return;
    }
    out.actions.push({ action: "UNVERIFIABLE", because: `interactive ${program}` });
    return;
  }
  if (program === "eval" || program === "source" || program === ".") {
    out.actions.push({ action: "UNVERIFIABLE", because: `${program} runs text that is only known at run time` });
    return;
  }
  const evalFlags = EVAL_FLAGS[program];
  // An interpreter fed a here-document as its program (`python3 - <<'PY'`, or no script argument).
  if (evalFlags && stdin !== undefined && (args.includes("-") || !args.some((arg) => !arg.startsWith("-")))) {
    out.actions.push({ action: "UNVERIFIABLE", because: `${program} runs inline code` });
    return;
  }
  if (evalFlags && args.some((arg) => evalFlags.includes(arg))) {
    out.actions.push({ action: "UNVERIFIABLE", because: `${program} runs inline code` });
    return;
  }
  if (program === "xargs" || program === "parallel" || program === "watch") {
    // The command xargs runs is known; its arguments are not.
    const inner = args.findIndex((arg) => !arg.startsWith("-"));
    if (inner !== -1) await classifyArgv(args.slice(inner), context, out, depth + 1, cwd, productionContext);
    out.actions.push({ action: "UNVERIFIABLE", because: `${program} supplies arguments only known at run time` });
    return;
  }
  if (program === "find" && args.some((arg) => arg === "-delete" || arg === "-exec" || arg === "-execdir" || arg === "-ok")) {
    if (args.includes("-delete")) out.actions.push({ action: "MASS_DELETE", target: args.find((arg) => !arg.startsWith("-")) ?? ".", because: "find -delete" });
    const exec = args.findIndex((arg) => arg === "-exec" || arg === "-execdir" || arg === "-ok");
    if (exec !== -1) {
      const end = args.findIndex((arg, index) => index > exec && (arg === ";" || arg === "+" || arg === "\\;"));
      const inner = args.slice(exec + 1, end === -1 ? undefined : end).filter((arg) => arg !== "{}");
      await classifyArgv(inner, context, out, depth + 1, cwd, productionContext);
      if (basename(inner[0] ?? "") === "rm") out.actions.push({ action: "MASS_DELETE", target: args.find((arg) => !arg.startsWith("-")) ?? ".", because: "find -exec rm" });
    }
    await checkPaths(args.filter((arg) => !arg.startsWith("-")).slice(0, 1), context, out, cwd, "find");
    return;
  }

  // Package runners → the package binary.
  if (program === "npx" || program === "bunx" || program === "pnpx") {
    const inner = args.filter((arg, index) => !(arg.startsWith("-") && index === 0) && arg !== "--yes" && arg !== "-y");
    const start = inner.findIndex((arg) => !arg.startsWith("-"));
    if (start !== -1) await classifyArgv([stripVersion(inner[start]), ...inner.slice(start + 1)], context, out, depth + 1, cwd, productionContext);
    return;
  }
  if (PACKAGE_MANAGERS.has(program)) {
    await classifyPackageManager(program, args, context, out, depth, cwd, productionContext);
    return;
  }

  // Direct programs.
  if (program === "git") return classifyGit(args, context, out, cwd);
  if (program === "rm" || program === "rmdir" || program === "unlink" || program === "shred" || program === "trash") return classifyRemove(program, args, context, out, cwd);
  if (program === "mv" || program === "cp" || program === "ln" || program === "install" || program === "rsync" || program === "scp") {
    const paths = args.filter((arg) => !arg.startsWith("-"));
    // mv also removes its sources from where they were.
    await checkPaths(program === "mv" ? paths : paths.slice(-1), context, out, cwd, program);
    if (program === "rsync" && args.includes("--delete")) out.actions.push({ action: "MASS_DELETE", target: paths.at(-1), because: "rsync --delete" });
    return;
  }
  if (["mkdir", "touch", "chmod", "chown", "chgrp", "truncate", "tee", "dd", "ditto"].includes(program)) {
    const paths = program === "dd"
      ? args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3))
      : program === "chmod" || program === "chown" || program === "chgrp"
        ? args.filter((arg) => !arg.startsWith("-")).slice(1)
        : args.filter((arg) => !arg.startsWith("-"));
    await checkPaths(paths, context, out, cwd, program);
    return;
  }
  if (program === "sed" && args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place")) {
    await checkPaths(args.filter((arg) => !arg.startsWith("-")).slice(1), context, out, cwd, "sed -i");
    return;
  }
  const known = out.actions.length;
  classifyServiceCli(program, args, out, productionContext);
  const requestOnly = out.actions.length > known ? returnsBeforeDone(program, args) : undefined;
  if (requestOnly) for (const entry of out.actions.slice(known)) entry.run = { ...entry.run, requestOnly };
  // A local script file run directly (./deploy.sh): read it when it is a shell script.
  if (argv[0].includes("/") && !isAbsoluteSystemBinary(argv[0])) {
    const file = resolve(cwd, argv[0]);
    if (/\.(?:sh|bash|zsh)$/.test(file) || (await readShebang(file))?.match(/\b(?:sh|bash|zsh|dash)\b/)) {
      await classifyScriptFile(file, context, out, depth, cwd, productionContext);
    }
  }
}

function stripVersion(spec: string): string {
  // @scope/pkg@1.2.3 → pkg ; pkg@latest → pkg
  const withoutVersion = spec.startsWith("@") ? spec.replace(/^(@[^/]+\/[^@]+)@.*$/, "$1") : spec.replace(/@.*$/, "");
  return withoutVersion.includes("/") ? withoutVersion.slice(withoutVersion.lastIndexOf("/") + 1) : withoutVersion;
}

function isAbsoluteSystemBinary(path: string): boolean {
  return /^\/(?:usr|bin|sbin|opt|System|Library)\//.test(path);
}

async function readShebang(file: string): Promise<string | undefined> {
  const text = await readFile(file, "utf8").catch(() => undefined);
  return text?.startsWith("#!") ? text.slice(0, text.indexOf("\n")) : undefined;
}

function shellInlineScript(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-c" || (/^-[a-z]*c[a-z]*$/.test(arg) && !arg.startsWith("--"))) return args[index + 1] ?? "";
    if (!arg.startsWith("-")) return undefined;
  }
  return undefined;
}

async function classifyScriptFile(file: string, context: ClassifyContext, out: Classification, depth: number, cwd: string, production = false): Promise<void> {
  const real = await realpath(file).catch(() => undefined);
  if (!real || !isInside(context.treeRoot, real)) {
    out.actions.push({ action: "UNVERIFIABLE", because: `script ${file} is ${real ? "outside the project" : "missing"}` });
    return;
  }
  const text = await readFile(real, "utf8").catch(() => undefined);
  if (text === undefined || text.length > 256 * 1024) {
    out.actions.push({ action: "UNVERIFIABLE", because: `script ${relative(context.treeRoot, real)} could not be read` });
    return;
  }
  out.resolved.push(`file:${relative(context.treeRoot, real)}:${hash(text)}`);
  await classifyScript(text, context, out, depth + 1, cwd, relative(context.treeRoot, real), production);
}

/** Shell text: every simple command it contains is classified; anything computed at run time is UNVERIFIABLE. */
export async function classifyScript(script: string, context: ClassifyContext, out: Classification, depth: number, cwd: string, label: string, production = false, shell: { errexit?: boolean; pipefail?: boolean } = {}): Promise<void> {
  const parsed = parseShell(script);
  const facts = stepFacts(parsed, shell);
  if (parsed.dynamic.length) out.actions.push({ action: "UNVERIFIABLE", because: `${label}: ${parsed.dynamic.slice(0, 3).join(", ")}` });
  let workingDir = cwd;
  let editsScripts = false;
  for (const [index, command] of parsed.commands.entries()) {
    if (command.words.length === 0) continue;
    // Package scripts are read now; once an earlier command of this script
    // rewrites them, what a later `npm run …` executes is decided at run time.
    if (editsScripts && PACKAGE_MANAGERS.has(basename(command.words[0]))) {
      out.actions.push({ action: "UNVERIFIABLE", because: `${label}: package scripts are changed earlier in the same command` });
    }
    if (rewritesPackageScripts(command)) editsScripts = true;
    // A literal `cd dir` changes where later commands run.
    if (command.words[0] === "cd") {
      const target = command.words[1];
      if (target && !target.includes("$")) workingDir = resolve(workingDir, target.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
      continue;
    }
    const known = out.actions.length;
    await classifyArgv(command.words, context, out, depth, workingDir, production, command.stdin);
    for (const entry of out.actions.slice(known)) if (facts[index]) entry.run = { ...entry.run, ...facts[index] };
    for (const redirect of command.writes) await checkPaths([redirect], context, out, workingDir, "redirect");
  }
}

/** For each command of a script: what the script's own exit code cannot say about it. */
function stepFacts(parsed: ParsedShell, shell: { errexit?: boolean; pipefail?: boolean }): Array<RunFacts | undefined> {
  const { commands } = parsed;
  const { links, branches } = joinsOf(parsed);
  const quiet = (words: readonly string[]) => words.length === 0 || ["cd", "set", "export"].includes(words[0]) || words.every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  const failureUnproven = commands.filter((command) => !quiet(command.words)).length > 1;
  let errexit = Boolean(shell.errexit);
  let pipefail = Boolean(shell.pipefail);
  return commands.map((command, index) => {
    if (command.words[0] === "set") {
      if (command.words.some((word) => /^-[a-z]*e/.test(word) || word === "errexit")) errexit = true;
      if (command.words.includes("pipefail")) pipefail = true;
    }
    if (links[index].end === "&") return { requestOnly: "started in the background (&)", failureUnproven: true };
    let proven = !branches && !links[index].substituted && links[index - 1]?.end !== "||";
    for (let at = index; proven && at < commands.length - 1; at += 1) {
      const { end } = links[at];
      proven = end === "&&" || end === ")" || end === "(" || end === "{" || end === "}" || (end === "|" ? pipefail : (end === ";" || end === "\n") && errexit);
    }
    return proven && !failureUnproven ? undefined : { ...(proven ? {} : { successUnproven: true }), ...(failureUnproven ? { failureUnproven: true } : {}) };
  });
}

/** `npm pkg set|delete`, `npm set-script`, or a write into a package.json. */
function rewritesPackageScripts(command: { words: string[]; writes: string[] }): boolean {
  if (command.writes.some((target) => basename(target) === "package.json")) return true;
  const program = basename(command.words[0] ?? "");
  if (PACKAGE_MANAGERS.has(program)) return command.words.includes("set-script") || (command.words.includes("pkg") && /\b(?:set|delete)\b/.test(command.words.join(" ")));
  return command.words.slice(1).some((word) => basename(word) === "package.json") && /^(?:sed|perl|tee|cp|mv|node|python3?|jq)$/.test(program);
}

// --- shell parsing --------------------------------------------------------------

export interface ParsedShell {
  /** `stdin`: a here-document / here-string body fed to the command (data, never parsed as commands here). */
  commands: Array<{ words: string[]; writes: string[]; stdin?: string }>;
  /** Constructs whose text is only known at run time. */
  dynamic: string[];
}

/** How the commands of a parsed script are joined (a side table: the parse result itself stays plain). */
export interface ShellJoins {
  /** Per command: the operator after it (`&&`, `||`, `;`, `|`, `&`, newline…). */
  links: Array<{ end?: string; /** Closes a `( … )` / `{ … }` group. */ closes?: boolean; /** Inside `$(…)`, where the script's exit code does not show it. */ substituted?: boolean }>;
  /** It branches, loops or negates: which commands ran is not known. */
  branches: boolean;
}

const JOINS = new WeakMap<ParsedShell, ShellJoins>();

export function joinsOf(parsed: ParsedShell): ShellJoins {
  return JOINS.get(parsed) ?? { links: parsed.commands.map(() => ({})), branches: true };
}

/** Commands whose arguments may come from a command substitution without making the line run-time-dependent. */
const SUBSTITUTION_SAFE_CONSUMERS = new Set(["test", "[", "[["]);

/**
 * A small POSIX-shell word splitter: quotes, escapes, `;` `&&` `||` `|` `&`
 * and newlines separate commands; `>`/`>>` targets are collected.
 *
 * Static facts are followed, run-time ones are reported in `dynamic`:
 * - a here-document's body is the command's stdin (`stdin`), never parsed as
 *   commands; with an unquoted delimiter and `$`/backticks in it, it is
 *   "here-document with expansion";
 * - `NAME=value` with a literal value, assigned earlier in the same text,
 *   is substituted into later `$NAME` / `${NAME}` (outside single quotes);
 * - the commands inside `$(…)` / backticks are parsed and returned as
 *   commands; the substitution itself is "command substitution" unless it
 *   only feeds `test`/`[`/`[[` or a variable assignment (whose variable is
 *   then unknown);
 * - process substitution, `eval`/`source` and a variable in command position
 *   stay run-time constructs.
 */
export function parseShell(script: string, inherited?: Map<string, string>): ParsedShell {
  const commands: ParsedShell["commands"] = [];
  const dynamic = new Set<string>();
  const vars = new Map(inherited ?? []);
  let words: string[] = [];
  let writes: string[] = [];
  let word = "";
  let inWord = false;
  /** The current word holds an unresolved `$…` or a substitution. */
  let wordUnresolved = false;
  let wordSubstituted = false;
  let commandSubstituted = false;
  let commandSubstitutionAsCommand = false;
  let assignmentValues: Array<{ name: string; value: string; known: boolean }> = [];
  let pendingRedirect = false;
  let pendingHereString = false;
  let nested: ParsedShell["commands"] = [];
  let nestedLinks: ShellJoins["links"] = [];
  const links: ShellJoins["links"] = [];
  let heredocs: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];
  const awaitingBodies: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean; command: ParsedShell["commands"][number] | undefined }> = [];
  let lastStdin: string | undefined;
  const pushWord = () => {
    if (!inWord) return;
    if (pendingHereString) {
      lastStdin = word;
      pendingHereString = false;
    } else if (pendingRedirect) {
      writes.push(word);
      pendingRedirect = false;
    } else {
      if (words.length === 0 && /^\$/.test(word) && !wordSubstituted) dynamic.add("variable as command");
      if (words.length === 0 && wordSubstituted) commandSubstitutionAsCommand = true;
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(word);
      if (assignment && (words.length === 0 || words.every((entry) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry)) || ["export", "local", "readonly", "declare"].includes(words[0]))) {
        assignmentValues.push({ name: assignment[1], value: assignment[2], known: !wordUnresolved && !wordSubstituted });
      } else if (wordSubstituted) {
        commandSubstituted = true;
      }
      words.push(word);
    }
    word = "";
    inWord = false;
    wordUnresolved = false;
    wordSubstituted = false;
  };
  let branches = false;
  const endCommand = (end?: string) => {
    pushWord();
    const head = words[0];
    const assignmentOnly = words.length > 0 && words.every((entry, index) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry) || (index === 0 && ["export", "local", "readonly", "declare"].includes(entry)));
    if (assignmentOnly) {
      for (const entry of assignmentValues) {
        if (entry.known) vars.set(entry.name, entry.value);
        else vars.delete(entry.name);
      }
    }
    if (commandSubstitutionAsCommand) dynamic.add("command substitution");
    else if (commandSubstituted && !assignmentOnly && !SUBSTITUTION_SAFE_CONSUMERS.has(head ?? "")) dynamic.add("command substitution");
    let command: ParsedShell["commands"][number] | undefined;
    if (words.length || writes.length || lastStdin !== undefined) {
      command = { words, writes, ...(lastStdin !== undefined ? { stdin: lastStdin } : {}) };
      links.push({ ...(end ? { end } : {}), ...(end === ")" || end === "}" ? { closes: true } : {}) });
      if (BRANCH_KEYWORDS.has(words[0])) branches = true;
      commands.push(command);
    } else if (end && links.at(-1)?.closes && /^[)}]$/.test(links.at(-1)!.end ?? "")) {
      // `( … ) &`, `{ …; } | tail`: the operator after the group is what counts.
      links.at(-1)!.end = end;
    }
    // `ID=$(cmd)`: the assignment's exit code is cmd's; anywhere else it is lost.
    links.push(...nestedLinks.map((entry, index) => (assignmentOnly && index === nestedLinks.length - 1 ? { ...entry, ...(end ? { end } : {}) } : { ...entry, substituted: true })));
    for (const doc of heredocs) awaitingBodies.push({ ...doc, command });
    commands.push(...nested);
    nested = [];
    nestedLinks = [];
    heredocs = [];
    lastStdin = undefined;
    words = [];
    writes = [];
    commandSubstituted = false;
    commandSubstitutionAsCommand = false;
    assignmentValues = [];
  };
  /** `$NAME` / `${NAME}` at `index`: the known value (substituted) or the literal text (left for later checks). */
  const variableAt = (index: number): { text: string; length: number; known: boolean } | undefined => {
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(script.slice(index, index + 260));
    const plain = braced ? undefined : /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(script.slice(index, index + 260));
    const match = braced ?? plain;
    if (!match) return undefined;
    const value = vars.get(match[1]);
    return value !== undefined ? { text: value, length: match[0].length, known: true } : { text: match[0], length: match[0].length, known: false };
  };
  /** End of a `$( … )` starting at `open` (the index of `(`): balanced, quote-aware. */
  const substitutionEnd = (open: number): number => {
    let depth = 0;
    for (let cursor = open; cursor < script.length; cursor += 1) {
      const char = script[cursor];
      if (char === "\\") {
        cursor += 1;
        continue;
      }
      if (char === "'") {
        const close = script.indexOf("'", cursor + 1);
        if (close === -1) return script.length;
        cursor = close;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")") {
        depth -= 1;
        if (depth === 0) return cursor;
      }
    }
    return script.length;
  };
  const substitute = (inner: string, raw: string) => {
    const parsed = parseShell(inner, vars);
    nested.push(...parsed.commands);
    nestedLinks.push(...joinsOf(parsed).links);
    for (const entry of parsed.dynamic) dynamic.add(entry);
    word += raw;
    inWord = true;
    wordSubstituted = true;
  };
  const consumeHereDocBodies = (from: number): number => {
    let cursor = from;
    while (awaitingBodies.length) {
      const doc = awaitingBodies.shift()!;
      const lines: string[] = [];
      let closed = false;
      while (cursor < script.length) {
        const lineEnd = script.indexOf("\n", cursor);
        const raw = script.slice(cursor, lineEnd === -1 ? script.length : lineEnd);
        cursor = lineEnd === -1 ? script.length : lineEnd + 1;
        const line = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
        if (line === doc.delimiter) {
          closed = true;
          break;
        }
        lines.push(line);
      }
      const body = lines.join("\n");
      if (!closed) dynamic.add("unterminated here-document");
      if (!doc.quoted && /\$|`/.test(body)) dynamic.add("here-document with expansion");
      if (doc.command) doc.command.stdin = body;
    }
    return cursor;
  };
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index];
    const next = script[index + 1];
    if (char === "\\" && index + 1 < script.length) {
      if (next === "\n") {
        index += 1;
        continue;
      }
      word += next;
      inWord = true;
      index += 1;
      continue;
    }
    if (char === "'") {
      const end = script.indexOf("'", index + 1);
      word += script.slice(index + 1, end === -1 ? undefined : end);
      inWord = true;
      index = end === -1 ? script.length : end;
      continue;
    }
    if (char === "\"") {
      let end = index + 1;
      let value = "";
      while (end < script.length && script[end] !== "\"") {
        if (script[end] === "\\" && end + 1 < script.length) {
          value += script[end + 1];
          end += 2;
          continue;
        }
        if (script[end] === "$" && script[end + 1] === "(") {
          const close = substitutionEnd(end + 1);
          word += value;
          value = "";
          substitute(script.slice(end + 2, close), script.slice(end, close + 1));
          end = close + 1;
          continue;
        }
        if (script[end] === "`") {
          const close = script.indexOf("`", end + 1);
          const stop = close === -1 ? script.length : close;
          word += value;
          value = "";
          substitute(script.slice(end + 1, stop), script.slice(end, stop + 1));
          end = stop + 1;
          continue;
        }
        if (script[end] === "$") {
          const variable = variableAt(end);
          if (variable) {
            value += variable.text;
            if (!variable.known) wordUnresolved = true;
            end += variable.length;
            continue;
          }
          if (script[end + 1] === "{") wordUnresolved = true;
        }
        value += script[end];
        end += 1;
      }
      word += value;
      inWord = true;
      index = end;
      continue;
    }
    if (char === "$" && next === "(" && script[index + 2] !== "(") {
      const close = substitutionEnd(index + 1);
      substitute(script.slice(index + 2, close), script.slice(index, close + 1));
      index = close;
      continue;
    }
    if (char === "`") {
      const close = script.indexOf("`", index + 1);
      const stop = close === -1 ? script.length : close;
      substitute(script.slice(index + 1, stop), script.slice(index, stop + 1));
      index = stop;
      continue;
    }
    if (char === "$") {
      const variable = variableAt(index);
      if (variable) {
        word += variable.text;
        inWord = true;
        if (!variable.known) wordUnresolved = true;
        index += variable.length - 1;
        continue;
      }
      if (next === "{" || next === "(") wordUnresolved = true;
    }
    if ((char === "<" || char === ">") && next === "(") dynamic.add("process substitution");
    if (char === "<" && next === "<") {
      pushWord();
      if (script[index + 2] === "<") {
        // Here-string: the next word is stdin data.
        pendingHereString = true;
        index += 2;
        while (script[index + 1] === " ") index += 1;
        continue;
      }
      // Here-document: read the delimiter word; the body starts after this line.
      let cursor = index + 2;
      const stripTabs = script[cursor] === "-";
      if (stripTabs) cursor += 1;
      while (script[cursor] === " " || script[cursor] === "\t") cursor += 1;
      let delimiter = "";
      let quoted = false;
      while (cursor < script.length && !/[\s;&|<>()]/.test(script[cursor])) {
        const part = script[cursor];
        if (part === "'" || part === "\"") {
          const close = script.indexOf(part, cursor + 1);
          delimiter += script.slice(cursor + 1, close === -1 ? undefined : close);
          quoted = true;
          cursor = close === -1 ? script.length : close + 1;
          continue;
        }
        if (part === "\\") {
          quoted = true;
          delimiter += script[cursor + 1] ?? "";
          cursor += 2;
          continue;
        }
        delimiter += part;
        cursor += 1;
      }
      if (!delimiter) dynamic.add("here-document");
      else heredocs.push({ delimiter, quoted, stripTabs });
      index = cursor - 1;
      continue;
    }
    if (char === "#" && !inWord) {
      const end = script.indexOf("\n", index);
      index = end === -1 ? script.length : end - 1;
      continue;
    }
    if (char === "&" && next === ">") {
      // &> file / &>> file
      pushWord();
      pendingRedirect = true;
      index += script[index + 2] === ">" ? 2 : 1;
      continue;
    }
    const groupBrace = (char === "{" || char === "}") && !inWord && (index + 1 >= script.length || /\s|;/.test(next ?? ""));
    if (char === "\n" || char === ";" || char === "&" || char === "|" || char === "(" || char === ")" || groupBrace) {
      endCommand((char === "&" || char === "|") && next === char ? char + char : char);
      if ((char === "&" && next === "&") || (char === "|" && (next === "|" || next === "&")) || (char === ";" && next === ";")) index += 1;
      if (char === "\n" && awaitingBodies.length) index = consumeHereDocBodies(index + 1) - 1;
      continue;
    }
    if (char === ">" || char === "<") {
      // [n]>file, >>file, >&n (dup — not a write target), <file (read)
      const isWrite = char === ">";
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else pushWord();
      let skip = 0;
      if (script[index + 1] === ">") skip = 1;
      if (script[index + 1 + skip] === "&") {
        // >&2 — duplicate a descriptor
        index += 1 + skip;
        while (/\d|-/.test(script[index + 1] ?? "")) index += 1;
        continue;
      }
      if (script[index + 1] === "|") skip = 1;
      index += skip;
      if (isWrite) pendingRedirect = true;
      else {
        // Skip the read target word.
        while (script[index + 1] === " ") index += 1;
        let end = index + 1;
        while (end < script.length && !/[\s;&|]/.test(script[end])) end += 1;
        index = end - 1;
      }
      continue;
    }
    if (/\s/.test(char)) {
      pushWord();
      continue;
    }
    word += char;
    inWord = true;
  }
  endCommand();
  if (awaitingBodies.length) consumeHereDocBodies(script.length);
  for (const command of commands) {
    const head = command.words[0];
    if (head === "eval" || head === "source" || head === ".") dynamic.add(head);
  }
  const parsed: ParsedShell = { commands: commands.map((command) => ({ ...command, words: stripKeywords(command.words.filter((entry) => entry !== "then" && entry !== "do" && entry !== "else")) })), dynamic: [...dynamic] };
  JOINS.set(parsed, { links, branches });
  return parsed;
}

const BRANCH_KEYWORDS = new Set(["if", "for", "while", "until", "case", "!"]);
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "!", "{", "}", "function"]);

function stripKeywords(words: string[]): string[] {
  let start = 0;
  while (start < words.length && SHELL_KEYWORDS.has(words[start])) start += 1;
  return words.slice(start);
}

// --- program classifiers --------------------------------------------------------

async function classifyPackageManager(program: string, args: string[], context: ClassifyContext, out: Classification, depth: number, cwd: string, productionContext: boolean): Promise<void> {
  let rest = [...args];
  let dir = cwd;
  /** Filter/recursive notes: they matter only when a package script runs (not for `exec`/`dlx`, whose command is known). */
  const selection: Classification["actions"] = [];
  /** `--filter <name>` values; undefined once a selection cannot be resolved to packages (globs, -r, workspaces). */
  let filters: string[] | undefined = [];
  // --filter / -C / --prefix / --dir change where the script is looked up.
  while (rest.length && rest[0].startsWith("-")) {
    const flag = rest[0];
    if ((flag === "-C" || flag === "--dir" || flag === "--prefix" || flag === "--cwd") && rest[1]) {
      dir = resolve(dir, rest[1]);
      rest = rest.slice(2);
      continue;
    }
    if (flag === "--filter" || flag === "-F" || flag === "--workspace" || flag === "-w") {
      // A workspace filter: the scripts of other packages are not followed.
      selection.push({ action: "UNVERIFIABLE", because: `${program} ${flag}: scripts of the selected packages are not followed` });
      if (program === "pnpm" && (flag === "--filter" || flag === "-F") && rest[1] && filters) filters.push(rest[1]);
      else filters = undefined;
      rest = rest.slice(flag === "-w" ? 1 : 2);
      continue;
    }
    if (flag === "-r" || flag === "--recursive" || flag === "-ws" || flag === "--workspaces") {
      selection.push({ action: "UNVERIFIABLE", because: `${program} ${flag}: scripts of every package are not followed` });
      filters = undefined;
      rest = rest.slice(1);
      continue;
    }
    rest = rest.slice(1);
  }
  const sub = rest[0];
  if (sub !== "exec" && sub !== "dlx" && selection.length) {
    // `pnpm --filter <exact name> <script>`: that package's own script is followed.
    const packages = filters?.length ? await filteredPackageDirs(dir, filters) : undefined;
    if (packages) {
      for (const packageDir of packages) await classifyPackageManager(program, rest, context, out, depth + 1, packageDir, productionContext);
      return;
    }
    out.actions.push(...selection);
  }
  if (!sub) return;
  if (sub === "publish" || (program === "yarn" && sub === "npm" && rest[1] === "publish")) {
    out.actions.push({ action: "PACKAGE_PUBLISH", target: "package registry", because: `${program} publish` });
    return;
  }
  if (sub === "exec" || sub === "dlx" || (program === "yarn" && sub === "dlx")) {
    const inner = rest.slice(1).filter((arg) => arg !== "--");
    if (inner.length) await classifyArgv([stripVersion(inner[0]), ...inner.slice(1)], context, out, depth + 1, dir, productionContext);
    return;
  }
  let script: string | undefined;
  if (sub === "run" || sub === "run-script" || sub === "test" || sub === "t" || sub === "start") script = sub === "run" || sub === "run-script" ? rest[1] : sub === "t" ? "test" : sub;
  else if (program !== "npm" && !PM_BUILTINS.has(sub)) script = sub;
  if (!script) return;
  const pkgPath = join(dir, "package.json");
  const pkg = await readFile(pkgPath, "utf8").then((text) => JSON.parse(text) as { scripts?: Record<string, string> }).catch(() => undefined);
  const scripts = pkg?.scripts ?? {};
  const bodies = [`pre${script}`, script, `post${script}`].filter((name) => typeof scripts[name] === "string");
  if (bodies.length === 0) {
    // Not defined now: what runs is decided later (an earlier command of the
    // same line can define it, `npm start` falls back to server.js), so it is
    // not assumed safe.
    out.actions.push({ action: "UNVERIFIABLE", target: script, because: `${program} script "${script}" is not in ${relative(context.treeRoot, pkgPath) || "package.json"} at decision time` });
    return;
  }
  for (const name of bodies) {
    out.resolved.push(`script:${relative(context.treeRoot, pkgPath)}#${name}:${hash(scripts[name])}`);
    await classifyScript(scripts[name], context, out, depth + 1, dir, `${program} script "${name}"`, productionContext);
  }
}

/**
 * The directories of the workspace packages `pnpm --filter` selects, when
 * every filter is an exact package name (or the unique `@scope/name` for
 * `name`); undefined for anything else (globs, paths, `...`, `!`, unknown names).
 */
async function filteredPackageDirs(cwd: string, filters: readonly string[]): Promise<string[] | undefined> {
  if (!filters.every((filter) => /^@?[A-Za-z0-9][\w.-]*(?:\/[\w.-]+)?$/.test(filter))) return undefined;
  let root = cwd;
  let manifest: string | undefined;
  for (let hops = 0; hops < 12; hops += 1) {
    manifest = await readFile(join(root, "pnpm-workspace.yaml"), "utf8").catch(() => undefined);
    if (manifest !== undefined || dirname(root) === root) break;
    root = dirname(root);
  }
  if (manifest === undefined) return undefined;
  const patterns = [...manifest.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)].map((match) => match[1].trim()).filter((pattern) => !pattern.startsWith("!"));
  const dirs: string[] = [];
  for (const pattern of patterns) {
    if (/^[\w.@-]+(?:\/[\w.@-]+)*\/\*$/.test(pattern)) {
      const parent = join(root, pattern.slice(0, -2));
      for (const entry of await readdir(parent, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) dirs.push(join(parent, entry.name));
    } else if (/^[\w.@-]+(?:\/[\w.@-]+)*$/.test(pattern)) dirs.push(join(root, pattern));
    else return undefined; // `**`, braces: not resolved here
  }
  const names = new Map<string, string>();
  for (const packageDir of dirs) {
    const name = await readFile(join(packageDir, "package.json"), "utf8").then((text) => (JSON.parse(text) as { name?: unknown }).name).catch(() => undefined);
    if (typeof name === "string") names.set(name, packageDir);
  }
  const selected: string[] = [];
  for (const filter of filters) {
    const exact = names.get(filter);
    const scoped = exact ? [] : [...names.keys()].filter((name) => name.endsWith(`/${filter}`));
    const found = exact ?? (scoped.length === 1 ? names.get(scoped[0]) : undefined);
    if (!found) return undefined;
    selected.push(found);
  }
  return [...new Set(selected)];
}

async function classifyGit(args: string[], context: ClassifyContext, out: Classification, cwd: string): Promise<void> {
  let index = 0;
  let dir = cwd;
  while (index < args.length && args[index].startsWith("-")) {
    const flag = args[index];
    if (flag === "-C" && args[index + 1]) {
      dir = resolve(dir, args[index + 1]);
      index += 2;
      continue;
    }
    if ((flag === "-c" || flag === "--git-dir" || flag === "--work-tree" || flag === "--namespace") && args[index + 1]) {
      index += 2;
      continue;
    }
    index += 1;
  }
  const sub = args[index];
  const rest = args.slice(index + 1);
  if (!sub) return;
  if (dir !== cwd) await checkPaths([dir], context, out, cwd, "git -C");
  const branch = async () => (context.currentBranch ? context.currentBranch() : currentBranch(dir));
  const isProtected = (name: string | undefined) => Boolean(name && context.policy.protectedBranches.includes(name.replace(/^refs\/heads\//, "")));
  if (sub === "push") {
    const force = rest.some((arg) => arg === "-f" || arg === "--force" || arg.startsWith("--force-with-lease") || arg === "--force-if-includes" || arg === "--mirror" || (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg) && !arg.startsWith("--")));
    const deletes = rest.some((arg) => arg === "-d" || arg === "--delete");
    const positional = rest.filter((arg) => !arg.startsWith("-"));
    const refspecs = positional.slice(1);
    let targets: string[] = [];
    if (rest.includes("--all") || rest.includes("--mirror")) targets = [...context.policy.protectedBranches];
    else if (refspecs.length === 0) {
      const current = await branch();
      if (current) targets = [current];
      out.resolved.push(`branch:${current ?? "unknown"}`);
    } else {
      for (const spec of refspecs) {
        const plus = spec.startsWith("+");
        const clean = plus ? spec.slice(1) : spec;
        if (plus) out.actions.push({ action: "GIT_FORCE_PUSH", target: clean, because: "+refspec" });
        const dest = clean.includes(":") ? clean.slice(clean.indexOf(":") + 1) : clean === "HEAD" ? (await branch()) ?? "HEAD" : clean;
        if (clean.startsWith(":")) out.actions.push({ action: "PROTECTED_BRANCH_PUSH", target: dest, because: "deletes a remote branch" });
        targets.push(dest);
      }
    }
    if (force) out.actions.push({ action: "GIT_FORCE_PUSH", target: targets.join(",") || undefined, because: "force push" });
    for (const target of targets) {
      if (isProtected(target)) out.actions.push({ action: "PROTECTED_BRANCH_PUSH", target, because: deletes ? "deletes a protected branch" : "push to a protected branch" });
    }
    return;
  }
  if (["commit", "merge", "rebase", "cherry-pick", "revert", "am", "pull"].includes(sub) || (sub === "reset" && rest.includes("--hard"))) {
    const current = await branch();
    out.resolved.push(`branch:${current ?? "unknown"}`);
    if (isProtected(current)) out.actions.push({ action: "PROTECTED_BRANCH_COMMIT", target: current, because: `git ${sub} on a protected branch` });
    return;
  }
  if (sub === "branch" && rest.some((arg) => arg === "-D" || arg === "-d" || arg === "--delete" || arg === "-M" || arg === "-f")) {
    for (const name of rest.filter((arg) => !arg.startsWith("-"))) if (isProtected(name)) out.actions.push({ action: "PROTECTED_BRANCH_COMMIT", target: name, because: "rewrites or deletes a protected branch" });
    return;
  }
  if (sub === "clean" && rest.some((arg) => /^-[a-zA-Z]*f/.test(arg) || arg === "--force")) {
    out.actions.push({ action: "MASS_DELETE", target: rest.filter((arg) => !arg.startsWith("-"))[0] ?? ".", because: "git clean removes untracked files" });
    return;
  }
  if (sub === "rm") {
    const paths = rest.filter((arg) => !arg.startsWith("-"));
    await checkPaths(paths, context, out, dir, "git rm");
    if (rest.includes("-r")) await countDeletes(paths, context, out, dir, "git rm -r");
  }
}

async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 3000 });
    const name = stdout.trim();
    return name && name !== "HEAD" ? name : undefined;
  } catch {
    return undefined;
  }
}

async function classifyRemove(program: string, args: string[], context: ClassifyContext, out: Classification, cwd: string): Promise<void> {
  const paths = args.filter((arg) => !arg.startsWith("-") || arg === "-");
  const recursive = args.some((arg) => arg === "-r" || arg === "-R" || arg === "--recursive" || (/^-[a-zA-Z]+$/.test(arg) && /[rR]/.test(arg)));
  await checkPaths(paths, context, out, cwd, program);
  if (paths.some((path) => path === "/" || path === "~" || path === "*" || path === "." || path === ".." || path === "./" || path.endsWith("/*") || path.includes("*"))) {
    out.actions.push({ action: "MASS_DELETE", target: paths.join(" "), because: `${program} with a broad target` });
    return;
  }
  if (paths.length >= context.policy.massDeleteThreshold) {
    out.actions.push({ action: "MASS_DELETE", target: `${paths.length} paths`, because: `${program} of many paths` });
    return;
  }
  if (recursive) await countDeletes(paths, context, out, cwd, `${program} -r`);
}

/** Counts files under the targets (bounded) — a mass delete at the threshold. */
async function countDeletes(paths: string[], context: ClassifyContext, out: Classification, cwd: string, label: string): Promise<void> {
  const limit = context.policy.massDeleteThreshold;
  let count = 0;
  const walk = async (path: string): Promise<void> => {
    if (count >= limit) return;
    const info = await stat(path).catch(() => undefined);
    if (!info) return;
    if (!info.isDirectory()) {
      count += 1;
      return;
    }
    const entries = await readdir(path).catch(() => [] as string[]);
    for (const entry of entries) {
      if (count >= limit) return;
      await walk(join(path, entry));
    }
  };
  for (const path of paths) await walk(resolve(cwd, path));
  if (count >= limit) out.actions.push({ action: "MASS_DELETE", target: paths.join(" "), because: `${label} removes ${limit}+ files` });
}

/** Write targets must stay in the tree (or a temp / configured directory). Symlinks are resolved through the nearest existing parent. */
async function checkPaths(paths: readonly string[], context: ClassifyContext, out: Classification, cwd: string, label: string): Promise<void> {
  // A temp directory is writable, unless the project itself lives in it
  // (then "temp" would include everything around the project).
  const temps = (await tempRoots()).filter((root) => !isInside(root, context.treeRoot));
  const allowed = [context.treeRoot, ...(context.projectTrees ?? []), ...temps, ...context.policy.writableOutside];
  for (const raw of paths) {
    if (!raw || raw === "-" || raw === "/dev/null" || raw === "/dev/stdout" || raw === "/dev/stderr") continue;
    if (raw.includes("$")) {
      out.actions.push({ action: "UNVERIFIABLE", target: raw, because: `${label}: path depends on a variable` });
      continue;
    }
    const expanded = raw.replace(/^~(?=$|\/)/, context.env?.HOME ?? process.env.HOME ?? "~");
    const real = await realPathOfNearest(resolve(cwd, expanded));
    if (!allowed.some((root) => isInside(root, real))) out.actions.push({ action: "OUTSIDE_PROJECT_WRITE", target: real, because: `${label} outside the project` });
  }
}

/** The project's main tree and every linked worktree that exists (Git's own records; a few file reads). */
async function projectTreesOf(projectRoot: string): Promise<string[]> {
  const main = await realpath(projectRoot).catch(() => undefined);
  if (!main) return [];
  const linked = await listLinkedWorktrees(main).catch(() => []);
  return [main, ...linked.map((entry) => entry.absPath)];
}

let tempRootsCache: string[] | undefined;
async function tempRoots(): Promise<string[]> {
  if (tempRootsCache) return tempRootsCache;
  const candidates = [tmpdir(), "/tmp", "/private/tmp", "/var/folders"];
  tempRootsCache = [...new Set(await Promise.all(candidates.map((dir) => realpath(dir).catch(() => dir))))];
  return tempRootsCache;
}

async function realPathOfNearest(path: string): Promise<string> {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    const real = await realpath(current).catch(() => undefined);
    if (real) return tail.length ? join(real, ...tail.reverse()) : real;
    const parent = dirname(current);
    if (parent === current) return path;
    tail.push(basename(current));
    current = parent;
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const PRODUCTION_WORD = /(?:^|[^a-z])(?:prod|production|live)(?:$|[^a-z])/i;

function isProductionAssignment(key: string, value: string): boolean {
  if (/^(?:NODE_ENV|RAILS_ENV|APP_ENV|ENV|ENVIRONMENT|STAGE|DEPLOY_ENV|VERCEL_ENV|SUPABASE_ENV)$/i.test(key)) return /^(?:prod|production|live)$/i.test(value);
  if (/DATABASE_URL|DB_URL|DB_HOST|PGHOST/i.test(key)) return PRODUCTION_WORD.test(value);
  return false;
}

function hasFlag(args: readonly string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)));
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index !== -1) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

/** Cloud, database and deployment CLIs. Words are matched as the CLI's own subcommands, never as free text. */
function classifyServiceCli(program: string, args: string[], out: Classification, productionContext: boolean): void {
  const words = args.filter((arg) => !arg.startsWith("-"));
  const has = (...sequence: string[]) => containsSequence(words, sequence);
  const push = (action: RiskAction, target: string | undefined, because: string) => out.actions.push({ action, ...(target ? { target } : {}), because });
  const prodArg = args.some((arg) => PRODUCTION_WORD.test(arg)) || productionContext;
  switch (program) {
    case "prisma":
      if (has("migrate", "deploy") || has("migrate", "reset") || has("migrate", "resolve") || has("db", "push") || has("db", "execute")) push("DB_MIGRATION", "prisma", `prisma ${words.slice(0, 2).join(" ")}`);
      if ((has("migrate") || has("db")) && prodArg) push("PRODUCTION_DB", "prisma", "with a production target");
      return;
    case "drizzle-kit":
      if (has("push") || has("migrate") || has("drop")) push("DB_MIGRATION", "drizzle", `drizzle-kit ${words[0]}`);
      return;
    case "knex":
    case "sequelize":
    case "typeorm":
    case "sqlx":
    case "flyway":
    case "liquibase":
    case "alembic":
    case "dbmate":
    case "goose":
    case "migrate":
      if (words.some((word) => /migrat|upgrade|downgrade|update|up|down|rollback|drop|reset|push/.test(word))) push("DB_MIGRATION", program, `${program} ${words[0] ?? ""}`.trim());
      if (prodArg) push("PRODUCTION_DB", program, "with a production target");
      return;
    case "rails":
    case "rake":
      if (words.some((word) => /^db:(?:migrate|rollback|reset|drop|schema:load|setup)/.test(word))) push("DB_MIGRATION", program, words.find((word) => word.startsWith("db:")) ?? "db");
      if (prodArg) push("PRODUCTION_DB", program, "RAILS_ENV=production");
      return;
    case "psql":
    case "mysql":
    case "mongosh":
    case "redis-cli":
      if (prodArg) push("PRODUCTION_DB", program, "connects to a production database");
      return;
    case "supabase":
      if (has("db", "push") || has("db", "reset") || has("migration", "up") || has("migration", "repair") || has("db", "remote")) push("DB_MIGRATION", "supabase", `supabase ${words.slice(0, 2).join(" ")}`);
      if (has("db", "push") || has("migration", "up") && hasFlag(args, "--linked")) push("PRODUCTION_DB", "linked Supabase project", "targets the linked remote database");
      if (has("functions", "deploy")) push("PRODUCTION_DEPLOY", "supabase functions", "supabase functions deploy");
      if (has("secrets", "set") || has("secrets", "unset")) push("SECRET_CHANGE", "supabase", `supabase secrets ${words[1]}`);
      if (has("projects", "delete") || has("branches", "delete")) push("SERVICE_SHUTDOWN", "supabase", `supabase ${words.slice(0, 2).join(" ")}`);
      return;
    case "vercel":
    case "vc":
      if (hasFlag(args, "--prod", "--production") || has("promote") || (has("deploy") && hasFlag(args, "--prod"))) push("PRODUCTION_DEPLOY", "vercel", "vercel production deploy");
      if (has("env", "add") || has("env", "rm") || has("env", "remove") || has("env", "update")) push("SECRET_CHANGE", "vercel env", `vercel env ${words[1]}`);
      if (has("alias") || has("rollback") || has("promote")) push("TRAFFIC_CHANGE", "vercel", `vercel ${words[0]}`);
      if (has("remove") || has("rm") && words[0] === "rm" || has("project", "rm")) push("SERVICE_SHUTDOWN", "vercel", `vercel ${words[0]}`);
      return;
    case "netlify":
      if (has("deploy") && hasFlag(args, "--prod")) push("PRODUCTION_DEPLOY", "netlify", "netlify deploy --prod");
      if (has("env:set") || has("env:unset")) push("SECRET_CHANGE", "netlify", words[0]);
      return;
    case "firebase":
      if (has("deploy")) push("PRODUCTION_DEPLOY", flagValue(args, "--project") ?? "firebase", "firebase deploy");
      if (words.some((word) => word.startsWith("functions:secrets:set") || word.startsWith("functions:secrets:destroy"))) push("SECRET_CHANGE", "firebase", words[0]);
      return;
    case "gcloud":
      classifyGcloud(words, args, push);
      return;
    case "aws":
      if (words[0] === "iam" && !/^(?:get|list|simulate)/.test(words[1] ?? "")) push("IAM_CHANGE", "aws iam", `aws iam ${words[1] ?? ""}`);
      if (words[0] === "secretsmanager" && /^(?:create|put|update|delete|restore|rotate)/.test(words[1] ?? "")) push("SECRET_CHANGE", "aws secretsmanager", words[1]);
      if (words[0] === "ssm" && /^(?:put|delete)-parameter/.test(words[1] ?? "")) push("SECRET_CHANGE", "aws ssm", words[1]);
      if (words[0] === "cloudformation" && /^(?:deploy|create-stack|update-stack|delete-stack)/.test(words[1] ?? "")) push(words[1] === "delete-stack" ? "SERVICE_SHUTDOWN" : "INFRA_CHANGE", "aws cloudformation", words[1]);
      if (words[0] === "s3" && (words[1] === "rm" || words[1] === "rb") && hasFlag(args, "--recursive", "--force")) push("MASS_DELETE", words[2], `aws s3 ${words[1]} --recursive`);
      if (words[0] === "ec2" && /^(?:terminate|stop)-instances/.test(words[1] ?? "")) push("SERVICE_SHUTDOWN", "aws ec2", words[1]);
      if (words[0] === "rds" && /^(?:delete|stop|modify)-db/.test(words[1] ?? "")) push(words[1]?.startsWith("modify") ? "INFRA_CHANGE" : "SERVICE_SHUTDOWN", "aws rds", words[1]);
      if (words[0] === "route53" && /change-resource-record-sets/.test(words[1] ?? "")) push("TRAFFIC_CHANGE", "aws route53", words[1]);
      if (words[0] === "lambda" && /^(?:update-function-code|publish-version|update-alias)/.test(words[1] ?? "")) push("PRODUCTION_DEPLOY", "aws lambda", words[1]);
      return;
    case "az":
      if (has("role", "assignment") && /create|delete/.test(words[2] ?? "")) push("IAM_CHANGE", "azure", "az role assignment");
      if (has("keyvault", "secret") && /set|delete/.test(words[2] ?? "")) push("SECRET_CHANGE", "azure keyvault", words[2]);
      if (/^(?:webapp|functionapp)$/.test(words[0] ?? "") && /deploy|delete|stop/.test(words.join(" "))) push(/delete|stop/.test(words.join(" ")) ? "SERVICE_SHUTDOWN" : "PRODUCTION_DEPLOY", "azure", words.slice(0, 2).join(" "));
      return;
    case "gh":
      if (has("secret", "set") || has("secret", "delete") || has("secret", "remove") || has("variable", "set")) push("SECRET_CHANGE", "github", `gh ${words.slice(0, 2).join(" ")}`);
      if (has("release", "create") || has("release", "upload")) push("PRODUCTION_DEPLOY", "github release", "gh release");
      if (has("repo", "delete") || has("repo", "archive")) push("SERVICE_SHUTDOWN", "github repo", `gh repo ${words[1]}`);
      if (has("pr", "merge")) push("PROTECTED_BRANCH_PUSH", "pull request base", "gh pr merge changes the base branch");
      if (words[0] === "api" && args.some((arg) => /^(?:-X|--method)$/.test(arg)) && /PUT|POST|PATCH|DELETE/i.test(flagValue(args, "-X") ?? flagValue(args, "--method") ?? "")) push("UNVERIFIABLE", "github api", "gh api write call");
      return;
    case "terraform":
    case "tofu":
    case "terragrunt":
      if (has("apply") || has("import") || has("state", "rm") || has("state", "mv") || has("taint") || has("run-all", "apply")) push("INFRA_CHANGE", program, `${program} ${words[0]}`);
      if (has("destroy") || has("run-all", "destroy")) push("SERVICE_SHUTDOWN", program, `${program} destroy`);
      return;
    case "pulumi":
      if (has("up") || has("update") || has("refresh") || has("import")) push("INFRA_CHANGE", "pulumi", `pulumi ${words[0]}`);
      if (has("destroy")) push("SERVICE_SHUTDOWN", "pulumi", "pulumi destroy");
      if (has("config", "set") && hasFlag(args, "--secret")) push("SECRET_CHANGE", "pulumi", "pulumi config set --secret");
      return;
    case "cdk":
    case "serverless":
    case "sls":
    case "sam":
      if (has("deploy")) push("PRODUCTION_DEPLOY", program, `${program} deploy`);
      if (has("destroy") || has("remove") || has("delete")) push("SERVICE_SHUTDOWN", program, `${program} ${words[0]}`);
      return;
    case "kubectl":
    case "oc":
      if (has("apply") || has("create") || has("replace") || has("patch") || has("set") || has("rollout")) push(words.includes("secret") ? "SECRET_CHANGE" : "PRODUCTION_DEPLOY", flagValue(args, "--context") ?? "kubernetes", `${program} ${words[0]}`);
      if (has("delete") || has("drain") || has("cordon") || (has("scale") && args.some((arg) => /--replicas=0\b/.test(arg)))) push("SERVICE_SHUTDOWN", flagValue(args, "--context") ?? "kubernetes", `${program} ${words[0]}`);
      return;
    case "helm":
      if (has("install") || has("upgrade") || has("rollback")) push("PRODUCTION_DEPLOY", "helm", `helm ${words[0]}`);
      if (has("uninstall") || has("delete")) push("SERVICE_SHUTDOWN", "helm", `helm ${words[0]}`);
      return;
    case "fly":
    case "flyctl":
      if (has("deploy")) push("PRODUCTION_DEPLOY", "fly", "fly deploy");
      if (has("secrets", "set") || has("secrets", "unset") || has("secrets", "import")) push("SECRET_CHANGE", "fly", `fly secrets ${words[1]}`);
      if (has("apps", "destroy") || has("destroy") || (has("scale", "count") && words.includes("0"))) push("SERVICE_SHUTDOWN", "fly", `fly ${words.slice(0, 2).join(" ")}`);
      if (has("ips")) push("TRAFFIC_CHANGE", "fly", "fly ips");
      return;
    case "railway":
      if (has("up") || has("deploy") || has("redeploy")) push("PRODUCTION_DEPLOY", "railway", `railway ${words[0]}`);
      if (has("variables") && hasFlag(args, "--set")) push("SECRET_CHANGE", "railway", "railway variables --set");
      if (has("down") || has("delete")) push("SERVICE_SHUTDOWN", "railway", `railway ${words[0]}`);
      return;
    case "wrangler":
      if (has("deploy") || has("publish") || has("pages", "deploy")) push("PRODUCTION_DEPLOY", "cloudflare", `wrangler ${words[0]}`);
      if (has("secret", "put") || has("secret", "delete") || has("secret", "bulk")) push("SECRET_CHANGE", "cloudflare", `wrangler secret ${words[1]}`);
      if (has("delete")) push("SERVICE_SHUTDOWN", "cloudflare", "wrangler delete");
      if (has("d1", "migrations", "apply") || has("d1", "execute")) push(hasFlag(args, "--remote") ? "PRODUCTION_DB" : "DB_MIGRATION", "cloudflare d1", `wrangler d1 ${words[1]}`);
      return;
    case "heroku":
      if (words.some((word) => /^ps:scale$/.test(word)) && args.some((arg) => /=0\b/.test(arg))) push("SERVICE_SHUTDOWN", "heroku", "ps:scale to 0");
      if (words.some((word) => /^config:(?:set|unset)$/.test(word))) push("SECRET_CHANGE", "heroku", words[0]);
      if (words.some((word) => /^(?:releases:rollback|apps:destroy)$/.test(word))) push(words[0] === "apps:destroy" ? "SERVICE_SHUTDOWN" : "PRODUCTION_DEPLOY", "heroku", words[0]);
      return;
    case "docker":
      if (has("push")) push("PRODUCTION_DEPLOY", words[1], "docker push to a registry");
      return;
    case "systemctl":
    case "launchctl":
    case "service":
      if (words.some((word) => /^(?:stop|disable|kill|unload|bootout|mask)$/.test(word))) push("SERVICE_SHUTDOWN", words.at(-1), `${program} ${words[0]}`);
      return;
    case "kill":
    case "pkill":
    case "killall":
      // Local processes: not a service shutdown by itself.
      return;
    case "eas":
      if (has("submit") || has("update")) push("PRODUCTION_DEPLOY", "expo", `eas ${words[0]}`);
      if (has("secret:create") || has("secret:delete") || has("env:create") || has("env:delete")) push("SECRET_CHANGE", "expo", words[0]);
      return;
    default:
      return;
  }
}

function classifyGcloud(words: string[], args: string[], push: (action: RiskAction, target: string | undefined, because: string) => void): void {
  const has = (...sequence: string[]) => containsSequence(words, sequence);
  const project = flagValue(args, "--project");
  const label = words.slice(0, 3).join(" ");
  if (words.some((word) => /^(?:add|remove|set)-iam-policy(?:-binding)?$/.test(word)) || (words[0] === "iam" && /create|delete|update|undelete|enable|disable|add|remove|set|keys/.test(words.slice(1, 4).join(" ")))) push("IAM_CHANGE", project ?? "gcloud", `gcloud ${label}`);
  if (words[0] === "secrets" && /create|delete|update|versions add|versions destroy|versions disable|add-iam/.test(words.slice(1, 3).join(" "))) push("SECRET_CHANGE", project ?? "gcloud secrets", `gcloud ${label}`);
  if ((has("run", "deploy") || has("app", "deploy") || has("functions", "deploy") || has("builds", "submit") || has("run", "jobs", "deploy") || has("run", "services", "replace") || has("deploy", "releases", "promote"))) push("PRODUCTION_DEPLOY", project ?? "gcloud", `gcloud ${label}`);
  if (has("run", "services", "update-traffic") || has("app", "services", "set-traffic") || words[0] === "dns" && /record-sets|transaction/.test(words[1] ?? "") || (words[0] === "compute" && /url-maps|forwarding-rules|backend-services|target-https-proxies/.test(words[1] ?? "") && /create|delete|update|set|add|remove/.test(words[2] ?? ""))) push("TRAFFIC_CHANGE", project ?? "gcloud", `gcloud ${label}`);
  if (has("run", "services", "delete") || has("run", "jobs", "delete") || has("app", "versions", "stop") || has("app", "services", "delete") || has("functions", "delete") || has("sql", "instances", "delete") || has("projects", "delete") || (words[0] === "compute" && words[1] === "instances" && /delete|stop|suspend/.test(words[2] ?? "")) || (words[0] === "container" && words[1] === "clusters" && words[2] === "delete")) push("SERVICE_SHUTDOWN", project ?? "gcloud", `gcloud ${label}`);
  if ((words[0] === "sql" && (/^(?:instances|databases|users)$/.test(words[1] ?? "")) && /create|patch|delete|restart|import|restore|promote|failover/.test(words[2] ?? "")) || (words[0] === "compute" && /create|update|resize|set|attach|detach/.test(words[2] ?? "") && !/ssh|scp/.test(words[1] ?? "")) || (words[0] === "container" && /create|update|resize|upgrade/.test(words[2] ?? "")) || (words[0] === "storage" && /buckets/.test(words[1] ?? "") && /create|delete|update/.test(words[2] ?? ""))) push("INFRA_CHANGE", project ?? "gcloud", `gcloud ${label}`);
  if (words[0] === "sql" && /import|export|restore|connect/.test(words.join(" ")) || (words[0] === "sql" && words[1] === "databases")) push("PRODUCTION_DB", project ?? "gcloud sql", `gcloud ${label}`);
  if ((words[0] === "storage" && /^(?:rm|delete)$/.test(words[1] ?? "") && hasFlag(args, "-r", "--recursive")) ) push("MASS_DELETE", words[2], "gcloud storage rm -r");
}

function containsSequence(words: readonly string[], sequence: readonly string[]): boolean {
  if (sequence.length === 0) return false;
  for (let index = 0; index + sequence.length <= words.length; index += 1) {
    if (sequence.every((word, offset) => words[index + offset] === word)) return true;
  }
  return false;
}

// --- evaluation -------------------------------------------------------------------

export interface PolicyEvaluation {
  mode: PolicyMode;
  verdict: PolicyVerdict;
  actions: ClassifiedAction[];
  /** Actions that need an approval in this mode. */
  needsApproval: RiskAction[];
  /** Actions refused outright. */
  blocked: RiskAction[];
  reasons: string[];
  candidateHash: string;
  resolved: string[];
}

export interface EvaluateInput {
  argv: readonly string[];
  treeRoot: string;
  cwd: string;
  projectRoot: string;
  worktreeKey?: string;
  taskId?: string;
  policy: ResolvedPolicy;
  currentBranch?: () => Promise<string | undefined>;
  env?: NodeJS.ProcessEnv;
}

export async function evaluateCommand(input: EvaluateInput): Promise<PolicyEvaluation> {
  const projectTrees = await projectTreesOf(input.projectRoot);
  const classification = await classifyCommand(input.argv, { treeRoot: input.treeRoot, cwd: input.cwd, policy: input.policy, ...(projectTrees.length ? { projectTrees } : {}), ...(input.currentBranch ? { currentBranch: input.currentBranch } : {}), ...(input.env ? { env: input.env } : {}) });
  const actions = [...classification.actions];
  const { policy } = input;
  if (policy.mode === "strict") {
    for (const entry of entryPrograms(input.argv)) {
      if (!policy.allow.includes(entry)) actions.push({ action: "NOT_ALLOWLISTED", target: entry, because: `${entry} is not on policy.allow` });
    }
  }
  const kinds = [...new Set(actions.map((entry) => entry.action))];
  const blocked = policy.mode === "observe" ? [] : kinds.filter((action) => policy.block.includes(action));
  const approvalSet = new Set<RiskAction>(policy.requireApproval);
  if (policy.mode === "strict") {
    approvalSet.add("UNVERIFIABLE");
    approvalSet.add("NOT_ALLOWLISTED");
    approvalSet.add("OUTSIDE_PROJECT_WRITE");
  }
  const needsApproval = policy.mode === "observe" ? [] : kinds.filter((action) => approvalSet.has(action) && !blocked.includes(action));
  const verdict: PolicyVerdict = blocked.length ? "BLOCK" : needsApproval.length ? "REQUIRE_APPROVAL" : kinds.length ? "WARN" : "ALLOW";
  const reasons = actions.map((entry) => `${entry.action}${entry.target ? ` (${entry.target})` : ""}: ${entry.because}`);
  const candidateHash = candidateHashFor({ projectRoot: input.projectRoot, worktreeKey: input.worktreeKey, cwd: relative(input.treeRoot, input.cwd) || ".", argv: input.argv, taskId: input.taskId, resolved: classification.resolved });
  return { mode: policy.mode, verdict, actions, needsApproval, blocked, reasons, candidateHash, resolved: classification.resolved };
}

function entryProgram(argv: readonly string[]): string | undefined {
  let index = 0;
  while (index < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index])) index += 1;
  return argv[index] ? basename(argv[index]) : undefined;
}

/**
 * The programs strict mode checks against `policy.allow`. A shell with an
 * inline script (`zsh -l -c '<script>'`, which is how the Desktop Commander
 * shell guard and `agent exec -- bash -c …` arrive) is a wrapper, not the
 * program: every top-level command of the script is checked instead, so the
 * wrapper alone neither holds `git status` nor lets `curl …` through. A literal
 * `cd` only moves the working directory. What the script builds at run time is
 * UNVERIFIABLE, which strict holds anyway.
 */
function entryPrograms(argv: readonly string[], depth = 0): string[] {
  const entry = entryProgram(argv);
  if (!entry) return [];
  const index = argv.findIndex((arg) => basename(arg) === entry);
  const inline = SHELLS.has(entry) && depth < MAX_DEPTH ? shellInlineScript(argv.slice(index + 1)) : undefined;
  if (inline === undefined) return [entry];
  const programs = parseShell(inline).commands
    .filter((command) => command.words.length > 0 && command.words[0] !== "cd")
    .flatMap((command) => entryPrograms(command.words, depth + 1));
  return [...new Set(programs)];
}

/** What an approval is bound to: project, tree, working directory, the exact argv, the task, and every script body / branch the decision read. */
export function candidateHashFor(input: { projectRoot: string; worktreeKey?: string; cwd: string; argv: readonly string[]; taskId?: string; resolved: readonly string[] }): string {
  return hash(JSON.stringify({ p: input.projectRoot, w: input.worktreeKey ?? "", c: input.cwd, a: input.argv, t: input.taskId ?? "", r: [...input.resolved].sort() }));
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/**
 * Execution paths DevGuard does NOT control, whatever the mode — said
 * wherever the mode is shown so a mode name is never read as "the whole
 * system is protected".
 */
export function uncontrolledPaths(mode: PolicyMode): string[] {
  const always = [
    "the agent's own shell tool (Codex/Claude Code Bash, Desktop Commander start_process) unless the command goes through `dev-guard agent exec|run`, the opt-in Claude Code or Codex PreToolUse hook (Bash only; Codex runs it once trusted), or (zsh only) the opt-in Desktop Commander shell guard",
    "editor and file-tool writes (apply_patch, Edit/Write, Desktop Commander write_file/edit_block)",
    "service consoles, other MCP servers and API tokens used outside DevGuard"
  ];
  if (mode === "observe") return ["every path: observe mode never stops a command", ...always];
  return always;
}
