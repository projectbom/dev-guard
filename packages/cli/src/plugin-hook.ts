/**
 * `dev-guard hook plugin-stop --client claude|codex` (0.17): the Stop hook
 * of the DevGuard agent plugins.
 *
 * It does what the generated project hook script (.devguard/hooks/*-stop.sh)
 * does — `dev-guard done`, then `dev-guard status`, with the same completion
 * source, thread id and log/state lines — so watch's completion ownership,
 * doctor and the dashboard read a plugin Stop exactly like a project Stop.
 * Three rules are added because a plugin hook runs in EVERY project the
 * agent opens:
 * 1. Only a project already set up for DevGuard (`.devguard/config.json`) is
 *    touched; anywhere else the hook writes nothing and exits 0.
 * 2. When the project's own config already runs DevGuard's generated Stop
 *    hook for this agent, the plugin defers to it: one Stop, one completion.
 * 3. It never executes a script from the project: it runs this CLI, which
 *    the user installed.
 * The hook never blocks the agent: every path exits 0.
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendTextFile, fromRoot } from "./fs.js";
import { devguardPaths } from "./paths.js";
import { HOOK_LOG_GENERATIONS, HOOK_LOG_ROTATE_BYTES } from "./hook-log-policy.js";
import { checkPluginProtocol, isPluginClient, projectRunsDevguardStopHook, type PluginClient } from "./plugin-integration.js";

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const OUTPUT_TAIL_LINES = 40;

export interface PluginStopResult {
  action: "not-devguard-project" | "deferred" | "ran" | "invalid";
  root?: string;
  doneExit?: number;
  statusExit?: number;
  detail?: string;
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}

function nowUtc(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Same filter as the shell hooks' json_field: a short token, no quoting. */
function safeToken(value: unknown): string {
  return typeof value === "string" ? value.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80) : "";
}

function readStdin(maxBytes: number): Promise<string> {
  return new Promise((resolvePromise) => {
    if (process.stdin.isTTY) return resolvePromise("");
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    };
    process.stdin.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        process.stdin.destroy();
        chunks.length = 0;
        finish();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function existingDir(path: string | undefined): string | undefined {
  if (!path || !isAbsolute(path)) return undefined;
  try {
    return statSync(path).isDirectory() ? realpathSync.native(path) : undefined;
  } catch {
    return undefined;
  }
}

function gitToplevel(dir: string): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["rev-parse", "--show-toplevel"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => resolvePromise(undefined));
    child.on("close", (code) => resolvePromise(code === 0 && out.trim() ? existingDir(out.trim()) : undefined));
  });
}

/**
 * The project this Stop belongs to — the same directory the generated hook
 * would run in: Claude Code's CLAUDE_PROJECT_DIR (`${CLAUDE_PROJECT_DIR}/
 * .devguard/hooks/claude-stop.sh`), Codex's Git toplevel of the session cwd
 * (`$(git rev-parse --show-toplevel)/.devguard/hooks/codex-stop.sh`).
 */
export async function pluginStopRoot(client: PluginClient, payload: Record<string, unknown>, env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
  const payloadCwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
  if (client === "claude") return existingDir(env.CLAUDE_PROJECT_DIR?.trim()) ?? existingDir(payloadCwd) ?? existingDir(cwd);
  const start = existingDir(payloadCwd) ?? existingDir(cwd);
  if (!start) return undefined;
  return (await gitToplevel(start)) ?? start;
}

async function rotateLog(path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info || info.size < HOOK_LOG_ROTATE_BYTES) return;
  for (let gen = HOOK_LOG_GENERATIONS; gen > 1; gen -= 1) {
    await rename(`${path}.${gen - 1}`, `${path}.${gen}`).catch(() => undefined);
  }
  await rename(path, `${path}.1`).catch(() => undefined);
}

async function recordHookState(root: string, hookName: string, kind: string, line: string): Promise<void> {
  const dir = fromRoot(root, devguardPaths.hookStateDir);
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  const tmp = join(dir, `.${hookName}.${kind}.${process.pid}`);
  await writeFile(tmp, `${line}\n`, "utf8").then(() => rename(tmp, join(dir, `${hookName}.${kind}`))).catch(() => undefined);
}

function runCli(root: string, command: string, env: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  const entry = fileURLToPath(new URL("./index.js", import.meta.url));
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [entry, command], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 256 * 1024) output = output.slice(-128 * 1024);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => resolvePromise({ code: 127, output: error.message }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, output }));
  });
}

export async function runPluginStop(input: { client: PluginClient; raw: string; env: NodeJS.ProcessEnv; cwd: string; pluginVersion?: string }): Promise<PluginStopResult> {
  const payload = parsePayload(input.raw);
  const root = await pluginStopRoot(input.client, payload, input.env, input.cwd);
  if (!root || !existsSync(fromRoot(root, devguardPaths.config))) {
    return { action: "not-devguard-project", ...(root ? { root } : {}) };
  }
  const hookName = `${input.client}.stop`;
  const logPath = fromRoot(root, input.client === "claude" ? devguardPaths.claudeLog : devguardPaths.codexLog);
  await mkdir(dirname(logPath), { recursive: true }).catch(() => undefined);
  await rotateLog(logPath);
  const log = (line: string) => appendTextFile(logPath, `${line}\n`).catch(() => undefined);
  const source = input.env.DEV_GUARD_HOOK_SOURCE?.trim() || "agent_runtime";
  const via = `via=plugin${input.pluginVersion ? ` plugin_version=${safeToken(input.pluginVersion)}` : ""}`;

  const project = await projectRunsDevguardStopHook(root, input.client);
  if (project.registered) {
    await log(`timestamp=${nowUtc()} hook=${hookName} status=deferred source=${source} reason=project_hook file=${project.file} ${via}`);
    return { action: "deferred", root, detail: project.file };
  }

  const sessionId = safeToken(payload.session_id);
  const stdinState = input.raw.trim() ? "present" : "empty_or_timeout";
  const startLine = `timestamp=${nowUtc()} hook=${hookName} status=start source=${source} stdin=${stdinState} stdin_bytes=${Buffer.byteLength(input.raw)} session=${sessionId || "none"} ${via}`;
  await log(startLine);
  await recordHookState(root, hookName, "trigger", startLine);

  // The CLI root is the working directory; INIT_CWD is pinned to this
  // project so an inherited one can never re-root these two calls.
  const childEnv: NodeJS.ProcessEnv = {
    ...input.env,
    INIT_CWD: root,
    DEV_GUARD_COMPLETION_SOURCE: `hook-${input.client}-stop`,
    DEV_GUARD_HOOK_THREAD_ID: sessionId
  };
  const done = await runCli(root, "done", childEnv);
  await log(`timestamp=${nowUtc()} hook=${hookName} command=dev-guard_done status=completed exit=${done.code} output_bytes=${done.output.length}`);
  if (done.code !== 0 || input.env.DEV_GUARD_HOOK_DEBUG === "1") await log(done.output.split("\n").slice(-OUTPUT_TAIL_LINES).join("\n"));
  const status = await runCli(root, "status", childEnv);
  await log(`timestamp=${nowUtc()} hook=${hookName} command=dev-guard_status status=completed exit=${status.code} output_bytes=${status.output.length}`);
  if (status.code !== 0 || input.env.DEV_GUARD_HOOK_DEBUG === "1") await log(status.output.split("\n").slice(-OUTPUT_TAIL_LINES).join("\n"));

  const ok = done.code === 0 && status.code === 0;
  const finalLine = `timestamp=${nowUtc()} hook=${hookName} status=${ok ? "success" : "failed"} source=${source} done=${done.code} status_cmd=${status.code} ${via}`;
  await log(finalLine);
  await recordHookState(root, hookName, "last", finalLine);
  if (ok) {
    await recordHookState(root, hookName, "success", finalLine);
    if (source === "agent_runtime") await recordHookState(root, hookName, "runtime-success", finalLine);
  } else if (done.code !== 0) {
    await log(`timestamp=${nowUtc()} hook=${hookName} handoff=not_generated reason=done_failed`);
  }
  const { writeHookStatusReport } = await import("./hooks.js");
  await writeHookStatusReport(root).catch(() => undefined);
  return { action: "ran", root, doneExit: done.code, statusExit: status.code };
}

/** CLI entry: `dev-guard hook plugin-stop --client claude|codex [--plugin-version v] [--plugin-protocol n]`. */
export async function runPluginStopHook(args: string[]): Promise<void> {
  const client = option(args, "--client");
  const finishCodex = () => {
    // Codex expects a JSON object on stdout from a Stop hook (same as codex-stop.sh).
    if (client === "codex") process.stdout.write("{}\n");
  };
  if (!isPluginClient(client)) {
    process.stderr.write("Usage: dev-guard hook plugin-stop --client claude|codex   (the DevGuard agent plugin's Stop hook; not for direct use)\n");
    process.exitCode = 2;
    return;
  }
  const protocolProblem = checkPluginProtocol(args);
  if (protocolProblem) {
    process.stderr.write(`dev-guard hook plugin-stop: ${protocolProblem}\n`);
    finishCodex();
    return;
  }
  const raw = await readStdin(MAX_PAYLOAD_BYTES);
  try {
    await runPluginStop({ client, raw, env: process.env, cwd: resolve(process.cwd()), pluginVersion: option(args, "--plugin-version") });
  } catch (error) {
    // Never fail the agent's turn over a DevGuard fault.
    process.stderr.write(`dev-guard plugin Stop hook: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  finishCodex();
}
