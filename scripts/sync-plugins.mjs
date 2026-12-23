#!/usr/bin/env node
// Generates the DevGuard agent plugins from one source:
//   plugins/shared/dev-guard-plugin.mjs   launcher (copied verbatim)
//   plugins/shared/skills/*/SKILL.md      skills (rendered per agent)
//   packages/cli/package.json             version (plugins ship in lockstep with the CLI)
// into plugins/claude-code/, plugins/codex/ and the two marketplace files
// (.claude-plugin/marketplace.json for Claude Code, .agents/plugins/marketplace.json for Codex).
//
//   node scripts/sync-plugins.mjs           write the generated files
//   node scripts/sync-plugins.mjs --check   exit 1 if any generated file is out of date (CI / tests)
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const cliPackage = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8"));
const version = cliPackage.version;
const launcherSource = readFileSync(join(repo, "plugins/shared/dev-guard-plugin.mjs"), "utf8");

const minCli = /const MIN_CLI_VERSION = "([^"]+)"/.exec(launcherSource)?.[1];
const launcherVersion = /const PLUGIN_VERSION = "([^"]+)"/.exec(launcherSource)?.[1];
const problems = [];
if (launcherVersion !== version) problems.push(`plugins/shared/dev-guard-plugin.mjs PLUGIN_VERSION is ${launcherVersion}, packages/cli is ${version}: update PLUGIN_VERSION.`);

const description =
  "The verified state layer for AI coding agents: task context, validation evidence and handoff kept in your project's .devguard/, shared across Claude Code, Codex and the dev-guard CLI. Local-first, no API key. Requires the @dev-guard/cli npm package.";
const repository = "https://github.com/projectbom/dev-guard";
const keywords = ["devguard", "verified-state", "handoff", "validation", "mcp", "ai-coding", "context"];

const clients = {
  claude: {
    dir: "plugins/claude-code",
    label: "Claude Code",
    other: "Codex",
    files: {
      ".claude-plugin/plugin.json": json({
        name: "dev-guard",
        displayName: "DevGuard",
        version,
        description,
        author: { name: "projectbom", url: "https://github.com/projectbom" },
        homepage: `${repository}#readme`,
        repository,
        license: "MIT",
        keywords
      }),
      ".mcp.json": json({
        mcpServers: {
          "dev-guard": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/dev-guard-plugin.mjs", "mcp", "--client", "claude"] }
        }
      }),
      "hooks/hooks.json": json({
        description: "DevGuard: record the turn's completion (dev-guard done) in the project's .devguard/. Inactive in projects not set up for DevGuard.",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/dev-guard-plugin.mjs" hook stop --client claude', timeout: 300 }] }]
        }
      })
    }
  },
  codex: {
    dir: "plugins/codex",
    label: "Codex",
    other: "Claude Code",
    files: {
      ".codex-plugin/plugin.json": json({
        name: "dev-guard",
        version,
        description,
        author: { name: "projectbom", url: "https://github.com/projectbom" },
        homepage: `${repository}#readme`,
        repository,
        license: "MIT",
        keywords,
        skills: "./skills/",
        mcpServers: "./.mcp.json",
        interface: {
          displayName: "DevGuard",
          shortDescription: "Verified state layer for AI coding agents",
          longDescription: description,
          developerName: "projectbom",
          websiteURL: repository
        }
      }),
      // Codex resolves `cwd` against the plugin root and does not expand
      // ${PLUGIN_ROOT} in MCP config (Codex CLI 0.157), so the launcher is
      // addressed relative to cwd. env_vars passes a custom CODEX_HOME
      // through, so the server can find the thread's rollout.
      ".mcp.json": json({
        mcpServers: {
          "dev-guard": { type: "stdio", command: "node", args: ["./scripts/dev-guard-plugin.mjs", "mcp", "--client", "codex"], cwd: ".", env_vars: ["CODEX_HOME"] }
        }
      }),
      "hooks/hooks.json": json({
        description: "DevGuard: record the turn's completion (dev-guard done) in the project's .devguard/. Inactive in projects not set up for DevGuard.",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/scripts/dev-guard-plugin.mjs" hook stop --client codex', timeout: 300 }] }]
        }
      })
    }
  }
};

const marketplaces = {
  ".claude-plugin/marketplace.json": json({
    name: "dev-guard",
    owner: { name: "projectbom", url: "https://github.com/projectbom" },
    description: "DevGuard plugins: the verified state layer for AI coding agents.",
    plugins: [{ name: "dev-guard", source: "./plugins/claude-code", description, category: "development" }]
  }),
  ".agents/plugins/marketplace.json": json({
    name: "dev-guard",
    interface: { displayName: "DevGuard" },
    plugins: [
      {
        name: "dev-guard",
        source: { source: "local", path: "./plugins/codex" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Productivity"
      }
    ]
  })
};

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function renderSkill(template, client) {
  const c = clients[client];
  const codexProjectRoot =
    client === "codex"
      ? "5. DevGuard binds each call to the workspace Codex recorded for this thread. If a tool answers that the workspace is not observable, call it again with `projectRoot` set to the absolute path of the project root.\n"
      : "";
  const codexTrust =
    client === "codex"
      ? "4. Codex runs plugin hooks only after the user trusts them: ask the user to open `/hooks` in Codex and trust the DevGuard Stop hook once (it runs `dev-guard done` when a turn ends).\n"
      : "";
  return template
    .replaceAll("{{CLIENT}}", client)
    .replaceAll("{{CLIENT_LABEL}}", c.label)
    .replaceAll("{{OTHER_LABEL}}", c.other)
    .replaceAll("{{PLUGIN_VERSION}}", version)
    .replaceAll("{{MIN_CLI_VERSION}}", minCli ?? version)
    .replaceAll("{{CODEX_PROJECT_ROOT}}", codexProjectRoot)
    .replaceAll("{{CODEX_TRUST}}", codexTrust)
    .replace(/\n(\d)\. Tell the user to restart/, (match, digit) => (client === "codex" ? `\n5. Tell the user to restart` : match));
}

const outputs = new Map();
for (const [client, c] of Object.entries(clients)) {
  for (const [file, content] of Object.entries(c.files)) outputs.set(join(c.dir, file), content);
  outputs.set(join(c.dir, "scripts/dev-guard-plugin.mjs"), launcherSource);
  for (const skill of readdirSync(join(repo, "plugins/shared/skills"))) {
    const template = readFileSync(join(repo, "plugins/shared/skills", skill, "SKILL.md"), "utf8");
    outputs.set(join(c.dir, "skills", skill, "SKILL.md"), renderSkill(template, client));
  }
}
for (const [file, content] of Object.entries(marketplaces)) outputs.set(file, content);

for (const [file, content] of outputs) {
  const path = join(repo, file);
  const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  if (current === content) continue;
  if (check) {
    problems.push(`${relative(repo, path)} is ${current === undefined ? "missing" : "out of date"}`);
    continue;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (file.endsWith(".mjs")) chmodSync(path, 0o755);
  console.log(`wrote ${file}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  if (check) console.error("Run: node scripts/sync-plugins.mjs");
  process.exit(1);
}
if (check) console.log(`plugins in sync (version ${version})`);
