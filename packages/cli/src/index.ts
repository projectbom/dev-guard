#!/usr/bin/env node
import { runPrivacy } from "./privacy-scan.js";
import { existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runCheck } from "./check.js";
import { runConfigure } from "./configure.js";
import { runDashboard } from "./dashboard.js";
import { runDoctor } from "./doctor.js";
import { runInferTask } from "./infer-task.js";
import { getHookStatus, runInstallHooks, writeHookStatusReport } from "./hooks.js";
import { runInit } from "./init.js";
import { runLedger } from "./ledger-repair.js";
import { runKnowledge } from "./knowledge.js";
import { legacyDevguardWarning } from "./migration.js";
import { devguardPaths } from "./paths.js";
import { parsePromptOptions, runPrompt } from "./prompt.js";
import { runRefresh } from "./refresh.js";
import { runReport } from "./report.js";
import { runFixPrompt, runReview } from "./review.js";
import { runScan } from "./scan.js";
import { runSetup } from "./setup.js";
import { runSelf, runSelfCheck, runRecordDecision, runRecordOutcome, runRecordValidation } from "./self.js";
import { runMcpServer } from "./mcp.js";
import { runAgentCommand } from "./agent-lifecycle.js";
import { runApproval, runLease, runPolicy } from "./governance-cli.js";
import { runHook } from "./policy-hook.js";
import { runRemote } from "./remote-mcp.js";
import { runExternal } from "./external-adapters.js";
import { runTaskAI } from "./task-ai.js";
import { classifyTopLevel } from "./cli-dispatch.js";
import { readOwnPackageVersion } from "./mcp.js";
import { runTelemetry } from "./telemetry.js";
import { runUpdate } from "./update.js";
import { runWatch } from "./watch.js";
import { fromRoot } from "./fs.js";
import { currentSessionQaCount, threadStateForAgent, generateAgentBrief, generateAgentContext, generateCodeMap, generateNextClaudePrompt, generateProjectHandoff, generateReadMap, generateWorkingContext, prepareBeforeAgentContext, processDoneEvent, readHistoryRecords, readProjectState, readRuntimeState, refreshRuntimeLocale, resetRuntimeState, type CompletionSource } from "./runtime-state.js";
import { identityFromShellEnv, observeThreadPressure } from "./thread-ownership.js";
import { computeRolloverAssessment, measureResumeBundleCost } from "./rollover.js";
import { runInstallAgentInstructions } from "./install-agent-instructions.js";
import { formatStrategyFlag, getAgentStrategyReport } from "./agent-strategies.js";
import { formatWatchDashboard } from "./watch-format.js";
import { devguardTaskState, gitStatusLines, readGitObserverAssessment, readLiveGitActivity } from "./git-activity-status.js";
import { readProjectStateCache } from "./project-state.js";
import { resolveExecutionContext } from "./execution-worktree.js";
import { resolveCliRoot } from "./project-root.js";

async function main(): Promise<void> {
  const command = process.argv[2];
  // The working directory decides; an inherited INIT_CWD only re-roots from a
  // package directory up to its own workspace (see project-root.ts).
  const root = resolveCliRoot().root;

  if (!command || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log(await readOwnPackageVersion());
    return;
  }

  if (command === "--help-advanced") {
    printAdvancedHelp();
    return;
  }

  if (command === "help") {
    if (process.argv[3] === "advanced") {
      printAdvancedHelp();
    } else {
      printHelp();
    }
    return;
  }

  // Decided before any I/O: a typo, a stray flag or a command line passed as
  // one argument is a usage error that writes nothing, never a legacy task.
  const decision = classifyTopLevel(process.argv.slice(2));
  if (decision.kind === "error") {
    process.stderr.write(`${decision.message}\n`);
    process.exitCode = decision.exitCode;
    return;
  }

  // Arguments after `--` belong to a wrapped command (`dev-guard agent run -- <cmd>`).
  const ownArgs = process.argv.indexOf("--") === -1 ? process.argv.slice(3) : process.argv.slice(3, process.argv.indexOf("--"));
  if (ownArgs.some((arg) => arg === "--help" || arg === "-h")) {
    printHelp();
    return;
  }

  if (command === "setup") {
    await runSetup(root, process.argv.slice(3));
    return;
  }

  // A linked Git worktree of a DevGuard project has no state of its own:
  // these commands would create a second `.devguard` there. The worktree-
  // aware path is `dev-guard agent start|run|finish` (or the MCP tools).
  if (command === "done" || command === "record-validation" || command === "record-outcome" || command === "record-decision") {
    const hasOwnState = existsSync(join(root, ".devguard", "runtime.json"));
    const linked = hasOwnState ? undefined : await resolveExecutionContext(root).catch(() => undefined);
    if (linked?.execution) {
      process.stderr.write(
        `dev-guard ${command}: ${linked.execution.absPath} is a linked Git worktree of the DevGuard project ${linked.projectRoot}. Nothing was recorded (no .devguard is created in a worktree).\n` +
          "Use `dev-guard agent run -- <check>` / `dev-guard agent finish --status <...>` here: they record to the project's ledger, bound to this worktree.\n"
      );
      process.exitCode = 2;
      return;
    }
  }

  if (command === "init") {
    await runInit(root);
    return;
  }

  if (command === "done") {
    await runDone(root);
    return;
  }

  if (command === "handoff") {
    await runHandoff(root);
    return;
  }

  if (command === "mcp") {
    // `--project <dir>` (relative to the working directory): for clients
    // that start the server from their own directory.
    const projectIndex = process.argv.indexOf("--project", 3);
    const projectOption = projectIndex !== -1 ? process.argv[projectIndex + 1] : undefined;
    // `--workspace claude|codex` (0.17): started by the DevGuard agent
    // plugin, which cannot name the project itself (see plugin-workspace.ts).
    const workspaceIndex = process.argv.indexOf("--workspace", 3);
    const workspace = workspaceIndex !== -1 ? process.argv[workspaceIndex + 1] : undefined;
    const { checkPluginProtocol, isPluginClient } = await import("./plugin-integration.js");
    const protocolProblem = checkPluginProtocol(process.argv);
    if (protocolProblem) {
      console.error(`dev-guard mcp: ${protocolProblem} Nothing was run or written.`);
      process.exitCode = 2;
      return;
    }
    if (workspace !== undefined && !isPluginClient(workspace)) {
      console.error(`dev-guard mcp: --workspace must be claude or codex (got ${workspace}). Nothing was run or written.`);
      process.exitCode = 2;
      return;
    }
    const claudeProjectDir = workspace === "claude" && !projectOption ? process.env.CLAUDE_PROJECT_DIR?.trim() : undefined;
    const project = projectOption ? resolve(root, projectOption) : claudeProjectDir ? resolve(claudeProjectDir) : root;
    if ((projectOption || claudeProjectDir) && !(await stat(project).then((entry) => entry.isDirectory()).catch(() => false))) {
      console.error(`dev-guard mcp: ${projectOption ? "--project" : "CLAUDE_PROJECT_DIR"} ${project} is not a directory. Nothing was run or written.`);
      process.exitCode = 2;
      return;
    }
    if (workspace === "codex" && !projectOption) {
      const { codexWorkspaceResolver } = await import("./plugin-workspace.js");
      await runMcpServer(project, { workspaceRoot: codexWorkspaceResolver() });
      return;
    }
    await runMcpServer(project);
    return;
  }

  if (command === "knowledge") {
    await runKnowledge(root);
    return;
  }

  if (command === "install-hooks") {
    await runInstallHooks(root, process.argv.slice(3));
    return;
  }

  if (command === "install-agent-instructions") {
    await runInstallAgentInstructions(root, process.argv.slice(3));
    return;
  }

  if (command === "infer-task") {
    await runInferTask(root, process.argv.slice(3));
    return;
  }

  if (command === "status") {
    await runStatus(root);
    return;
  }

  if (command === "reset") {
    await runReset(root);
    return;
  }

  if (command === "check") {
    await runCheck(root, {
      includeContextFiles: process.argv.includes("--include-context-files"),
      local: process.argv.includes("--local")
    });
    return;
  }

  if (command === "configure" || command === "config") {
    await runConfigure(root, process.argv.slice(3));
    return;
  }

  if (command === "scan") {
    await runScan(root, process.argv.slice(3));
    return;
  }

  if (command === "refresh") {
    await runRefresh(root, process.argv.slice(3));
    return;
  }

  if (command === "watch") {
    await runWatch(root, process.argv.slice(3));
    return;
  }

  if (command === "dashboard") {
    await runDashboard(root, process.argv.slice(3));
    return;
  }

  if (command === "doctor") {
    await runDoctor(root, process.argv.slice(3));
    return;
  }

  if (command === "telemetry") {
    await runTelemetry(root);
    return;
  }

  if (command === "ledger") {
    await runLedger(root, process.argv.slice(3));
    return;
  }

  if (command === "privacy") {
    await runPrivacy(root, process.argv.slice(3));
    return;
  }

  if (command === "report") {
    await runReport(root, process.argv.slice(3));
    return;
  }

  if (command === "review") {
    await runReview(root, process.argv.slice(3));
    return;
  }

  if (command === "fix-prompt") {
    await runFixPrompt(root, process.argv.slice(3));
    return;
  }

  if (command === "update") {
    await runUpdate(root, {
      write: process.argv.includes("--write"),
      includeContextFiles: process.argv.includes("--include-context-files")
    });
    return;
  }

  if (command === "prompt") {
    await runPrompt(root, parsePromptOptions(process.argv.slice(3)));
    return;
  }

  if (command === "task-ai") {
    await runTaskAI(root, process.argv.slice(3));
    return;
  }

  if (command === "self") {
    await runSelf(root, process.argv.slice(3));
    return;
  }

  if (command === "self-check") {
    await runSelfCheck(root);
    return;
  }

  if (command === "agent") {
    await runAgentCommand(root, process.argv.slice(3));
    return;
  }

  if (command === "approval") {
    await runApproval(root, process.argv.slice(3));
    return;
  }

  if (command === "lease") {
    await runLease(root, process.argv.slice(3));
    return;
  }

  if (command === "policy") {
    await runPolicy(root, process.argv.slice(3));
    return;
  }

  if (command === "hook") {
    await runHook(process.argv.slice(3));
    return;
  }

  if (command === "remote") {
    await runRemote(root, process.argv.slice(3));
    return;
  }

  if (command === "external") {
    await runExternal(root, process.argv.slice(3));
    return;
  }

  if (command === "record-validation") {
    await runRecordValidation(root, process.argv.slice(3));
    return;
  }

  if (command === "record-outcome") {
    await runRecordOutcome(root, process.argv.slice(3));
    return;
  }

  if (command === "record-decision") {
    await runRecordDecision(root, process.argv.slice(3));
    return;
  }

  if (decision.kind === "legacy-task") {
    await runSelf(root, decision.args);
    return;
  }

  // A command in TOP_LEVEL_COMMANDS without a branch above: a dispatch bug.
  process.stderr.write(`dev-guard: ${command} is not dispatched. Nothing was run or written.\n`);
  process.exitCode = 2;
}

function printHelp(): void {
  console.log(`DevGuard

Getting Started

  cd my-project
  dev-guard watch

  The first watch prepares the project automatically (Code Index, Project
  Knowledge, MCP, agent instructions, completion hooks), opens the local
  dashboard, and starts watching. No setup step and no API key are needed.

Optional

  setup       Prepare and inspect the project without starting watch
              (CI/scripts, --dry-run to preview changes)

Other Commands

  doctor      Check setup and agent integration
  status      Show watch state, quality verdict, and next action
  configure   Configure DevGuard settings (AI is optional)
  knowledge   Regenerate Project Knowledge
  update      Preview project documentation updates

More

  dev-guard --help-advanced
`);
}

function printAdvancedHelp(): void {
  console.log(`dev-guard advanced

Configuration file: .devguard/config.json
  Edit to persist watch settings without CLI flags.

  Watch section defaults:
    {
      "watch": {
        "dashboard": true,
        "autoComplete": true,
        "autoCompleteDelay": 8,
        "stableAfter": 20,
        "poll": false,
        "depth": 8,
        "compact": false,
        "includeLockfiles": false,
        "gitObserver": true
      }
    }

  Set individual values:
    dev-guard config set watch.dashboard false
    dev-guard config set watch.autoCompleteDelay 15
    dev-guard config set watch.stableAfter 30
    dev-guard config set openaiApiKey <key>
    dev-guard config show

Watch options (all have config file equivalents):
  --manual | --no-auto       Disable auto-finalization; run done manually
  --no-auto-complete         Disable auto-finalization only (hooks still fire)
  --no-dashboard             Skip browser dashboard
  --auto-complete-delay <s>  Grace period before auto-finalize (default: 8)
  --stable-after <s>         Seconds of inactivity before "settled" (default: 20)
  --depth <n>                Chokidar recursive depth (default: 8)
  --poll                     Use filesystem polling instead of events
  --include-lockfiles        Track lockfile changes
  --compact | --ultra        Suppress per-event console output
  --no-git-observer          Do not observe Git (default: on — main + linked worktrees,
                             commits, branch switches, HEAD rewrites, uncommitted changes
                             of separate worktrees; also DEV_GUARD_GIT_OBSERVER=0 or
                             watch.gitObserver=false)
  --git-poll-interval <s>    Git Observer poll interval (default: 30)

Hooks (agent Stop Hook strategies):
  dev-guard install-hooks [--force] [--agent <claude|codex|codex-notify|all>] [--install-dispatcher]
  dev-guard install-agent-instructions [--force]

All commands:
  dev-guard setup [--dry-run] [--plugin claude|codex|all [--prune-project-entries] | --no-plugin]
  dev-guard init
  dev-guard "requirement"
  dev-guard done
  dev-guard handoff [--task "<current task>" [--continue]]
  dev-guard mcp [--project <dir>] [--workspace claude|codex]   (--workspace: started by the DevGuard agent plugin)
  dev-guard knowledge
  dev-guard status
  dev-guard reset
  dev-guard check [--local] [--include-context-files]
  dev-guard configure ai --provider openai --model gpt-4o-mini
  dev-guard config set <key> <value>
  dev-guard config show
  dev-guard scan [--full] [--ai]
  dev-guard refresh [--full] [--ai] [--dry-run]
  dev-guard watch [--manual|--no-auto] [--no-auto-complete] [--auto-complete-delay <s>]
                  [--no-dashboard] [--stable-after <s>] [--depth <n>]
                  [--poll] [--include-lockfiles] [--compact|--ultra]
                  [--no-git-observer] [--git-poll-interval <s>]
  dev-guard dashboard [--port <port>] [--no-open]
  dev-guard doctor [--hooks] [--agents [--fix]] [--dry-run] [--governance [--json]] [--mcp [--json]] [--plugin [--json]]
  dev-guard telemetry                 task event counts + drift telemetry summary
  dev-guard ledger [repair [--apply]] [--json]
  dev-guard ledger tasks [--older-than <days>] [--json]
  dev-guard ledger reconcile [--apply] [--older-than <days>] [--json]
  dev-guard privacy scan [--json]
                                      ledger generations, last rotation, read-only repair dry run
  dev-guard report [--compact] [--copy] [--json] [--since <ref>]
  dev-guard review [--heuristic] [--fix-prompt] [--copy] [--output <file>] [--copy-fix]
                   [--include-context-files] [--staged] [--commit <ref>]
                   [--run <id|latest>] [--no-run] [--task] [--from-diff]
  dev-guard fix-prompt [--copy] [--output <file>] [--include-context-files]
                       [--staged] [--commit <ref>] [--run <id|latest>] [--no-run]
  dev-guard update [--write] [--include-context-files]
  dev-guard prompt [--compact] [--ultra-compact] [--density <ultra|compact|verbose>]
                   [--max-prompt-tokens <n>] [--copy] [--output <file>]
                   [--include-context-files] [--save-run]
  dev-guard infer-task [--write]
  dev-guard task-ai "<requirement>" [--write] [--prompt] [--copy] [--save-run]
                     [--context-files <n>] [--no-code-context] [--no-cache|--fresh] [--debug-context]
  dev-guard self "<requirement>" [--copy] [--check]
  dev-guard self-check
  dev-guard record-validation --kind <BUILD|TYPECHECK|TEST|LINT|MANUAL_QA|RUNTIME_SMOKE|CUSTOM>
                               --status <PASS|FAIL|UNKNOWN> [--name <name>] [--command <cmd>]
                               [--exit-code <n>] [--summary <text>] [--reason <text>]
                               [--working-directory <where it ran, when not the project root>]
  dev-guard record-outcome --status <PASS|FAIL|STOPPED|BLOCKED|UNKNOWN> [--reason <text>]
                           [--blocked-on <text>] [--next-intent <text>] [--supersedes <id,...>] [--resolves <blk_id,...>]
  dev-guard record-decision --decision "<the user's decision>" [--scope <TASK|LINEAGE|PROJECT>]
                            [--supersedes <decisionId,...>] [--parks <blk_id,...>] [--verbatim]
  dev-guard agent start --task "<request>" [--input <path>]... [--continue | --takeover] [--agent-provider <name>] [--client <name>]
  dev-guard agent run [--task-id <id>] [--kind <TEST|BUILD|TYPECHECK|LINT|...>] [--name <name>] -- <command> [args...]
  dev-guard agent finish --status <PASS|FAIL|STOPPED|BLOCKED|UNKNOWN> [--task-id <id>] [--reason <text>]
                         [--blocked-on <text>] [--next-intent <text>] [--resolves <blk_id,...>]
  dev-guard agent exec [--task-id <id>] [--approval <apr_id>] -- <command> [args...]
                                      managed execution path: policy first, result recorded
  dev-guard agent status [--json] [--no-desktop-commander]
                                      agent sessions, capability, approvals, policy (read-only)
  dev-guard agent heartbeat [--task-id <id>]
  dev-guard agent support [--json|--markdown]
                                      what each AI client gets, how sure that is, what is set up here
  dev-guard policy show [--json] | dev-guard policy check -- <command>
  dev-guard approval list [--all] [--json] | show <id> | grant <id> [--ttl <min>] [--uses <n>] | deny <id> [--reason <text>]
  dev-guard lease list [--json] | release <resource> --effect succeeded|failed|unknown [--note <text>]
                                      deploy/database/infra targets held by a task (PENDING/ORPHANED: not known to have finished — released by a person or the holding task)
                                      grant/deny only at your own terminal, never from an agent shell
  dev-guard install-hooks --agent claude-policy
  dev-guard install-hooks --agent codex-policy [--uninstall]   (Codex Bash PreToolUse hook; trust it with /hooks in Codex)
  dev-guard install-hooks --agent desktop-commander [--uninstall]   (zsh shell guard for Desktop Commander's remote device)
                                      opt-in: Claude Code's Bash tool asks the execution policy first
  dev-guard remote serve [--port <n>] [--host <addr>] [--allow-non-loopback]
  dev-guard remote token create --label <name> [--scope agent|read] [--ttl-days <n>] | list | revoke <id>
  dev-guard remote stdio [--project <dir>] [--scope agent|read] [--label <name>]   (for a relay: OpenAI tunnel-client's MCP command)
  dev-guard remote status [--json]
  dev-guard external record --service <s> --action <a> --status <REQUESTED|SUCCEEDED|FAILED|UNKNOWN> [--settles <eventId>] [--target <t>] [--ref <id>] [--detail <text>]
  dev-guard external observe --adapter fixture --file <path> | dev-guard external adapters
  dev-guard external reconcile [--apply]   (old exit-code-only SUCCEEDED records: list, or append corrections; nothing is rewritten)

Commands:
  watch                   Start here: prepares the project when needed (first run), then monitors the AI coding session
  setup                   Optional: run the same preparation without starting watch, print a summary, exit
  "requirement"           Generate task.md and a compact Codex prompt
  done                    Manual recovery — normally watch auto-finalizes
  handoff                 Regenerate handoff/context; --task prepares Before-Agent context
  mcp                     Start the local stdio MCP server for agent context tools
  knowledge               Generate and summarize .devguard/project/project-knowledge.json
  status                  Show pending watch state, hook state, quality verdict
  configure / config      Configure dev-guard settings (AI provider, watch tuning)
  update                  Generate project docs update candidates from current git diff
  doctor                  Print config/provider/git/hook diagnostics

Advanced / recovery:
  init                    Create only the .devguard config/templates (no project analysis); watch does this automatically
  install-hooks           Install agent completion strategy scripts/config; done automatically by watch
  install-agent-instructions  Create or update the DevGuard section of AGENTS.md / CLAUDE.md; done automatically by watch
  reset                   Clear watch runtime state without deleting project state
  check                   Analyze current git diff with rule-based checks
  scan                    Cache project structure and file summaries into .devguard
  refresh                 Incrementally update project memory cache
  dashboard               Reconnect to dashboard or inspect current watch state
  mcp                     Start local stdio MCP server; intended for MCP hosts, not direct terminal use
  telemetry               Print privacy-safe drift telemetry summary
  report                  Print compact current-work summary for ChatGPT/Codex handoff
  review                  Review current changes (--heuristic is local; otherwise needs the optional OpenAI API)
  fix-prompt              Generate a Codex-ready fix prompt from AI review (optional OpenAI API)
  prompt                  Generate a Codex-ready task prompt from project context
  infer-task              Preview (or write) a task.md inferred from the current git diff
  task-ai                 Generate .devguard/task.md from natural language (optional OpenAI API)
  self                    Dogfood dev-guard on this repo
  self-check              Run build, check, heuristic review, and doctor
  record-validation       Record external validation evidence (build/test/typecheck/manual QA/runtime smoke)
                          for Quality Report and Handoff, e.g.:
                          dev-guard record-validation --kind BUILD --status PASS --command "pnpm build"
  record-outcome          Record the task's structured outcome (STOPPED/BLOCKED are not FAIL)
  record-decision         Record an explicit user decision carried into later tasks (never enforced)
  agent                   Shell lifecycle for agents without the DevGuard MCP (e.g. a cloud-orchestrated
                          ChatGPT/Codex session running commands on this machine): start = the same
                          context as MCP prepare_task_context (JSON); run = execute a check and record its
                          real exit code (OBSERVED); finish = outcome + done. Agents call it; users need not.
                          Works from a linked Git worktree too: the project's ledger, bound to that worktree.
`);
}

function cliCopy(locale: string): {
  changedFiles: string;
  detectedAreas: string;
  judgments: string;
  generated: string;
  newSession: string;
  nextTask: string;
  resumePrompt: string;
  idleState: string;
} {
  if (locale === "ko-KR") {
    return {
      changedFiles: "변경 파일:",
      detectedAreas: "감지된 영역:",
      judgments: "판단:",
      generated: "생성됨:",
      newSession: "새 작업 시작 시:",
      nextTask: "다음 작업:",
      resumePrompt: "작업 재개 안내:",
      idleState: "State: 대기 중"
    };
  }
  return {
    changedFiles: "Changed files:",
    detectedAreas: "Detected areas:",
    judgments: "Judgments:",
    generated: "Generated:",
    newSession: "When starting a new task:",
    nextTask: "Next task:",
    resumePrompt: "Resume guidance:",
    idleState: "State: idle"
  };
}

const HOOK_COMPLETION_SOURCES: readonly CompletionSource[] = ["hook-claude-stop", "hook-codex-stop", "hook-codex-notify"];

/**
 * A Claude/Codex Stop hook and a human typing `dev-guard done` both reach
 * this exact function — completionSource could not otherwise tell them
 * apart (see shellHook/codexNotifyHook in hooks.ts, which export this
 * before invoking `dev-guard done`). Any unset/unrecognized value falls
 * back to the original "cli-done" behavior unchanged.
 */
function resolveDoneCompletionSource(): CompletionSource {
  const raw = process.env.DEV_GUARD_COMPLETION_SOURCE;
  const match = HOOK_COMPLETION_SOURCES.find((source) => source === raw);
  return match ?? "cli-done";
}

// Printed LAST (after the long file/report listing), so an agent reading
// the tail of `dev-guard done` output sees it. Silent for LOW/UNKNOWN.
function printThreadNotice(state: { status: string; reason: string; userNotice?: string } | undefined): void {
  if (!state?.userNotice) return;
  console.log("");
  console.log(`Thread: ${state.status} — ${state.reason}`);
  console.log(`User notice (end your final reply with this): ${state.userNotice}`);
}

async function runDone(root: string): Promise<void> {
  try {
    const locale = await refreshRuntimeLocale(root);
    const copy = cliCopy(locale);
    const completionSource = resolveDoneCompletionSource();
    const result = await processDoneEvent(root, {
      completionSource,
      // Set by the installed hook scripts from the hook payload (Codex
      // session_id / thread-id, Claude session_id) — see hooks.ts.
      sourceThreadId: completionSource === "cli-done" ? undefined : process.env.DEV_GUARD_HOOK_THREAD_ID?.trim() || undefined
    });
    if (result.ignored) {
      console.log("dev-guard done: completion ignored");
      console.log(
        result.ignored.reason === "foreign_thread"
          ? `- reason: ${result.ignored.reason} (hook thread ${result.ignored.sourceThreadHash} does not own the current task; owner ${result.ignored.ownerThreadHash})`
          : result.ignored.reason === "parallel_task_closed"
            ? `- reason: ${result.ignored.reason} (this thread's parallel task ${result.ignored.taskId} was closed instead)`
            : `- reason: ${result.ignored.reason} (the current task was started with \`dev-guard agent start\` and ends with its agent's \`dev-guard agent finish\`)`
      );
      console.log("- The current task was left untouched for its own thread to finish.");
      return;
    }
    // The agent's own `dev-guard done` is the task boundary: report its
    // thread's fresh state so the final reply can carry the notice.
    const threadState = completionSource === "cli-done" ? await threadStateForAgent(root, identityFromShellEnv(process.env), { taskBoundary: true }).catch(() => undefined) : undefined;
    console.log("dev-guard done (manual finalization)");
    console.log("Note: dev-guard watch auto-finalizes sessions normally. Use done only for manual recovery.");
    console.log("");
    console.log(copy.changedFiles);
    const taskFiles = result.taskScopedChangedFiles ?? result.changedFiles;
    for (const file of taskFiles.slice(0, 20)) {
      console.log(`- ${file}`);
    }
    if (taskFiles.length > 20) {
      console.log(`- ... +${taskFiles.length - 20} files`);
    }
    if (result.carriedOverChangedFiles?.length) {
      console.log(
        locale === "ko-KR"
          ? `- (이전 작업에서 넘어온 dirty 파일 ${result.carriedOverChangedFiles.length}개는 이 작업 범위에서 제외)`
          : `- (${result.carriedOverChangedFiles.length} carried-over dirty file(s) from earlier work excluded from this task)`
      );
    }
    console.log("");
    console.log(copy.detectedAreas);
    for (const area of result.areas) {
      console.log(`- ${area}`);
    }
    console.log("");
    console.log(copy.judgments);
    for (const judgment of result.judgments) {
      console.log(`- ${judgment}`);
    }
    console.log("");
    console.log(copy.generated);
    console.log(`- ${result.reportPath}`);
    console.log(`- ${result.promptPath}`);
    console.log(`- ${result.historySummaryPath}`);
    console.log(`- ${result.decisionCandidatesPath}`);
    console.log(`- ${result.qualityReportPath}`);
    console.log(`- ${result.projectHandoffPath}`);
    console.log(`- ${result.readMapPath}`);
    console.log(`- ${result.codeMapPath}`);
    console.log(`- ${result.workingContextPath}`);
    console.log(`- ${result.agentBriefPath}`);
    console.log(`- ${result.agentContextPath}`);
    console.log(`- ${result.nextClaudePromptPath}`);
    console.log(`- ${result.projectKnowledgePath}`);
    console.log("");
    console.log(`Quality: ${result.qualityVerdict}`);
    console.log("");
    console.log(copy.newSession);
    console.log("  Call DevGuard MCP prepare_task_context with the current request, then start from the returned files and ranges.");
    console.log(`  Fallback: read ${result.agentBriefPath}, ${result.readMapPath}, and ${result.codeMapPath}.`);
    console.log("");
    console.log(copy.nextTask);
    console.log(
      locale === "ko-KR"
        ? "  다음 작업이 별도이거나 큰 작업이면 새 agent thread를 열고 거기서 prepare_task_context를 호출하세요. 같은 작업의 작은 후속 수정은 이 thread에서 이어가도 됩니다."
        : "  If the next task is separate or large, open a fresh agent thread and call prepare_task_context there. A small follow-up of the same work can continue in this thread."
    );
    printThreadNotice(threadState);
  } catch (error) {
    console.error(`dev-guard done failed: ${errorMessage(error)}`);
    console.error("recovery: run dev-guard status, then dev-guard reset if the pending buffer is wrong");
    process.exitCode = 1;
  }
}

async function runHandoff(root: string): Promise<void> {
  try {
    const locale = await refreshRuntimeLocale(root);
    const copy = cliCopy(locale);
    const task = readStringOption(process.argv.slice(3), "--task");
    if (task !== undefined) {
      const continueCurrentTask = process.argv.slice(3).includes("--continue");
      const result = await prepareBeforeAgentContext(root, task, continueCurrentTask);
      console.log("dev-guard before-agent context");
      console.log(`task: ${result.task}`);
      console.log(`source: ${result.source}`);
      console.log("generated:");
      console.log(`- ${result.readMapPath}`);
      console.log(`- ${result.codeMapPath}`);
      console.log(`- ${result.workingContextPath}`);
      console.log(`- ${result.agentBriefPath}`);
      console.log(`- ${result.agentContextPath}`);
      console.log(`- ${result.nextClaudePromptPath}`);
      console.log("");
      console.log(copy.resumePrompt);
      console.log(`  Read ${result.agentBriefPath}, ${result.readMapPath}, and ${result.codeMapPath}; then start the task.`);
      return;
    }
    const [handoffPath, readMapPath, codeMapPath, workingContextPath, agentBriefPath, agentContextPath, nextClaudePromptPath] = await Promise.all([
      generateProjectHandoff(root),
      generateReadMap(root),
      generateCodeMap(root),
      generateWorkingContext(root),
      generateAgentBrief(root),
      generateAgentContext(root),
      generateNextClaudePrompt(root)
    ]);
    console.log("dev-guard handoff");
    console.log("generated:");
    console.log(`- ${handoffPath}`);
    console.log(`- ${readMapPath}`);
    console.log(`- ${codeMapPath}`);
    console.log(`- ${workingContextPath}`);
    console.log(`- ${agentBriefPath}`);
    console.log(`- ${agentContextPath}`);
    console.log(`- ${nextClaudePromptPath}`);
    console.log("");
    console.log(copy.resumePrompt);
    console.log(`  Resume previous work from ${devguardPaths.projectHandoff}, then call DevGuard MCP prepare_task_context with the concrete next action.`);
    console.log(`  Fallback: read ${devguardPaths.agentBrief}, ${devguardPaths.readMap}, and ${devguardPaths.codeMap}.`);
  } catch (error) {
    console.error(`dev-guard handoff failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

function readStringOption(args: string[], name: string): string | undefined {
  const equals = args.find((arg) => arg.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1).trim();
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) return "";
  return value.trim();
}

async function runStatus(root: string): Promise<void> {
  console.log("dev-guard status");
  const locale = await refreshRuntimeLocale(root);
  const copy = cliCopy(locale);
  const initialized = await isDevGuardInitialized(root);
  const [runtime, state, history, hookStatus] = await Promise.all([
    readRuntimeState(root),
    readProjectState(root),
    readHistoryRecords(root, 3),
    getHookStatus(root)
  ]);
  const strategyReport = await getAgentStrategyReport(root);
  const runtimeVerified = strategyReport.strategies.some((strategy) => strategy.name !== "manual" && strategy.runtimeVerified);
  await writeHookStatusReport(root);
  console.log(`Locale: ${locale}`);
  console.log(`Pending files: ${runtime.pendingChangedFiles.length}`);
  for (const file of runtime.pendingChangedFiles.slice(0, 12)) {
    console.log(`- ${file}`);
  }
  if (runtime.pendingChangedFiles.length > 12) {
    console.log(`- ... +${runtime.pendingChangedFiles.length - 12} files`);
  }
  console.log(`Runtime status: ${runtime.lastStatus ?? "idle"}`);
  printWatchRuntimeExplanation(runtime, runtimeVerified);
  if (runtime.pendingChangedFiles.length === 0) {
    console.log(copy.idleState);
  }
  console.log(`Last changed: ${runtime.lastChangedAt ?? "none"}`);
  console.log(`Last processed: ${state.lastProcessedAt ?? "none"}`);
  console.log(`Last summary: ${state.lastSummary ?? "none"}`);
  console.log(`Drift: ${state.lastDrift ?? "unknown"}`);
  console.log(`Quality: ${state.lastQualityVerdict ?? "unknown"}`);
  console.log("");
  // Watcher / Git Observer / external Git activity / DevGuard task, kept
  // apart: Git activity is an observation, never this task's progress.
  const [gitAssessment, gitActivity, projected] = await Promise.all([
    readGitObserverAssessment(root),
    readLiveGitActivity(root).catch(() => undefined),
    readProjectStateCache(root).catch(() => undefined)
  ]);
  for (const line of gitStatusLines(gitAssessment, gitActivity, devguardTaskState(projected))) console.log(line);
  console.log("");
  const claudeHook = hookStatus.claudeInstalled && hookStatus.claudeHookFile ? "INSTALLED" : "NOT_INSTALLED";
  const codexHook = hookStatus.codexInstalled && hookStatus.codexHookFile ? "INSTALLED" : "NOT_INSTALLED";
  const claudeVerified = claudeHook === "INSTALLED" && hookStatus.claudeLastSuccess === true;
  const codexVerified = codexHook === "INSTALLED" && hookStatus.codexLastSuccess === true;
  const hooksInstalled = claudeHook === "INSTALLED" || codexHook === "INSTALLED";
  const hooksVerified = claudeVerified || codexVerified;
  console.log(`Mode: ${runtimeVerified ? "Auto completion runtime verified" : hooksInstalled ? "Auto completion installed, runtime not verified" : "Manual Mode fallback"}`);
  console.log(`Hooks: Claude ${claudeHook} / ${claudeVerified ? "SCRIPT_VERIFIED" : "NOT_SCRIPT_VERIFIED"}; Codex ${codexHook} / ${codexVerified ? "SCRIPT_VERIFIED" : "NOT_SCRIPT_VERIFIED"}`);
  console.log("");
  console.log("Agent Strategies");
  console.log("Claude Code");
  console.log(`- strategy: ${strategyReport.claude.name}`);
  console.log(`- installed: ${formatStrategyFlag(strategyReport.claude.installed)}`);
  console.log(`- script verified: ${formatStrategyFlag(strategyReport.claude.scriptVerified)}`);
  console.log(`- runtime verified: ${formatStrategyFlag(strategyReport.claude.runtimeVerified)}`);
  console.log(`- next: ${strategyReport.claude.next}`);
  console.log("");
  console.log("Codex");
  console.log(`- recommended strategy: ${strategyReport.codexNotify.name}`);
  console.log(`- notify installed: ${formatStrategyFlag(strategyReport.codexNotify.installed)}`);
  console.log(`- notify runtime verified: ${formatStrategyFlag(strategyReport.codexNotify.runtimeVerified)}`);
  console.log(`- stop hook installed: ${formatStrategyFlag(strategyReport.codexStopHook.installed)}`);
  console.log(`- stop hook requires trust: ${formatStrategyFlag(strategyReport.codexStopHook.requiresUserTrust)}`);
  console.log(`- stop hook runtime verified: ${formatStrategyFlag(strategyReport.codexStopHook.runtimeVerified)}`);
  console.log(`- jsonl listener installed: ${formatStrategyFlag(strategyReport.codexJsonlListener.installed)}`);
  console.log(`- next: ${strategyReport.codexNotify.runtimeVerified ? "Codex notify runtime verified." : strategyReport.codexNotify.next}`);
  console.log("");
  console.log("Hooks");
  console.log(`Claude Code: ${claudeHook} / ${claudeVerified ? "SCRIPT_VERIFIED" : "NOT_SCRIPT_VERIFIED"}`);
  console.log(`Codex CLI: ${codexHook} / ${codexVerified ? "SCRIPT_VERIFIED" : "NOT_SCRIPT_VERIFIED"}`);
  console.log(`Last Hook Trigger: ${hookStatus.lastTrigger ?? "none"}`);
  console.log(`Last Hook Success: ${hookStatus.lastSuccess === undefined ? "unknown" : hookStatus.lastSuccess ? "yes" : "no"}`);
  console.log("");
  console.log("Auto Mode:");
  console.log(hooksInstalled ? (runtimeVerified ? "Installed and runtime verified" : "Installed but runtime not verified") : "Not installed");
  if (hooksInstalled && !runtimeVerified) {
    console.log("");
    console.log("Next:");
    console.log("Run dev-guard doctor --agents");
    console.log("If Codex is used, open Codex TUI and run /hooks to trust the dev-guard Stop hook.");
    console.log("Fallback:");
    console.log("dev-guard done");
  }
  console.log("");
  console.log("Handoff:");
  console.log(devguardPaths.projectHandoff);
  console.log("");
  console.log("Agent Context:");
  console.log(devguardPaths.agentContext);
  console.log("");
  console.log(copy.resumePrompt);
  console.log("  Call DevGuard MCP prepare_task_context with the concrete task (a separate task in a fresh agent thread) and start from the returned files/ranges.");
  if (initialized) {
    const resumeCost = await measureResumeBundleCost(root);
    const rollover = computeRolloverAssessment({
      changedFileCount: runtime.pendingChangedFiles.length,
      qaResultCount: currentSessionQaCount(runtime),
      taskCreatedAt: runtime.currentTask?.createdAt,
      threadPressure: await observeThreadPressure({ owner: runtime.currentTask?.owner })
    });
    console.log("");
    console.log(`Context Rollover: ${rollover.status}`);
    console.log(`Thread pressure: ${rollover.thread.status} — ${rollover.thread.reason}`);
    console.log(`Resume cost (new thread): ~${resumeCost.totalEstimatedTokens} tokens (approximate; before-agent markdown bundle — not thread pressure)`);
    if (rollover.dominantSignal) {
      console.log(`Dominant signal: ${rollover.dominantSignal.label} ${Math.round(rollover.dominantSignal.value)}/${rollover.dominantSignal.budget}`);
    }
    if (rollover.status !== "SAFE") {
      console.log("Next: Start a new AI session and call prepare_task_context(...) there to resume with a small, focused context.");
    }
  }
  if (!initialized) {
    console.log("");
    console.log("Setup:");
    console.log("  DevGuard is not set up in this project yet.");
    console.log("  Run dev-guard watch — the first run prepares the project automatically.");
  }
  const legacyWarning = legacyDevguardWarning(root);
  if (legacyWarning) {
    console.log("");
    console.log("Warning:");
    console.log(legacyWarning);
  }
  if (history.length > 0) {
    console.log("");
    console.log("Recent history:");
    for (const record of history.slice().reverse()) {
      console.log(`- ${record.timestamp}: ${record.inferredSummary}`);
      if (record.driftCandidates.length > 0) {
        console.log(`  drift: ${record.driftCandidates.slice(0, 2).join("; ")}`);
      }
    }
  }
  console.log("");
  console.log(`Next recommended action: ${initialized ? nextRecommendedAction(runtime.pendingChangedFiles.length, state.lastDrift, state.lastQualityVerdict, state.lastQualityNextAction) : "run dev-guard watch"}`);
  console.log("Next:");
  console.log(!initialized ? "  dev-guard watch" : runtime.pendingChangedFiles.length > 0 ? "  dev-guard watch  (auto-finalizes pending changes; or: dev-guard done for manual recovery)" : "  dev-guard watch");
}

async function runReset(root: string): Promise<void> {
  await resetRuntimeState(root);
  console.log("dev-guard reset");
  console.log("- runtime pending changes cleared");
  console.log(`- ${devguardPaths.state} preserved`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nextRecommendedAction(pendingCount: number, drift?: "low" | "medium" | "high", quality?: string, qualityAction?: string): string {
  if (pendingCount > 0) {
    return "run dev-guard watch (auto-finalizes) or dev-guard done (manual recovery)";
  }
  if (quality === "BLOCKED") {
    return "fix blocked quality items before commit";
  }
  if (quality === "NEEDS_REVIEW") {
    return qualityAction ?? `run verification, then review ${devguardPaths.qualityReport}`;
  }
  if (quality === "PASS") {
    return "ready for final review or commit";
  }
  if (drift && drift !== "low") {
    return `review ${devguardPaths.nextCodexPrompt}`;
  }
  return "대기 중";
}

function printWatchRuntimeExplanation(runtime: Awaited<ReturnType<typeof readRuntimeState>>, runtimeVerified: boolean): void {
  const dashboard = formatWatchDashboard(runtime, {
    autoMode: runtimeVerified,
    manual: false,
    runtimeVerified
  });
  console.log("");
  console.log(dashboard.lines.join("\n"));
  console.log("");
}

async function isDevGuardInitialized(root: string): Promise<boolean> {
  const [config, task, projectState] = await Promise.all([
    fileExists(fromRoot(root, devguardPaths.config)),
    fileExists(fromRoot(root, devguardPaths.task)),
    fileExists(fromRoot(root, "docs/PROJECT_STATE.md"))
  ]);
  return config || task || projectState;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function captureConsole(run: () => Promise<unknown>): Promise<string[]> {
  const originalLog = console.log;
  const originalError = console.error;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(...args.map(String).join(" ").split(/\r?\n/));
  };
  console.error = (...args: unknown[]) => {
    lines.push(...args.map(String).join(" ").split(/\r?\n/));
  };
  try {
    await run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return lines;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`dev-guard error: ${message}`);
  process.exitCode = 1;
});
