import { execFile } from "node:child_process";
import { access, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fromRoot } from "./fs.js";
import { devguardPaths } from "./paths.js";
import { readProjectState, readRuntimeState, recordTaskOutcome, recordUserDecision, recordValidationEvidence, threadStateForAgent } from "./runtime-state.js";
import { isContinueRequest, LIMITS } from "./project-state.js";
import { identityFromMcpContext, toOwner, type ObservedThreadIdentity } from "./thread-ownership.js";
import { LifecycleRefusal, startAgentTask } from "./agent-lifecycle.js";
import { executionByKey, resolveExecutionContext, type ExecutionWorktree } from "./execution-worktree.js";
import { mcpAttribution, reportedIdentityFromEnv } from "./agent-sessions.js";
import { registerRemoteTools } from "./remote-tools.js";
import { WorkspaceNotObservableError } from "./plugin-workspace.js";

/**
 * DevGuard's own installed version — read from the CLI package's own
 * package.json (next to dist/, resolved from this module's own location,
 * not the consumer project root `fromRoot` uses) so the MCP server never
 * reports a version string that drifts from the actual published package.
 * Falls back to "unknown" rather than crashing the MCP server if this
 * (non-critical, informational) read ever fails.
 */
async function readOwnPackageVersion(): Promise<string> {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = await readFile(join(here, "..", "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const execFileAsync = promisify(execFile);

const toolInputSchema = {
  task: z.string().min(1).describe("Current coding task. Call before searching or reading project source files. Keep any file paths the user named."),
  explicitInputs: z
    .array(z.string().min(1))
    .max(60)
    .optional()
    .describe(
      "Repository-relative files the user explicitly told you to read or use for this task (e.g. a \"read first\" / \"반드시 먼저 읽기\" list), copied verbatim — one path per entry, combining a listed directory with each file listed under it. DevGuard returns them as TARGETs with fitting ranges and folds its own suggestions around them into one read plan. Paths only, never the prompt text."
    ),
  continueCurrentTask: z
    .boolean()
    .optional()
    .describe(
      "Set true ONLY to re-fetch context for the SAME task you already called this tool for in this conversation (e.g. resuming after an interruption) — this keeps validation evidence and the task goal tied to that same task. Omit or set false (the default) every time you are starting a genuinely new task, even if its wording happens to repeat an earlier one: each new task gets its own clean lineage, so evidence/goals from a previous task never leak into it. (An identical re-send within minutes, before anything was recorded for the open task, is treated as a retry and keeps that task; the result's `lifecycle` says so.)"
    ),
  projectRoot: z.string().optional().describe("Optional project root. Defaults to the MCP server working directory."),
  workingDirectory: z
    .string()
    .optional()
    .describe(
      "Where you will edit files and run checks for this task, when that is NOT the project root: a linked Git worktree of this project (e.g. `.local/<task>/source`, or a worktree outside the project folder). Absolute or project-relative. This task's changed files, code state and checks are then that worktree's, and later DevGuard calls of this task use it without repeating it (only a PASS DevGuard did not see running needs it again). Omit when you work in the project root."
    )
};

const validationKindEnum = z.enum(["BUILD", "TYPECHECK", "TEST", "LINT", "MANUAL_QA", "RUNTIME_SMOKE", "CUSTOM"]);
const validationStatusEnum = z.enum(["PASS", "FAIL", "UNKNOWN"]);

const recordValidationInputSchema = {
  kind: validationKindEnum.describe("Category of validation evidence being recorded."),
  status: validationStatusEnum.describe(
    "PASS if you observed the check succeed, FAIL if you observed it fail, UNKNOWN only if you attempted it but could not determine the outcome. Do not call this tool at all if the check was not attempted."
  ),
  name: z.string().optional().describe("Short identifier for this evidence, e.g. 'product-api' or 'attribution'. Defaults to the kind name. Use distinct names to record multiple RUNTIME_SMOKE checks in one session."),
  command: z.string().optional().describe("The command or action actually executed, e.g. 'pnpm build' or 'curl /unit/render'."),
  exitCode: z.number().int().optional().describe("The process exit code you actually observed, if any. Do not guess or infer one — omit it if you didn't see it."),
  summary: z.string().optional().describe("One-line factual result, e.g. 'clicks 404 rows, ads/impression-click 145 rows'. No secrets or raw credentials/URLs."),
  reason: z.string().optional().describe("Root cause for FAIL/UNKNOWN, only if actually known/observed — do not guess."),
  workingDirectory: z.string().optional().describe("Where the check ran, when that is not where this task works: a linked worktree or an independent clone. Absolute or project-relative. A clone's check is recorded as the clone's, never as this project's."),
  projectRoot: z.string().optional().describe("Optional project root. Defaults to the MCP server working directory.")
};

const recordTaskOutcomeInputSchema = {
  status: z.enum(["PASS", "FAIL", "STOPPED", "BLOCKED", "UNKNOWN"]).describe(
    "PASS: the task objective was completed. FAIL: the intended work was attempted and did not meet the expected result (e.g. a test expected 200 and got 500). STOPPED: execution stopped at a designed safety/gate condition (e.g. a safety gate detected baseline drift); a defect may still be behind it, so say so in `reason` when one is. BLOCKED: work cannot continue until an external dependency, approval or prerequisite changes (e.g. a production mutation needs user approval). UNKNOWN: the outcome cannot be established reliably. Never report a deliberate STOP or a BLOCK as FAIL."
  ),
  reason: z.string().max(LIMITS.reason).optional().describe("One or two factual sentences: why this outcome. Not a report."),
  blockedOn: z.string().max(LIMITS.blockedOn).optional().describe("BLOCKED/STOPPED only: the exact dependency, approval or condition that must change."),
  nextIntent: z.string().max(LIMITS.nextIntent).optional().describe("The concrete next step this work needs, only if it is actually known. Omit rather than guess."),
  supersedes: z.array(z.string().min(1).max(120)).max(LIMITS.supersedes).optional().describe(
    "Ids this outcome replaces without having fixed them: a blocker id (blk_…) or task id from prepare_task_context `state`, or a validation identity like 'TEST::unit'."
  ),
  resolves: z.array(z.string().min(1).max(120)).max(LIMITS.supersedes).optional().describe(
    "Blocker ids (blk_…, from prepare_task_context `state`) this task actually settled. Name only what it settled: other blockers stay in force."
  ),
  projectRoot: z.string().optional().describe("Optional project root. Defaults to the MCP server working directory.")
};

const recordUserDecisionInputSchema = {
  decision: z.string().min(1).max(LIMITS.decision).describe("The user's explicit decision as one short sentence, e.g. 'Do not deploy to production.' Only what the user actually stated — never inferred from casual wording."),
  scope: z.enum(["TASK", "LINEAGE", "PROJECT"]).optional().describe("TASK: this task and its continuations. LINEAGE (default): this line of continued work. PROJECT: every later task in this project."),
  supersedes: z.array(z.string().min(1).max(64)).max(LIMITS.supersedes).optional().describe("decisionId(s) (dec_…, from prepare_task_context `state`) of earlier decisions the user explicitly replaced or revoked; releasing a hold this way brings its blocker back."),
  parks: z.array(z.string().min(1).max(64)).max(LIMITS.supersedes).optional().describe("Blocker ids (blk_…) the user explicitly put on hold. Parked work is not resolved: it stops being the current action until the user releases it."),
  verbatim: z.boolean().optional().describe("True only when `decision` is the user's exact words. Otherwise it is shown as relayed by the agent."),
  projectRoot: z.string().optional().describe("Optional project root. Defaults to the MCP server working directory.")
};

export interface DevGuardMcpOptions {
  transport: "mcp-stdio" | "mcp-http" | "mcp-tunnel";
  /**
   * stdio: the client started this process, so its environment
   * (CLAUDE_CODE_SESSION_ID) identifies the caller. Remote: never — the
   * server's own environment says nothing about who is calling.
   */
  trustProcessEnv: boolean;
  /** Remote: the credential this session authenticated with. */
  credential?: { id: string; label: string; scope: "agent" | "read" };
  /** Remote: no Stop hook exists for the caller; its tasks close only by finish_task. */
  finishByAgent?: boolean;
  /** Called with the task id each prepare started or continued. */
  onTask?: (taskId: string) => void;
  /**
   * Plugin MCP (0.17): the directory each request is bound to, decided per
   * request instead of once at start (a Codex plugin server runs in the
   * plugin cache directory; see plugin-workspace.ts). Every existing root
   * rule of resolveMcpProject still applies inside that directory.
   */
  workspaceRoot?: (extra: { _meta?: unknown } | undefined, requestedRoot: string | undefined) => Promise<string>;
}

export async function runMcpServer(root: string, extraOptions: Pick<DevGuardMcpOptions, "workspaceRoot"> = {}): Promise<void> {
  const server = buildDevGuardMcpServer(root, await readOwnPackageVersion(), { transport: "mcp-stdio", trustProcessEnv: true, ...extraOptions });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

export { readOwnPackageVersion };

/**
 * The DevGuard MCP tool set. The four stdio tools keep their names, schemas
 * and response shapes for every transport; a remote server adds only
 * `session_status` and `finish_task` (it has no Stop hook), and a read-only
 * credential gets `session_status` alone. No tool runs a shell command.
 */
export function buildDevGuardMcpServer(root: string, version: string, options: DevGuardMcpOptions): McpServer {
  const server = new McpServer({
    name: "dev-guard",
    version
  });
  const serverRootOf = async (extra: { _meta?: unknown } | undefined, requestedRoot: string | undefined): Promise<string> =>
    options.workspaceRoot ? options.workspaceRoot(extra, requestedRoot) : root;
  const callerOf = (extra: { _meta?: unknown } | undefined): ObservedThreadIdentity | undefined => (options.trustProcessEnv ? identityFromMcpContext(process.env, extra?._meta) : undefined);
  const attributionOf = (caller: ObservedThreadIdentity | undefined) =>
    mcpAttribution({ transport: options.transport, ...(caller ? { identity: caller } : {}), ...(server.server.getClientVersion() ? { clientInfo: server.server.getClientVersion() } : {}), ...(options.credential ? { credential: options.credential.label } : {}), ...(options.trustProcessEnv ? { reported: reportedIdentityFromEnv(process.env) } : {}) });
  if (options.credential?.scope === "read") {
    registerRemoteTools(server, root, options);
    return server;
  }

  server.registerTool(
    "prepare_task_context",
    {
      title: "Prepare DevGuard task context",
      description:
        "Call this once at the start of every new coding task, before searching or reading project source files — this is DevGuard's only signal that a new task has begun, so a bare call always starts a clean task lineage (see continueCurrentTask for the one exception). Pass any files the user named in `explicitInputs`. It uses the local DevGuard Code Index to return TARGET files to read first (CANDIDATE files only if the targets are not enough — never batch-read them all), source-tagged constraints, a next action, unresolved validation from the previous task, and rollover advice. Read the returned ranges before any repository-wide search, and do not also read DevGuard's markdown reports when this result is sufficient. Follow the returned rollover advice: a small related follow-up may continue in this thread while thread pressure is low; start a separate or large task in a fresh agent thread. After you run a build/test/manual check for this task, report it with record_validation_result so Quality Report/Handoff reflect real evidence.",
      inputSchema: toolInputSchema
    },
    async ({ task, explicitInputs, continueCurrentTask, projectRoot, workingDirectory }, extra) => {
      try {
        const resolved = await resolveMcpProject(await serverRootOf(extra, projectRoot), projectRoot);
        const project = resolved.root;
        const caller = callerOf(extra);
        const execution = await mcpExecution(project, resolved.execution, {
          projectRoot,
          workingDirectory,
          inherit: Boolean(continueCurrentTask) || isContinueRequest(task) ? "continuing" : "never",
          caller
        });
        // The shared agent lifecycle (agent-lifecycle.ts): the same start
        // rules and payload as the shell adapter (`dev-guard agent start`).
        // Compact, de-duplicated agent payload (see toAgentContextPayload):
        // this text is what lands in the agent's context on every task start.
        // Delivered ONCE, as text. No outputSchema is declared, so MCP does
        // not require structuredContent, and every client (Claude Code,
        // Codex) reads `content`; sending both made clients that surface
        // the whole result (Codex) receive the payload twice.
        const { payload, taskId } = await startAgentTask({
          root: project,
          task,
          explicitInputs,
          continueCurrentTask,
          caller,
          channel: "mcp",
          observeCodexOwner: options.trustProcessEnv,
          agent: attributionOf(caller),
          ...(options.finishByAgent ? { finishByAgent: true } : {}),
          ...(execution ? { execution } : {})
        });
        if (taskId) options.onTask?.(taskId);
        if (options.finishByAgent && taskId) {
          payload.remote = {
            taskId,
            finish: `This task has no Stop hook: close it with finish_task (taskId ${taskId}) when the work ends. A dropped connection leaves it open, never completed.`
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload)
            }
          ]
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(mcpErrorPayload(error), null, 2) }]
        };
      }
    }
  );

  server.registerTool(
    "record_validation_result",
    {
      title: "Record DevGuard validation evidence",
      description:
        "Call this after you actually run a build, typecheck, test, lint, manual QA step, or runtime smoke check (e.g. a real API call, DB check, or browser check) outside of DevGuard. It records the real PASS/FAIL/UNKNOWN result so the next Quality Report and Handoff reflect actual evidence instead of showing 'not recorded'. Only call this for checks you actually ran — never to report work you did not verify. Call prepare_task_context before recording validation for a new task: results are bound to the currently active DevGuard task (see the returned `taskBinding` field). A check run right after `dev-guard done` in the same thread binds to the task just closed — no need to call prepare_task_context again for it. Otherwise, if there is no active task, the evidence is recorded as UNBOUND and will not be used as current-task PASS/FAIL verification, even once a task is later declared — call prepare_task_context first, then record again. If the check ran in another directory than the task works in (a linked worktree or an independent clone), pass workingDirectory: a check only ever counts for the tree it ran in, one whose tree is not known is recorded as undetermined, and a PASS whose place was only assumed (`basis: ASSUMED`) is not counted: act on `bindingNote`. Pass the exact command you ran: DevGuard matches it against the command and exit code in your own transcript — a match is recorded as OBSERVED, anything else as AGENT_REPORTED, and a result the transcript contradicts as MISMATCH.",
      inputSchema: recordValidationInputSchema
    },
    async ({ kind, status, name, command, exitCode, summary, reason, projectRoot, workingDirectory }, extra) => {
      try {
        const resolved = await resolveMcpProject(await serverRootOf(extra, projectRoot), projectRoot);
        const project = resolved.root;
        const caller = callerOf(extra);
        const execution = await mcpExecution(project, resolved.execution, { projectRoot, inherit: "task", caller });
        const result = await recordValidationEvidence({
          root: project,
          ...(execution ? { execution } : {}),
          executionDeclared: Boolean(resolved.execution),
          ...(workingDirectory?.trim() ? { workingDirectory } : {}),
          kind,
          status,
          name,
          command,
          exitCode,
          summary,
          reason,
          source: "mcp-agent",
          caller
        });
        // During-task rollover: the thread's observed pressure rides along
        // with every validation, so the agent learns it is getting heavy
        // without any extra call. UNKNOWN when not observable.
        const thread = await threadStateForAgent(project, caller).catch(() => undefined);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                recorded: result,
                ...(thread ? { thread } : {})
              }, null, 2)
            }
          ]
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(mcpErrorPayload(error), null, 2) }]
        };
      }
    }
  );

  server.registerTool(
    "record_task_outcome",
    {
      title: "Record DevGuard task outcome",
      description:
        "Call once when a task ends (before `dev-guard done`, or right after it in the same thread) with its structured outcome: PASS, FAIL, STOPPED (a designed safety gate stopped it; a defect may still be behind it), BLOCKED (waiting on an external dependency or approval), or UNKNOWN. This is the task's current state for the next agent — not a report: keep reason/blockedOn/nextIntent to a sentence each. Pass blk_ ids this task settled in `resolves`. Recorded as AGENT_REPORTED.",
      inputSchema: recordTaskOutcomeInputSchema
    },
    async ({ status, reason, blockedOn, nextIntent, supersedes, resolves, projectRoot }, extra) => {
      try {
        const project = await resolveMcpProjectRoot(await serverRootOf(extra, projectRoot), projectRoot);
        const recorded = await recordTaskOutcome({ root: project, status, reason, blockedOn, nextIntent, supersedes, resolves, caller: callerOf(extra) });
        return { content: [{ type: "text", text: JSON.stringify(recorded) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify(mcpErrorPayload(error), null, 2) }] };
      }
    }
  );

  server.registerTool(
    "record_user_decision",
    {
      title: "Record a user decision",
      description:
        "Call when the user explicitly states a decision that must carry into later work (e.g. 'do not deploy production', 'local implementation only', 'maximum 3 correction attempts'), explicitly replaces an earlier one (pass its decisionId in `supersedes`), or holds a piece of work (pass its blk_ id in `parks`). DevGuard carries it to the next task as USER_DECISION; it does not enforce it. Never record your own inferences.",
      inputSchema: recordUserDecisionInputSchema
    },
    async ({ decision, scope, supersedes, parks, verbatim, projectRoot }, extra) => {
      try {
        const project = await resolveMcpProjectRoot(await serverRootOf(extra, projectRoot), projectRoot);
        const recorded = await recordUserDecision({ root: project, decision, scope, supersedes, parks, verbatim, caller: callerOf(extra) });
        return { content: [{ type: "text", text: JSON.stringify(recorded) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify(mcpErrorPayload(error), null, 2) }] };
      }
    }
  );

  if (options.transport === "mcp-http" || options.transport === "mcp-tunnel") registerRemoteTools(server, root, options);
  return server;
}

export interface McpRootDiagnostics {
  requestedRoot: string;
  mcpRoot: string;
  mcpRootGitToplevel?: string;
  requestedGitToplevel?: string;
  /** Short machine-readable findings, e.g. "mcp-root-not-git", "mcp-root-empty". */
  findings: string[];
}

/**
 * Wrong-root rejection with enough identity to self-diagnose (Codex opening
 * an empty sibling checkout once cost a full manual handoff). Still
 * fail-closed: DevGuard never switches to the requested root on its own.
 */
/** Root errors carry their own identity diagnostics and fix; never environment variables. */
export function mcpErrorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof McpRootError) return { error: error.message, diagnostics: error.diagnostics, next: error.fix };
  if (error instanceof LifecycleRefusal) return { error: error.message, next: error.next, ...error.details };
  if (error instanceof WorkspaceNotObservableError) return { error: error.message, next: error.fix };
  return {
    error: error instanceof Error ? error.message : String(error),
    next: "Run the MCP server from the project root or pass a projectRoot inside the configured working directory. Ensure .devguard exists and dev-guard done has generated a Code Index before relying on routed context."
  };
}

export class McpRootError extends Error {
  constructor(message: string, readonly diagnostics: McpRootDiagnostics, readonly fix: string) {
    super(message);
    this.name = "McpRootError";
  }
}

/**
 * The working tree an MCP call is about. The MCP server cannot see where the
 * agent's commands run, so:
 * - an explicit `workingDirectory` (prepare) wins — it must be a working
 *   tree of the same repository (Git common dir), wherever it lives;
 * - else the tree `projectRoot` named;
 * - else, when the caller named no tree at all, the task's own tree
 *   (`inherit: "task"`: the open task, or the task just closed for a
 *   follow-up check; `"continuing"`: a continue of the open/closed task) —
 *   a call that names no tree is never treated as a call from another tree.
 */
export async function mcpExecution(
  project: string,
  fromProjectRoot: ExecutionWorktree | undefined,
  input: { projectRoot?: string; workingDirectory?: string; inherit: "task" | "continuing" | "never"; caller?: ObservedThreadIdentity }
): Promise<ExecutionWorktree | undefined> {
  const named = input.workingDirectory?.trim();
  if (named) {
    const target = resolve(project, named);
    const context = await resolveExecutionContext(target).catch((error: unknown) => {
      throw new Error(`workingDirectory ${named}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const [contextRoot, projectReal] = await Promise.all([realpath(context.projectRoot).catch(() => context.projectRoot), realpath(project).catch(() => project)]);
    if (contextRoot !== projectReal) {
      throw new Error(`workingDirectory ${named} is not a working tree of this project's repository (it belongs to ${contextRoot}). Nothing was recorded. An independent clone (its own .git) is a separate repository: isolate work with \`git worktree add\` from this project instead. A check run in the clone can be recorded as the clone's own: pass that directory as workingDirectory to record_validation_result.`);
    }
    return context.execution;
  }
  if (fromProjectRoot || input.projectRoot?.trim() || input.inherit === "never") return fromProjectRoot;
  // Only the task's own MCP agent inherits: a shell-adapter task (its agent
  // runs `dev-guard agent` in its tree) or a task another thread owns is
  // never claimed by an MCP call that named no tree.
  const callerHash = input.caller ? toOwner(input.caller).threadIdHash : undefined;
  const sameAgent = (ownerHash: string | undefined) => !ownerHash || !callerHash || ownerHash === callerHash;
  const runtime = await readRuntimeState(project);
  const open = runtime.currentTask?.text?.trim() ? runtime.currentTask : undefined;
  let key: string | undefined;
  if (open) {
    if (open.finishBy !== "agent" && sameAgent(open.owner?.threadIdHash)) key = open.execution?.key;
  } else if (runtime.sessionId) {
    const baseline = (await readProjectState(project).catch(() => undefined))?.postCompletionBaseline;
    if (baseline?.sessionId === runtime.sessionId && baseline.finishBy !== "agent" && sameAgent(baseline.ownerThreadHash)) key = baseline.execution?.key;
  }
  return key ? executionByKey(project, key) : undefined;
}

export async function resolveMcpProjectRoot(serverRoot: string, requestedRoot?: string): Promise<string> {
  return (await resolveMcpProject(serverRoot, requestedRoot)).root;
}

/**
 * The project (ledger) root and, for a linked Git worktree of a DevGuard
 * project, the execution worktree — the same resolution as the shell
 * adapter (execution-worktree.ts). The requested directory must still be
 * inside the MCP root; the ledger root is then derived from Git, never from
 * the request.
 */
export async function resolveMcpProject(serverRoot: string, requestedRoot?: string): Promise<{ root: string; execution?: ExecutionWorktree }> {
  const configuredRoot = resolve(serverRoot);
  const candidate = resolve(configuredRoot, requestedRoot?.trim() || ".");
  const [configuredRealRoot, candidateRealRoot] = await Promise.all([
    realpath(configuredRoot).catch(() => undefined),
    realpath(candidate).catch(() => undefined)
  ]);
  if (!configuredRealRoot || !candidateRealRoot) {
    const missing = !configuredRealRoot ? configuredRoot : candidate;
    throw await rootError(
      `${!configuredRealRoot ? "The DevGuard MCP working directory" : "The requested project"} does not exist: ${missing}`,
      configuredRealRoot ?? configuredRoot,
      candidateRealRoot ?? candidate,
      "Reopen the intended project workspace, or re-register the DevGuard MCP server from that project root."
    );
  }
  const relativePath = relative(configuredRealRoot, candidateRealRoot);
  if (relativePath === ".." || relativePath.startsWith("../") || relativePath.startsWith("..\\") || isAbsolute(relativePath)) {
    throw await rootError(
      "The requested project is outside this MCP root.",
      configuredRealRoot,
      candidateRealRoot,
      "Start or re-register DevGuard MCP from the intended project root, or reopen the correct workspace. DevGuard does not switch roots automatically."
    );
  }
  if (!(await access(fromRoot(candidateRealRoot, devguardPaths.runtime)).then(() => true, () => false))) {
    const linked = await resolveExecutionContext(candidateRealRoot).catch(() => undefined);
    if (linked?.execution && linked.execution.absPath === candidateRealRoot) {
      await access(fromRoot(linked.projectRoot, devguardPaths.codeIndex)).catch(() => undefined);
      return { root: linked.projectRoot, execution: linked.execution };
    }
    // An independent clone inside the project (its own .git directory): a
    // separate repository DevGuard never records tasks for — say so, with
    // the way to keep the work attributable.
    const [cloneTop, serverTop] = await Promise.all([gitToplevel(candidateRealRoot), gitToplevel(configuredRealRoot)]);
    if (cloneTop === candidateRealRoot && serverTop && cloneTop !== serverTop) {
      throw await rootError(
        `${candidateRealRoot} is an independent Git clone inside this project (its own repository), not this project's working tree: DevGuard records tasks only for the project's main working tree and its linked worktrees. Nothing was recorded.`,
        configuredRealRoot,
        candidateRealRoot,
        "Isolate work with a linked worktree instead (`git worktree add <dir> <branch>`, then pass it as workingDirectory), or call without projectRoot to record in the project itself. The Git observer still records the clone's commits when it is a clone of this project."
      );
    }
    throw await rootError(
      `DevGuard is not set up in ${candidateRealRoot} (no ${devguardPaths.runtime}).`,
      configuredRealRoot,
      candidateRealRoot,
      "Run `dev-guard watch` (or `dev-guard setup`) in the intended project root, or reopen the correct workspace."
    );
  }
  await access(fromRoot(candidateRealRoot, devguardPaths.codeIndex)).catch(() => undefined);
  return { root: candidateRealRoot };
}

async function rootError(reason: string, mcpRoot: string, requestedRoot: string, fix: string): Promise<McpRootError> {
  const [mcpRootGitToplevel, requestedGitToplevel, mcpRootEntries] = await Promise.all([
    gitToplevel(mcpRoot),
    gitToplevel(requestedRoot),
    readdir(mcpRoot).catch(() => undefined)
  ]);
  const findings: string[] = [];
  if (!mcpRootGitToplevel) findings.push("mcp-root-not-git");
  if (mcpRootEntries && mcpRootEntries.filter((entry) => entry !== ".DS_Store").length === 0) findings.push("mcp-root-empty");
  else if (mcpRootEntries && !mcpRootEntries.includes(".devguard")) findings.push("mcp-root-has-no-devguard");
  if (mcpRootGitToplevel && requestedGitToplevel && mcpRootGitToplevel !== requestedGitToplevel) findings.push("different-git-repositories");
  if (mcpRoot !== requestedRoot && basename(mcpRoot) === basename(requestedRoot)) findings.push("same-name-sibling-checkout");
  const diagnostics: McpRootDiagnostics = {
    requestedRoot,
    mcpRoot,
    ...(mcpRootGitToplevel ? { mcpRootGitToplevel } : {}),
    ...(requestedGitToplevel ? { requestedGitToplevel } : {}),
    findings
  };
  const lines = [
    reason,
    `DevGuard MCP is bound to: ${mcpRoot}${mcpRootGitToplevel ? ` (git toplevel ${mcpRootGitToplevel})` : " (not a git repository)"}`,
    `Requested project: ${requestedRoot}${requestedGitToplevel ? ` (git toplevel ${requestedGitToplevel})` : ""}`
  ];
  if (findings.includes("mcp-root-empty")) lines.push("The MCP root directory is empty — likely a wrong or empty checkout opened as the workspace.");
  else if (findings.includes("same-name-sibling-checkout")) lines.push("The MCP root and the requested project share a name — likely a sibling checkout opened as the workspace.");
  lines.push(`Fix: ${fix}`);
  return new McpRootError(lines.join("\n"), diagnostics, fix);
}

/** Read-only `git rev-parse --show-toplevel`; undefined when not a repo or git is unavailable. */
async function gitToplevel(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeout: 3000 });
    const top = stdout.trim();
    return top ? await realpath(top).catch(() => top) : undefined;
  } catch {
    return undefined;
  }
}
