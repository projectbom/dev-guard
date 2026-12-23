import { chmod, mkdir, stat } from "node:fs/promises";
import { CLAUDE_POLICY_HOOK_SCRIPT, CODEX_POLICY_HOOK_SCRIPT } from "./policy-hook.js";
import { assertPolicyChangeAllowed } from "./governance-cli.js";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fromRoot, readTailLines, readTextFile, readTextFilePrefix, writeTextFile } from "./fs.js";
import { migrateLegacyDevguardDir } from "./migration.js";
import { devguardPaths } from "./paths.js";
import { HOOK_LOG_GENERATIONS, HOOK_LOG_ROTATE_BYTES } from "./hook-log-policy.js";
import { formatNotifyCommand, getCodexNotifyConfigStatus, installCodexNotifyDispatcher } from "./codex-notify.js";

interface InstallHooksResult {
  created: string[];
  skipped: string[];
  reportPath: string;
}

type InstallAgent = "claude" | "codex" | "codex-notify" | "all" | "auto" | "claude-policy" | "codex-policy" | "desktop-commander";

export interface HookStatus {
  claudeInstalled: boolean;
  codexInstalled: boolean;
  claudeHookFile: boolean;
  codexHookFile: boolean;
  lastTrigger?: string;
  lastSuccess?: boolean;
  claudeLastTrigger?: string;
  claudeLastSuccess?: boolean;
  codexLastTrigger?: string;
  codexLastSuccess?: boolean;
}

const claudeHookPath = devguardPaths.claudeHook;
const codexHookPath = devguardPaths.codexHook;
const codexNotifyHookPath = devguardPaths.codexNotifyHook;
const codexListenerPath = devguardPaths.codexEventListener;
const claudeSettingsPath = ".claude/settings.json";
const codexHooksPath = ".codex/hooks.json";
const hookStatusPath = devguardPaths.hookStatus;
const claudeLogPath = devguardPaths.claudeLog;
const codexLogPath = devguardPaths.codexLog;
const codexNotifyLogPath = devguardPaths.codexNotifyLog;
export const claudeHookCommand = '${CLAUDE_PROJECT_DIR}/.devguard/hooks/claude-stop.sh';
export const codexHookCommand = '"$(git rev-parse --show-toplevel)/.devguard/hooks/codex-stop.sh"';
export const hookConfigPaths = {
  claudeSettingsPath,
  codexHooksPath,
  claudeHookPath,
  codexHookPath,
  codexNotifyHookPath,
  claudeLogPath,
  codexLogPath,
  codexNotifyLogPath
} as const;

export async function runInstallHooks(root: string, args: string[]): Promise<void> {
  const force = args.includes("--force");
  const installDispatcher = args.includes("--install-dispatcher");
  const agent = readAgentOption(args);
  if (agent === "claude-policy" || agent === "codex-policy" || agent === "desktop-commander") assertPolicyChangeAllowed(process.env);
  if (agent === "desktop-commander") {
    const { installDcShellGuard } = await import("./dc-shell-guard.js");
    const result = await installDcShellGuard({ uninstall: args.includes("--uninstall") });
    console.log("dev-guard install-hooks");
    console.log("agent: desktop-commander (shell guard)");
    console.log(`${result.action}: ${result.file}`);
    if (result.backup) console.log(`backup: ${result.backup}`);
    if (result.action !== "removed" && result.action !== "absent") {
      console.log(`runs: ${result.node} ${result.cli} start`);
      console.log("note: the guard is off while that node path is missing (for example after a node upgrade); `dev-guard doctor --governance` then reports it STALE, and running this command again repairs it.");
      console.log("scope: only `zsh -c` shells started by Desktop Commander's remote device (DC_REMOTE_DEVICE=true), only inside DevGuard projects.");
      console.log("not covered: Desktop Commander write_file/edit_block/move_file, a non-zsh `shell`, interact_with_process input, edits to ~/.zshenv.");
      console.log("Desktop Commander's own installation and configuration were not changed.");
    }
    return;
  }
  const uninstall = args.includes("--uninstall");
  const result = agent === "claude-policy"
    ? uninstall ? await uninstallPolicyHook(root, "claude") : await installClaudePolicyHook(root, { force })
    : agent === "codex-policy"
      ? uninstall ? await uninstallPolicyHook(root, "codex") : await installCodexPolicyHook(root, { force })
      : await installHooksForRequest(root, { force, agent, installDispatcher });
  console.log("dev-guard install-hooks");
  console.log(`agent: ${agent}`);
  if (result.created.length > 0) {
    console.log("created:");
    for (const file of result.created) console.log(`- ${file}`);
  }
  if (result.skipped.length > 0) {
    console.log("skipped:");
    for (const file of result.skipped) console.log(`- ${file}`);
  }
  console.log(`report: ${result.reportPath}`);
}

/**
 * `dev-guard install-hooks` as typed. `auto` and `all` leave out the agents
 * the project serves through the DevGuard plugin (`integrations` in
 * `.devguard/config.json`, set by `setup --plugin`), the same as setup and
 * watch, so a bare `install-hooks` never undoes a plugin migration. Naming
 * the agent (`--agent claude|codex`) is an explicit request and still
 * installs; the plugin's Stop hook then defers to the project hook.
 */
async function installHooksForRequest(root: string, options: { force: boolean; agent: InstallAgent; installDispatcher: boolean }): Promise<InstallHooksResult> {
  const { PLUGIN_CLIENTS, readIntegrations, servedByPlugin } = await import("./plugin-integration.js");
  const integrations = await readIntegrations(root);
  const pluginClients = PLUGIN_CLIENTS.filter((client) => servedByPlugin(integrations, client));
  const broad = options.agent === "auto" || options.agent === "all";
  const result = await installHooks(root, { ...options, ...(broad && pluginClients.length > 0 ? { exclude: pluginClients } : {}) });
  if (!broad) {
    const named = options.agent === "claude" ? "claude" : options.agent === "codex" ? "codex" : undefined;
    if (named && pluginClients.includes(named)) {
      result.skipped.push(`note: this project is set up for the DevGuard plugin for ${named === "claude" ? "Claude Code" : "Codex"}; its Stop hook defers to the project hook just installed. To go back to the plugin only: dev-guard setup --plugin ${named} --prune-project-entries`);
    }
  }
  return result;
}

export async function installHooks(root: string, options: { force?: boolean; agent?: InstallAgent; installDispatcher?: boolean; exclude?: ReadonlyArray<"claude" | "codex">; mergeCodexHooks?: boolean } = {}): Promise<InstallHooksResult> {
  const migration = await migrateLegacyDevguardDir(root, { force: options.force });
  const created: string[] = [];
  const skipped: string[] = migration.message ? [migration.message] : [];
  const agent = options.agent ?? "auto";
  // `exclude`: agents served by the DevGuard plugin (setup, watch and a bare
  // `install-hooks`; see installHooksForRequest) — the
  // plugin's own Stop hook completes their turns, so no project entry is added.
  const excludeClaude = Boolean(options.exclude?.includes("claude"));
  const excludeCodex = Boolean(options.exclude?.includes("codex"));
  const installClaude = !excludeClaude && (agent === "all" || agent === "claude" || (agent === "auto" && commandAvailable("claude")));
  const installCodexStopHook = !excludeCodex && (agent === "all" || agent === "codex" || agent === "auto");
  const installCodexNotify = !excludeCodex && (agent === "all" || agent === "codex-notify" || agent === "codex" || agent === "auto");
  if (excludeClaude) skipped.push("Claude Code Stop Hook (provided by the DevGuard plugin for Claude Code)");
  if (excludeCodex) skipped.push("Codex Stop Hook and notify (provided by the DevGuard plugin for Codex)");
  const files: Array<{ path: string; content: string; executable?: boolean }> = [
    ...(installClaude ? [{ path: claudeHookPath, content: shellHook("claude", claudeLogPath), executable: true }] : []),
    ...(installCodexStopHook ? [{ path: codexHookPath, content: shellHook("codex", codexLogPath), executable: true }] : []),
    ...(installCodexNotify ? [{ path: codexNotifyHookPath, content: codexNotifyHook(), executable: true }] : []),
    ...(installCodexStopHook ? [{ path: codexListenerPath, content: codexEventListener(), executable: true }] : [])
  ];

  for (const file of files) {
    const absolute = fromRoot(root, file.path);
    if (existsSync(absolute) && !options.force) {
      skipped.push(`${file.path} (exists; use --force to overwrite)`);
      continue;
    }
    try {
      await writeTextFile(absolute, file.content);
      if (file.executable) {
        await chmod(absolute, 0o755);
      }
      created.push(file.path);
    } catch (error) {
      skipped.push(`${file.path} (${errorMessage(error)})`);
    }
  }
  if (installClaude) {
    await installJsonHookConfig(root, claudeSettingsPath, createClaudeHookConfig, { ...options, mergeExisting: true }, created, skipped);
  } else if (agent === "auto" && !excludeClaude) {
    skipped.push("Claude Code Stop Hook (claude command not detected; run dev-guard install-hooks --agent claude to force)");
  }
  if (installCodexStopHook) {
    // An existing .codex/hooks.json is the user's file: only --force or an
    // explicit merge (setup --no-plugin re-registering DevGuard's own Stop
    // hook after a plugin migration removed it) adds DevGuard's handler to it.
    await installJsonHookConfig(root, codexHooksPath, createCodexHookConfig, { ...options, mergeExisting: Boolean(options.mergeCodexHooks) }, created, skipped);
  }
  if (installCodexNotify) {
    const notifyStatus = await getCodexNotifyConfigStatus();
    if (options.force || options.installDispatcher) {
      try {
        const dispatcher = await installCodexNotifyDispatcher({ force: options.force });
        if (dispatcher.changed) {
          created.push(dispatcher.dispatcherPath);
        }
        if (dispatcher.backupPath) created.push(`${dispatcher.backupPath} (backup)`);
        skipped.push(dispatcher.message);
      } catch (error) {
        skipped.push(`Codex notify dispatcher install failed (${errorMessage(error)})`);
      }
    } else if (notifyStatus.notifyIsDispatcher) {
      skipped.push("Codex notify dispatcher already configured in ~/.codex/config.toml");
    } else if (notifyStatus.existingNotifyDetected) {
      skipped.push(`Existing Codex notify detected: ${formatNotifyCommand(notifyStatus.notify)}`);
      skipped.push("Run dev-guard install-hooks --agent codex-notify --install-dispatcher to preserve it through ~/.codex/dev-guard-notify-dispatcher.sh");
    } else {
      skipped.push("Codex notify config is user-level only; run dev-guard install-hooks --agent codex-notify --install-dispatcher to configure ~/.codex/config.toml");
    }
  }
  await writeHookStatusReport(root);
  return { created, skipped, reportPath: hookStatusPath };
}

export async function getHookStatus(root: string, preloadedStates?: HookStates): Promise<HookStatus> {
  const states = preloadedStates ?? (await readHookStates(root));
  const claudeLastLine = states["claude.stop"].last;
  const codexLastLine = latestTimestampedLine(definedLines([states["codex.stop"].last, states["codex.notify"].last]));
  const finalLines = definedLines(hookStateNames.filter((name) => name !== "codex.turn.completed").map((name) => states[name].last));
  const lastLine = latestTimestampedLine(finalLines) ?? latestTimestampedLine(definedLines(hookStateNames.map((name) => states[name].trigger)));
  return {
    claudeInstalled: existsSync(fromRoot(root, claudeSettingsPath)),
    codexInstalled: existsSync(fromRoot(root, codexHooksPath)),
    claudeHookFile: existsSync(fromRoot(root, claudeHookPath)),
    codexHookFile: existsSync(fromRoot(root, codexHookPath)),
    lastTrigger: lastLine ? extractLogValue(lastLine, "timestamp") : undefined,
    lastSuccess: lastLine ? extractLogValue(lastLine, "status") === "success" : undefined,
    claudeLastTrigger: claudeLastLine ? extractLogValue(claudeLastLine, "timestamp") : undefined,
    claudeLastSuccess: claudeLastLine ? extractLogValue(claudeLastLine, "status") === "success" : undefined,
    codexLastTrigger: codexLastLine ? extractLogValue(codexLastLine, "timestamp") : undefined,
    codexLastSuccess: codexLastLine ? extractLogValue(codexLastLine, "status") === "success" : undefined
  };
}

// --- Hook verification state -------------------------------------------
//
// Hook logs (.devguard/logs/*.log) are DIAGNOSTIC ONLY: rotated, and never
// read by any polling path. Whether a hook ran / ever succeeded is instead
// recorded by the hook scripts themselves as one-line files under
// .devguard/hook-state/ (written atomically via tmp + mv):
//
//   <hook>.trigger          latest "status=start" line
//   <hook>.last             latest final line (status=success|failed)
//   <hook>.success          latest success line, any source
//   <hook>.runtime-success  latest success line with source=agent_runtime
//                           (kept separate so a `doctor --hooks` direct_test
//                           run can never overwrite real-runtime evidence)
//
// So verification cost is a few bounded (<=4KB) reads regardless of how
// large or old the logs are. A real PartnerFlow codex-notify.log reached
// 15.3MB and the old whole-log scan made every 1s dashboard poll read all
// of it (and wrongly report codex-notify unverified once it crossed the
// 10MB read cap).

export const hookStateNames = ["claude.stop", "codex.stop", "codex.notify", "codex.turn.completed"] as const;
export type HookStateName = (typeof hookStateNames)[number];

export interface HookStateLines {
  trigger?: string;
  last?: string;
  success?: string;
  runtimeSuccess?: string;
  source: "state" | "legacy-log-tail";
}

export type HookStates = Record<HookStateName, HookStateLines>;

const HOOK_STATE_READ_BYTES = 4096;
// Legacy fallback only (hook scripts generated before hook-state existed):
// look for evidence in a bounded tail of the old log instead of the whole
// file. Old-format logs emit a final status line roughly every 12KB, so
// 512KB comfortably contains recent evidence.
const LEGACY_LOG_TAIL_BYTES = 512 * 1024;

const hookStateLogPaths: Record<HookStateName, string> = {
  "claude.stop": claudeLogPath,
  "codex.stop": codexLogPath,
  "codex.notify": codexNotifyLogPath,
  "codex.turn.completed": codexLogPath
};

export async function readHookStates(root: string): Promise<HookStates> {
  const entries = await Promise.all(hookStateNames.map(async (name) => [name, await readHookState(root, name)] as const));
  return Object.fromEntries(entries) as HookStates;
}

async function readHookState(root: string, name: HookStateName): Promise<HookStateLines> {
  const dir = fromRoot(root, devguardPaths.hookStateDir);
  const [trigger, last, success, runtimeSuccess] = await Promise.all(
    ["trigger", "last", "success", "runtime-success"].map((kind) => readStateLine(join(dir, `${name}.${kind}`)))
  );
  if (trigger || last || success || runtimeSuccess) {
    return { trigger, last, success, runtimeSuccess, source: "state" };
  }
  return legacyHookState(fromRoot(root, hookStateLogPaths[name]), name);
}

async function readStateLine(path: string): Promise<string | undefined> {
  const text = await readTextFilePrefix(path, HOOK_STATE_READ_BYTES);
  const line = text?.split(/\r?\n/, 1)[0]?.trim();
  return line ? line : undefined;
}

// Keyed by absolute log path; holds only the (few) status lines from the
// bounded tail, and is re-read only when the log's size/mtime changes, so
// repeated dashboard polls cost one stat() per legacy log.
const legacyTailCache = new Map<string, { size: number; mtimeMs: number; lines: string[] }>();

async function legacyHookState(logPath: string, name: HookStateName): Promise<HookStateLines> {
  const lines = (await legacyStatusLines(logPath)).filter((line) => line.includes(` hook=${name} status=`));
  const finals = lines.filter((line) => /\bstatus=(success|failed)\b/.test(line));
  const successes = finals.filter((line) => /\bstatus=success\b/.test(line));
  return {
    trigger: latestTimestampedLine(lines.filter((line) => /\bstatus=start\b/.test(line))),
    last: latestTimestampedLine(finals),
    success: latestTimestampedLine(successes),
    runtimeSuccess: latestTimestampedLine(successes.filter((line) => /\bsource=agent_runtime\b/.test(line))),
    source: "legacy-log-tail"
  };
}

async function legacyStatusLines(logPath: string): Promise<string[]> {
  let info;
  try {
    info = await stat(logPath);
  } catch {
    legacyTailCache.delete(logPath);
    return [];
  }
  const cached = legacyTailCache.get(logPath);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.lines;
  const lines = (await readTailLines(logPath, LEGACY_LOG_TAIL_BYTES)).filter((line) => line.startsWith("timestamp=") && / hook=\S+ status=/.test(line));
  legacyTailCache.set(logPath, { size: info.size, mtimeMs: info.mtimeMs, lines });
  return lines;
}

function definedLines(lines: Array<string | undefined>): string[] {
  return lines.filter((line): line is string => Boolean(line));
}

export async function writeHookStatusReport(root: string): Promise<string> {
  await mkdir(dirname(fromRoot(root, hookStatusPath)), { recursive: true });
  const status = await getHookStatus(root);
  const markdown = [
    "# Hook Status",
    "",
    "## Installed",
    `- Claude Code: ${status.claudeInstalled && status.claudeHookFile ? "INSTALLED" : "NOT_INSTALLED"} / ${status.claudeLastSuccess ? "VERIFIED" : "NOT_VERIFIED"}`,
    `- Codex CLI: ${status.codexInstalled && status.codexHookFile ? "INSTALLED" : "NOT_INSTALLED"} / ${status.codexLastSuccess ? "VERIFIED" : "NOT_VERIFIED"}`,
    "",
    "## Files",
    `- ${claudeHookPath}: ${status.claudeHookFile ? "exists" : "missing"}`,
    `- ${codexHookPath}: ${status.codexHookFile ? "exists" : "missing"}`,
    `- ${claudeSettingsPath}: ${status.claudeInstalled ? "exists" : "missing"}`,
    `- ${codexHooksPath}: ${status.codexInstalled ? "exists" : "missing"}`,
    "",
    "## Last Hook Trigger",
    `- time: ${status.lastTrigger ?? "none"}`,
    `- success: ${status.lastSuccess === undefined ? "unknown" : status.lastSuccess ? "yes" : "no"}`,
    `- Claude Code time: ${status.claudeLastTrigger ?? "none"}`,
    `- Codex CLI time: ${status.codexLastTrigger ?? "none"}`
  ].join("\n") + "\n";
  await writeTextFile(fromRoot(root, hookStatusPath), markdown);
  return hookStatusPath;
}

// Bump whenever generated hook script content changes: existing installs
// carrying an older (or no) marker are regenerated in place by
// refreshGeneratedHookScripts on the next `dev-guard watch`/prepare, so a
// project never keeps running an outdated unbounded-logging hook.
export const HOOK_SCRIPT_VERSION = 4;
const hookScriptMarker = `dev-guard-hook-script: v${HOOK_SCRIPT_VERSION}`;

// DEV_GUARD_HOOK_DEBUG=1 only: max raw payload bytes / command output
// lines kept per event.
const HOOK_DEBUG_PAYLOAD_BYTES = 4096;
const HOOK_OUTPUT_TAIL_LINES = 40;

function hookShellHelpers(hookName: string): string {
  return `# ${hookScriptMarker}
HOOK_NAME="${hookName}"
STATE_DIR="$ROOT/${devguardPaths.hookStateDir}"
LOG_MAX_BYTES="\${DEV_GUARD_HOOK_LOG_MAX_BYTES:-${HOOK_LOG_ROTATE_BYTES}}"
LOG_GENERATIONS=${HOOK_LOG_GENERATIONS}

now_utc() { date -u +"%Y-%m-%dT%H:%M:%SZ"; }

file_size() {
  stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || echo 0
}

# Size-based rotation: LOG -> LOG.1 -> ... -> LOG.$LOG_GENERATIONS (oldest
# dropped). Metadata-only (stat), never reads the log.
rotate_log() {
  [ -f "$LOG" ] || return 0
  size="$(file_size "$LOG")"
  case "$size" in ''|*[!0-9]*) return 0 ;; esac
  [ "$size" -lt "$LOG_MAX_BYTES" ] && return 0
  gen=$LOG_GENERATIONS
  while [ "$gen" -gt 1 ]; do
    prev=$((gen - 1))
    [ -f "$LOG.$prev" ] && mv -f "$LOG.$prev" "$LOG.$gen"
    gen=$prev
  done
  mv -f "$LOG" "$LOG.1"
}

# Small verification state (see readHookStates in hooks.ts): one line per
# file, replaced atomically.
record_hook_state() {
  mkdir -p "$STATE_DIR" 2>/dev/null || return 0
  tmp="$STATE_DIR/.$HOOK_NAME.$1.$$"
  printf '%s\\n' "$2" > "$tmp" 2>/dev/null && mv -f "$tmp" "$STATE_DIR/$HOOK_NAME.$1"
}

log_start() {
  echo "$1"
  record_hook_state trigger "$1"
}

log_final() {
  echo "$1"
  record_hook_state last "$1"
  case "$1" in
    *" status=success "*)
      record_hook_state success "$1"
      case "$1" in *" source=agent_runtime "*) record_hook_state runtime-success "$1" ;; esac
      ;;
  esac
}

# Runs a command, logging exit code and output size; the output itself is
# kept (last ${HOOK_OUTPUT_TAIL_LINES} lines) only on failure or with DEV_GUARD_HOOK_DEBUG=1.
run_logged() {
  label="$1"
  shift
  echo "timestamp=$(now_utc) hook=$HOOK_NAME command=$label status=running"
  output="$("$@" 2>&1)"
  rc=$?
  echo "timestamp=$(now_utc) hook=$HOOK_NAME command=$label status=completed exit=$rc output_bytes=\${#output}"
  if [ "$rc" -ne 0 ] || [ "\${DEV_GUARD_HOOK_DEBUG:-}" = "1" ]; then
    printf '%s\\n' "$output" | tail -n ${HOOK_OUTPUT_TAIL_LINES}
  fi
  return $rc
}

# Bounded raw payload, only with DEV_GUARD_HOOK_DEBUG=1.
log_debug_payload() {
  [ "\${DEV_GUARD_HOOK_DEBUG:-}" = "1" ] || return 0
  echo "timestamp=$(now_utc) hook=$HOOK_NAME payload_begin limit=${HOOK_DEBUG_PAYLOAD_BYTES}"
  printf '%s' "$1" | head -c ${HOOK_DEBUG_PAYLOAD_BYTES}
  echo ""
  echo "timestamp=$(now_utc) hook=$HOOK_NAME payload_end"
}

json_field() {
  printf '%s\\n' "$2" | sed -n "s/.*\\"$1\\"[[:space:]]*:[[:space:]]*\\"\\\\([^\\"]*\\\\)\\".*/\\\\1/p" | head -n 1 | tr -cd 'A-Za-z0-9._:-' | cut -c1-80
}

byte_count() {
  printf '%s' "$1" | wc -c | tr -d '[:space:]'
}

# Runs dev-guard done + status via the local CLI (DevGuard's own repo) or
# the dev-guard binary; sets done_status / status_status.
# The CLI resolves its project as \`INIT_CWD || cwd\`. An agent started from a
# pnpm/npm script elsewhere hands this hook that other directory's INIT_CWD,
# and a bare \`dev-guard done\` would then finalize the wrong project. Pin it to
# this hook's own project for these two calls only (pnpm resets it anyway).
run_done_and_status() {
  local INIT_CWD="$ROOT"
  export INIT_CWD
  if [ -f package.json ] && grep -q '"cli"' package.json; then
    if command -v pnpm >/dev/null 2>&1; then
      run_logged pnpm_cli_done pnpm cli done
      done_status=$?
      run_logged pnpm_cli_status pnpm cli status
      status_status=$?
    else
      echo "dev-guard hook failed: pnpm was not found. Install pnpm or run dev-guard done/status manually."
      done_status=127
      status_status=127
    fi
  else
    if command -v dev-guard >/dev/null 2>&1; then
      run_logged dev-guard_done dev-guard done
      done_status=$?
      run_logged dev-guard_status dev-guard status
      status_status=$?
    else
      echo "dev-guard hook failed: dev-guard was not found on PATH. Install/link dev-guard or run the local CLI manually."
      done_status=127
      status_status=127
    fi
  fi
}
`;
}

function codexNotifyHook(): string {
  return `#!/usr/bin/env bash
set +e

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOG="$ROOT/${devguardPaths.codexNotifyLog}"
mkdir -p "$(dirname "$LOG")" "$ROOT/${devguardPaths.reportsDir}"

${hookShellHelpers("codex.notify")}
payload="$1"
if [ -z "$payload" ]; then
  if IFS= read -r -t 1 line || [ -n "$line" ]; then
    payload="$line"
  else
    payload="{}"
  fi
fi

timestamp="$(now_utc)"
hook_source="\${DEV_GUARD_HOOK_SOURCE:-agent_runtime}"
# See shellHook's identical export for why this exists.
export DEV_GUARD_COMPLETION_SOURCE="hook-codex-notify"
event_type="$(printf '%s\\n' "$payload" | sed -n 's/.*"type"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
if [ -z "$event_type" ]; then
  event_type="$(printf '%s\\n' "$payload" | sed -n 's/.*"event"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)"
fi
if [ -z "$event_type" ]; then
  event_type="unknown"
fi
# Summary only: the raw payload (it embeds the full input messages and last
# assistant message, ~8KB per turn) is not logged unless DEV_GUARD_HOOK_DEBUG=1.
payload_bytes="$(byte_count "$payload")"
thread_id="$(json_field thread-id "$payload")"
turn_id="$(json_field turn-id "$payload")"
# Completion ownership: \`dev-guard done\` ignores a notify from a thread that
# does not own the current task (see thread-ownership.ts).
export DEV_GUARD_HOOK_THREAD_ID="$thread_id"

rotate_log
{
  log_start "timestamp=$timestamp hook=codex.notify status=start source=$hook_source event=$event_type payload_bytes=$payload_bytes thread=\${thread_id:-none} turn=\${turn_id:-none}"
  log_debug_payload "$payload"
  if [ "$event_type" != "agent-turn-complete" ]; then
    echo "timestamp=$(now_utc) hook=codex.notify status=skipped source=$hook_source event=$event_type reason=not_agent_turn_complete"
    exit 0
  fi
  # Codex sends one notify per turn; the same turn-id arriving again (e.g. a
  # notify chain that loops back into this hook) must not re-run done.
  if [ -n "$turn_id" ] && [ -f "$STATE_DIR/codex.notify.turn" ] && [ "$(head -c 200 "$STATE_DIR/codex.notify.turn")" = "$turn_id" ]; then
    echo "timestamp=$(now_utc) hook=codex.notify status=skipped source=$hook_source event=$event_type reason=duplicate_turn turn=$turn_id"
    exit 0
  fi
  cd "$ROOT" || exit 1
  run_done_and_status
  if [ "$done_status" -eq 0 ] && [ "$status_status" -eq 0 ]; then
    [ -n "$turn_id" ] && record_hook_state turn "$turn_id"
    log_final "timestamp=$(now_utc) hook=codex.notify status=success source=$hook_source done=$done_status status_cmd=$status_status"
  else
    log_final "timestamp=$(now_utc) hook=codex.notify status=failed source=$hook_source done=$done_status status_cmd=$status_status"
  fi
} >> "$LOG" 2>&1

exit 0
`;
}

function shellHook(kind: "claude" | "codex", logPath: string): string {
  return `#!/usr/bin/env bash
set +e

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOG="$ROOT/${logPath}"
mkdir -p "$(dirname "$LOG")" "$ROOT/${devguardPaths.reportsDir}"

${hookShellHelpers(`${kind}.stop`)}
read_hook_input() {
  local line=""
  if IFS= read -r -t 1 line || [ -n "$line" ]; then
    hook_input="$line"
  else
    hook_input=""
  fi
}

hook_input=""
read_hook_input
if [ -z "$hook_input" ]; then
  hook_input="{}"
  hook_input_state="empty_or_timeout"
else
  hook_input_state="present"
fi
timestamp="$(now_utc)"
hook_source="\${DEV_GUARD_HOOK_SOURCE:-agent_runtime}"
# Lets \`dev-guard done\` (invoked below) record which real trigger produced
# this completion — a human running \`dev-guard done\` by hand and this hook
# both land on the same CLI call, and completionSource could not otherwise
# tell them apart (see CompletionSource in runtime-state.ts).
export DEV_GUARD_COMPLETION_SOURCE="hook-${kind}-stop"
session_id="$(json_field session_id "$hook_input")"
# Completion ownership: the Stop payload's session_id is the provider thread
# id; \`dev-guard done\` ignores a Stop from a thread that does not own the
# current task (see thread-ownership.ts).
export DEV_GUARD_HOOK_THREAD_ID="$session_id"

rotate_log
{
  log_start "timestamp=$timestamp hook=${kind}.stop status=start source=$hook_source stdin=$hook_input_state stdin_bytes=$(byte_count "$hook_input") session=\${session_id:-none}"
  [ "$hook_input_state" = "present" ] && log_debug_payload "$hook_input"
  cd "$ROOT" || exit 1
  run_done_and_status
  if [ "$done_status" -eq 0 ] && [ "$status_status" -eq 0 ]; then
    log_final "timestamp=$(now_utc) hook=${kind}.stop status=success source=$hook_source done=$done_status status_cmd=$status_status"
  else
    log_final "timestamp=$(now_utc) hook=${kind}.stop status=failed source=$hook_source done=$done_status status_cmd=$status_status"
    if [ "$done_status" -ne 0 ]; then
      echo "timestamp=$(now_utc) hook=${kind}.stop handoff=not_generated reason=done_failed"
    fi
  fi
} >> "$LOG" 2>&1

{
  printf '# Hook Status\\n\\n'
  printf '## Installed\\n'
  printf -- '- Claude Code: %s\\n' "$([ -f "$ROOT/${claudeSettingsPath}" ] && [ -f "$ROOT/${claudeHookPath}" ] && echo INSTALLED || echo NOT_INSTALLED)"
  printf -- '- Codex CLI: %s\\n\\n' "$([ -f "$ROOT/${codexHooksPath}" ] && [ -f "$ROOT/${codexHookPath}" ] && echo INSTALLED || echo NOT_INSTALLED)"
  printf '## Files\\n'
  printf -- '- ${claudeHookPath}: %s\\n' "$([ -f "$ROOT/${claudeHookPath}" ] && echo exists || echo missing)"
  printf -- '- ${codexHookPath}: %s\\n' "$([ -f "$ROOT/${codexHookPath}" ] && echo exists || echo missing)"
  printf -- '- ${claudeSettingsPath}: %s\\n' "$([ -f "$ROOT/${claudeSettingsPath}" ] && echo exists || echo missing)"
  printf -- '- ${codexHooksPath}: %s\\n\\n' "$([ -f "$ROOT/${codexHooksPath}" ] && echo exists || echo missing)"
  printf '## Last Hook Trigger\\n'
  printf -- '- time: %s\\n' "$(now_utc)"
  printf -- '- success: %s\\n' "$([ "$done_status" -eq 0 ] && [ "$status_status" -eq 0 ] && echo yes || echo no)"
} > "$ROOT/${devguardPaths.hookStatus}"

if [ "${kind}" = "codex" ]; then
  printf '{}\\n'
fi

exit 0
`;
}

function codexEventListener(): string {
  return `#!/usr/bin/env node
// ${hookScriptMarker}
const { spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } = require("node:fs");
const { dirname, resolve } = require("node:path");

const root = resolve(__dirname, "../..");
const logPath = resolve(root, "${devguardPaths.codexLog}");
const stateDir = resolve(root, "${devguardPaths.hookStateDir}");
const maxBytes = Number(process.env.DEV_GUARD_HOOK_LOG_MAX_BYTES) || ${HOOK_LOG_ROTATE_BYTES};
const generations = ${HOOK_LOG_GENERATIONS};
const debug = process.env.DEV_GUARD_HOOK_DEBUG === "1";
mkdirSync(dirname(logPath), { recursive: true });

function rotateLog() {
  try {
    if (statSync(logPath).size < maxBytes) return;
    for (let gen = generations; gen > 1; gen -= 1) {
      if (existsSync(logPath + "." + (gen - 1))) renameSync(logPath + "." + (gen - 1), logPath + "." + gen);
    }
    renameSync(logPath, logPath + ".1");
  } catch {}
}

function recordState(name, kind, line) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const tmp = resolve(stateDir, "." + name + "." + kind + "." + process.pid);
    writeFileSync(tmp, line + "\\n");
    renameSync(tmp, resolve(stateDir, name + "." + kind));
  } catch {}
}

function outputTail(result) {
  const text = (result.stdout || "") + (result.stderr || "");
  return text.split(/\\r?\\n/).slice(-${HOOK_OUTPUT_TAIL_LINES}).join("\\n") + "\\n";
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const lines = input.split(/\\r?\\n/).filter(Boolean);
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const type = event.type || event.event || event.name;
    if (type !== "turn.completed" && type !== "turn.failed") continue;
    const name = "codex." + type;
    rotateLog();
    const startLine = "timestamp=" + new Date().toISOString() + " hook=" + name + " status=start";
    appendFileSync(logPath, startLine + "\\n");
    recordState(name, "trigger", startLine);
    if (type === "turn.completed") {
      if (spawnSync("pnpm", ["--version"], { cwd: root, encoding: "utf8" }).status !== 0) {
        appendFileSync(logPath, "dev-guard codex JSONL listener failed: pnpm was not found. Install pnpm or run dev-guard done/status manually.\\n");
        const failedLine = "timestamp=" + new Date().toISOString() + " hook=" + name + " status=failed done=127 status_cmd=127";
        appendFileSync(logPath, failedLine + "\\n");
        recordState(name, "last", failedLine);
        continue;
      }
      const done = spawnSync("pnpm", ["cli", "done"], { cwd: root, encoding: "utf8" });
      const status = spawnSync("pnpm", ["cli", "status"], { cwd: root, encoding: "utf8" });
      const ok = done.status === 0 && status.status === 0;
      if (!ok || debug) appendFileSync(logPath, outputTail(done) + outputTail(status));
      const finalLine = "timestamp=" + new Date().toISOString() + " hook=" + name + " status=" + (ok ? "success" : "failed") + " done=" + done.status + " status_cmd=" + status.status;
      appendFileSync(logPath, finalLine + "\\n");
      recordState(name, "last", finalLine);
      if (ok) recordState(name, "success", finalLine);
    } else {
      appendFileSync(logPath, "timestamp=" + new Date().toISOString() + " hook=" + name + " status=skipped_failed_turn\\n");
    }
  }
});
`;
}

// Regenerates DevGuard-generated hook scripts that predate the current
// HOOK_SCRIPT_VERSION (e.g. the old unbounded-logging scripts), in place,
// without touching agent configs (.claude/settings.json, .codex/hooks.json,
// ~/.codex/config.toml). Only files that exist AND are recognisably
// DevGuard-generated (they log hook=<kind>.<event>) are touched; a script
// already carrying the current marker is left alone, so a deliberate local
// edit to a current script survives.
export async function refreshGeneratedHookScripts(root: string): Promise<string[]> {
  const candidates: Array<{ path: string; signature: string; content: () => string }> = [
    { path: claudeHookPath, signature: "hook=claude.stop", content: () => shellHook("claude", claudeLogPath) },
    { path: codexHookPath, signature: "hook=codex.stop", content: () => shellHook("codex", codexLogPath) },
    { path: codexNotifyHookPath, signature: "hook=codex.notify", content: codexNotifyHook },
    { path: codexListenerPath, signature: "turn.completed", content: codexEventListener }
  ];
  const refreshed: string[] = [];
  for (const candidate of candidates) {
    const absolute = fromRoot(root, candidate.path);
    const current = await readTextFilePrefix(absolute, 64 * 1024);
    if (current === undefined || current.includes(hookScriptMarker) || !current.includes(candidate.signature)) continue;
    try {
      await writeTextFile(absolute, candidate.content());
      await chmod(absolute, 0o755);
      refreshed.push(candidate.path);
    } catch {
      // Best effort: an unwritable script just keeps its old behavior.
    }
  }
  return refreshed;
}

async function installJsonHookConfig(
  root: string,
  path: string,
  createConfig: (current: JsonObject) => JsonObject,
  options: { force?: boolean; mergeExisting?: boolean },
  created: string[],
  skipped: string[]
): Promise<void> {
  const absolute = fromRoot(root, path);
  const existed = existsSync(absolute);
  let current: JsonObject = {};

  if (existed) {
    if (!options.force && !options.mergeExisting) {
      skipped.push(`${path} (exists; use --force to update)`);
      return;
    }
    const text = await readTextFile(absolute);
    try {
      current = parseJsonObject(text, path);
    } catch (error) {
      if (!options.force) {
        skipped.push(`${path} (${errorMessage(error)}; use --force to overwrite)`);
        return;
      }
      current = {};
    }
  }

  const next = createConfig(current);
  const changed = JSON.stringify(current) !== JSON.stringify(next);
  if (!changed && existed) {
    skipped.push(`${path} (dev-guard hook already installed)`);
    return;
  }

  await writeTextFile(absolute, `${JSON.stringify(next, null, 2)}\n`);
  created.push(existed ? `${path} (updated)` : path);
}

export const claudePolicyHookPath = `${devguardPaths.hooksDir}/claude-pretool.sh`;
export const claudePolicyHookCommand = "${CLAUDE_PROJECT_DIR}/.devguard/hooks/claude-pretool.sh";
export const codexPolicyHookPath = `${devguardPaths.hooksDir}/codex-pretool.sh`;
/** Resolved from the Git root, as Codex's hook documentation advises (the session cwd may be a subdirectory). */
export const codexPolicyHookCommand = '"$(git rev-parse --show-toplevel)/.devguard/hooks/codex-pretool.sh"';

/**
 * Opt-in: Codex's shell tool (matched as `Bash`, unified exec included) asks
 * DevGuard's execution policy first, through Codex's PreToolUse hook in the
 * project's `.codex/hooks.json`. Codex runs a project hook only in a trusted
 * project and only after the user reviewed and trusted it (`/hooks`), so the
 * install alone enforces nothing until then.
 */
export async function installCodexPolicyHook(root: string, options: { force?: boolean } = {}): Promise<InstallHooksResult> {
  const created: string[] = [];
  const skipped: string[] = [];
  const absolute = fromRoot(root, codexPolicyHookPath);
  if (existsSync(absolute) && !options.force && (await readTextFile(absolute).catch(() => "")) === CODEX_POLICY_HOOK_SCRIPT) {
    skipped.push(`${codexPolicyHookPath} (up to date)`);
  } else {
    await writeTextFile(absolute, CODEX_POLICY_HOOK_SCRIPT);
    await chmod(absolute, 0o755);
    created.push(codexPolicyHookPath);
  }
  await installJsonHookConfig(root, codexHooksPath, (current) => addPreToolUseHook(current, codexPolicyHookCommand, "codex-pretool"), { force: options.force, mergeExisting: true }, created, skipped);
  skipped.push("Codex runs it only after you trust it: review it with /hooks in Codex (a changed hook needs a new review).");
  return { created, skipped, reportPath: hookStatusPath };
}

/** Removes DevGuard's PreToolUse policy handler (and only that) from the agent's hook file. */
export async function uninstallPolicyHook(root: string, client: "claude" | "codex"): Promise<InstallHooksResult> {
  const created: string[] = [];
  const skipped: string[] = [];
  const configPath = client === "codex" ? codexHooksPath : claudeSettingsPath;
  const marker = client === "codex" ? "codex-pretool" : "claude-pretool";
  const absolute = fromRoot(root, configPath);
  if (!existsSync(absolute)) {
    skipped.push(`${configPath} (absent)`);
    return { created, skipped, reportPath: hookStatusPath };
  }
  await installJsonHookConfig(root, configPath, (current) => removePreToolUseHook(current, marker), { mergeExisting: true }, created, skipped);
  return { created: created.map((entry) => entry.replace(/ \(updated\)$/, " (policy hook removed)")), skipped, reportPath: hookStatusPath };
}

function removePreToolUseHook(current: JsonObject, marker: string): JsonObject {
  const next = cloneJsonObject(current);
  const hooks = isJsonObject(next.hooks) ? next.hooks : undefined;
  if (!hooks || !Array.isArray(hooks.PreToolUse)) return next;
  const groups = hooks.PreToolUse.filter(isJsonObject).map((group): JsonObject => ({
    ...group,
    hooks: Array.isArray(group.hooks) ? group.hooks.filter((handler) => !(isJsonObject(handler) && typeof handler.command === "string" && handler.command.includes(marker))) : []
  })).filter((group) => Array.isArray(group.hooks) && group.hooks.length > 0);
  if (groups.length > 0) hooks.PreToolUse = groups;
  else delete hooks.PreToolUse;
  return next;
}

/**
 * Opt-in: Claude Code's Bash tool asks DevGuard's execution policy first
 * (policy-hook.ts). Never part of `--agent all|auto`: it changes how
 * Claude Code behaves, so only a person installs it.
 */
export async function installClaudePolicyHook(root: string, options: { force?: boolean } = {}): Promise<InstallHooksResult> {
  const created: string[] = [];
  const skipped: string[] = [];
  const absolute = fromRoot(root, claudePolicyHookPath);
  if (existsSync(absolute) && !options.force && (await readTextFile(absolute).catch(() => "")) === CLAUDE_POLICY_HOOK_SCRIPT) {
    skipped.push(`${claudePolicyHookPath} (up to date)`);
  } else {
    await writeTextFile(absolute, CLAUDE_POLICY_HOOK_SCRIPT);
    await chmod(absolute, 0o755);
    created.push(claudePolicyHookPath);
  }
  await installJsonHookConfig(root, claudeSettingsPath, (current) => addPreToolUseHook(current, claudePolicyHookCommand, "claude-pretool"), { force: options.force, mergeExisting: true }, created, skipped);
  return { created, skipped, reportPath: hookStatusPath };
}

function addPreToolUseHook(current: JsonObject, command: string, marker: string): JsonObject {
  const next = cloneJsonObject(current);
  const hooks = isJsonObject(next.hooks) ? next.hooks : {};
  const groups: JsonObject[] = (Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []).filter(isJsonObject).map((group): JsonObject => ({
    ...group,
    hooks: Array.isArray(group.hooks) ? group.hooks.filter((handler) => !(isJsonObject(handler) && typeof handler.command === "string" && handler.command.includes(marker)) || (isJsonObject(handler) && handler.command === command && group.matcher === "Bash")) : []
  })).filter((group) => Array.isArray(group.hooks) && group.hooks.length > 0);
  const existing = groups.find((group) => group.matcher === "Bash" && Array.isArray(group.hooks) && group.hooks.some((handler) => isJsonObject(handler) && handler.command === command));
  if (!existing) groups.push({ matcher: "Bash", hooks: [{ type: "command", command, timeout: 30 }] });
  hooks.PreToolUse = groups;
  next.hooks = hooks;
  return next;
}

function createClaudeHookConfig(current: JsonObject): JsonObject {
  return addCommandHook(current, "Stop", {
    type: "command",
    command: claudeHookCommand,
    statusMessage: "Running dev-guard done/status"
  });
}

function createCodexHookConfig(current: JsonObject): JsonObject {
  return addCommandHook(current, "Stop", {
    type: "command",
    command: codexHookCommand,
    timeout: 600,
    statusMessage: "Running dev-guard done/status"
  });
}

function addCommandHook(current: JsonObject, event: string, handler: JsonObject): JsonObject {
  const next = cloneJsonObject(current);
  const hooks = isJsonObject(next.hooks) ? next.hooks : {};
  const hookPath = typeof handler.command === "string" ? handler.command.replace(/^\$\{CLAUDE_PROJECT_DIR\}\//, "").replace(/^"?\$\(git rev-parse --show-toplevel\)\//, "").replace(/"$/, "") : "";
  const legacyHookPath = hookPath.replace(/^\.devguard\//, "devguard/");
  const groups = (Array.isArray(hooks[event]) ? hooks[event] : [])
    .filter(isJsonObject)
    .map((item) => {
      const handlers = Array.isArray(item.hooks)
        ? item.hooks.filter((candidate) => {
            if (!isJsonObject(candidate)) return true;
            return typeof candidate.command !== "string" || (!candidate.command.includes(hookPath) && !candidate.command.includes(legacyHookPath)) || candidate.command === handler.command;
          })
        : [];
      return { ...item, hooks: handlers };
    })
    .filter((item) => Array.isArray(item.hooks) && item.hooks.length > 0);
  const group = (groups.find((item) => !("matcher" in item) && Array.isArray(item.hooks)) ?? groups.find((item) => isJsonObject(item) && Array.isArray(item.hooks))) as JsonObject | undefined;

  if (group) {
    if (event === "Stop" && group.matcher === "") {
      delete group.matcher;
    }
    const handlers = Array.isArray(group.hooks) ? [...group.hooks] : [];
    if (!handlers.some((item) => isJsonObject(item) && item.command === handler.command)) {
      group.hooks = [...handlers, handler];
    }
  } else {
    groups.push({ hooks: [handler] });
  }

  hooks[event] = groups;
  next.hooks = hooks;
  return next;
}

function parseJsonObject(text: string, path: string): JsonObject {
  const parsed = text.trim() ? JSON.parse(text) : {};
  if (!isJsonObject(parsed)) {
    throw new Error(`${path} is not a JSON object`);
  }
  return parsed;
}

function cloneJsonObject(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
type JsonObject = { [key: string]: JsonValue };

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractLogValue(line: string, key: string): string | undefined {
  const match = new RegExp(`${key}=([^\\s]+)`).exec(line);
  return match?.[1];
}

function latestTimestampedLine(lines: string[]): string | undefined {
  return lines
    .map((line) => ({ line, timestamp: extractLogValue(line, "timestamp") }))
    .filter((entry): entry is { line: string; timestamp: string } => Boolean(entry.timestamp))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .at(-1)?.line;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readAgentOption(args: string[]): InstallAgent {
  const index = args.indexOf("--agent");
  if (index < 0) return "auto";
  const value = args[index + 1] as InstallAgent | undefined;
  if (value === "claude" || value === "codex" || value === "codex-notify" || value === "all" || value === "claude-policy" || value === "codex-policy" || value === "desktop-commander") {
    return value;
  }
  throw new Error("--agent must be one of claude, codex, codex-notify, all, claude-policy, codex-policy, desktop-commander.");
}

function commandAvailable(command: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).status === 0;
}
