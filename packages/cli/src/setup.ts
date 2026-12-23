import { resolve } from "node:path";
import { resolveAIAssistOptIn } from "./config.js";
import { installHooks } from "./hooks.js";
import { readProjectKnowledge } from "./knowledge.js";
import { planProjectSetup, prepareProject, validateProjectRoot, type PrepareResult, type SetupPlanEntry } from "./prepare.js";
import { ensureInitialProjectFiles } from "./init.js";
import { PLUGIN_CLIENTS, parsePluginClients, projectRunsDevguardStopHook, readIntegrations, writeIntegrations, type Integrations, type PluginClient } from "./plugin-integration.js";
import { findDevguardProjectEntries, pruneDevguardProjectEntries } from "./plugin-setup.js";

export { validateProjectRoot };

/**
 * `dev-guard setup` — OPTIONAL preflight. `dev-guard watch` is the normal
 * entry point and runs the very same preparation (prepareProject) on its
 * own; setup exists for preparing/inspecting a project without starting the
 * watcher (CI, scripted environments, `--dry-run`, onboarding diagnosis).
 * Deterministic and non-interactive: no prompts and no OpenAI calls.
 */
export async function runSetup(root: string, args: string[] = []): Promise<void> {
  const invalid = await validateProjectRoot(root);
  if (invalid) {
    console.error(`dev-guard setup: ${invalid}`);
    process.exitCode = 1;
    return;
  }

  // Agent plugins (0.17): `--plugin claude|codex|all` marks agents whose MCP
  // server and Stop hook come from the DevGuard plugin; `--no-plugin` goes
  // back to project-level entries; `--prune-project-entries` removes
  // DevGuard's own project-level entries for plugin agents.
  const pluginIndex = args.indexOf("--plugin");
  const pluginValue = pluginIndex !== -1 ? args[pluginIndex + 1] : undefined;
  const noPlugin = args.includes("--no-plugin");
  const prune = args.includes("--prune-project-entries");
  if (pluginIndex !== -1 && (!pluginValue || pluginValue.startsWith("-"))) {
    console.error("dev-guard setup: --plugin needs claude, codex or all (comma-separated). Nothing was written.");
    process.exitCode = 2;
    return;
  }
  const parsed = parsePluginClients(pluginValue);
  if (parsed.invalid.length > 0) {
    console.error(`dev-guard setup: unknown --plugin agent ${parsed.invalid.join(", ")} (use claude, codex or all). Nothing was written.`);
    process.exitCode = 2;
    return;
  }
  if (noPlugin && pluginIndex !== -1) {
    console.error("dev-guard setup: --plugin and --no-plugin cannot be combined. Nothing was written.");
    process.exitCode = 2;
    return;
  }
  const integrationChanges: Integrations = noPlugin
    ? { claude: "project", codex: "project" }
    : Object.fromEntries(parsed.clients.map((client) => [client, "plugin"]));

  if (args.includes("--dry-run")) {
    const current = await readIntegrations(root);
    const effective: Integrations = { ...current };
    for (const client of PLUGIN_CLIENTS) {
      if (integrationChanges[client] === "project") delete effective[client];
      else if (integrationChanges[client] === "plugin") effective[client] = "plugin";
    }
    printPlan(await planProjectSetup(root, { integrations: effective }));
    const pluginClients = PLUGIN_CLIENTS.filter((client) => effective[client] === "plugin");
    if (pluginClients.length > 0) {
      const entries = await findDevguardProjectEntries(root, pluginClients);
      if (entries.length > 0) {
        console.log("");
        console.log(prune ? "Would remove (DevGuard's own project entries; the plugin provides these)" : "DevGuard project entries that would run next to the plugin");
        for (const entry of entries) console.log(`  ${entry.file} — ${entry.kind === "mcp" ? "dev-guard MCP server" : "DevGuard Stop hook"} (${entry.client === "claude" ? "Claude Code" : "Codex"})`);
      }
    }
    return;
  }

  if (Object.keys(integrationChanges).length > 0) {
    try {
      // The DevGuard workspace (config.json with its defaults) exists before
      // the integration choice is written into it.
      await ensureInitialProjectFiles(root);
      const previous = await readIntegrations(root);
      const written = await writeIntegrations(root, integrationChanges);
      if (written.changed) {
        const plugin = PLUGIN_CLIENTS.filter((client) => written.integrations[client] === "plugin");
        console.log(`Plugin integration: ${plugin.length > 0 ? plugin.map(clientLabel).join(", ") : "none (project-level MCP and hooks)"} (saved in .devguard/config.json)`);
      }
      // Back from the plugin: setup skips hook registration once any hook
      // file exists, and a plugin migration (--prune-project-entries) leaves
      // those files without DevGuard's Stop handler. Re-register it for each
      // agent that was on the plugin, merged next to the user's own hooks.
      const backToProject = PLUGIN_CLIENTS.filter((client) => previous[client] === "plugin" && written.integrations[client] !== "plugin");
      if (backToProject.length > 0) {
        const restored = await installHooks(root, { agent: backToProject.length === PLUGIN_CLIENTS.length ? "all" : backToProject[0], mergeCodexHooks: true });
        const configs = restored.created.filter((file) => /\.(claude|codex)\//.test(file));
        if (configs.length > 0) console.log(`Project Stop hook restored: ${configs.join(", ")}`);
      }
    } catch (error) {
      console.error(`dev-guard setup: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
  }

  const startedAt = Date.now();
  console.log("DevGuard setup");
  console.log("");
  let result: PrepareResult;
  try {
    result = await prepareProject(root, { verifyMcp: "always", onProgress: (line) => console.log(`  ${line}`) });
  } catch (error) {
    console.error(`dev-guard setup: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const elapsedMs = Date.now() - startedAt;
  await printSummary(root, result, elapsedMs);
  await reportPluginEntries(root, prune);
}

function clientLabel(client: PluginClient): string {
  return client === "claude" ? "Claude Code" : "Codex";
}

/**
 * Plugin agents: DevGuard's own project-level MCP/Stop entries would run a
 * second server and a second Stop next to the plugin's. Listed by default;
 * removed (exact DevGuard entries only) with --prune-project-entries.
 */
async function reportPluginEntries(root: string, prune: boolean): Promise<void> {
  const integrations = await readIntegrations(root);
  const pluginClients = PLUGIN_CLIENTS.filter((client) => integrations[client] === "plugin");
  if (pluginClients.length === 0) return;
  if (prune) {
    const pruned = await pruneDevguardProjectEntries(root, pluginClients);
    if (pruned.removed.length === 0 && pruned.kept.length === 0) return;
    console.log("");
    console.log("Project entries");
    for (const entry of pruned.removed) console.log(`  removed: ${entry.file} — ${entry.kind === "mcp" ? "dev-guard MCP server" : "DevGuard Stop hook"} (${clientLabel(entry.client)})`);
    for (const entry of pruned.kept) console.log(`  kept:    ${entry.file} — ${entry.reason}`);
    if (pruned.trackedFiles.length > 0) console.log(`  note: ${pruned.trackedFiles.join(", ")} ${pruned.trackedFiles.length === 1 ? "is" : "are"} tracked by Git; teammates who rely on the project entries need them, so review before committing.`);
    return;
  }
  const entries = await findDevguardProjectEntries(root, pluginClients);
  if (entries.length === 0) return;
  console.log("");
  console.log("Project entries next to the plugin");
  for (const entry of entries) console.log(`  ${entry.file} — ${entry.kind === "mcp" ? "dev-guard MCP server (the agent sees DevGuard's tools twice)" : "DevGuard Stop hook (the plugin's Stop hook defers to it)"} (${clientLabel(entry.client)})`);
  console.log("  Remove DevGuard's own entries (nothing else is touched): dev-guard setup --plugin " + pluginClients.join(",") + " --prune-project-entries");
}

function printPlan(plan: SetupPlanEntry[]): void {
  console.log("DevGuard setup --dry-run (no files are written)");
  const groups: Array<{ title: string; action: SetupPlanEntry["action"] }> = [
    { title: "Would create", action: "create" },
    { title: "Would update", action: "update" },
    { title: "Already configured", action: "unchanged" },
    { title: "Warning", action: "warning" }
  ];
  for (const group of groups) {
    const entries = plan.filter((entry) => entry.action === group.action);
    if (entries.length === 0) continue;
    console.log("");
    console.log(group.title);
    for (const entry of entries) console.log(`  ${entry.label}${entry.detail ? ` — ${entry.detail}` : ""}`);
  }
}

async function printSummary(root: string, result: PrepareResult, elapsedMs: number): Promise<void> {
  const [knowledge, aiOptIn, claudeStop, codexStop] = await Promise.all([
    readProjectKnowledge(root),
    resolveAIAssistOptIn(root),
    projectRunsDevguardStopHook(root, "claude").catch(() => ({ registered: false })),
    projectRunsDevguardStopHook(root, "codex").catch(() => ({ registered: false }))
  ]);
  const gitRoot = result.facts.gitRoot;
  const detected = result.facts.knowledge.detected;
  // Only print what was actually detected — never "unknown" placeholders.
  const known = (value: string | undefined) => (value && !/^\(?unknown\)?$/i.test(value.trim()) ? value : undefined);

  console.log("");
  console.log(result.warnings.length > 0 ? "DevGuard setup complete (with warnings)" : "DevGuard setup complete");

  console.log("");
  console.log("Project");
  printLine("Package manager", known(knowledge?.summary.packageManager ?? detected.packageManager));
  printLine("Framework", known(knowledge?.summary.framework ?? detected.framework));
  printLine("Language", known(knowledge?.summary.language));
  if (knowledge && knowledge.summary.sourceRoots.length > 0) printLine("Source roots", String(knowledge.summary.sourceRoots.length));
  printLine("Files indexed", String(result.facts.filesIndexed));
  printLine("Git", gitRoot ? (resolve(gitRoot) === resolve(root) ? "repository" : `inside ${gitRoot} (run setup at the repository root)`) : "not a git repository (see warning below)");
  const ignore = result.facts.gitIgnore;
  if (ignore.status !== "not-git") {
    printLine("Local state", ignore.trackedDevguardFiles > 0 ? ".devguard/ tracked by Git (see warning below)" : ignore.added.length > 0 ? `ignored in Git (added ${ignore.added.join(", ")} to .gitignore)` : "ignored in Git");
  }

  const commands = [
    ["Build", known(detected.buildCommand)],
    ["Test", known(detected.testCommand)],
    ["Typecheck", known(detected.typecheckCommand)]
  ] as const;
  if (commands.some(([, value]) => value)) {
    console.log("");
    console.log("Commands");
    for (const [label, value] of commands) printLine(label, value ?? "not detected");
  }

  const mcpState = (value: string) => (value === "warning" ? "warning" : value === "plugin" ? "provided by the DevGuard plugin" : "ready");
  console.log("");
  console.log("Integrations");
  printLine("Claude MCP", mcpState(result.facts.mcp.claude));
  printLine("Codex MCP", mcpState(result.facts.mcp.codex));
  printLine("MCP server check", result.facts.mcp.verification === "pass" ? "prepare_task_context available" : result.facts.mcp.verification);
  printLine("Agent instructions", result.facts.instructions.warnings.length > 0 ? "warning" : "ready (AGENTS.md, CLAUDE.md)");
  // Registered = the agent config names DevGuard's Stop script and the script
  // exists. A hook file alone is not enough: after a plugin migration it can
  // exist without DevGuard's handler.
  const hooks = [claudeStop.registered ? "Claude" : undefined, codexStop.registered ? "Codex" : undefined].filter(Boolean);
  const integrations = await readIntegrations(root);
  const pluginHooks = PLUGIN_CLIENTS.filter((client) => integrations[client] === "plugin").map(clientLabel);
  const hookParts = [...hooks, ...pluginHooks.map((label) => `${label} via plugin`)];
  printLine("Completion hook", hookParts.length > 0 ? `ready (${hookParts.join(", ")})` : result.facts.hooksInstalled ? "not registered — run dev-guard install-hooks (or dev-guard done manually)" : "not installed — run dev-guard done manually");

  console.log("");
  console.log("AI");
  printLine("Context broker", "deterministic — no API key needed");
  printLine(
    "OpenAI API",
    !aiOptIn.enabled ? "not configured (optional)" : aiOptIn.apiKey ? "enabled (optional Quality Report summary)" : "enabled but no key — reports use local rules"
  );

  if (result.warnings.length > 0) {
    console.log("");
    console.log("Warnings");
    for (const warning of result.warnings) console.log(`  ! ${warning}`);
  }

  console.log("");
  console.log(`${result.didWork ? "Prepared" : "Already up to date"} in ${(elapsedMs / 1000).toFixed(1)}s`);
  console.log("");
  console.log("Next");
  console.log("  dev-guard watch   (no need to run setup again; watch keeps this up to date)");
}

function printLine(label: string, value: string | undefined): void {
  if (value === undefined) return;
  console.log(`  ${`${label}:`.padEnd(20)}${value}`);
}
