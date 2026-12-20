/**
 * Code Index admission and budget (0.15).
 *
 * The Code Index is a bounded cache of derived file metadata (tokens,
 * symbols, ranges) that ranks TARGET/CANDIDATE files. Before 0.15 only the
 * initial build honoured the file budget: every `done` then added each
 * changed file of any indexable extension, without bound. A project whose
 * tasks write evidence artifacts (release packets, captured API responses,
 * infrastructure exports — thousands of `.json` files) grew its index past
 * the 50 MB JSON safety limit; the next restart then discarded the whole
 * index and rebuilt it from scratch, losing every cached entry, and the
 * cycle started again.
 *
 * The policy, applied to the initial build, every incremental update and
 * every load:
 *  - admission by tier: SOURCE (code, SQL, shell, YAML) > DOC (Markdown) >
 *    DATA (JSON). A JSON file is admitted only when it is a manifest/config,
 *    or when it lives under a source directory (a fixture, a locale file).
 *    A JSON file anywhere else is data, not a task target the index needs.
 *  - the user's own `watch.exclude` paths (declared non-source copies and
 *    data) are never indexed either.
 *  - a file budget (`codeIndex.maxFiles`, default 2000): past it the lowest
 *    tier goes first, then the least recently updated entry. Files the
 *    current update touched are never evicted by that same update.
 *  - a size-tolerant load: an index past the generic JSON limit is read with
 *    a higher ceiling and pruned by this policy instead of being thrown away.
 *
 * Nothing here reads file contents or touches the disk: it is pure and
 * deterministic, so the same index and config always prune the same way.
 */

export type CodeIndexTier = "SOURCE" | "DOC" | "DATA";

export const CODE_INDEX_LIMITS = {
  /** Default file budget. A large monorepo (≈1,300 TS sources) fits with room for docs. */
  defaultMaxFiles: 2000,
  minMaxFiles: 200,
  maxMaxFiles: 20000,
  /** Per-root share in the initial build is at least this many files. */
  minPerRoot: 300,
  /** An index file past the generic JSON limit is still read (then pruned) up to this size. */
  loadCeilingBytes: 512 * 1024 * 1024
} as const;

const TIER_RANK: Record<CodeIndexTier, number> = { SOURCE: 0, DOC: 1, DATA: 2 };

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|sql|sh|ya?ml)$/i;
const DOC_EXT = /\.mdx?$/i;
const JSON_EXT = /\.json$/i;

/** Manifests and tool configuration: real task targets wherever they live. */
const CONFIG_JSON = /(^|\/)(package|tsconfig(?:\.[\w-]+)?|jsconfig|composer|turbo|nx|lerna|deno|vercel|app|firebase|renovate|biome|components|\.eslintrc|\.prettierrc|\.babelrc|\.swcrc)\.json$|(^|\/)[\w.-]+\.config\.json$/i;

/** Path segments that mark source code (a JSON under one is a fixture/locale/schema of that code). */
const SOURCE_SEGMENTS = new Set(["src", "lib", "app", "apps", "packages", "components", "pages", "hooks", "utils", "services", "modules", "server", "client", "test", "tests", "__tests__", "spec", "fixtures", "locales", "i18n", "schemas", "prisma", "supabase", "migrations"]);

/** The tier a file is admitted under, or undefined when it is not admitted at all. */
export function codeIndexTier(file: string): CodeIndexTier | undefined {
  if (SOURCE_EXT.test(file)) return "SOURCE";
  if (DOC_EXT.test(file)) return "DOC";
  if (!JSON_EXT.test(file)) return undefined;
  if (CONFIG_JSON.test(file)) return "SOURCE";
  const segments = file.split("/").slice(0, -1);
  return segments.some((segment) => SOURCE_SEGMENTS.has(segment)) ? "DATA" : undefined;
}

/** `codeIndex.maxFiles` from config.json, clamped; the default when absent or invalid. */
export function resolveCodeIndexMaxFiles(config: { codeIndex?: { maxFiles?: unknown } } | undefined): number {
  const raw = config?.codeIndex?.maxFiles;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return CODE_INDEX_LIMITS.defaultMaxFiles;
  return Math.min(CODE_INDEX_LIMITS.maxMaxFiles, Math.max(CODE_INDEX_LIMITS.minMaxFiles, Math.floor(raw)));
}

export interface CodeIndexEntryLike {
  path: string;
  updatedAt?: string;
}

export interface CodeIndexPolicyResult<T> {
  files: Record<string, T>;
  /** Entries no longer admitted (data JSON outside source directories, `watch.exclude` paths). */
  droppedUnadmitted: number;
  /** Admitted entries removed to fit the budget. */
  evicted: number;
  changed: boolean;
}

/**
 * Applies admission and the budget to an index's `files`. `protect`: paths
 * the caller just indexed (kept even past the budget unless they are not
 * admitted). Insertion order of kept entries is preserved.
 */
export function enforceCodeIndexPolicy<T extends CodeIndexEntryLike>(files: Record<string, T>, maxFiles: number, protect: ReadonlySet<string> = new Set(), isExcluded: (path: string) => boolean = () => false): CodeIndexPolicyResult<T> {
  const admitted: Array<{ key: string; entry: T; tier: CodeIndexTier; order: number }> = [];
  let droppedUnadmitted = 0;
  let order = 0;
  for (const [key, entry] of Object.entries(files)) {
    const path = entry?.path ?? key;
    const tier = isExcluded(path) ? undefined : codeIndexTier(path);
    if (!tier) {
      droppedUnadmitted += 1;
      continue;
    }
    admitted.push({ key, entry, tier, order: order++ });
  }
  let evicted = 0;
  let kept = admitted;
  if (admitted.length > maxFiles) {
    // Keep: protected first, then by tier, then most recently updated.
    const ranked = [...admitted].sort((a, b) => {
      const pa = protect.has(a.key) ? 0 : 1;
      const pb = protect.has(b.key) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (a.tier !== b.tier) return TIER_RANK[a.tier] - TIER_RANK[b.tier];
      const ua = a.entry?.updatedAt ?? "";
      const ub = b.entry?.updatedAt ?? "";
      if (ua !== ub) return ua < ub ? 1 : -1;
      return a.order - b.order;
    });
    const keepCount = Math.max(maxFiles, admitted.filter((item) => protect.has(item.key)).length);
    const keepKeys = new Set(ranked.slice(0, keepCount).map((item) => item.key));
    evicted = admitted.length - keepKeys.size;
    kept = admitted.filter((item) => keepKeys.has(item.key));
  }
  if (droppedUnadmitted === 0 && evicted === 0) return { files, droppedUnadmitted, evicted, changed: false };
  const next: Record<string, T> = {};
  for (const item of kept) next[item.key] = item.entry;
  return { files: next, droppedUnadmitted, evicted, changed: true };
}

/**
 * Initial-build selection: SOURCE first, then DOC, then DATA, each spread
 * across the given roots (round-robin), until the budget is used.
 * `spread(items, limit, groupOf)` is the project's round-robin sampler.
 */
export function selectInitialCodeIndexFiles(
  candidates: readonly string[],
  budget: number,
  groupOf: (file: string) => string,
  subdirSpread: (files: string[], perRoot: number) => string[],
  spread: (items: string[], limit: number, groupOf: (file: string) => string) => string[]
): string[] {
  const picked: string[] = [];
  const tiers: CodeIndexTier[] = ["SOURCE", "DOC", "DATA"];
  for (const tier of tiers) {
    const remaining = budget - picked.length;
    if (remaining <= 0) break;
    const ofTier = candidates.filter((file) => codeIndexTier(file) === tier);
    if (ofTier.length === 0) continue;
    const roots = new Set(ofTier.map(groupOf)).size || 1;
    const perRoot = Math.max(CODE_INDEX_LIMITS.minPerRoot, Math.ceil(remaining / roots));
    picked.push(...spread(subdirSpread(ofTier, perRoot), remaining, groupOf));
  }
  return picked;
}
