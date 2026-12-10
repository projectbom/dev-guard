import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildAgentOverview } from "./agent-gateway.js";
import type { DevGuardMcpOptions } from "./mcp.js";
import { foldEvents, LIMITS, readProjectEvents, TASK_OUTCOME_STATUSES } from "./project-state.js";
import { processDoneEvent, readRuntimeState, recordTaskOutcome, resolveCurrentTaskState } from "./runtime-state.js";

/**
 * Tools only a remote (Streamable HTTP) DevGuard MCP session gets:
 * - session_status: read-only view of agent sessions, approvals and policy.
 * - finish_task: a remote agent has no Stop hook, so it closes its own task
 *   explicitly. Only the credential that started a task may finish it.
 * Neither runs a command or touches files outside .devguard.
 */
export function registerRemoteTools(server: McpServer, root: string, options: DevGuardMcpOptions): void {
  server.registerTool(
    "session_status",
    {
      title: "DevGuard agent sessions",
      description:
        "Read-only: the project's agent sessions (who, how connected, status, last activity), the current task, approvals waiting for the user, the execution policy mode and what it does not control. Use it to see whether another agent is working on this project before you start.",
      inputSchema: {}
    },
    async () => {
      try {
        const overview = await buildAgentOverview(root, { includeDesktopCommander: false });
        const { capabilityNotes: _notes, thisShell: _shell, ...rest } = overview;
        return { content: [{ type: "text", text: JSON.stringify(rest) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }] };
      }
    }
  );
  if (options.credential?.scope === "read") return;
  server.registerTool(
    "finish_task",
    {
      title: "Finish the DevGuard task (remote)",
      description:
        "Call once when your task ends: records its outcome (PASS, FAIL, STOPPED, BLOCKED, UNKNOWN — AGENT_REPORTED) and closes it. A remote session has no Stop hook: without this call the task stays open (a dropped connection is never treated as completed). Only the task you started over this connection can be finished.",
      inputSchema: {
        taskId: z.string().min(1).max(80).describe("The taskId prepare_task_context returned (`remote.taskId`)."),
        status: z.enum(["PASS", "FAIL", "STOPPED", "BLOCKED", "UNKNOWN"]).describe("PASS only when the objective is done; STOPPED/BLOCKED are not FAIL; UNKNOWN when it cannot be established."),
        reason: z.string().max(LIMITS.reason).optional(),
        blockedOn: z.string().max(LIMITS.blockedOn).optional(),
        nextIntent: z.string().max(LIMITS.nextIntent).optional(),
        resolves: z.array(z.string().min(1).max(120)).max(LIMITS.supersedes).optional()
      }
    },
    async ({ taskId, status, reason, blockedOn, nextIntent, resolves }) => {
      try {
        const result = await finishRemoteTask(root, options, { taskId, status, reason, blockedOn, nextIntent, resolves });
        return { ...(result.ok ? {} : { isError: true }), content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }] };
      }
    }
  );
}

export async function finishRemoteTask(
  root: string,
  options: Pick<DevGuardMcpOptions, "credential" | "transport">,
  input: { taskId: string; status: (typeof TASK_OUTCOME_STATUSES)[number]; reason?: string; blockedOn?: string; nextIntent?: string; resolves?: string[] }
): Promise<Record<string, unknown> & { ok: boolean }> {
  const runtime = await readRuntimeState(root);
  const open = (await resolveCurrentTaskState(root, runtime)).open;
  const folded = foldEvents(await readProjectEvents(root).catch(() => []));
  const task = folded.tasks.find((entry) => entry.taskId === input.taskId);
  if (!task) return { ok: false, refused: "unknown_task", error: `DevGuard has no task ${input.taskId}. Nothing was recorded.` };
  if (task.agent?.credential !== options.credential?.label || task.agent?.transport !== options.transport) {
    return { ok: false, refused: "foreign_task", error: `Task ${input.taskId} was not started over this remote credential; it was left as it is.`, next: "Finish it from the agent that started it." };
  }
  const last = task.outcomes.at(-1);
  if (task.closedAt) {
    if (last && last.status === input.status) return { ok: true, finished: false, alreadyFinished: true, taskId: input.taskId, outcome: last.status };
    return { ok: false, refused: "already_closed", error: `Task ${input.taskId} is already closed${last ? ` (${last.status})` : ""}. Nothing was recorded.` };
  }
  if (!open || runtime.sessionId !== input.taskId) {
    return { ok: false, refused: "task_replaced", taskId: input.taskId, ...(runtime.sessionId ? { currentTaskId: runtime.sessionId } : {}), error: `Task ${input.taskId} is no longer the current DevGuard task (another task started after it). Nothing was recorded, so it is not marked done.` };
  }
  await recordTaskOutcome({ root, status: input.status, reason: input.reason, blockedOn: input.blockedOn, nextIntent: input.nextIntent, resolves: input.resolves });
  const done = await processDoneEvent(root, { completionSource: "agent-finish" });
  const after = foldEvents(await readProjectEvents(root));
  const validations = after.validations
    .filter((validation) => validation.taskId === input.taskId && !validation.supersededBy && validation.binding !== "UNBOUND")
    .map((validation) => `${validation.kind} ${validation.name}: ${validation.status} (${validation.provenance})`);
  return {
    ok: true,
    finished: true,
    taskId: input.taskId,
    outcome: { status: input.status, provenance: "AGENT_REPORTED" },
    validations,
    ...(validations.length === 0 ? { validationNote: "No check was recorded for this task: its validation is NOT_RECORDED, and the outcome is the agent's word only." } : {}),
    changedFiles: (done.taskScopedChangedFiles ?? done.changedFiles).length
  };
}
