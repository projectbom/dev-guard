// What the doctors say about the agent plugins and about the version of each
// DevGuard part: installed / enabled here / hook trusted / which build runs.
// Every machine here is synthetic (its own HOME, CODEX_HOME, ZDOTDIR).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }))));

async function machine() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "devguard-doctor-")));
  cleanup.push(base);
  const [root, home, bin] = [join(base, "project"), join(base, "home"), join(base, "bin")];
  for (const dir of [root, bin, join(home, ".codex"), join(home, ".claude", "plugins")]) await mkdir(dir, { recursive: true });
  await writeFile(join(root, "app.js"), "export const value = 1;\n");
  const env = fixtureEnv({ CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDE_PROJECT_DIR: "", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com", HOME: home, ZDOTDIR: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` });
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "init"]]) await execFileAsync("git", args, { cwd: root, env });
  return { base, root, home, bin, env };
}

const cli = (m, args) => execFileAsync(process.execPath, [CLI, ...args], { cwd: m.root, env: m.env, timeout: 120000 }).then((out) => ({ code: 0, ...out }), (error) => ({ code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }));
const doctor = async (m, flag) => {
  const run = await cli(m, ["doctor", flag, "--json"]);
  assert.ok(run.stdout.startsWith("{"), run.stderr);
  return JSON.parse(run.stdout);
};
const clientOf = (report, name) => report.clients.find((client) => client.client === name);
const HOOK = '[hooks.state."dev-guard@dev-guard:hooks/hooks.json:stop:0:0"]';

/** Off for the user, on for this project: how a plugin is limited to one project. */
async function servedByPlugins(m, { trust = "trusted", project = true, hook = `${HOOK}\ntrusted_hash = "sha256:abc"\n` } = {}) {
  assert.equal((await cli(m, ["setup", "--plugin", "claude,codex"])).code, 0);
  await mkdir(join(m.home, ".codex/plugins/cache/dev-guard/dev-guard/0.17.0"), { recursive: true });
  await writeFile(join(m.home, ".codex/config.toml"), `[plugins."dev-guard@dev-guard"]\nenabled = false\n\n[projects."${m.root}"]\ntrust_level = "${trust}"\n\n${hook}`);
  await mkdir(join(m.root, ".codex"), { recursive: true });
  await writeFile(join(m.root, ".codex/config.toml"), `[plugins."dev-guard@dev-guard"]\nenabled = ${project}\n`);
  await writeFile(join(m.home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "dev-guard@dev-guard": [{ scope: "local", version: "0.17.0", projectPath: m.root }, { scope: "local", version: "0.1.0", projectPath: join(m.base, "elsewhere") }] } }));
  await mkdir(join(m.root, ".claude"), { recursive: true });
  await writeFile(join(m.root, ".claude/settings.local.json"), JSON.stringify({ enabledPlugins: { "dev-guard@dev-guard": true } }));
}

test("a plugin enabled only for this project is reported as serving it, and no doctor asks for a project MCP entry", async () => {
  const m = await machine();
  await servedByPlugins(m);
  const report = await doctor(m, "--plugin");
  const codex = clientOf(report, "codex");
  assert.deepEqual(codex.installed.map((install) => install.id), ["dev-guard@dev-guard"], "off for the user is still installed");
  assert.deepEqual(codex.findings.filter((finding) => finding.level === "WARN"), []);
  assert.deepEqual(clientOf(report, "claude").findings.filter((finding) => finding.level === "WARN"), []);
  assert.deepEqual((await doctor(m, "--mcp")).findings.filter((finding) => finding.code === "NOT_REGISTERED"), []);
  assert.equal(codex.enabled, "YES");
  assert.equal(codex.enabledBy, join(m.root, ".codex/config.toml"));
  assert.equal(codex.hookTrust, "RECORDED");
  assert.deepEqual(clientOf(report, "claude").installed.map((install) => install.version), ["0.17.0"], "another project's install is not this one's");
  const governance = await doctor(m, "--governance");
  assert.deepEqual(governance.localMcp, { claude: "PLUGIN", codex: "PLUGIN" });
  assert.equal(governance.hooks.codexStop, "PLUGIN (never fired)");
});

test("installed, enabled and trusted are separate facts", async () => {
  const off = await machine();
  await servedByPlugins(off, { project: false });
  let codex = clientOf(await doctor(off, "--plugin"), "codex");
  assert.equal(codex.installed.length, 1);
  assert.equal(codex.enabled, "NO");
  assert.ok(codex.findings.some((finding) => finding.level === "WARN" && /turned off for this project/.test(finding.message)));
  assert.ok((await doctor(off, "--mcp")).findings.some((finding) => finding.code === "NOT_REGISTERED" && finding.client === "codex"), "a plugin that is off serves nothing");

  const untrustedProject = await machine();
  await servedByPlugins(untrustedProject, { trust: "untrusted" });
  codex = clientOf(await doctor(untrustedProject, "--plugin"), "codex");
  assert.equal(codex.enabled, "NO", "Codex does not read an untrusted project's config");
  assert.ok(codex.findings.some((finding) => /only for a trusted project/.test(finding.message)));

  const untrustedHook = await machine();
  await servedByPlugins(untrustedHook, { hook: "" });
  codex = clientOf(await doctor(untrustedHook, "--plugin"), "codex");
  assert.equal(codex.enabled, "YES");
  assert.equal(codex.hookTrust, "NOT_RECORDED");
  assert.ok(codex.findings.some((finding) => finding.level === "WARN" && /no trust is recorded/.test(finding.message)));
});

test("versions: an old Desktop Commander shell guard and an old CLI on PATH are named, with how to update them", async () => {
  const m = await machine();
  assert.equal((await cli(m, ["setup"])).code, 0);
  const old = join(m.base, "old", "packages", "cli");
  await mkdir(join(old, "dist"), { recursive: true });
  await writeFile(join(old, "package.json"), JSON.stringify({ name: "@dev-guard/cli", version: "0.14.0-rc.0" }));
  await writeFile(join(old, "dist", "dc-shell-hook.js"), "");
  const { installDcShellGuard } = await import("../dist/dc-shell-guard.js");
  await installDcShellGuard({ env: m.env, node: process.execPath, cli: join(old, "dist", "dc-shell-hook.js") });
  const { versions } = await doctor(m, "--governance");
  assert.ok(versions, "the governance doctor reports versions");
  const guard = versions.components.find((entry) => entry.component === "Shell guard");
  assert.equal(guard.version, "0.14.0-rc.0");
  assert.equal(guard.state, "DIFFERENT");
  assert.match(guard.fix, /install-hooks --agent desktop-commander/);
  assert.equal(versions.consistent, false);
  const text = (await cli(m, ["doctor", "--plugin"])).stdout;
  assert.match(text, /Versions: MISMATCH/);
  assert.match(text, /DIFF Shell guard .*0\.14\.0-rc\.0/);

  await installDcShellGuard({ env: m.env, node: process.execPath, cli: fileURLToPath(new URL("../dist/dc-shell-hook.js", import.meta.url)) });
  const { versions: after } = await doctor(m, "--governance");
  assert.equal(after.components.find((entry) => entry.component === "Shell guard").state, "SAME");
});

test("versions: a server started before the installed build, an old watch and an old hook are mismatches; an unknown version is not", async () => {
  const m = await machine();
  await servedByPlugins(m);
  const { collectComponentVersions, parseMcpProcesses } = await import("../dist/component-versions.js");
  const { loadedBuild, writeWatchProcessRecord } = await import("../dist/watch-process.js");
  const own = loadedBuild();
  const entry = join(m.base, "global", "dist", "index.js");
  await mkdir(join(m.base, "global", "dist"), { recursive: true });
  await writeFile(join(m.base, "global", "package.json"), JSON.stringify({ name: "@dev-guard/cli", version: own.version }));
  await writeFile(entry, "");
  await utimes(entry, new Date("2026-12-10T00:00:00Z"), new Date("2026-12-10T00:00:00Z"));
  await writeWatchProcessRecord(m.root, { schemaVersion: 1, pid: process.pid, cliVersion: "0.15.0", build: { version: "0.15.0", module: "/x/dist/index.js" }, startedAt: "2026-12-01T00:00:00Z", heartbeatAt: new Date().toISOString(), gitObserver: { enabled: false, consecutiveFailures: 0, failures: 0, polls: 0, eventsWritten: 0 } });
  const report = await collectComponentVersions(m.root, { env: m.env, mcpServers: [
    { pid: 1, entry, startedAt: "2026-12-09T00:00:00.000Z" },
    { pid: 2, entry, startedAt: "2026-12-11T00:00:00.000Z" },
    { pid: 3, entry: join(m.base, "gone", "dist", "index.js"), startedAt: "2026-12-11T00:00:00.000Z" }
  ] });
  assert.deepEqual(report.components.filter((item) => item.component === "MCP").map((item) => item.state), ["OUTDATED", "SAME", "UNKNOWN"]);
  assert.equal(report.components.find((item) => item.component === "Watch").version, "0.15.0");
  assert.equal(report.components.find((item) => item.component === "Watch").state, "DIFFERENT");
  assert.deepEqual(report.components.filter((item) => item.component === "Hook").map((item) => item.state), ["DIFFERENT", "DIFFERENT"]);
  assert.ok(!("fix" in report.components.find((item) => item.what === "pid 3")));

  const parsed = parseMcpProcesses([
    "  101 Mon Dec 28 18:59:02 2026     /opt/node/22/bin/node /opt/lib/node_modules/@dev-guard/cli/dist/index.js mcp --workspace codex",
    "  102 Mon Dec 28 18:59:02 2026     node ./scripts/dev-guard-plugin.mjs mcp --client codex",
    "  103 Mon Dec 28 18:59:02 2026     npm exec dev-guard mcp",
    "  104 Mon Dec 28 18:59:02 2026     node /Users/a b/bin/dev-guard mcp",
    "  105 Mon Dec 28 18:59:02 2026     node /opt/lib/node_modules/@dev-guard/cli/dist/index.js watch"
  ].join("\n"));
  assert.deepEqual(parsed.map((item) => [item.pid, item.entry]), [[101, "/opt/lib/node_modules/@dev-guard/cli/dist/index.js"], [104, "/Users/a b/bin/dev-guard"]]);
});
