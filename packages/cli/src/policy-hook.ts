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
 */

interface PreToolUseInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { command?: unknown };
}

type Decision = "allow" | "deny" | "ask";

export interface HookAnswer {
  decision?: Decision;
  reason?: string;
}

export async function evaluateClaudePreTool(input: PreToolUseInput, options: { env?: NodeJS.ProcessEnv } = {}): Promise<HookAnswer> {
  if (input.tool_name !== "Bash" || typeof input.tool_input?.command !== "string" || !input.tool_input.command.trim()) return {};
  const cwd = await realpath(resolve(input.cwd ?? process.cwd())).catch(() => resolve(input.cwd ?? process.cwd()));
  const context = await resolveExecutionContext(cwd).catch(() => undefined);
  if (!context) return {};
  const project = context.projectRoot;
  const policy = await loadPolicy(project);
  const tree = context.execution?.absPath ?? project;
  const runtime = await readRuntimeState(project);
  const open = (await resolveCurrentTaskState(project, runtime)).open;
  const taskId = open ? runtime.sessionId : undefined;
  const argv = ["bash", "-c", input.tool_input.command];
  const evaluation = await evaluateCommand({ argv, treeRoot: await realpath(tree).catch(() => tree), cwd, projectRoot: project, ...(context.execution ? { worktreeKey: context.execution.key } : {}), ...(taskId ? { taskId } : {}), policy, ...(options.env ? { env: options.env } : {}) });
  if (evaluation.verdict === "ALLOW") return {};
  const command = displayCommand([input.tool_input.command]);
  const worktree = context.execution?.path;
  const record = (enforced: boolean, approvalId?: string) => recordPolicyDecision(project, { taskId, evaluation, enforced, command, path: "claude-pretool", ...(approvalId ? { approvalId } : {}), ...(worktree ? { worktree } : {}) }).catch(() => undefined);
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
  if (policy.mode === "guard") {
    await record(true);
    return { decision: "ask", reason: `DevGuard policy (guard): ${evaluation.needsApproval.join(", ")} — ${evaluation.reasons.join("; ")}. Approve only if you intended this.` };
  }
  const requested = await requestApproval(project, { taskId, evaluation, command, cwd: relative(await realpath(tree).catch(() => tree), cwd) || ".", ...(worktree ? { worktree } : {}) });
  await record(true, requested.approval.approvalId);
  return {
    decision: "deny",
    reason: `DevGuard policy (strict) needs the user's approval for ${evaluation.needsApproval.join(", ")}: ${evaluation.reasons.join("; ")}. Ask the user to run in their own terminal: dev-guard approval grant ${requested.approval.approvalId} — then run exactly the same command again. Do not try to approve it yourself.`
  };
}

export async function runHook(args: string[]): Promise<void> {
  const [kind] = args;
  if (kind === "dc-shell") {
    const { runDcShellHook } = await import("./dc-shell-guard.js");
    await runDcShellHook(args.slice(1));
    return;
  }
  if (kind !== "claude-pretool") {
    process.stderr.write("Usage: dev-guard hook claude-pretool | dc-shell start|end   (agent hooks DevGuard installs; not for direct use)\n");
    process.exitCode = 2;
    return;
  }
  let answer: HookAnswer;
  try {
    const raw = await readStdin(1024 * 1024);
    answer = await evaluateClaudePreTool(JSON.parse(raw || "{}") as PreToolUseInput);
  } catch (error) {
    // Never crash Claude Code's tool call; with a policy active, hand the decision to the user.
    answer = { decision: "ask", reason: `DevGuard policy hook could not evaluate this command (${error instanceof Error ? error.message : String(error)}); confirm it yourself.` };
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
