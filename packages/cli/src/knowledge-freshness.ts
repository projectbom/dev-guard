/**
 * Project Knowledge freshness (0.15).
 *
 * Project Knowledge (pages, APIs, database, commands, workspace layout) is
 * regenerated when its fingerprint changes — but before 0.15 only at watch
 * start, and a persistent watch (launchd) runs for days. It also describes
 * the main checkout only: when the team's work lands in clones, linked
 * worktrees and the upstream branch while the main checkout stays behind,
 * Knowledge is "fresh" for a tree nobody edits.
 *
 * Assessment (read-only; local refs only, never a fetch):
 *  - fingerprintStale: the main checkout's structure or manifests changed
 *    since generation → the watch regenerates it (same step as at start);
 *  - behindUpstream: commits on the checkout's upstream it does not have;
 *  - ageDays: how old the generation is.
 * A stale or lagging Knowledge is reported (prepare_task_context warning,
 * status), never silently trusted; regeneration only ever replaces
 * DevGuard's own generated files, and a failed one keeps the previous.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getProjectKnowledgeRefreshStatus, readProjectKnowledge } from "./knowledge.js";
import type { ProjectFileList } from "./project-files.js";

const execFileAsync = promisify(execFile);

export interface KnowledgeFreshness {
  exists: boolean;
  generatedAt?: string;
  ageDays?: number;
  fingerprintStale: boolean;
  staleInputs: string[];
  /** Upstream commits the main checkout does not have (undefined: no upstream or git unavailable). */
  behindUpstream?: number;
  upstream?: string;
}

/** How far behind its upstream branch the checkout at `root` is, from local refs (no fetch). */
export async function behindUpstream(root: string): Promise<{ upstream: string; behind: number } | undefined> {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  try {
    const { stdout: upstream } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd: root, env, timeout: 3000 });
    const { stdout: count } = await execFileAsync("git", ["rev-list", "--count", "HEAD..@{upstream}"], { cwd: root, env, timeout: 5000 });
    const behind = Number(count.trim());
    return Number.isFinite(behind) && upstream.trim() ? { upstream: upstream.trim(), behind } : undefined;
  } catch {
    return undefined;
  }
}

/** `checkFingerprint: false` (prepare_task_context's hot path): age and upstream lag only; the watch checks the fingerprint. */
export async function assessKnowledgeFreshness(root: string, options: { enumeration?: ProjectFileList; now?: number; checkFingerprint?: boolean } = {}): Promise<KnowledgeFreshness> {
  const now = options.now ?? Date.now();
  const [knowledge, status, upstream] = await Promise.all([
    readProjectKnowledge(root).catch(() => undefined),
    options.checkFingerprint === false ? Promise.resolve(undefined) : getProjectKnowledgeRefreshStatus(root, options.enumeration).catch(() => undefined),
    behindUpstream(root)
  ]);
  const generatedAt = knowledge && typeof knowledge === "object" ? (knowledge as { generatedAt?: string }).generatedAt : undefined;
  const generated = generatedAt ? Date.parse(generatedAt) : NaN;
  return {
    exists: options.checkFingerprint === false ? Boolean(generatedAt) : Boolean(status?.exists),
    ...(generatedAt ? { generatedAt } : {}),
    ...(Number.isFinite(generated) ? { ageDays: Math.max(0, Math.floor((now - generated) / 86_400_000)) } : {}),
    fingerprintStale: Boolean(status?.exists && status.shouldGenerate),
    staleInputs: status?.exists ? status.staleFiles.slice(0, 5) : [],
    ...(upstream ? { behindUpstream: upstream.behind, upstream: upstream.upstream } : {})
  };
}

/** Threshold past which a lagging checkout is worth a warning (a handful of commits is normal between pulls). */
export const KNOWLEDGE_LAG_WARN_COMMITS = 20;

/** One warning line for prepare_task_context, or undefined when Knowledge can be trusted as is. */
export function knowledgeFreshnessWarning(freshness: KnowledgeFreshness): string | undefined {
  if (!freshness.exists) return undefined;
  if (freshness.fingerprintStale) {
    return `Project Knowledge is stale (${freshness.staleInputs.join(", ") || "project files changed"} since ${freshness.generatedAt ?? "its generation"}); the watch regenerates it — until then trust the code over its summaries.`;
  }
  if (freshness.behindUpstream !== undefined && freshness.behindUpstream >= KNOWLEDGE_LAG_WARN_COMMITS) {
    return `Project Knowledge describes the main checkout, which is ${freshness.behindUpstream} commit(s) behind ${freshness.upstream ?? "its upstream"} (local refs): if you work on a newer branch or worktree, its pages/APIs/schema may differ — read the code.`;
  }
  return undefined;
}
