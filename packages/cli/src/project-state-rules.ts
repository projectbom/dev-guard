/**
 * Deterministic rules behind the current-state projection. Pure text and path
 * logic only — no I/O, no model, no scoring that a reader could not check by
 * hand. Each rule answers one narrow question:
 *   - does this task reference earlier work?          (strongTokens, sharedWords)
 *   - does this decision hold a piece of work?        (isHoldDecision)
 *   - can this changed file affect that check?        (classifyFile, checkCoverage)
 *   - is this check an observation of a moment?       (validationNature)
 *   - are these two runs the same logical check?      (logicalCommand, logicalName)
 * When a rule cannot decide it says so (UNKNOWN_DEPENDENCY, level UNKNOWN);
 * the projection then refuses to call the result CURRENT.
 */
import { createHash } from "node:crypto";

// --- identifiers -----------------------------------------------------------

export function blockerIdFor(taskId: string): string {
  return `blk_${createHash("sha256").update(taskId).digest("hex").slice(0, 10)}`;
}

/**
 * Identifiers specific enough that two tasks naming one are about the same
 * work: execution ids (`ex-a1-c4-20260301-resumable-07`), run tags (`r07`,
 * `a1-06`), resource numbers and digests, and CONSTANT_IDS with a digit.
 * Plain words never qualify. Lower-cased.
 */
export function strongTokens(text: string | undefined): Set<string> {
  const tokens = new Set<string>();
  if (!text) return tokens;
  const add = (pattern: RegExp, keep: (token: string) => boolean = () => true) => {
    for (const match of text.matchAll(pattern)) {
      const token = match[0].toLowerCase();
      if (keep(token)) tokens.add(token);
    }
  };
  // Hyphenated ids holding a digit; short ones are too generic ("sha-256", "top-10").
  add(/(?<![A-Za-z0-9-])[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+(?![A-Za-z0-9-])/g, (token) => /\d/.test(token) && token.length >= 12);
  add(/(?<![A-Za-z0-9-])[A-Za-z]\d-\d{2}(?![A-Za-z0-9-])/g);
  add(/(?<![A-Za-z0-9_-])[rR]\d{2}(?![A-Za-z0-9_-])/g);
  add(/(?<![A-Za-z0-9-])resume-\d+(?![A-Za-z0-9-])/g);
  add(/(?<![A-Za-z0-9])\d{9,}(?![A-Za-z0-9])/g);
  add(/(?<![A-Za-z0-9])[a-f0-9]{8,64}(?![A-Za-z0-9])/g, (token) => /\d/.test(token) && /[a-f]/.test(token));
  add(/(?<![A-Za-z0-9_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])/g, (token) => /\d/.test(token));
  return tokens;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "this", "that", "only", "after", "before", "then", "into", "not", "use", "using", "new", "all", "any", "one", "exact", "existing", "current", "task", "run", "file", "files", "check", "checks", "test", "tests", "must", "should", "will", "need", "needs",
  "승인", "금지", "실행", "작업", "확인", "검증", "수정", "기존", "최소", "별도", "결과", "증거", "요청", "현재", "다음", "이번", "대상", "완료", "유지"
]);

/** Distinctive words: ASCII words and Hangul runs without trailing particles (no stemming beyond that). */
export function distinctiveWords(text: string | undefined): Set<string> {
  const words = new Set<string>();
  if (!text) return words;
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9]+|[가-힣]{2,}/g)) {
    const word = match[0].toLowerCase().replace(/(?:으로|에서|까지|부터|와|과|를|을|이|가|은|는|의|로|에|도)$/, "");
    if (word.length >= 2 && !STOP_WORDS.has(word)) words.add(word);
  }
  return words;
}

export function intersects<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const value of a) if (b.has(value)) return true;
  return false;
}

export function overlapCount<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
  let count = 0;
  for (const value of a) if (b.has(value)) count += 1;
  return count;
}

/** A user's decision to pause work on something — parks, never resolves. */
export function isHoldDecision(text: string): boolean {
  return /보류|\b(?:on[- ]hold|hold|holds|pause[ds]?|defer(?:red|s)?|park(?:ed|s)?|suspend(?:ed|s)?)\b/i.test(text);
}

// --- files -----------------------------------------------------------------

export type FileRole =
  /** Can change what the check would report. */
  | "INPUT"
  /** Produced by running or finishing the work. */
  | "OUTPUT_ARTIFACT"
  /** A record of what was observed: reading it back cannot change the check. */
  | "OBSERVATION_EVIDENCE"
  /** Outside anything the check can reach. */
  | "UNRELATED"
  /** A dependency cannot be ruled in or out. */
  | "UNKNOWN_DEPENDENCY";

export interface WorkspacePackage {
  dir: string;
  deps: string[];
}
export type WorkspacePackages = Record<string, WorkspacePackage>;

export type CoverageLevel = "NONE" | "FILES" | "PACKAGE" | "PROJECT" | "UNKNOWN";
export interface CheckCoverage {
  level: CoverageLevel;
  /** PACKAGE: the package and its workspace dependencies. */
  dirs: string[];
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|sql|sh|bash|zsh|go|rs|java|kt|rb|php|vue|svelte|css|scss|graphql|prisma|proto)$/i;
const CONFIG_FILE = /(?:^|\/)(?:tsconfig[^/]*\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|package-lock\.json|\.env[^/]*|Dockerfile[^/]*|Makefile|requirements[^/]*\.txt|pyproject\.toml|[^/]*\.config\.[^/]+|\.eslintrc[^/]*|\.babelrc|\.npmrc)$|\.(?:ya?ml|toml|ini)$/i;
const DATA_FILE = /\.(?:md|markdown|txt|json|jsonl|csv|tsv|xlsx|xls|png|jpe?g|gif|webp|svg|pdf|html?|log|sha256|tar|gz|zip)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.[^/]+$|(?:^|\/)(?:tests?|__tests__)\/)/;
const FIXTURE_PATH = /(?:^|\/)(?:src|lib|app|tests?|__tests__|fixtures|__fixtures__|config)\//;
const EVIDENCE_PATH = /(?:^|\/)(?:evidence|reports?|logs?|screenshots?|results?|artifacts?|outputs?|out)\/|(?:^|[/_.-])(?:report|result|evidence|receipt|observation|response|intent)[^/]*\.[^/]+$/i;

export function isCodeOrConfig(file: string): boolean {
  return CODE_FILE.test(file) || CONFIG_FILE.test(file);
}

/** Path-like tokens of a validation command. */
export function commandPathTokens(command: string | undefined): string[] {
  if (!command) return [];
  return command
    .split(/[\s=]+/)
    .map((token) => token.replace(/^["'(]+|["'),;]+$/g, "").replace(/^\.\//, ""))
    .filter((token) => token && !token.startsWith("-") && !token.includes("://") && (token.includes("/") || /\.[A-Za-z0-9]{1,6}$/.test(token)));
}

function isReferenced(file: string, tokens: readonly string[]): boolean {
  for (const token of tokens) {
    const star = token.indexOf("*");
    if (star >= 0) {
      const fixed = token.slice(0, star);
      if (fixed ? file.startsWith(fixed) || file.includes(`/${fixed}`) : true) return true;
      continue;
    }
    if (file === token || file.endsWith(`/${token}`) || token.endsWith(`/${file}`) || file.startsWith(`${token}/`)) return true;
  }
  return false;
}

function isSiblingOfReferenced(file: string, tokens: readonly string[]): boolean {
  for (const token of tokens) {
    const slash = token.lastIndexOf("/");
    if (slash <= 0) continue;
    const dir = token.slice(0, slash);
    if (file.startsWith(`${dir}/`)) return true;
    // An absolute token: compare from the repository-relative side.
    const marker = file.lastIndexOf("/");
    if (marker > 0 && dir.endsWith(`/${file.slice(0, marker)}`)) return true;
  }
  return false;
}

function inDirs(file: string, dirs: readonly string[]): boolean {
  return dirs.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

/**
 * What a changed file means to one check — by its relation to the check, not
 * by extension alone: a JSON the command names is an input, the same JSON
 * written next to nothing the check uses is evidence.
 */
export function classifyFile(file: string, check: { command?: string; kind: string }, coverage: CheckCoverage, workspace?: WorkspacePackages): FileRole {
  const tokens = commandPathTokens(check.command);
  if (isReferenced(file, tokens)) return "INPUT";
  const scratch = file.startsWith(".local/") || /^\.[^/]+\//.test(file);
  const sibling = isSiblingOfReferenced(file, tokens);
  if (isCodeOrConfig(file)) {
    if (coverage.level === "FILES" && !CONFIG_FILE.test(file)) return "UNRELATED";
    // Scratch code the command does not reach is the task's tooling.
    if (scratch && !sibling) return "OUTPUT_ARTIFACT";
    if (coverage.level === "PACKAGE" && workspace && !inDirs(file, coverage.dirs)) {
      if (Object.values(workspace).some((entry) => inDirs(file, [entry.dir]))) return "UNRELATED";
    }
    return "INPUT";
  }
  // Data sitting beside a script the command runs, or among a covered
  // package's sources and fixtures, may be read by the check.
  if (sibling) return "UNKNOWN_DEPENDENCY";
  if (coverage.level === "PACKAGE" && inDirs(file, coverage.dirs) && FIXTURE_PATH.test(file)) return "UNKNOWN_DEPENDENCY";
  if (scratch) return "OUTPUT_ARTIFACT";
  if (EVIDENCE_PATH.test(file)) return "OBSERVATION_EVIDENCE";
  return DATA_FILE.test(file) ? "UNRELATED" : "UNKNOWN_DEPENDENCY";
}

const COVERED_KINDS = new Set(["TEST", "TYPECHECK", "BUILD", "LINT"]);

function closure(name: string, workspace: WorkspacePackages): string[] {
  const seen = new Set<string>();
  const walk = (current: string) => {
    if (seen.has(current) || !workspace[current]) return;
    seen.add(current);
    for (const dep of workspace[current].deps) walk(dep);
  };
  walk(name);
  return [...seen].map((entry) => workspace[entry].dir);
}

function packageForFilter(filter: string, workspace: WorkspacePackages): string | undefined {
  const value = filter.replace(/^\.\//, "").replace(/\/+$/, "");
  return Object.keys(workspace).find((name) => name === value || name.endsWith(`/${value}`) || workspace[name].dir === value || workspace[name].dir.endsWith(`/${value}`));
}

/**
 * What a check can reach beyond the files its task touched. Only runner-style
 * checks have a reach worth modelling; a package-level check covers the
 * package and its workspace dependencies, because a change to an imported
 * file changes its result even though no task-owned scope lists that file.
 */
export function checkCoverage(check: { command?: string; kind: string }, workspace?: WorkspacePackages): CheckCoverage {
  // A local script or an undescribed check is opaque: it may read anything.
  if (!COVERED_KINDS.has(check.kind)) return { level: "UNKNOWN", dirs: [] };
  const command = check.command;
  if (!command) return { level: "UNKNOWN", dirs: [] };
  const tokens = commandPathTokens(command);
  const filter = /(?:--filter|-F)[= ]\s*(\S+)/.exec(command)?.[1];
  if (filter) {
    const name = workspace ? packageForFilter(filter, workspace) : undefined;
    return name && workspace ? { level: "PACKAGE", dirs: closure(name, workspace) } : { level: "UNKNOWN", dirs: [] };
  }
  if (check.kind === "LINT" && tokens.length > 0) return { level: "FILES", dirs: [] };
  if (tokens.length > 0) {
    if (workspace) {
      const owner = Object.keys(workspace).find((name) => tokens.some((token) => inDirs(token, [workspace[name].dir])));
      if (owner) return { level: "PACKAGE", dirs: closure(owner, workspace) };
    }
    return { level: "UNKNOWN", dirs: [] };
  }
  return { level: "PROJECT", dirs: [] };
}

/** A later change this check's coverage reaches: "stale" proves it, "uncertain" cannot rule it out. */
export function coverageEffect(file: string, check: { command?: string; kind: string }, coverage: CheckCoverage, workspace?: WorkspacePackages): "stale" | "uncertain" | undefined {
  if (!isCodeOrConfig(file) || coverage.level === "NONE" || coverage.level === "FILES") return undefined;
  if (file.startsWith(".local/") || /^\.[^/]+\//.test(file)) return undefined;
  // A targeted test run is not affected by a neighbouring test's file.
  if (check.kind === "TEST" && TEST_FILE.test(file) && commandPathTokens(check.command).length > 0) return undefined;
  if (coverage.level === "PROJECT") return "stale";
  if (coverage.level === "UNKNOWN") return "uncertain";
  if (inDirs(file, coverage.dirs)) return "stale";
  // Code outside every package (root `scripts/`) can still be imported by a test.
  return workspace && Object.values(workspace).some((entry) => inDirs(file, [entry.dir])) ? undefined : "uncertain";
}

// --- validation nature & identity -------------------------------------------

const REMOTE_COMMAND = /\b(?:gcloud|gsutil|bq|aws|az|kubectl|vercel|supabase|flyctl|wrangler|curl|wget|psql|execute_sql)\b|https?:\/\/|\bGET\s+\S|\blocalhost\b|\b(?:browser|chrome|dashboard|REST|DOM|CUA)\b|브라우저|대시보드/i;
/** A description of what a person or agent looked at, not a command anyone could rerun. */
const PROSE_COMMAND = /^[A-Z가-힣][^\s/=]*\s+[^\s-]/;

/**
 * POINT_IN_TIME: what a check saw in a live system at a moment (cloud API,
 * remote service, browser). Local file edits cannot invalidate it — and it is
 * never proof of the present either.
 */
export function validationNature(check: { kind: string; command?: string }): "POINT_IN_TIME" | "REPRODUCIBLE" {
  if (check.kind === "TEST" || check.kind === "TYPECHECK" || check.kind === "BUILD" || check.kind === "LINT") return "REPRODUCIBLE";
  if (!check.command?.trim()) return check.kind === "MANUAL_QA" || check.kind === "RUNTIME_SMOKE" ? "POINT_IN_TIME" : "REPRODUCIBLE";
  if (REMOTE_COMMAND.test(check.command)) return "POINT_IN_TIME";
  return (check.kind === "MANUAL_QA" || check.kind === "RUNTIME_SMOKE") && PROSE_COMMAND.test(check.command.trim()) ? "POINT_IN_TIME" : "REPRODUCIBLE";
}

const RUN_TOKENS: readonly RegExp[] = [
  /\bresumable-\d+\b/gi,
  /\bresume-\d+\b/gi,
  /\brun[-_]?\d+\b/gi,
  /\battempt[-_]?\d+\b/gi,
  /\b[rR]\d{2}\b/g,
  /\b\d{8}(?:T\d{4,6}Z?)?\b/g,
  /\b[a-f0-9]{12,64}\b/g
];

function maskRunTokens(text: string): string {
  let masked = text;
  for (const pattern of RUN_TOKENS) masked = masked.replace(pattern, "#");
  return masked;
}

/** The command with per-run identifiers masked — undefined when nothing was masked (the exact command key already covers it). */
export function logicalCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const masked = maskRunTokens(command);
  return masked !== command ? masked : undefined;
}

/** The check name without run markers and attempt suffixes. */
export function logicalName(name: string): string {
  const masked = maskRunTokens(name)
    .replace(/^#[-_]+|[-_]+#$/g, "")
    .replace(/[-_]#[-_]/g, "-")
    .replace(/[-_](?:initial|first|second|retry|rerun|before-fix|pre-fix|after-fix|post-fix|final)(?:[-_]?\d+)?$/i, "");
  return masked.toLowerCase();
}
