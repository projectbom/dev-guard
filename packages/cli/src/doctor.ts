import { basename } from "node:path";
import { diagnoseMcpBinding, printMcpBindingReport } from "./mcp-binding.js";
import { describeCliRoot, resolveCliRoot } from "./project-root.js";
import { constants } from "node:fs";
import { collectGovernanceDiagnostics, printGovernanceDiagnostics } from "./governance-doctor.js";
import { access, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { loadConfig, resolveAIAssistOptIn } from "./config.js";
import { formatBytes, summarizeDevguardStorage } from "./artifact-retention.js";
import { fromRoot, readTextFile } from "./fs.js";
import { hasGitBaseline, getProjectFiles } from "./git.js";
import { getHookStatus, hookConfigPaths, claudeHookCommand, codexHookCommand } from "./hooks.js";
import { detectProject } from "./project-detection.js";
import { fileExists } from "./project-memory.js";
import { listRunLogs } from "./runs.js";
import { readDriftTelemetryStats } from "./drift-telemetry.js";
import { readRuntimeState } from "./runtime-state.js";
import { formatStrategyFlag, getAgentStrategyReport } from "./agent-strategies.js";
import { formatNotifyCommand, getCodexNotifyConfigStatus } from "./codex-notify.js";
import { createInterface } from "node:readline";
import { displayInstructionPath, findLegacyGlobalInstructions, LEGACY_FIX_COMMAND } from "./instruction-authority.js";
import { applyLegacyInstructionFix, formatLineRanges, planLegacyInstructionFixes, type LegacyFilePlan } from "./instruction-fix.js";

export async function runDoctor(root: string, args: string[] = []): Promise<void> {
  if (args.includes("--agents") && args.includes("--fix")) {
    await runLegacyInstructionFix({ dryRun: args.includes("--dry-run") });
    return;
  }
  if (args.includes("--agents")) {
    await runAgentDoctor(root);
    return;
  }
  if (args.includes("--hooks")) {
    await runHookDoctor(root, { dryRun: args.includes("--dry-run") });
    return;
  }
  if (args.includes("--plugin")) {
    const [{ buildPluginDoctorReport, formatPluginDoctorReport }, { readOwnPackageVersion }] = await Promise.all([import("./plugin-doctor.js"), import("./mcp.js")]);
    const report = await buildPluginDoctorReport(root, await readOwnPackageVersion());
    process.stdout.write(args.includes("--json") ? `${JSON.stringify(report, null, 2)}\n` : `${formatPluginDoctorReport(report)}\n`);
    return;
  }
  if (args.includes("--mcp")) {
    const report = await diagnoseMcpBinding(root);
    if (args.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printMcpBindingReport(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (args.includes("--governance") || args.includes("--remote")) {
    const diag = await collectGovernanceDiagnostics(root);
    if (args.includes("--json")) process.stdout.write(`${JSON.stringify(diag)}\n`);
    else printGovernanceDiagnostics(diag);
    return;
  }

  const initialized = await isDevGuardInitialized(root);
  const [resolved, baseline, projectFiles, runs, telemetry, cacheSize, hookStatus, runtime] = await Promise.all([
    loadConfig(root),
    hasGitBaseline(root).catch(() => false),
    getProjectFiles(root).catch(() => []),
    listRunLogs(root),
    readDriftTelemetryStats(root),
    memoryCacheSize(root),
    getHookStatus(root),
    readRuntimeState(root)
  ]);
  const project = await detectProject(root, projectFiles).catch(() => undefined);
  const claudeCommand = await readHookCommand(root, hookConfigPaths.claudeSettingsPath, hookConfigPaths.claudeHookPath).catch(() => undefined);
  const codexCommand = await readHookCommand(root, hookConfigPaths.codexHooksPath, hookConfigPaths.codexHookPath).catch(() => undefined);
  const claudeTarget = resolveHookCommandTarget(root, claudeCommand ?? claudeHookCommand);
  const codexTarget = resolveHookCommandTarget(root, codexCommand ?? codexHookCommand);
  const provider = resolved.config.ai?.provider ?? "none";
  const model = resolved.config.ai?.model ?? "gpt-4o-mini";
  const staleRuns = runs.filter((run) => isStale(run.createdAt)).length;
  const aiOptIn = await resolveAIAssistOptIn(root);

  console.log("dev-guard doctor");
  console.log(`Project root: ${describeCliRoot(resolveCliRoot())}`);
  if (!initialized) {
    console.log("Setup: DevGuard has not prepared this project yet. Run dev-guard watch (it prepares the project on first run), or dev-guard setup to prepare without watching.");
  }
  // API-keyless contract: the core workflow never needs OpenAI, so a
  // missing key is never an error here. Only an explicit AI opt-in without
  // a key earns a warning.
  console.log("AI (optional):");
  console.log("- Context broker: deterministic (no API key needed)");
  console.log("- Semantic reranker: not enabled (not required)");
  if (!aiOptIn.enabled) {
    console.log("- OpenAI API: not configured (optional)");
  } else {
    console.log(`- OpenAI API: enabled via ${aiOptIn.via} (provider: ${provider}, model: ${model})`);
    console.log(`- API key: ${aiOptIn.apiKey ? `found (${resolved.env.apiKey.selectedKey ?? "config"})` : "WARNING missing — AI-assisted commands will fail and done uses local rules"}`);
  }
  console.log(`Config Source: ${resolved.source}`);
  for (const warning of resolved.warnings) {
    console.log(`Config Warning: ${warning}`);
  }
  console.log(`Git Baseline: ${baseline ? "present" : "missing"}`);
  if (!baseline) {
    console.log('Git Baseline Recovery: git add . && git commit -m "initial commit"');
  }
  console.log(`Framework: ${project?.frameworks.join(", ") || "(unknown)"}`);
  console.log(`Language: ${project?.language ?? "(unknown)"}`);
  console.log(`Runtime: ${project?.runtime ?? "(unknown)"}`);
  console.log(`Package Manager: ${project?.packageManager ?? "(unknown)"}`);
  console.log(`Drift Telemetry: enabled (${telemetry.events} stored events)`);
  console.log(`Watch Capability: polling watch available; auto-refresh only by default`);
  console.log(`Local Heuristic Review: available (dev-guard review --heuristic)`);
  console.log(`Local Heuristic Check: available (dev-guard check --local)`);
  console.log(`Memory Runs: ${runs.length}`);
  console.log(`Stale Runs: ${staleRuns}`);
  console.log(`Memory Cache Size: ${cacheSize} bytes`);
  console.log(`Project Memory: ${(await fileExists(root, ".devguard/project-index.json")) ? "present" : "missing"}`);
  const storage = await summarizeDevguardStorage(root);
  console.log("DevGuard storage:");
  console.log(`- current state: ${formatBytes(storage.currentBytes)}`);
  console.log(`- history/telemetry (bounded, rotated): ${formatBytes(storage.historyBytes)}`);
  console.log(`- diagnostic logs (rotated): ${formatBytes(storage.logBytes)}`);
  if (storage.runFiles > 0) console.log(`- saved runs (--save-run): ${storage.runFiles} files, ${formatBytes(storage.runsBytes)}`);
  console.log(`- retention: ${storage.overThreshold.length === 0 ? "healthy" : `rotates on next write: ${storage.overThreshold.join(", ")}`}`);
  console.log("");
  console.log("Hooks:");
  console.log(`- .devguard directory exists: ${await existsPath(root, ".devguard") ? "yes" : "no"}`);
  console.log(`- hook scripts exist: ${hookStatus.claudeHookFile && hookStatus.codexHookFile ? "yes" : "no"}`);
  console.log(`- hook scripts executable: ${(await isExecutable(root, hookConfigPaths.claudeHookPath)) && (await isExecutable(root, hookConfigPaths.codexHookPath)) ? "yes" : "no"}`);
  console.log(`- .claude/settings.json exists: ${hookStatus.claudeInstalled ? "yes" : "no"}`);
  console.log(`- .codex/hooks.json exists: ${hookStatus.codexInstalled ? "yes" : "no"}`);
  console.log(`- Claude hook command path: ${claudeCommand ?? "(not found; expected " + claudeHookCommand + ")"}`);
  console.log(`- Codex hook command path: ${codexCommand ?? "(not found; expected " + codexHookCommand + ")"}`);
  console.log(`- Claude hook command target exists: ${claudeTarget && await existsAbsolutePath(claudeTarget) ? "yes" : "no"}`);
  console.log(`- Codex hook command target exists: ${codexTarget && await existsAbsolutePath(codexTarget) ? "yes" : "no"}`);
  console.log(`- latest hook log exists: ${await latestHookLogExists(root) ? "yes" : "no"}`);
  console.log(`- latest hook trigger time: ${hookStatus.lastTrigger ?? "none"}`);
  console.log(`- latest hook success: ${hookStatus.lastSuccess === undefined ? "unknown" : hookStatus.lastSuccess ? "yes" : "no"}`);
  console.log(`- pending files count: ${runtime.pendingChangedFiles.length}`);
  console.log(`- runtime status: ${runtime.lastStatus ?? "idle"}`);
  console.log(`Next: ${baseline ? "run dev-guard check --local before commit" : "create an initial git commit to reduce noisy untracked output"}`);
  console.log(`Hook Next: ${expectedHookNextStep(hookStatus, runtime.pendingChangedFiles.length, runtime.lastStatus)}`);
  console.log("");
  const binding = await diagnoseMcpBinding(root).catch(() => undefined);
  if (binding) {
    const problems = binding.findings.filter((finding) => finding.level !== "OK");
    console.log(`MCP binding: ${binding.ok ? (problems.length ? `no cross-project binding; ${problems.length} warning(s)` : "every registration records into this project") : "ERROR — a registration records into another project"}${problems.length ? " (dev-guard doctor --mcp)" : ""}`);
    for (const finding of problems.slice(0, 3)) console.log(`- ${finding.code}: ${finding.message}`);
    console.log("");
  }
  if (initialized) {
    const governance = await collectGovernanceDiagnostics(root).catch(() => undefined);
    if (governance) {
      printGovernanceDiagnostics(governance);
      console.log("");
    }
  }
  await printAgentStrategies(root);
}

async function isDevGuardInitialized(root: string): Promise<boolean> {
  return (await existsPath(root, ".devguard/config.json")) || (await existsPath(root, ".devguard/task.md")) || (await existsPath(root, "docs/PROJECT_STATE.md"));
}

async function runHookDoctor(root: string, options: { dryRun: boolean }): Promise<void> {
  const beforeStatus = await getHookStatus(root);
  const runtime = await readRuntimeState(root);
  const claudeCommand = await readHookCommand(root, hookConfigPaths.claudeSettingsPath, hookConfigPaths.claudeHookPath).catch(() => undefined);
  const codexCommand = await readHookCommand(root, hookConfigPaths.codexHooksPath, hookConfigPaths.codexHookPath).catch(() => undefined);
  const claudeTarget = resolveHookCommandTarget(root, claudeCommand ?? claudeHookCommand);
  const codexTarget = resolveHookCommandTarget(root, codexCommand ?? codexHookCommand);

  console.log("dev-guard doctor --hooks");
  if (options.dryRun) {
    console.log("Mode: dry-run (hook scripts are not executed)");
  } else {
    console.log("Mode: active");
    console.log("Warning: doctor --hooks directly executes hook scripts; this can run dev-guard done and dev-guard status.");
  }
  console.log("");
  console.log("Files");
  console.log(`.devguard directory exists: ${await existsPath(root, ".devguard") ? "yes" : "no"}`);
  console.log(`Claude hook script exists: ${await existsPath(root, hookConfigPaths.claudeHookPath) ? "yes" : "no"}`);
  console.log(`Codex hook script exists: ${await existsPath(root, hookConfigPaths.codexHookPath) ? "yes" : "no"}`);
  console.log(`Claude hook script executable: ${await isExecutable(root, hookConfigPaths.claudeHookPath) ? "yes" : "no"}`);
  console.log(`Codex hook script executable: ${await isExecutable(root, hookConfigPaths.codexHookPath) ? "yes" : "no"}`);
  console.log(`.claude/settings.json exists: ${await existsPath(root, hookConfigPaths.claudeSettingsPath) ? "yes" : "no"}`);
  console.log(`.codex/hooks.json exists: ${await existsPath(root, hookConfigPaths.codexHooksPath) ? "yes" : "no"}`);
  console.log("");
  console.log("Commands");
  console.log(`Claude hook command path: ${claudeCommand ?? "(not found; expected " + claudeHookCommand + ")"}`);
  console.log(`Codex hook command path: ${codexCommand ?? "(not found; expected " + codexHookCommand + ")"}`);
  console.log(`Claude command target: ${claudeTarget ?? "unparseable"}`);
  console.log(`Codex command target: ${codexTarget ?? "unparseable"}`);
  console.log(`Claude command target exists: ${claudeTarget && await existsAbsolutePath(claudeTarget) ? "yes" : "no"}`);
  console.log(`Codex command target exists: ${codexTarget && await existsAbsolutePath(codexTarget) ? "yes" : "no"}`);
  console.log(`Claude command parseable: ${claudeTarget ? "yes" : "no"}`);
  console.log(`Codex command parseable: ${codexTarget ? "yes" : "no"}`);
  console.log("");
  console.log("Runtime");
  console.log(`latest hook log exists: ${await latestHookLogExists(root) ? "yes" : "no"}`);
  console.log(`latest hook trigger time: ${beforeStatus.lastTrigger ?? "none"}`);
  console.log(`latest hook success: ${beforeStatus.lastSuccess === undefined ? "unknown" : beforeStatus.lastSuccess ? "yes" : "no"}`);
  console.log(`pending files count: ${runtime.pendingChangedFiles.length}`);
  console.log(`runtime status: ${runtime.lastStatus ?? "idle"}`);

  if (!options.dryRun) {
    console.log("");
    console.log("Direct hook execution tests");
    const tests = [
      { label: ".devguard/hooks/claude-stop.sh", path: hookConfigPaths.claudeHookPath },
      { label: "echo '{}' | .devguard/hooks/claude-stop.sh", path: hookConfigPaths.claudeHookPath, input: "{}\n" },
      { label: ".devguard/hooks/codex-stop.sh", path: hookConfigPaths.codexHookPath },
      { label: "echo '{}' | .devguard/hooks/codex-stop.sh", path: hookConfigPaths.codexHookPath, input: "{}\n" }
    ];
    for (const test of tests) {
      const result = runHookScript(root, test.path, test.input);
      console.log(`${test.label}: ${result.ok ? "PASS" : "FAIL"} exit=${result.status ?? "signal"} duration_ms=${result.durationMs}`);
      if (!result.ok && result.error) console.log(`  ${result.error}`);
    }
  }

  const afterStatus = await getHookStatus(root);
  console.log("");
  console.log("After");
  console.log(`hook log generated: ${await latestHookLogExists(root) ? "yes" : "no"}`);
  console.log(`status Last Hook Trigger: ${afterStatus.lastTrigger ?? "none"}`);
  console.log(`status Last Hook Success: ${afterStatus.lastSuccess === undefined ? "unknown" : afterStatus.lastSuccess ? "yes" : "no"}`);
  console.log("");
  console.log("Expected next step:");
  console.log(expectedHookNextStep(afterStatus, runtime.pendingChangedFiles.length, runtime.lastStatus));
}

async function runAgentDoctor(root: string): Promise<void> {
  console.log("dev-guard doctor --agents");
  await printAgentStrategies(root);
  await printInstructionAuthority();
}

// Detection lives in instruction-authority.ts (shared with prepare and the
// Dashboard); re-exported here for existing callers.
export { findLegacyGlobalInstructions, type LegacyGlobalInstruction } from "./instruction-authority.js";

async function printInstructionAuthority(): Promise<void> {
  const legacy = await findLegacyGlobalInstructions();
  console.log("");
  console.log("Instruction Authority");
  if (legacy.length === 0) {
    console.log("PASS Agent instructions are compatible with the current DevGuard workflow");
    return;
  }
  for (const entry of legacy) {
    console.log("WARN Legacy DevGuard instructions detected");
    console.log(`File: ${displayInstructionPath(entry.path)}`);
    console.log(`Lines: ${formatLineRanges(entry.lines)}`);
    console.log(`Fix: ${LEGACY_FIX_COMMAND}`);
  }
}

/**
 * `doctor --agents --fix [--dry-run]`: the only DevGuard path that writes a
 * user-level instruction file. Preview first, default answer NO, backup
 * before the single write, detector re-run after it.
 */
export async function runLegacyInstructionFix(options: { dryRun: boolean; home?: string; ask?: (question: string) => Promise<string> }): Promise<void> {
  const plans = await planLegacyInstructionFixes(options.home);
  console.log(`dev-guard doctor --agents --fix${options.dryRun ? " --dry-run" : ""}`);
  if (plans.length === 0) {
    console.log("PASS Agent instructions are compatible with the current DevGuard workflow");
    console.log("Nothing to fix.");
    return;
  }
  const fixable = plans.filter((plan) => plan.status === "fixable");
  for (const plan of plans.filter((entry) => entry.status === "ambiguous")) {
    console.log("");
    console.log(`REFUSE AUTO-FIX ${plan.displayPath}`);
    console.log(`Lines to review by hand: ${formatLineRanges(plan.reviewLines)}`);
    console.log(plan.unsafe ? `Reason: ${plan.unsafe}.` : "Reason: these lines mention DevGuard markdown but are not part of a recognized obsolete DevGuard block, so DevGuard will not remove them.");
    process.exitCode = 1;
  }
  if (fixable.length === 0) return;
  console.log("");
  console.log("Found obsolete DevGuard instructions:");
  for (const plan of fixable) printFixPlan(plan, options.dryRun);
  console.log("");
  console.log("These instructions conflict with the current MCP-first workflow.");
  console.log("");
  console.log("DevGuard will remove ONLY the obsolete DevGuard block.");
  console.log("All other user instructions will be preserved.");
  if (options.dryRun) {
    console.log("");
    console.log(`Dry run: nothing was changed. To remove it: ${LEGACY_FIX_COMMAND}`);
    return;
  }
  console.log("");
  const answer = await (options.ask ?? askLine)("Continue? [y/N] ");
  if (!/^y(?:es)?$/i.test(answer.trim())) {
    console.log("No changes made.");
    return;
  }
  for (const plan of fixable) {
    const outcome = await applyLegacyInstructionFix(plan, { home: options.home });
    console.log("");
    if (outcome.status === "FIXED") {
      console.log(`✓ Removed obsolete DevGuard instructions (${plan.displayPath})`);
      console.log(`✓ Backup: ${outcome.backupPath}`);
      console.log("✓ MCP-first instruction conflict cleared");
    } else if (outcome.status === "PARTIAL") {
      console.log(`PARTIAL ${plan.displayPath}: the block was removed, but DevGuard still detects legacy lines ${formatLineRanges(outcome.remainingLines)}. Review them by hand; DevGuard will not edit again.`);
      console.log(`Backup: ${outcome.backupPath}`);
      process.exitCode = 1;
    } else {
      console.log(`FAILED ${plan.displayPath}: ${outcome.reason}`);
      if (outcome.backupPath) console.log(`Backup: ${outcome.backupPath}`);
      process.exitCode = 1;
    }
  }
}

function printFixPlan(plan: LegacyFilePlan, dryRun: boolean): void {
  console.log("");
  console.log(plan.displayPath);
  console.log(`  conflicting lines ${formatLineRanges(plan.conflictLines)}`);
  for (const block of plan.blocks) {
    console.log(`  block to remove: lines ${block.startLine}–${block.endLine}${block.removeEnd > block.endLine || block.removeStart < block.startLine ? ` (plus the blank line(s) it leaves: ${block.removeStart}–${block.removeEnd} removed)` : ""}`);
    if (dryRun) for (const line of block.preview) console.log(`    - ${line}`);
  }
  if (dryRun) {
    const removed = plan.blocks.reduce((sum, block) => sum + block.removeEnd - block.removeStart + 1, 0);
    const kept = plan.totalLines - removed;
    console.log(kept > 0 ? `  will NOT touch: the other ${kept} line(s) of this file, or any other file` : "  will NOT touch: any other file. This file holds nothing else; it will be left empty (not deleted).");
  }
}

/** Default NO: an empty answer, EOF, or a non-interactive stdin all mean no. */
function askLine(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
    rl.on("close", () => {
      if (!answered) resolve("");
    });
  });
}

async function printAgentStrategies(root: string): Promise<void> {
  const report = await getAgentStrategyReport(root);
  const codexNotify = await getCodexNotifyConfigStatus();
  console.log("Agent Strategies");
  console.log("");
  console.log("Claude Code");
  printStrategy(report.claude);
  console.log("");
  console.log("Codex");
  console.log(`- recommended strategy: ${report.codexNotify.name}`);
  console.log(`- user-level notify configured: ${formatStrategyFlag(codexNotify.notifyConfigured)}`);
  console.log(`- existing notify detected: ${formatStrategyFlag(codexNotify.existingNotifyDetected)}`);
  console.log(`- notify command: ${formatNotifyCommand(codexNotify.notify)}`);
  console.log(`- dispatcher installed: ${formatStrategyFlag(codexNotify.dispatcherInstalled)}`);
  // Codex may call the dispatcher through another notify program (e.g. a
  // client that chains it with --previous-notify): that is configured too.
  console.log(`- dispatcher configured: ${codexNotify.notifyIsDispatcher ? "yes" : codexNotify.notifyWrapsDispatcher ? `yes (called through ${basename(codexNotify.notify?.[0] ?? "another notify program")} --previous-notify)` : "no"}`);
  console.log(`- dispatcher path: ${codexNotify.dispatcherPath}`);
  console.log(`- notify available: ${formatStrategyFlag(report.codexNotify.available)}`);
  console.log(`- notify installed: ${formatStrategyFlag(report.codexNotify.installed)}`);
  console.log(`- notify script verified: ${formatStrategyFlag(report.codexNotify.scriptVerified)}`);
  console.log(`- notify runtime verified: ${formatStrategyFlag(report.codexNotify.runtimeVerified)}`);
  console.log(`- stop hook installed: ${formatStrategyFlag(report.codexStopHook.installed)}`);
  console.log(`- stop hook script verified: ${formatStrategyFlag(report.codexStopHook.scriptVerified)}`);
  console.log(`- stop hook requires trust: ${formatStrategyFlag(report.codexStopHook.requiresUserTrust)}`);
  console.log(`- stop hook runtime verified: ${formatStrategyFlag(report.codexStopHook.runtimeVerified)}`);
  console.log(`- jsonl listener installed: ${formatStrategyFlag(report.codexJsonlListener.installed)}`);
  console.log(`- jsonl listener runtime verified: ${formatStrategyFlag(report.codexJsonlListener.runtimeVerified)}`);
  console.log(`- next: ${report.codexNotify.runtimeVerified ? "Codex notify runtime verified." : report.codexNotify.next}`);
  if (!report.codexStopHook.runtimeVerified) {
    console.log(`- stop hook next: ${report.codexStopHook.next}`);
  }
  console.log("");
  console.log("Manual");
  printStrategy(report.manual);
}

function printStrategy(strategy: Awaited<ReturnType<typeof getAgentStrategyReport>>["strategies"][number]): void {
  console.log(`- strategy: ${strategy.name}`);
  console.log(`- available: ${formatStrategyFlag(strategy.available)}`);
  console.log(`- installed: ${formatStrategyFlag(strategy.installed)}`);
  console.log(`- script verified: ${formatStrategyFlag(strategy.scriptVerified)}`);
  console.log(`- runtime verified: ${formatStrategyFlag(strategy.runtimeVerified)}`);
  console.log(`- requires user trust: ${formatStrategyFlag(strategy.requiresUserTrust)}`);
  console.log(`- recommended: ${formatStrategyFlag(strategy.recommended)}`);
  console.log(`- next: ${strategy.next}`);
}

async function memoryCacheSize(root: string): Promise<number> {
  const files = [
    ".devguard/project-index.json",
    ".devguard/file-summaries.json",
    ".devguard/project-map.md",
    ".devguard/project-identity.json",
    ".devguard/drift-telemetry.json"
  ];
  const sizes = await Promise.all(
    files.map(async (file) => {
      try {
        return (await stat(fromRoot(root, file))).size;
      } catch {
        return 0;
      }
    })
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

function isStale(createdAt: string): boolean {
  const ageDays = (Date.now() - Date.parse(createdAt)) / 86_400_000;
  return Number.isFinite(ageDays) && ageDays > 90;
}

async function existsPath(root: string, path: string): Promise<boolean> {
  return existsAbsolutePath(fromRoot(root, path));
}

async function existsAbsolutePath(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(root: string, path: string): Promise<boolean> {
  try {
    await access(fromRoot(root, path), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function readHookCommand(root: string, configPath: string, hookPath: string): Promise<string | undefined> {
  const text = await readTextFile(fromRoot(root, configPath));
  const parsed = JSON.parse(text || "{}") as unknown;
  return findHookCommand(parsed, hookPath);
}

function findHookCommand(value: unknown, hookPath: string): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findHookCommand(item, hookPath);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.command === "string" && obj.command.includes(hookPath)) {
      return obj.command;
    }
    for (const item of Object.values(obj)) {
      const found = findHookCommand(item, hookPath);
      if (found) return found;
    }
  }
  return undefined;
}

function resolveHookCommandTarget(root: string, command: string): string | undefined {
  let value = command.trim();
  if (!value) return undefined;
  value = value.replace(/\$\{CLAUDE_PROJECT_DIR\}/g, root);
  value = value.replace(/\$\(git rev-parse --show-toplevel\)/g, root);
  value = stripMatchingQuotes(value);
  return value.startsWith("/") ? value : undefined;
}

function stripMatchingQuotes(value: string): string {
  let next = value.trim();
  while ((next.startsWith('"') && next.endsWith('"')) || (next.startsWith("'") && next.endsWith("'"))) {
    next = next.slice(1, -1).trim();
  }
  return next;
}

async function latestHookLogExists(root: string): Promise<boolean> {
  return (await existsPath(root, hookConfigPaths.claudeLogPath)) || (await existsPath(root, hookConfigPaths.codexLogPath));
}

function runHookScript(root: string, path: string, input?: string): { ok: boolean; status: number | null; durationMs: number; error?: string } {
  const started = Date.now();
  const result = spawnSync(fromRoot(root, path), {
    cwd: root,
    encoding: "utf8",
    input,
    env: { ...process.env, DEV_GUARD_HOOK_SOURCE: "direct_test" },
    timeout: 30_000
  });
  const error = result.error ? result.error.message : [result.stderr, result.stdout].filter(Boolean).join("\n").slice(0, 500);
  return {
    ok: result.status === 0,
    status: result.status,
    durationMs: Date.now() - started,
    error: error || undefined
  };
}

function expectedHookNextStep(status: Awaited<ReturnType<typeof getHookStatus>>, pendingCount: number, runtimeStatus?: string): string {
  const installed = (status.claudeInstalled && status.claudeHookFile) || (status.codexInstalled && status.codexHookFile);
  const verified = status.claudeLastSuccess === true || status.codexLastSuccess === true;
  if (!installed) return "Run dev-guard watch (installs hooks on first run), or dev-guard install-hooks for recovery.";
  if (!verified) return "Hooks are installed but not verified. Run dev-guard doctor --hooks, trust Codex hooks with /hooks if needed, or fallback: dev-guard done.";
  if (pendingCount > 0 || runtimeStatus === "ready_for_done") return "Hook scripts are verified. Wait for the agent Stop Hook, or fallback: dev-guard done.";
  return "Hook scripts are verified. Run dev-guard watch before the next agent task.";
}
