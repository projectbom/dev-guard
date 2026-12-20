import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isIP } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fromRoot, readJsonFile } from "./fs.js";
import { devguardPaths } from "./paths.js";
import { buildDevGuardMcpServer, readOwnPackageVersion, resolveMcpProject } from "./mcp.js";
import { recordActivity, readFolded } from "./governance.js";
import { readRuntimeState, resolveCurrentTaskState } from "./runtime-state.js";
import { assertPolicyChangeAllowed } from "./governance-cli.js";
import type { RemoteConfig } from "./config.js";
import { pidAlive } from "./watch-process.js";

/**
 * DevGuard over MCP Streamable HTTP (`dev-guard remote serve`). Opt-in.
 *
 * - Bound to 127.0.0.1 unless the user passes --allow-non-loopback; DevGuard
 *   never opens a public endpoint and provides no TLS — reaching it from
 *   another machine needs the user's own TLS-terminating tunnel or VPN.
 * - Every request needs a bearer credential created with `dev-guard remote
 *   token create`; only its SHA-256 is stored, per project, mode 0600. A
 *   credential is valid only for the project whose store holds it, until it
 *   expires or is revoked. An MCP session stays bound to the credential that
 *   opened it.
 * - Host and Origin are checked on every request (DNS-rebinding protection).
 * - Tools: the four DevGuard tools plus session_status / finish_task; a
 *   `read` credential gets session_status only. No tool runs commands.
 * - OAuth 2.1 (what ChatGPT connectors require; Claude connectors also accept
 *   static headers) is NOT implemented: see docs/universal-agents.md.
 */

export type TokenScope = "agent" | "read";

export interface StoredToken {
  id: string;
  label: string;
  scope: TokenScope;
  /** sha256(secret) hex. */
  hash: string;
  /** sha256 of the project's real path: a store copied to another project does not authorize there. */
  project: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

interface TokenStore {
  schemaVersion: 1;
  tokens: StoredToken[];
}

const TOKEN_PREFIX = "dgr_";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function projectId(root: string): Promise<string> {
  return sha256(await realpath(root).catch(() => root)).slice(0, 32);
}

export async function readTokenStore(root: string): Promise<TokenStore> {
  const store = await readJsonFile<TokenStore>(fromRoot(root, devguardPaths.remoteTokens), { schemaVersion: 1, tokens: [] });
  return { schemaVersion: 1, tokens: Array.isArray(store.tokens) ? store.tokens : [] };
}

async function writeTokenStore(root: string, store: TokenStore): Promise<void> {
  const path = fromRoot(root, devguardPaths.remoteTokens);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700).catch(() => undefined);
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
}

export async function createToken(root: string, input: { label: string; scope?: TokenScope; ttlDays?: number; now?: number }): Promise<{ token: string; record: StoredToken }> {
  const label = input.label.trim().replace(/[^\w .@-]/g, "").slice(0, 60);
  if (!label) throw new Error("--label is required (letters, digits, space . @ - _).");
  const now = input.now ?? Date.now();
  const ttlDays = Math.min(Math.max(input.ttlDays ?? 30, 1), 365);
  const id = `tok_${randomBytes(6).toString("hex")}`;
  const secret = randomBytes(32).toString("base64url");
  const token = `${TOKEN_PREFIX}${id}_${secret}`;
  const record: StoredToken = { id, label, scope: input.scope ?? "agent", hash: sha256(token), project: await projectId(root), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlDays * 86_400_000).toISOString() };
  const store = await readTokenStore(root);
  if (store.tokens.some((entry) => entry.label === label && !entry.revokedAt && Date.parse(entry.expiresAt) > now)) throw new Error(`An active credential is already labelled "${label}". Revoke it first or pick another label.`);
  store.tokens.push(record);
  await writeTokenStore(root, store);
  return { token, record };
}

export async function revokeToken(root: string, idOrLabel: string, now = Date.now()): Promise<StoredToken | undefined> {
  const store = await readTokenStore(root);
  const record = store.tokens.find((entry) => (entry.id === idOrLabel || entry.label === idOrLabel) && !entry.revokedAt);
  if (!record) return undefined;
  record.revokedAt = new Date(now).toISOString();
  await writeTokenStore(root, store);
  return record;
}

export type AuthFailure = "missing" | "malformed" | "unknown" | "revoked" | "expired" | "other_project";

/** Constant-time check of a presented bearer token against this project's store. */
export async function authenticate(root: string, header: string | undefined, now = Date.now()): Promise<{ ok: true; token: StoredToken } | { ok: false; failure: AuthFailure }> {
  if (!header) return { ok: false, failure: "missing" };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return { ok: false, failure: "malformed" };
  const presented = match[1];
  const idMatch = /^dgr_(tok_[0-9a-f]{12})_[A-Za-z0-9_-]{20,}$/.exec(presented);
  if (!idMatch) return { ok: false, failure: "malformed" };
  const store = await readTokenStore(root);
  const record = store.tokens.find((entry) => entry.id === idMatch[1]);
  const expected = Buffer.from(record?.hash ?? "0".repeat(64), "hex");
  const actual = Buffer.from(sha256(presented), "hex");
  const equal = expected.length === actual.length && timingSafeEqual(expected, actual);
  if (!record || !equal) return { ok: false, failure: "unknown" };
  if (record.revokedAt) return { ok: false, failure: "revoked" };
  if (Date.parse(record.expiresAt) <= now) return { ok: false, failure: "expired" };
  if (record.project !== (await projectId(root))) return { ok: false, failure: "other_project" };
  return { ok: true, token: record };
}

// --- server -------------------------------------------------------------------------

export interface RemoteServerOptions {
  host?: string;
  port?: number;
  allowNonLoopback?: boolean;
  /** Extra Host header values accepted (the public name a tunnel forwards). */
  publicHosts?: string[];
  allowedOrigins?: string[];
  /** Idle MCP sessions are closed after this. */
  sessionIdleMs?: number;
  maxSessions?: number;
}

export interface RemoteServerHandle {
  server: Server;
  url: string;
  port: number;
  host: string;
  close: () => Promise<void>;
  sessions: () => number;
}

interface LiveSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  tokenId: string;
  lastAt: number;
  tasks: Set<string>;
  disconnectRecorded?: boolean;
}

const MAX_BODY_BYTES = 1024 * 1024;

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export async function startRemoteServer(root: string, options: RemoteServerOptions = {}): Promise<RemoteServerHandle> {
  const resolved = await resolveMcpProject(root);
  const project = resolved.root;
  const host = options.host ?? "127.0.0.1";
  if (!isLoopbackHost(host) && !options.allowNonLoopback) throw new Error(`Refused to listen on ${host}: DevGuard remote MCP listens on loopback only unless --allow-non-loopback is given (and then only behind your own TLS tunnel or VPN).`);
  if (host !== "localhost" && !isIP(host)) throw new Error(`--host must be an IP address or localhost, not ${host}.`);
  const version = await readOwnPackageVersion();
  const sessions = new Map<string, LiveSession>();
  const idleMs = options.sessionIdleMs ?? 60 * 60_000;
  const maxSessions = options.maxSessions ?? 16;
  let allowedHosts: Set<string> = new Set();
  const allowedOrigins = new Set((options.allowedOrigins ?? []).map((origin) => origin.toLowerCase()));

  /** The connection is gone; the task is not done. Recorded once per session, before the close is answered. */
  const recordDisconnect = async (live: LiveSession, reason: "client" | "idle" | "shutdown") => {
    if (live.disconnectRecorded) return;
    live.disconnectRecorded = true;
    const runtime = await readRuntimeState(project).catch(() => undefined);
    const open = runtime ? (await resolveCurrentTaskState(project, runtime).catch(() => ({ open: undefined }))).open : undefined;
    for (const taskId of live.tasks) {
      if (open && runtime?.sessionId === taskId) await recordActivity(project, taskId, { kind: "disconnected", transport: "mcp-http", note: `remote MCP session closed (${reason})` }).catch(() => undefined);
    }
  };
  const closeSession = async (sessionId: string, reason: "client" | "idle" | "shutdown") => {
    const live = sessions.get(sessionId);
    if (!live) return;
    sessions.delete(sessionId);
    await recordDisconnect(live, reason);
    await live.transport.close().catch(() => undefined);
    await live.server.close().catch(() => undefined);
  };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [sessionId, live] of sessions) if (now - live.lastAt > idleMs) void closeSession(sessionId, "idle");
  }, Math.min(idleMs, 60_000));
  sweep.unref();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) return sendError(res, 421, "Misdirected request: unexpected Host header.");
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin.toLowerCase())) return sendError(res, 403, "Forbidden: this Origin is not allowed (remote.allowedOrigins).");
    if (url.pathname === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    if (url.pathname !== "/mcp") return sendError(res, 404, "Not found. The MCP endpoint is /mcp.");
    const auth = await authenticate(project, req.headers.authorization);
    if (!auth.ok) {
      res.setHeader("WWW-Authenticate", `Bearer realm="dev-guard", error="invalid_token"`);
      return sendError(res, 401, auth.failure === "missing" ? "Unauthorized: a bearer credential is required (dev-guard remote token create)." : `Unauthorized: credential ${auth.failure}.`);
    }
    const sessionId = req.headers["mcp-session-id"];
    const sid = Array.isArray(sessionId) ? sessionId[0] : sessionId;
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendError(res, (error as { status?: number }).status ?? 400, error instanceof Error ? error.message : "Bad request");
      }
    }
    if (sid) {
      const live = sessions.get(sid);
      if (!live) return sendError(res, 404, "Unknown or expired MCP session; initialize a new one.");
      if (live.tokenId !== auth.token.id) return sendError(res, 403, "Forbidden: this MCP session belongs to another credential.");
      live.lastAt = Date.now();
      if (req.method === "DELETE") {
        await recordDisconnect(live, "client");
        await live.transport.handleRequest(req, res, body);
        await closeSession(sid, "client");
        return;
      }
      await live.transport.handleRequest(req, res, body);
      return;
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) return sendError(res, 400, "Bad request: no MCP session; send initialize first.");
    if (sessions.size >= maxSessions) return sendError(res, 503, "Too many MCP sessions open; close one first.");
    const tasks = new Set<string>();
    const mcp = buildDevGuardMcpServer(project, version, {
      transport: "mcp-http",
      trustProcessEnv: false,
      credential: { id: auth.token.id, label: auth.token.label, scope: auth.token.scope },
      finishByAgent: true,
      onTask: (taskId) => tasks.add(taskId)
    });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newId) => {
        sessions.set(newId, { transport, server: mcp, tokenId: auth.token.id, lastAt: Date.now(), tasks });
      }
    });
    transport.onclose = () => {
      if (transport.sessionId) void closeSession(transport.sessionId, "client");
    };
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
    void touchToken(project, auth.token.id);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) sendError(res, 500, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
      else res.end();
    });
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8787, host, () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port ?? 8787;
  const hostForUrl = host.includes(":") ? `[${host}]` : host;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${hostForUrl}:${port}`, ...(options.publicHosts ?? []).map((value) => value.toLowerCase())]);
  await writeServerRecord(project, { pid: process.pid, host, port, startedAt: new Date().toISOString() });
  return {
    server,
    url: `http://${hostForUrl}:${port}/mcp`,
    port,
    host,
    sessions: () => sessions.size,
    close: async () => {
      clearInterval(sweep);
      for (const sessionId of [...sessions.keys()]) await closeSession(sessionId, "shutdown");
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await unlink(fromRoot(project, serverRecordPath)).catch(() => undefined);
    }
  };
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload too large."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolveBody(text ? JSON.parse(text) : undefined);
      } catch {
        reject(Object.assign(new Error("Parse error: body is not JSON."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

const touched = new Map<string, number>();
async function touchToken(root: string, id: string): Promise<void> {
  const now = Date.now();
  if (now - (touched.get(id) ?? 0) < 60_000) return;
  touched.set(id, now);
  const store = await readTokenStore(root);
  const record = store.tokens.find((entry) => entry.id === id);
  if (!record) return;
  record.lastUsedAt = new Date(now).toISOString();
  await writeTokenStore(root, store).catch(() => undefined);
}

const serverRecordPath = ".devguard/remote/server.json";

async function writeServerRecord(root: string, record: { pid: number; host: string; port: number; startedAt: string }): Promise<void> {
  const path = fromRoot(root, serverRecordPath);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export interface RemoteStatus {
  configured: boolean;
  server: { running: boolean; pid?: number; host?: string; port?: number; url?: string; startedAt?: string; loopbackOnly?: boolean };
  tokens: Array<{ id: string; label: string; scope: TokenScope; state: "ACTIVE" | "EXPIRED" | "REVOKED"; expiresAt: string; lastUsedAt?: string }>;
  oauth: "NOT_IMPLEMENTED";
  notes: string[];
}

export async function remoteStatus(root: string, now = Date.now()): Promise<RemoteStatus> {
  const store = await readTokenStore(root);
  const record = JSON.parse((await readFile(fromRoot(root, serverRecordPath), "utf8").catch(() => "null")) || "null") as { pid: number; host: string; port: number; startedAt: string } | null;
  const running = Boolean(record && pidAlive(record.pid));
  const tokens = store.tokens.map((token) => ({
    id: token.id,
    label: token.label,
    scope: token.scope,
    state: token.revokedAt ? "REVOKED" as const : Date.parse(token.expiresAt) <= now ? "EXPIRED" as const : "ACTIVE" as const,
    expiresAt: token.expiresAt,
    ...(token.lastUsedAt ? { lastUsedAt: token.lastUsedAt } : {})
  }));
  return {
    configured: tokens.some((token) => token.state === "ACTIVE"),
    server: running && record ? { running: true, pid: record.pid, host: record.host, port: record.port, url: `http://${record.host.includes(":") ? `[${record.host}]` : record.host}:${record.port}/mcp`, startedAt: record.startedAt, loopbackOnly: isLoopbackHost(record.host) } : { running: false },
    tokens,
    oauth: "NOT_IMPLEMENTED",
    notes: [
      "Bearer credentials work with clients that can send an Authorization header (e.g. Claude Code `--transport http --header`, Codex `http_headers`/`bearer_token_env_var`, an MCP SDK client).",
      "Claude web/desktop/mobile custom connectors accept a static Authorization header, but only from a public HTTPS URL reachable by Anthropic: that needs your own TLS tunnel and `--allow-non-loopback --public-host <name>` (not tested with a real Claude client).",
      "ChatGPT connectors require OAuth 2.1 (authorization code + PKCE) on a public HTTPS endpoint and do not accept static keys; DevGuard does not implement OAuth. ChatGPT's supported path is Desktop Commander remote + `dev-guard agent` (see docs/universal-agents.md)."
    ]
  };
}

// --- CLI ------------------------------------------------------------------------------

export async function runRemote(root: string, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const value = (flag: string) => {
    const index = rest.indexOf(flag);
    return index !== -1 ? rest[index + 1] : rest.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  try {
    // `--project <dir>`: a relay such as tunnel-client starts `remote stdio` from
    // its own working directory, so the project is named explicitly.
    const projectOption = value("--project");
    const project = (await resolveMcpProject(projectOption ? resolve(root, projectOption) : root)).root;
    if (sub === "stdio") {
      await serveRemoteStdio(project, { scope: value("--scope"), label: value("--label") });
      return;
    }
    if (sub === "token") {
      const [action, ...more] = rest;
      if (action === "create") {
        assertPolicyChangeAllowed(process.env);
        const label = value("--label");
        const scope = value("--scope");
        if (scope && scope !== "agent" && scope !== "read") throw new Error("--scope must be agent or read.");
        const ttl = value("--ttl-days");
        const { token, record } = await createToken(project, { label: label ?? "", ...(scope ? { scope: scope as TokenScope } : {}), ...(ttl ? { ttlDays: Number(ttl) } : {}) });
        console.log(`Created remote credential ${record.id} "${record.label}" (${record.scope}), valid until ${record.expiresAt}.`);
        console.log("Token (shown once — DevGuard stores only its hash):");
        console.log(token);
        console.log("Give it to the MCP client as the header  Authorization: Bearer <token>");
        return;
      }
      if (action === "list") {
        const status = await remoteStatus(project);
        process.stdout.write(`${JSON.stringify(status.tokens)}\n`);
        return;
      }
      if (action === "revoke") {
        assertPolicyChangeAllowed(process.env);
        const id = more.find((arg) => !arg.startsWith("--"));
        if (!id) throw new Error("Usage: dev-guard remote token revoke <tok_id|label>");
        const revoked = await revokeToken(project, id);
        if (!revoked) throw new Error(`No active credential ${id}.`);
        console.log(`Revoked ${revoked.id} "${revoked.label}". Open sessions using it are refused from their next request.`);
        return;
      }
      throw new Error("Usage: dev-guard remote token create --label <name> [--scope agent|read] [--ttl-days <n>] | list | revoke <id>");
    }
    if (sub === "status") {
      const status = await remoteStatus(project);
      process.stdout.write(`${JSON.stringify(status, null, rest.includes("--json") ? 0 : 2)}\n`);
      return;
    }
    if (sub === "serve") {
      assertPolicyChangeAllowed(process.env);
      const config = (await readJsonFile<{ remote?: RemoteConfig }>(fromRoot(project, devguardPaths.config), {})).remote ?? {};
      const status = await remoteStatus(project);
      if (!status.configured) throw new Error("No active remote credential. Create one first: dev-guard remote token create --label <name>");
      const host = value("--host") ?? config.host ?? "127.0.0.1";
      const port = Number(value("--port") ?? config.port ?? 8787);
      const publicHost = value("--public-host");
      const handle = await startRemoteServer(project, {
        host,
        port,
        allowNonLoopback: rest.includes("--allow-non-loopback"),
        ...(publicHost ? { publicHosts: [publicHost] } : {}),
        allowedOrigins: config.allowedOrigins ?? []
      });
      console.log(`DevGuard remote MCP (Streamable HTTP) for ${project}`);
      console.log(`  endpoint: ${handle.url}   (bearer credential required; ${isLoopbackHost(handle.host) ? "loopback only" : "NOT loopback — keep it behind your TLS tunnel/VPN"})`);
      console.log("  tools: prepare_task_context, record_validation_result, record_task_outcome, record_user_decision, session_status, finish_task (no command execution)");
      console.log("  Ctrl+C to stop.");
      await new Promise<void>((resolveStop) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          void handle.close().then(resolveStop);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      return;
    }
    throw new Error("Usage: dev-guard remote serve|status|token …");
  } catch (error) {
    process.stderr.write(`dev-guard remote: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}

/** For tests and diagnostics: how many tasks this project has that remote sessions started. */
export async function remoteTaskCount(root: string): Promise<number> {
  return (await readFolded(root)).tasks.filter((task) => task.agent?.transport === "mcp-http" || task.agent?.transport === "mcp-tunnel").length;
}

/**
 * `dev-guard remote stdio [--project <dir>] [--scope agent|read] [--label <name>]` — the remote
 * tool set (the DevGuard tools plus session_status / finish_task, no command
 * execution) over stdio, for a relay that starts it as a local command: OpenAI's
 * Secure MCP Tunnel (`tunnel-client init … --mcp-command "dev-guard remote stdio --project <dir>"`, then `tunnel-client run --profile …`).
 *
 * No TCP port is opened and no bearer token is checked here: who may reach
 * this server is decided by the relay (the tunnel's runtime key, its workspace
 * association and the workspace's permissions). Tasks are attributed to
 * transport `mcp-tunnel` with the client's self-reported name, and close only
 * by finish_task over the same label.
 */
export async function serveRemoteStdio(project: string, input: { scope?: string; label?: string }): Promise<void> {
  if (input.scope && input.scope !== "agent" && input.scope !== "read") throw new Error("--scope must be agent or read.");
  if (process.stdin.isTTY) {
    throw new Error("dev-guard remote stdio speaks MCP on stdin/stdout for a relay such as OpenAI's tunnel-client; it is not for an interactive terminal.");
  }
  const scope = (input.scope ?? "agent") as TokenScope;
  const label = (input.label ?? "tunnel").replace(/[^\w.-]/g, "").slice(0, 40) || "tunnel";
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const tasks = new Set<string>();
  const mcp = buildDevGuardMcpServer(project, await readOwnPackageVersion(), {
    transport: "mcp-tunnel",
    trustProcessEnv: false,
    credential: { id: `relay:${label}`, label, scope },
    finishByAgent: true,
    onTask: (taskId) => tasks.add(taskId)
  });
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void (async () => {
      const runtime = await readRuntimeState(project).catch(() => undefined);
      for (const taskId of tasks) {
        if (runtime?.sessionId === taskId) await recordActivity(project, taskId, { kind: "disconnected", transport: "mcp-tunnel", note: "relay closed the stdio MCP session" }).catch(() => undefined);
      }
    })();
  };
  await mcp.connect(transport);
  process.stderr.write(`dev-guard remote stdio: serving ${project} (scope ${scope}, label ${label}) over stdio for a relay. Access is decided by the relay, not by DevGuard.\n`);
}
