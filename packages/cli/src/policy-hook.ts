import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { resolveExecutionContext } from "./execution-worktree.js";
import { consumeApproval, displayCommand, loadPolicy, recordPolicyDecision, requestApproval } from "./governance.js";
import { evaluateCommand } from "./policy.js";
import { readRuntimeState, resolveCurrentTaskState } from "./runtime-state.js";

/**
 * Claude Code PreToolUse hook (`dev-guard hook claude-pretool`): the
 * project's execution policy applied to Claude Code's Bash tool, before the
 * command runs. Opt-in (`dev-guard install-hooks --agent claude-policy`).
 *
 * - observe: never answers (Claude Code decides as usual); risky commands are recorded.
 * - guard: a command that needs approval gets "ask" — Claude Code's own
 *   permission prompt asks the user. A DevGuard approval already granted
 *   for exactly that command answers "allow".
 * - strict: "deny" unless a DevGuard approval was granted for exactly that
 *   command; the denial names the approval request to grant.
 * - a policy.block action: "deny".
 *
 * Only the Bash tool passes here. Edit/Write tools, MCP tools and anything
 * Claude Code runs outside Bash are not evaluated.
 *
 * Codex has the same PreToolUse contract (`dev-guard hook codex-pretool`,
 * `install-hooks --agent codex-policy`, `.codex/hooks.json`), with two
 * differences from its documentation: "ask" is not supported, so guard holds
 * a command for a DevGuard approval like strict does; and a hook error lets
 * the tool run, so DevGuard answers nothing on an internal error.
 */

export type PreToolClient = "claude" | "codex";

interface PreToolUseInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { command?: unknown };
}

/** Codex documents `tool_input.command` without saying string or argv: both are taken. */
function commandText(command: unknown): string | undefined {
  if (typeof command === "string") return command.trim() ? command : undefined;
  if (Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === "string")) {
    return (command as string[]).map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`)).join(" ");
  }
  return undefined;
}

type Decision = "allow" | "deny" | "ask";

export interface HookAnswer {
  decision?: Decision;
  reason?: string;
}

export async function evaluateClaudePreTool(input: PreToolUseInput, options: { env?: NodeJS.ProcessEnv } = {}): Promise<HookAnswer> {
  return evaluatePreToolPolicy(input, { ...options, client: "claude" });
}

export async function evaluatePreToolPolicy(input: PreToolUseInput, options: { env?: NodeJS.ProcessEnv; client: PreToolClient }): Promise<HookAnswer> {
  const text = input.tool_name === "Bash" ? commandText(input.tool_input?.command) : undefined;
  if (!text) return {};
  const hookPath = options.client === "codex" ? "codex-pretool" : "claude-pretool";
  const cwd = await realpath(resolve(input.cwd ?? process.cwd())).catch(() => resolve(input.cwd ?? process.cwd()));
  const context = await resolveExecutionContext(cwd).catch(() => undefined);
  if (!context) return {};
  const project = context.projectRoot;
  const policy = await loadPolicy(project);
  const tree = context.execution?.absPath ?? project;
  const runtime = await readRuntimeState(project);
  const open = (await resolveCurrentTaskState(project, runtime)).open;
  const taskId = open ? runtime.sessionId : undefined;
  const argv = ["bash", "-c", text];
  const evaluation = await evaluateCommand({ argv, treeRoot: await realpath(tree).catch(() => tree), cwd, projectRoot: project, ...(context.execution ? { worktreeKey: context.execution.key } : {}), ...(taskId ? { taskId } : {}), policy, ...(options.env ? { env: options.env } : {}) });
  if (evaluation.verdict === "ALLOW") return {};
  const command = displayCommand([text]);
  const worktree = context.execution?.path;
  const record = (enforced: boolean, approvalId?: string) => recordPolicyDecision(project, { taskId, evaluation, enforced, command, path: hookPath, ...(approvalId ? { approvalId } : {}), ...(worktree ? { worktree } : {}) }).catch(() => undefined);
  if (evaluation.verdict === "WARN") {
    await record(false);
    return {};
  }
  if (evaluation.verdict === "BLOCK") {
    await record(true);
    return { decision: "deny", reason: `DevGuard policy blocks this command (${evaluation.blocked.join(", ")}): ${evaluation.reasons.join("; ")}. Only the user can change .devguard/config.json policy.block.` };
  }
  const consumed = await consumeApproval(project, { candidateHash: evaluation.candidateHash, ...(taskId ? { taskId } : {}) });
  if (consumed.ok) {
    await record(true, consumed.approval.approvalId);
    return { decision: "allow", reason: `DevGuard approval ${consumed.approval.approvalId} (granted by ${consumed.approval.granted?.approver ?? "the user"}) covers this exact command.` };
  }
  if (policy.mode === "guard" && options.client === "claude") {
    await record(true);
    return { decision: "ask", reason: `DevGuard policy (guard): ${evaluation.needsApproval.join(", ")} — ${evaluation.reasons.join("; ")}. Approve only if you intended this.` };
  }
  const requested = await requestApproval(project, { taskId, evaluation, command, cwd: relative(await realpath(tree).catch(() => tree), cwd) || ".", ...(worktree ? { worktree } : {}) });
  await record(true, requested.approval.approvalId);
  return {
    decision: "deny",
    reason: `DevGuard policy (${policy.mode}) needs the user's approval for ${evaluation.needsApproval.join(", ")}: ${evaluation.reasons.join("; ")}. Ask the user to run in their own terminal: dev-guard approval grant ${requested.approval.approvalId} — then run exactly the same command again. Do not try to approve it yourself.`
  };
}

export async function runHook(args: string[]): Promise<void> {
  const [kind] = args;
  if (kind === "dc-shell") {
    const { runDcShellHook } = await import("./dc-shell-guard.js");
    await runDcShellHook(args.slice(1));
    return;
  }
  if (kind === "plugin-stop") {
    const { runPluginStopHook } = await import("./plugin-hook.js");
    await runPluginStopHook(args.slice(1));
    return;
  }
  if (kind !== "claude-pretool" && kind !== "codex-pretool") {
    process.stderr.write("Usage: dev-guard hook claude-pretool | codex-pretool | dc-shell start|end | plugin-stop --client claude|codex   (agent hooks DevGuard installs; not for direct use)\n");
    process.exitCode = 2;
    return;
  }
  const client: PreToolClient = kind === "codex-pretool" ? "codex" : "claude";
  let answer: HookAnswer;
  try {
    const raw = await readStdin(1024 * 1024);
    answer = await evaluatePreToolPolicy(JSON.parse(raw || "{}") as PreToolUseInput, { client });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (client === "codex") {
      // Codex has no "ask"; a deny here would lock the agent out of its shell over a DevGuard fault.
      process.stderr.write(`dev-guard: the Codex policy hook could not evaluate this command (${why}); it runs unchecked.\n`);
      return;
    }
    // Never crash Claude Code's tool call; with a policy active, hand the decision to the user.
    answer = { decision: "ask", reason: `DevGuard policy hook could not evaluate this command (${why}); confirm it yourself.` };
  }
  if (answer.decision) {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: answer.decision, permissionDecisionReason: answer.reason ?? "" } })}\n`);
  }
}

function readStdin(maxBytes: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    if (process.stdin.isTTY) return resolvePromise("");
    const chunks: Buffer[] = [];
    let size = 0;
    process.stdin.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("hook payload too large"));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

export const CLAUDE_POLICY_HOOK_SCRIPT = `#!/usr/bin/env bash
# dev-guard-hook-script: claude-policy v1
# Claude Code PreToolUse (Bash): DevGuard's execution policy. Prints a
# permission decision only when the policy has one; otherwise nothing.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -f "$ROOT/packages/cli/dist/index.js" ] && grep -q '"name": "dev-guard"' "$ROOT/package.json" 2>/dev/null; then
  exec node "$ROOT/packages/cli/dist/index.js" hook claude-pretool
elif command -v dev-guard >/dev/null 2>&1; then
  exec dev-guard hook claude-pretool
else
  cat >/dev/null
  printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"DevGuard policy hook: dev-guard was not found on PATH, so this command was not evaluated. Confirm it yourself."}}'
fi
`;

export const CODEX_POLICY_HOOK_SCRIPT = `#!/usr/bin/env bash
# dev-guard-hook-script: codex-policy v1
# Codex PreToolUse (Bash): DevGuard's execution policy. Prints a permission
# decision only when the policy has one; otherwise nothing (Codex continues).
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -f "$ROOT/packages/cli/dist/index.js" ] && grep -q '"name": "dev-guard"' "$ROOT/package.json" 2>/dev/null; then
  exec node "$ROOT/packages/cli/dist/index.js" hook codex-pretool
elif command -v dev-guard >/dev/null 2>&1; then
  exec dev-guard hook codex-pretool
else
  cat >/dev/null
  echo "DevGuard policy hook: dev-guard was not found on PATH; this command was not evaluated." >&2
fi
`;
