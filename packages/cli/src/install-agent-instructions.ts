import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { devguardPaths } from "./paths.js";

const SECTION_START = "<!-- dev-guard-section-start -->";
const SECTION_END = "<!-- dev-guard-section-end -->";

type InstallResult = "created" | "section_added" | "section_updated" | "already_installed";
type AutoInstallResult = "created" | "section_added" | "section_updated" | "already_installed";

export interface AgentInstructionInstallSummary {
  agents: AutoInstallResult;
  claude: AutoInstallResult;
  warnings: string[];
}

function sharedDevGuardInstructions(_agentName: "Codex" | "Claude"): string[] {
  return [
    "DevGuard is an AI Coding Context Provider. It does not shorten or speed up the AI provider's own context compaction; it makes starting a fresh agent thread cheap, so a long thread never has to be compacted.",
    "",
    "## DevGuard Task Context",
    "",
    "Primary context source — `prepare_task_context` (DevGuard MCP):",
    "",
    "1. For every new coding or code-analysis task, call `prepare_task_context` with the user's concrete request before any repository search or unrelated file reads. If the user named files to read or use (e.g. a \"read first\" list), pass every one of them as repo-relative paths in `explicitInputs` — never summarize them away.",
    "2. Read the TARGET files' ranges first (explicit user inputs are TARGETs; a `WHOLE_FILE` range means read that file once, whole). Open a CANDIDATE file only when the targets leave a concrete gap — do not batch-read every returned file. REFERENCE files are background only. The result also contains the task goal, source-tagged constraints, the carried-over dirty-work warning, unresolved validation from the previous task, and a next action.",
    "3. Do not immediately run repository-wide `rg`/`grep`/`find`. Search only for a concrete gap the returned ranges do not cover, and keep that search targeted.",
    `4. When \`prepare_task_context\` succeeds, do not also read DevGuard's markdown (\`${devguardPaths.projectHandoff}\`, \`${devguardPaths.qualityReport}\`, \`${devguardPaths.nextCodexPrompt}\`, \`${devguardPaths.nextClaudePrompt}\`, \`${devguardPaths.agentBrief}\`, \`${devguardPaths.workingContext}\`, \`${devguardPaths.agentContext}\`). They are fallback and human-diagnostic artifacts.`,
    "",
    "Thread policy (hybrid, rollover-first):",
    "",
    "- A small, closely related follow-up of the same work may continue in this thread while the latest thread state is `LOW` (or `UNKNOWN` and this thread was never compacted). Still call `prepare_task_context` for it.",
    "- When the next request is a separate or large task, recommend continuing in a fresh agent thread and call `prepare_task_context` there.",
    "- If this thread has already handled a different task or has been compacted once, move the next task to a fresh thread instead of waiting for another compaction.",
    "- Thread state: `record_validation_result` (and an agent-run `dev-guard done`) report this thread's freshly observed state as `thread.status` — `LOW`, `SOON`, `NEW_THREAD`, or `UNKNOWN` — read from the provider's own usage records. Only the latest one from this task and this thread counts.",
    "- Tell the user at the task boundary: when the latest state is `SOON` or `NEW_THREAD`, end your FINAL reply for the task with the provided `userNotice` sentence (one or two sentences, in the user's language) — `SOON`: start the next large task or separate step in a fresh thread; `NEW_THREAD`: switch to a fresh thread before continuing. Put it after the results, never first.",
    "- Say nothing about threads when the state is `LOW` or `UNKNOWN`, and do not warn in intermediate updates while you are still finishing the same task.",
    "",
    "No DevGuard MCP tools in this session (e.g. ChatGPT / Codex orchestrated in the cloud, running commands on this machine)? Run the same lifecycle from the shell — same task, evidence and handoff:",
    "",
    "1. Start, once per task, from the directory you work in (a linked Git worktree of this project is fine): `dev-guard agent start --task \"<the user's request>\"` (one `--input <repo-relative path>` per file the user named). Its JSON is the `prepare_task_context` result; follow it the same way, and keep its `adapter.taskId`. Do not start the same task again (a different request opens a new task); to resume it after an interruption, run `dev-guard agent start --continue --task \"<the request>\"` from the same directory. When another agent is working in this project, your task runs beside it (`parallel` in the JSON): pass `--task-id <taskId>` to every later `agent run|exec|finish`, and after a reconnect resume with `dev-guard agent start --continue --task-id <taskId> --task \"<the request>\"`. For investigation only, add `--read-only`. If it refuses with `active_session_conflict` (\`same_tree\`), the other agent is editing this same working tree: tell the user, and work in your own worktree (`git worktree add`) or read-only; use `--takeover` only if the user decides to leave the other task unfinished.",
    "2. Checks: run each one there through `dev-guard agent run --task-id <taskId> --kind <TEST|BUILD|TYPECHECK|LINT> -- <command>`, which records the real exit code. A check you did not run stays NOT_RECORDED; never report it as passed.",
    "3. End: `dev-guard agent finish --task-id <taskId> --status <PASS|FAIL|STOPPED|BLOCKED|UNKNOWN> --reason \"<one sentence>\"` (plus `--next-intent` when the next step is known). `--status PASS` only when the requested work is done and its checks passed; interrupted, failed or unverified work is FAIL, STOPPED, BLOCKED or UNKNOWN, never PASS. Without `finish` the task stays open as interrupted, never done.",
    "4. Pushes, deploys, migrations and other changes outside this working tree: run them through `dev-guard agent exec --task-id <taskId> -- <command>` (the project's execution policy applies there). If it answers `approval_required`, stop and ask the user to approve it in their own terminal (`dev-guard approval grant <id>`), then run the same command again; never approve it yourself. A plain shell command can get the same `approval_required` answer when the user installed DevGuard's shell guard: handle it the same way.",
    "5. If a `dev-guard agent` command refuses or is unavailable, tell the user DevGuard did not record it and why (its `error`/`next`), then continue; never create DevGuard state yourself.",
    "",
    "Only when MCP is unavailable or its result is insufficient, in this order:",
    "",
    `1. \`${devguardPaths.agentBrief}\` — compact current-task brief.`,
    `2. \`${devguardPaths.readMap}\` — file priority.`,
    `3. \`${devguardPaths.codeMap}\` — file-internal ranges.`,
    "",
    "Only on explicit request:",
    "",
    `- \`${devguardPaths.projectHandoff}\` — when the user explicitly asks to resume previous work (then turn its next action into a concrete task and call \`prepare_task_context\`), or to debug DevGuard output.`,
    `- \`${devguardPaths.qualityReport}\` — when a person asks for quality details or an explicit QA investigation.`,
    "",
    "Validation and completion:",
    "",
    "- After running a build/test/manual check for the task, report it with `record_validation_result` — also for a check run right after `dev-guard done` in the same thread (it binds to the task just closed; do not call `prepare_task_context` again only to record it).",
    "- When the task ends, record its outcome with `record_task_outcome`: PASS, FAIL, STOPPED (stopped at a designed safety gate; a defect or unfinished work may still be behind it, so say so in `reason`), BLOCKED (waiting on an external dependency or approval) or UNKNOWN — one sentence each for `reason`, `blockedOn`, `nextIntent`. Pass the `blk_` ids this task actually settled in `resolves`.",
    "- When the user explicitly states a decision that must carry into later work (e.g. \"do not deploy production\"), replaces an earlier one (`supersedes` with its `dec_` id), or holds work (`parks` with its `blk_` id), record it with `record_user_decision`. Never record your own inferences.",
    "- The `state` block of `prepare_task_context` is the verified project state: `verified` checks were observed by DevGuard in your transcript; `reported` ones are an agent's word only; `pointInTime` ones describe a live system at that moment; `blockers` are in force and parked work is on hold, not resolved.",
    "- Finish with `dev-guard done` (or let the installed Stop hook run it). Do not re-open the generated handoff or reports afterwards.",
    "",
    "Rules:",
    "",
    `- Do not manually edit \`${devguardPaths.contextDir}/*\`, \`${devguardPaths.reportsDir}/*\`, \`${devguardPaths.promptsDir}/*\`, or \`${devguardPaths.runtime}\`; they are generated artifacts.`,
    "- Do not make broad unrelated changes.",
    "- Do not invent DevGuard commands. The commands named here need no `--help` check; use `dev-guard --help` only for one you have not seen."
  ];
}

function agentsMdSection(): string {
  return [
    SECTION_START,
    "",
    "## DevGuard Instructions for Codex",
    "",
    ...sharedDevGuardInstructions("Codex"),
    SECTION_END
  ].join("\n");
}

function claudeMdSection(): string {
  return [
    SECTION_START,
    "",
    "## DevGuard Instructions for Claude",
    "",
    ...sharedDevGuardInstructions("Claude"),
    SECTION_END
  ].join("\n");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function installSection(filePath: string, section: string, force: boolean): Promise<InstallResult> {
  const exists = await fileExists(filePath);
  if (!exists) {
    await writeFile(filePath, section + "\n", "utf8");
    return "created";
  }
  const existing = await readFile(filePath, "utf8");
  const hasSection = existing.includes(SECTION_START) && existing.includes(SECTION_END);
  if (hasSection) {
    // Managed DevGuard sections are safe to refresh. User-authored content
    // outside the markers is preserved.
    const updated = replaceManagedSections(existing, section);
    if (updated === existing) return "already_installed";
    await writeFile(filePath, updated, "utf8");
    return "section_updated";
  }
  const separator = existing.endsWith("\n") ? "\n" : "\n\n";
  await writeFile(filePath, existing + separator + section + "\n", "utf8");
  return "section_added";
}

async function ensureGeneratedSection(filePath: string, section: string, options: { dryRun?: boolean } = {}): Promise<AutoInstallResult> {
  const write = options.dryRun ? async () => undefined : (content: string) => writeFile(filePath, content, "utf8");
  const exists = await fileExists(filePath);
  if (!exists) {
    await write(section + "\n");
    return "created";
  }

  const existing = await readFile(filePath, "utf8");
  const hasSection = existing.includes(SECTION_START) && existing.includes(SECTION_END);
  if (!hasSection) {
    const separator = existing.endsWith("\n") ? "\n" : "\n\n";
    await write(existing + separator + section + "\n");
    return "section_added";
  }
  // Only the marker-delimited DevGuard section is replaced; user text
  // before/after it is preserved byte-for-byte.
  const updated = replaceManagedSections(existing, section);
  if (updated === existing) return "already_installed";
  await write(updated);
  return "section_updated";
}

/**
 * Replaces the first complete DevGuard marker section with `section` and
 * drops any later complete duplicates (e.g. from a hand-merged file), so
 * agents never see two different DevGuard workflows. Text outside complete
 * marker pairs — including any unpaired marker — is left untouched.
 */
export function replaceManagedSections(existing: string, section: string): string {
  const ranges: Array<[number, number]> = [];
  let from = 0;
  while (true) {
    const start = existing.indexOf(SECTION_START, from);
    if (start < 0) break;
    const end = existing.indexOf(SECTION_END, start + SECTION_START.length);
    if (end < 0) break;
    ranges.push([start, end + SECTION_END.length]);
    from = end + SECTION_END.length;
  }
  if (ranges.length === 0) return existing;
  let result = existing.slice(0, ranges[0][0]) + section;
  for (let index = 0; index < ranges.length; index += 1) {
    const gapEnd = index + 1 < ranges.length ? ranges[index + 1][0] : existing.length;
    let gap = existing.slice(ranges[index][1], gapEnd);
    // After a removed duplicate, do not stack its blank-line separator on
    // top of the one already in place.
    if (index >= 1 && result.endsWith("\n\n")) gap = gap.replace(/^\n+/, "");
    // A whitespace-only gap right before a removed duplicate goes with it.
    if (index + 1 < ranges.length && gap.trim() === "") gap = "";
    result += gap;
  }
  return result;
}

function describeResult(result: InstallResult): string {
  switch (result) {
    case "created":
      return "created";
    case "section_added":
      return "dev-guard section added";
    case "section_updated":
      return "dev-guard section updated";
    case "already_installed":
      return "already installed";
  }
}

export async function runInstallAgentInstructions(root: string, args: string[]): Promise<void> {
  const force = args.includes("--force");
  const agentsMdPath = join(root, "AGENTS.md");
  const claudeMdPath = join(root, "CLAUDE.md");
  const [agentsResult, claudeResult] = await Promise.all([
    installSection(agentsMdPath, agentsMdSection(), force),
    installSection(claudeMdPath, claudeMdSection(), force)
  ]);
  console.log("dev-guard install-agent-instructions");
  console.log("");
  console.log(`AGENTS.md: ${describeResult(agentsResult)}`);
  console.log(`CLAUDE.md: ${describeResult(claudeResult)}`);
  console.log("");
  console.log("Purpose:");
  console.log("  These files suggest that agents should call DevGuard MCP");
  console.log("  before broad repository search. They are guidance, not enforced rules.");
  console.log("");
  console.log("New-task prompt for agent sessions:");
  console.log("  Call DevGuard MCP prepare_task_context with the current request, then start from the returned files and ranges.");
  console.log("");
  console.log("Fallback when MCP is unavailable:");
  console.log(`  Read ${devguardPaths.agentBrief}, ${devguardPaths.readMap}, and ${devguardPaths.codeMap}; then continue.`);
}

/** `dryRun` reports what would change without writing anything. */
export async function ensureAgentInstructions(root: string, options: { dryRun?: boolean } = {}): Promise<AgentInstructionInstallSummary> {
  const agentsMdPath = join(root, "AGENTS.md");
  const claudeMdPath = join(root, "CLAUDE.md");
  const [agents, claude] = await Promise.all([
    ensureGeneratedSection(agentsMdPath, agentsMdSection(), options),
    ensureGeneratedSection(claudeMdPath, claudeMdSection(), options)
  ]);
  const warnings: string[] = [];
  return { agents, claude, warnings };
}
