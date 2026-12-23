/**
 * Which project a plugin MCP request belongs to (0.17).
 *
 * - Claude Code starts a plugin's MCP server in the project and exports
 *   CLAUDE_PROJECT_DIR (observed in Claude Code 2.1.x), so its plugin server
 *   is an ordinary `dev-guard mcp --project <dir>`: one fixed root.
 * - Codex starts a plugin's MCP server in the plugin cache directory, passes
 *   no project in its environment and offers no MCP roots (observed in Codex
 *   CLI 0.157). Every tool call carries `_meta.threadId`, and the thread's
 *   rollout records its working directory. That directory — the agent's
 *   workspace as Codex recorded it — is the root for the request.
 *   Only when no rollout exists (an ephemeral thread, a CODEX_HOME the server
 *   cannot see) does an absolute `projectRoot` argument decide, and the
 *   response then says the binding is agent-reported.
 *
 * The resolved directory is only the starting point: resolveMcpProject still
 * applies every existing rule (set-up project only, linked worktrees, no
 * independent clones, requested roots stay inside the bound directory).
 */
import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { codexThreadWorkspace, threadIdFromMeta } from "./plugin-integration.js";

const execFileAsync = promisify(execFile);

export type WorkspaceBindingSource = "codex-thread-rollout" | "projectRoot-argument";

export class WorkspaceNotObservableError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(`${message}\nFix: ${fix}`);
    this.name = "WorkspaceNotObservableError";
    this.fix = fix;
  }
}

async function gitToplevel(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeout: 3000 });
    const top = stdout.trim();
    return top ? await realpath(top).catch(() => top) : undefined;
  } catch {
    return undefined;
  }
}

/** Last binding per thread, for diagnostics (`binding` in responses is not part of the tool contract). */
export const lastCodexBinding = new Map<string, { root: string; source: WorkspaceBindingSource }>();

export function codexWorkspaceResolver(options: { sessionsDir?: string } = {}) {
  return async (extra: { _meta?: unknown } | undefined, requestedRoot: string | undefined): Promise<string> => {
    const threadId = threadIdFromMeta(extra?._meta);
    const cwd = await codexThreadWorkspace(threadId, options);
    if (cwd) {
      const top = (await gitToplevel(cwd)) ?? cwd;
      if (threadId) lastCodexBinding.set(threadId, { root: top, source: "codex-thread-rollout" });
      return top;
    }
    const requested = requestedRoot?.trim();
    if (requested && isAbsolute(requested)) {
      if (threadId) lastCodexBinding.set(threadId, { root: resolve(requested), source: "projectRoot-argument" });
      return resolve(requested);
    }
    throw new WorkspaceNotObservableError(
      threadId
        ? `DevGuard could not observe this Codex thread's workspace (no rollout found for thread ${threadId.slice(0, 8)}…, e.g. an ephemeral thread or a CODEX_HOME this server cannot see). Nothing was recorded.`
        : "DevGuard could not observe which workspace this Codex request belongs to (the request carried no thread id). Nothing was recorded.",
      "Call the tool again with `projectRoot` set to the absolute path of the project you are working in. It is then recorded as agent-reported binding."
    );
  };
}
