import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveExecutionContext } from "./execution-worktree.js";
import { readFolded, recordExternal } from "./governance.js";
import { readRuntimeState, resolveCurrentTaskState } from "./runtime-state.js";
import { boundText, redactText, type ExternalActivityPayload, type ExternalEvidence } from "./agent-governance.js";

/**
 * External services (GitHub, Supabase, Vercel, Google Cloud, …) in the
 * project ledger. How DevGuard knows decides what a record is worth:
 *
 * 1. CONTROLLED — the change ran through `dev-guard agent exec`: the command
 *    and its exit code were observed (agent-gateway.ts records these).
 * 2. API_OBSERVED — an adapter read the service's own API / audit log.
 * 3. AGENT_REPORTED — the agent said so (`dev-guard external record`).
 * 4. NOT_OBSERVABLE — DevGuard cannot see it at all.
 *
 * Every record is a fact about a moment (POINT_IN_TIME), never "current".
 * DevGuard cannot block a change made through a service console, another
 * MCP server or a token used outside DevGuard: that takes the service's
 * own controls (protected branches, deploy approvals, restricted service
 * accounts) or routing the change through the managed path.
 */

export interface ExternalObservation {
  service: string;
  action: string;
  target?: string;
  status: ExternalActivityPayload["status"];
  observedAt: string;
  ref?: string;
  detail?: string;
}

export interface ExternalAdapterInfo {
  id: string;
  service: string;
  evidence: ExternalEvidence;
  /** What it needs from the user (credentials, CLI login…). */
  requires: string;
  status: "AVAILABLE" | "PLANNED";
}

/** The adapter contract: read-only observation of a service. Adapters never change the service. */
export interface ExternalAdapter {
  info: ExternalAdapterInfo;
  observe(input: { root: string; options: Record<string, string> }): Promise<ExternalObservation[]>;
}

/** Test/demo adapter: observations from a local JSON file (an array of ExternalObservation). */
export const fixtureAdapter: ExternalAdapter = {
  info: { id: "fixture", service: "fixture", evidence: "API_OBSERVED", requires: "--file <path to a JSON array>", status: "AVAILABLE" },
  async observe({ root, options }) {
    const file = options.file;
    if (!file) throw new Error("fixture adapter needs --file <path>");
    const parsed = JSON.parse(await readFile(resolve(root, file), "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error("fixture file must hold a JSON array");
    return parsed.slice(0, 50).map((entry, index) => {
      const value = entry as Partial<ExternalObservation>;
      if (!value.service || !value.action || !value.observedAt) throw new Error(`fixture entry ${index}: service, action and observedAt are required`);
      const status = value.status === "SUCCEEDED" || value.status === "FAILED" ? value.status : "UNKNOWN";
      return { service: String(value.service), action: String(value.action), status, observedAt: new Date(value.observedAt).toISOString(), ...(value.target ? { target: String(value.target) } : {}), ...(value.ref ? { ref: String(value.ref) } : {}), ...(value.detail ? { detail: String(value.detail) } : {}) };
    });
  }
};

/** Named so status output can say what is not built yet — none of these read a service today. */
const PLANNED: ExternalAdapterInfo[] = [
  { id: "github", service: "GitHub", evidence: "API_OBSERVED", requires: "gh CLI login (read scope): deployments, Actions runs, branch protection", status: "PLANNED" },
  { id: "vercel", service: "Vercel", evidence: "API_OBSERVED", requires: "Vercel token (read): deployments", status: "PLANNED" },
  { id: "supabase", service: "Supabase", evidence: "API_OBSERVED", requires: "Supabase access token (read): migrations, functions", status: "PLANNED" },
  { id: "gcloud", service: "Google Cloud", evidence: "API_OBSERVED", requires: "gcloud login (logging.viewer): Cloud Audit Logs, Cloud Run revisions", status: "PLANNED" }
];

export const ADAPTERS: Record<string, ExternalAdapter> = { fixture: fixtureAdapter };

export function adapterCatalog(): ExternalAdapterInfo[] {
  return [...Object.values(ADAPTERS).map((adapter) => adapter.info), ...PLANNED];
}

/** Runs an adapter and records each new observation once (same service/action/ref/observedAt is not recorded twice). */
export async function observeWith(root: string, adapterId: string, options: Record<string, string>, taskId?: string): Promise<{ recorded: number; skipped: number }> {
  const adapter = ADAPTERS[adapterId];
  if (!adapter) throw new Error(`Unknown adapter ${adapterId}. Available: ${Object.keys(ADAPTERS).join(", ")}${PLANNED.length ? `; planned (not built): ${PLANNED.map((entry) => entry.id).join(", ")}` : ""}`);
  const observations = await adapter.observe({ root, options });
  const known = new Set((await readFolded(root)).agents?.external.map((entry) => `${entry.adapter}|${entry.service}|${entry.action}|${entry.ref ?? ""}|${entry.observedAt}`) ?? []);
  let recorded = 0;
  let skipped = 0;
  for (const observation of observations) {
    const key = `${adapterId}|${observation.service}|${observation.action}|${observation.ref ?? ""}|${observation.observedAt}`;
    if (known.has(key)) {
      skipped += 1;
      continue;
    }
    known.add(key);
    await recordExternal(root, { ...(taskId ? { taskId } : {}), payload: { ...observation, ...(observation.detail ? { detail: redactText(observation.detail) } : {}), evidence: adapter.info.evidence, adapter: adapterId } });
    recorded += 1;
  }
  return { recorded, skipped };
}

export async function runExternal(root: string, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const value = (flag: string) => {
    const index = rest.indexOf(flag);
    return index !== -1 ? rest[index + 1] : rest.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  try {
    const context = await resolveExecutionContext(resolve(root)).catch(() => undefined);
    if (!context) throw new Error("Not inside a DevGuard project.");
    const project = context.projectRoot;
    const runtime = await readRuntimeState(project);
    const open = (await resolveCurrentTaskState(project, runtime)).open;
    const taskId = value("--task-id") ?? (open ? runtime.sessionId : undefined);
    if (!sub || sub === "adapters") {
      process.stdout.write(`${JSON.stringify({ adapters: adapterCatalog() })}\n`);
      return;
    }
    if (sub === "record") {
      const service = value("--service");
      const action = value("--action");
      const status = value("--status")?.toUpperCase();
      if (!service || !action || !status || !["SUCCEEDED", "FAILED", "UNKNOWN"].includes(status)) {
        throw new Error("Usage: dev-guard external record --service <name> --action <what> --status <SUCCEEDED|FAILED|UNKNOWN> [--target <t>] [--ref <id>] [--detail <text>] [--task-id <id>]");
      }
      const target = value("--target");
      const ref = value("--ref");
      const detail = value("--detail");
      const eventId = await recordExternal(project, {
        ...(taskId ? { taskId } : {}),
        payload: {
          service: boundText(service, 60),
          action: boundText(action, 80),
          status: status as ExternalActivityPayload["status"],
          evidence: "AGENT_REPORTED",
          observedAt: new Date().toISOString(),
          adapter: "agent-report",
          ...(target ? { target: boundText(redactText(target), 120) } : {}),
          ...(ref ? { ref: boundText(ref, 120) } : {}),
          ...(detail ? { detail: redactText(detail) } : {})
        }
      });
      process.stdout.write(`${JSON.stringify({ ok: true, eventId, evidence: "AGENT_REPORTED", note: "Recorded as the agent's report about a moment: not verified against the service, never shown as current." })}\n`);
      return;
    }
    if (sub === "observe") {
      const adapter = value("--adapter");
      if (!adapter) throw new Error("Usage: dev-guard external observe --adapter <id> [adapter options]");
      const file = value("--file");
      const result = await observeWith(project, adapter, { ...(file ? { file } : {}) }, taskId);
      process.stdout.write(`${JSON.stringify({ ok: true, adapter, ...result })}\n`);
      return;
    }
    throw new Error("Usage: dev-guard external adapters | record … | observe --adapter <id> …");
  } catch (error) {
    process.stderr.write(`dev-guard external: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
