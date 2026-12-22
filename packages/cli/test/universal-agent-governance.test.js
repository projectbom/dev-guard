// Universal agent integration and execution governance (0.14):
// attribution (observed vs self-reported vs unknown), agent sessions derived
// from the ledger, the execution policy on DevGuard's managed path, approvals
// (scope, expiry, single use, never from an agent shell), the remote MCP
// endpoint (auth, isolation, Host/Origin, finish), the Claude Code PreToolUse
// policy hook, external-service records, Desktop Commander history, ledger
// compatibility, and secret redaction. Every scenario runs on a temp fixture
// with its own HOME and no inherited agent markers.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { ensureDevguardWorkspace, readRuntimeState } from "../dist/runtime-state.js";
import { appendProjectEvents, compactForCheckpoint, foldEvents, readProjectEvents } from "../dist/project-state.js";
import { devguardPaths } from "../dist/paths.js";
import { classifyCommand, evaluateCommand, parseShell, resolvePolicy } from "../dist/policy.js";
import { redactArgv, redactText, approvalState } from "../dist/agent-governance.js";
import { consumeApproval, grantApproval, readFolded, requestApproval } from "../dist/governance.js";
import { deriveSessions, readDesktopCommanderActivity, shellAttribution, mcpAttribution, SESSION_ACTIVE_WINDOW_MS } from "../dist/agent-sessions.js";
import { authenticate, createToken, revokeToken, startRemoteServer } from "../dist/remote-mcp.js";
import { evaluateClaudePreTool, evaluatePreToolPolicy } from "../dist/policy-hook.js";
import { observeWith } from "../dist/external-adapters.js";
import { dashboardAgents } from "../dist/dashboard.js";
import { CLIENT_SUPPORT, SUPPORT_CAPABILITIES, configuredHere, supportMatrixMarkdown } from "../dist/client-support.js";
import { fixtureEnv } from "./support/fixture-env.js";

process.env.LC_ALL = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
/** No agent marker of the developer's own session reaches a fixture child. */
const CLEAN = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", DC_REMOTE_DEVICE: "", CODEX_SANDBOX: "", DEV_GUARD_AGENT: "", DEV_GUARD_AGENT_PROVIDER: "", DEV_GUARD_AGENT_CLIENT: "" };
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !(key in CLEAN)));
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture({ policy, scripts = {} } = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "devguard-gov-")));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  const bin = join(parent, "bin");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(home);
  await mkdir(bin);
  const git = async (...args) => (await execFileAsync("git", args, { cwd: root, env: fixtureEnv(gitIdentity) })).stdout.trim();
  await git("init", "-q", "-b", "feature");
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { test: "true", ...scripts } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  if (policy) await writeFile(join(root, devguardPaths.config), `${JSON.stringify({ policy }, null, 2)}\n`);
  // A fake deployment CLI: records that it ran, never reaches a service.
  await writeFile(join(bin, "vercel"), `#!/bin/sh\necho "$@" >> "${join(parent, "vercel-ran.txt")}"\nexit 0\n`);
  await chmod(join(bin, "vercel"), 0o755);
  return { parent, root, home, bin, git, ranMarker: join(parent, "vercel-ran.txt") };
}

async function cli(repo, args, { env = {}, cwd = repo.root } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd, env: fixtureEnv({ ...CLEAN, HOME: repo.home, PATH: `${repo.bin}:${process.env.PATH}`, ...env }), maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

const lastJson = (stdout) => {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return line.startsWith("{") ? JSON.parse(line) : undefined;
};

const yes = async () => "yes";
const grant = (repo, approvalId, extra = {}) => grantApproval(repo.root, { approvalId, interactive: true, env: {}, confirm: yes, ...extra });
const events = async (repo, type) => (await readProjectEvents(repo.root)).filter((event) => !type || event.type === type);

// --- policy engine (deterministic classification) --------------------------------------

test("policy: risky actions are classified from argv, shell text and package scripts", async () => {
  const repo = await fixture({ scripts: { deploy: "vercel --prod", migrate: "supabase db push", safe: "tsc -p ." } });
  const policy = resolvePolicy({ mode: "guard" });
  const ctx = { treeRoot: repo.root, cwd: repo.root, policy, currentBranch: async () => "main" };
  const actions = async (argv) => (await classifyCommand(argv, ctx)).actions.map((entry) => entry.action).sort();
  assert.deepEqual(await actions(["git", "push", "--force", "origin", "feature"]), ["GIT_FORCE_PUSH"]);
  assert.deepEqual(await actions(["git", "push"]), ["PROTECTED_BRANCH_PUSH"], "no refspec pushes the current (protected) branch");
  assert.deepEqual(await actions(["git", "push", "origin", "+feature:main"]), ["GIT_FORCE_PUSH", "PROTECTED_BRANCH_PUSH"]);
  assert.deepEqual(await actions(["git", "commit", "-m", "x"]), ["PROTECTED_BRANCH_COMMIT"]);
  assert.deepEqual(await actions(["pnpm", "run", "deploy"]), ["PRODUCTION_DEPLOY"], "a package script is read and classified");
  assert.deepEqual(await actions(["npm", "run", "migrate"]), ["DB_MIGRATION", "PRODUCTION_DB"]);
  assert.deepEqual(await actions(["pnpm", "safe"]), []);
  assert.deepEqual(await actions(["bash", "-lc", "echo ok && gcloud run services update-traffic api --to-latest"]), ["TRAFFIC_CHANGE"]);
  assert.deepEqual(await actions(["gcloud", "projects", "add-iam-policy-binding", "p", "--member", "x", "--role", "r"]), ["IAM_CHANGE"]);
  assert.deepEqual(await actions(["gh", "secret", "set", "TOKEN"]), ["SECRET_CHANGE"]);
  assert.deepEqual(await actions(["terraform", "destroy"]), ["SERVICE_SHUTDOWN"]);
  assert.deepEqual(await actions(["npx", "prisma@5", "migrate", "deploy"]), ["DB_MIGRATION"]);
  assert.deepEqual(await actions(["env", "DATABASE_URL=postgres://prod-db/x", "psql", "-c", "select 1"]), ["PRODUCTION_DB"]);
  assert.deepEqual(await actions(["npm", "publish"]), ["PACKAGE_PUBLISH"]);
  assert.deepEqual(await actions(["node", "-e", "require('fs')"]), ["UNVERIFIABLE"]);
  assert.deepEqual(await actions(["sh", "-c", "eval \"$CMD\""]), ["UNVERIFIABLE"]);
  assert.deepEqual(await actions(["rm", "-rf", "*"]), ["MASS_DELETE"]);
  assert.deepEqual(await actions(["pnpm", "test"]), []);
  assert.deepEqual(await actions(["git", "status"]), []);
});

test("policy: writes outside the project are found through traversal, redirects and symlinks", async () => {
  const repo = await fixture();
  const outside = join(repo.parent, "outside");
  await mkdir(outside);
  await symlink(outside, join(repo.root, "escape"));
  const policy = resolvePolicy({ mode: "guard" });
  const ctx = { treeRoot: repo.root, cwd: join(repo.root, "src"), policy };
  const has = async (argv) => (await classifyCommand(argv, ctx)).actions.some((entry) => entry.action === "OUTSIDE_PROJECT_WRITE");
  assert.equal(await has(["touch", "../../x.txt"]), true, "path traversal");
  assert.equal(await has(["touch", "../escape/x.txt"]), true, "symlink inside the project pointing outside");
  assert.equal(await has(["sh", "-c", "echo hi > ../../y.txt"]), true, "shell redirect");
  assert.equal(await has(["cp", "app.ts", "/etc/hosts.bak"]), true);
  assert.equal(await has(["touch", "../src/new.ts"]), false);
  const allowedCtx = { ...ctx, policy: resolvePolicy({ mode: "guard", writableOutside: [outside] }) };
  assert.equal((await classifyCommand(["touch", "../escape/x.txt"], allowedCtx)).actions.length, 0, "policy.writableOutside allows a named directory");
  const unverifiable = await classifyCommand(["touch", "$HOME/x"], ctx);
  assert.ok(unverifiable.actions.some((entry) => entry.action === "UNVERIFIABLE"), "a variable path is never assumed inside");
});

test("policy: shell parsing reports run-time constructs instead of expanding them", () => {
  const parsed = parseShell("cd sub && git push -f origin main; echo $(id) > out.txt 2>&1 | tee log");
  assert.deepEqual(parsed.commands.filter((command) => command.words.length).map((command) => command.words[0]), ["cd", "git", "echo", "id", "tee"]);
  assert.deepEqual(parsed.commands.flatMap((command) => command.writes), ["out.txt"], "the redirect target is checked; 2>&1 is not a write");
  assert.ok(parsed.dynamic.includes("command substitution"));
  assert.deepEqual(parseShell("cat <<EOF\nx\nEOF"), { commands: [{ words: ["cat"], writes: [], stdin: "x" }], dynamic: [] }, "a literal here-document is data for the command");
  assert.ok(parseShell("cat <<EOF\n$(id)\nEOF").dynamic.includes("here-document with expansion"));
  assert.ok(parseShell("cat <<EOF\nnever closed").dynamic.includes("unterminated here-document"));
  assert.ok(parseShell("$TOOL deploy").dynamic.includes("variable as command"));
});

test("policy: real agent command shapes (PartnerFlow Codex) are judged by what they do", async () => {
  const repo = await fixture({ scripts: { deploy: "vercel --prod" } });
  const policy = resolvePolicy({ mode: "guard" });
  const ctx = { treeRoot: repo.root, cwd: repo.root, policy, currentBranch: async () => "feature" };
  const actions = async (argv) => (await classifyCommand(argv, ctx)).actions.map((entry) => `${entry.action}${entry.because ? `:${entry.because}` : ""}`);
  const sh = (script) => actions(["zsh", "-lc", script]);
  // A here-document written to a file inside the project: its body is not run.
  assert.deepEqual(await sh("cat > .local/x/deploy.py <<'PY'\nimport subprocess; subprocess.run(['vercel','--prod'])\nrm -rf /\nPY"), []);
  // ...but a shell fed a here-document runs it: the body is classified like -c text.
  assert.ok((await sh("bash <<'SH'\nvercel --prod\nSH")).some((entry) => entry.startsWith("PRODUCTION_DEPLOY")));
  // An interpreter fed one runs code DevGuard does not read.
  assert.ok((await sh("python3 - <<'PY'\nprint(1)\nPY")).some((entry) => entry === "UNVERIFIABLE:python3 runs inline code"));
  assert.ok((await sh("node <<'JS'\nconsole.log(1)\nJS")).some((entry) => entry === "UNVERIFIABLE:node runs inline code"));
  // A here-string is data.
  assert.deepEqual(await sh("grep -q main <<< \"$branch\""), []);
  // pnpm --filter … exec runs the named program, not package scripts.
  assert.deepEqual(await actions(["pnpm", "--filter", "admin", "exec", "vitest", "run", "src/a.test.ts"]), []);
  assert.ok((await actions(["pnpm", "--filter", "admin", "deploy"])).some((entry) => entry.includes("scripts of the selected packages are not followed")), "an unknown package's script is not followed");
  // An exact workspace package name: its own script is followed.
  await writeFile(join(repo.root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  await mkdir(join(repo.root, "packages", "api"), { recursive: true });
  await writeFile(join(repo.root, "packages", "api", "package.json"), JSON.stringify({ name: "@acme/api", scripts: { typecheck: "tsc --noEmit", release: "vercel --prod" } }));
  assert.deepEqual(await actions(["pnpm", "--filter", "api", "typecheck"]), []);
  assert.deepEqual(await actions(["pnpm", "--filter", "@acme/api", "typecheck"]), []);
  assert.ok((await actions(["pnpm", "--filter", "api", "release"])).some((entry) => entry.startsWith("PRODUCTION_DEPLOY")), "the selected package's risky script is found");
  assert.ok((await actions(["pnpm", "--filter", "./packages/**", "typecheck"])).some((entry) => entry.includes("not followed")), "a path/glob selection is not resolved");
  // A substitution that only feeds test/[ is classified by its inner command.
  assert.deepEqual(await sh("test \"$(git write-tree)\" = abc123"), []);
  assert.deepEqual(await sh("[ \"$(git rev-parse HEAD)\" = abc ] && echo same"), []);
  assert.ok((await sh("echo $(git push --force origin feature)")).some((entry) => entry.startsWith("GIT_FORCE_PUSH")), "the inner command is classified");
  assert.ok((await sh("$(echo vercel) --prod")).some((entry) => entry.startsWith("UNVERIFIABLE")), "a substitution in command position stays run-time");
  // A variable assigned a literal earlier in the same script is followed.
  assert.deepEqual(await sh("d=.local/runs/1; mkdir -p $d && echo ok > \"$d/out.txt\""), []);
  assert.ok((await sh("d=/etc; echo x > $d/hosts")).some((entry) => entry.startsWith("OUTSIDE_PROJECT_WRITE")), "a followed variable can also show an outside write");
  assert.ok((await sh("d=$(mktemp -d); echo x > $d/f")).some((entry) => entry.startsWith("UNVERIFIABLE")), "a variable set at run time stays unknown");
});

test("policy: a write into the same project's linked worktree stays inside the project", async () => {
  const repo = await fixture({});
  const linked = await realpath(await mkdtemp(join(tmpdir(), "dg-linked-")));
  await execFileAsync("git", ["worktree", "add", "-q", "-b", "side", join(linked, "wt")], { cwd: repo.root });
  const policy = resolvePolicy({ mode: "guard" });
  const fromLinked = await evaluateCommand({ argv: ["zsh", "-lc", `echo x > ${repo.root}/.local/notes.txt && git -C ${repo.root} status`], treeRoot: join(linked, "wt"), cwd: join(linked, "wt"), projectRoot: repo.root, policy });
  assert.ok(!fromLinked.actions.some((entry) => entry.action === "OUTSIDE_PROJECT_WRITE"), JSON.stringify(fromLinked.actions));
  const elsewhere = await realpath(await mkdtemp(join(process.env.HOME ?? tmpdir(), ".dg-other-"))).catch(() => undefined);
  if (elsewhere) {
    const outside = await evaluateCommand({ argv: ["zsh", "-lc", `echo x > ${elsewhere}/f`], treeRoot: repo.root, cwd: repo.root, projectRoot: repo.root, policy });
    await rm(elsewhere, { recursive: true, force: true });
    assert.ok(outside.actions.some((entry) => entry.action === "OUTSIDE_PROJECT_WRITE"), "another directory is still outside");
  }
});

test("policy: secrets are redacted from what DevGuard records", () => {
  assert.deepEqual(redactArgv(["vercel", "--token", "abc123secret", "--prod"]), ["vercel", "--token", "***", "--prod"]);
  assert.deepEqual(redactArgv(["API_KEY=xyz", "run", "--password=hunter2"]), ["API_KEY=***", "run", "--password=***"]);
  assert.equal(redactText("curl -H 'Authorization: Bearer abcdefghijklmnop' https://user:pw@host/x ghp_abcdefghijklmnopqrstuvwxyz0123"), "curl -H 'Authorization: Bearer ***' https://***:***@host/x ***");
});

// --- managed path: guard mode, approvals --------------------------------------------------

test("guard: a risky command is held until a person approves; the approval is used once, then a new one is needed", { timeout: 60_000 }, async () => {
  const repo = await fixture({ policy: { mode: "guard" } });
  const started = await cli(repo, ["agent", "start", "--task", "ship the fix"], { env: { DC_REMOTE_DEVICE: "true" } });
  const taskId = lastJson(started.stdout).adapter.taskId;

  const held = await cli(repo, ["agent", "exec", "--task-id", taskId, "--", "vercel", "--prod"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(held.code, 3);
  const refusal = lastJson(held.stdout);
  assert.equal(refusal.refused, "approval_required");
  assert.deepEqual(refusal.actions, ["PRODUCTION_DEPLOY"]);
  assert.match(refusal.next, /dev-guard approval grant apr_/);
  assert.equal(existsSync(repo.ranMarker), false, "the command was not run");

  // Asking again does not create a second request.
  const again = await cli(repo, ["agent", "exec", "--task-id", taskId, "--", "vercel", "--prod"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(lastJson(again.stdout).approvalId, refusal.approvalId);
  assert.equal((await events(repo, "APPROVAL_REQUESTED")).length, 1);

  // The agent cannot approve itself: refused from its shell, and from any non-interactive one.
  const selfGrant = await cli(repo, ["approval", "grant", refusal.approvalId], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(selfGrant.code, 2);
  assert.match(selfGrant.stderr, /started by an AI agent/);
  const pipedGrant = await cli(repo, ["approval", "grant", refusal.approvalId]);
  assert.equal(pipedGrant.code, 2);
  assert.match(pipedGrant.stderr, /interactive terminal/);
  await assert.rejects(grantApproval(repo.root, { approvalId: refusal.approvalId, interactive: true, env: { CLAUDECODE: "1" }, confirm: yes }), /AI agent/);
  await assert.rejects(grant(repo, refusal.approvalId, { confirm: async () => "y" }), /Not approved/);

  const granted = await grant(repo, refusal.approvalId);
  assert.equal(granted.granted.source, "local-tty");
  assert.equal((await events(repo, "APPROVAL_GRANTED"))[0].provenance, "USER_DECISION");

  const ran = await cli(repo, ["agent", "exec", "--task-id", taskId, "--", "vercel", "--prod"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal((await readFile(repo.ranMarker, "utf8")).trim(), "--prod");
  assert.equal((await events(repo, "APPROVAL_USED")).length, 1);
  const external = await events(repo, "EXTERNAL_ACTIVITY");
  assert.equal(external.length, 1);
  assert.equal(external[0].payload.evidence, "CONTROLLED");
  assert.equal(external[0].payload.status, "SUCCEEDED");
  assert.match(external[0].payload.detail, /exit code, not the service's state/);

  // Single use: the same command needs a new approval.
  const reuse = await cli(repo, ["agent", "exec", "--task-id", taskId, "--", "vercel", "--prod"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(reuse.code, 3);
  const reuseRefusal = lastJson(reuse.stdout);
  assert.notEqual(reuseRefusal.approvalId, refusal.approvalId);
  assert.match(reuseRefusal.previousApproval, /USED_UP/);
  assert.equal((await readFile(repo.ranMarker, "utf8")).trim().split("\n").length, 1);

  // An approval for one command never covers another.
  const other = await cli(repo, ["agent", "exec", "--task-id", taskId, "--approval", refusal.approvalId, "--", "vercel", "--prod", "--force"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(other.code, 3);
  assert.equal(lastJson(other.stdout).refused, "approval_mismatch");
});

test("approvals: expiry, script-body binding and concurrent single use", { timeout: 60_000 }, async () => {
  const repo = await fixture({ policy: { mode: "guard" }, scripts: { deploy: "vercel --prod" } });
  const policy = resolvePolicy({ mode: "guard" });
  const evaluate = () => evaluateCommand({ argv: ["pnpm", "run", "deploy"], treeRoot: repo.root, cwd: repo.root, projectRoot: repo.root, policy, taskId: "task-1" });
  const first = await evaluate();
  assert.equal(first.verdict, "REQUIRE_APPROVAL");
  const { approval } = await requestApproval(repo.root, { taskId: "task-1", evaluation: first, command: "pnpm run deploy", cwd: "." });
  const now = Date.now();
  await grant(repo, approval.approvalId, { ttlMinutes: 5, now });

  // Expired.
  const late = await consumeApproval(repo.root, { candidateHash: first.candidateHash, now: now + 6 * 60_000 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, "expired");

  // The script body changed after the approval: a different candidate.
  await writeFile(join(repo.root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { deploy: "vercel --prod --force" } })}\n`);
  const changed = await evaluate();
  assert.notEqual(changed.candidateHash, first.candidateHash);
  assert.equal((await consumeApproval(repo.root, { candidateHash: changed.candidateHash, now })).ok, false);

  // Two concurrent uses of a single-use approval: exactly one wins.
  const { approval: second } = await requestApproval(repo.root, { taskId: "task-1", evaluation: changed, command: "pnpm run deploy", cwd: "." });
  await grant(repo, second.approvalId, { now });
  const results = await Promise.all([1, 2, 3].map(() => consumeApproval(repo.root, { candidateHash: changed.candidateHash, now })));
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.ok(results.filter((result) => !result.ok).every((result) => result.reason === "used_up"));
  const folded = await readFolded(repo.root);
  assert.equal(approvalState(folded.agents.approvals.find((entry) => entry.approvalId === second.approvalId), now), "USED_UP");
});

test("observe mode records risky commands without stopping them; secrets never reach the ledger", { timeout: 60_000 }, async () => {
  const repo = await fixture();
  await cli(repo, ["agent", "start", "--task", "observe only"]);
  const ran = await cli(repo, ["agent", "exec", "--", "vercel", "--prod", "--token", "supersecretvalue123"]);
  assert.equal(ran.code, 0, ran.stderr);
  assert.ok(existsSync(repo.ranMarker));
  const decision = (await events(repo, "POLICY_DECISION"))[0];
  assert.equal(decision.payload.verdict, "WARN");
  assert.equal(decision.payload.enforced, false);
  const ledger = await readFile(join(repo.root, devguardPaths.projectEvents), "utf8");
  assert.equal(ledger.includes("supersecretvalue123"), false);
  assert.match(decision.payload.command, /--token \*\*\*/);
});

test("strict mode: not-allowlisted and unverifiable commands need approval; policy.block refuses outright; outside writes are held", { timeout: 60_000 }, async () => {
  const repo = await fixture({ policy: { mode: "strict", block: ["GIT_FORCE_PUSH"] } });
  await cli(repo, ["agent", "start", "--task", "strict work"]);
  const curl = await cli(repo, ["agent", "exec", "--", "curl", "-sS", "https://example.invalid"]);
  assert.equal(curl.code, 3);
  assert.deepEqual(lastJson(curl.stdout).actions, ["NOT_ALLOWLISTED"]);
  const inline = await cli(repo, ["agent", "exec", "--", "node", "-e", "1"]);
  assert.equal(lastJson(inline.stdout).refused, "approval_required");
  assert.ok(lastJson(inline.stdout).actions.includes("UNVERIFIABLE"));
  const blocked = await cli(repo, ["agent", "exec", "--", "git", "push", "--force"]);
  assert.equal(blocked.code, 3);
  assert.equal(lastJson(blocked.stdout).refused, "policy_block");
  const outside = await cli(repo, ["agent", "exec", "--", "touch", "../outside.txt"]);
  assert.equal(outside.code, 3);
  assert.equal(existsSync(join(repo.parent, "outside.txt")), false);
  // A plain check still runs.
  const check = await cli(repo, ["agent", "run", "--kind", "TEST", "--", "node", "--version"]);
  assert.equal(check.code, 0, check.stderr);
  // The agent cannot relax the policy it runs under.
  const relax = await cli(repo, ["config", "set", "policy.mode", "observe"], { env: { CODEX_THREAD_ID: "019a0000-0000-0000-0000-000000000001" } });
  assert.notEqual(relax.code, 0);
  assert.match(relax.stderr, /policy settings are changed only by a person/);
});

test("strict mode: a shell -c wrapper (how the Desktop Commander guard sees every command) is judged by the programs inside it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "devguard-strict-shell-")));
  try {
    const policy = resolvePolicy({ mode: "strict" });
    const evaluate = (argv) => evaluateCommand({ argv, treeRoot: root, cwd: root, projectRoot: root, policy });
    await writeFile(join(root, "package.json"), `${JSON.stringify({ scripts: { test: "node --test" } })}\n`);
    // Allowlisted programs behind `zsh -l -c` and a leading cd: no approval.
    const read = await evaluate(["zsh", "-l", "-c", `cd ${root} && git status --short && npm test`]);
    assert.equal(read.verdict, "ALLOW", read.reasons.join("; "));
    // A program not on policy.allow inside the wrapper is still held, by its own name.
    const curl = await evaluate(["zsh", "-l", "-c", `cd ${root}\ncurl -sS https://example.invalid`]);
    assert.equal(curl.verdict, "REQUIRE_APPROVAL");
    assert.deepEqual(curl.actions.filter((entry) => entry.action === "NOT_ALLOWLISTED").map((entry) => entry.target), ["curl"]);
    // Nested wrappers are followed; run-time constructs stay UNVERIFIABLE (held in strict).
    const nested = await evaluate(["bash", "-c", "sh -c 'git log -1'"]);
    assert.equal(nested.verdict, "ALLOW", nested.reasons.join("; "));
    const dynamic = await evaluate(["zsh", "-c", "V=./x; $V --prod"]);
    assert.equal(dynamic.verdict, "REQUIRE_APPROVAL");
    // A shell running a script file is still the shell's own entry.
    const file = await evaluate(["zsh", "deploy.sh"]);
    assert.ok(file.actions.some((entry) => entry.action === "NOT_ALLOWLISTED" && entry.target === "zsh"));
    // A package script defined (or rewritten) earlier in the same line, or missing, is not assumed safe.
    const defined = await evaluate(["zsh", "-c", "npm pkg set scripts.ship='vercel --prod' && npm run ship"]);
    assert.equal(defined.verdict, "REQUIRE_APPROVAL");
    assert.ok(defined.reasons.some((reason) => /"ship" is not in package.json/.test(reason)), defined.reasons.join("; "));
    const rewritten = await evaluate(["zsh", "-c", "npm pkg set scripts.test='vercel --prod' && npm test"]);
    assert.ok(rewritten.reasons.some((reason) => /package scripts are changed earlier/.test(reason)), rewritten.reasons.join("; "));
    const plain = await evaluate(["zsh", "-c", "npm test"]);
    assert.equal(plain.verdict, "ALLOW", plain.reasons.join("; "));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- attribution and sessions ----------------------------------------------------------------

test("attribution: observed markers, self-reports and unknown callers stay apart", () => {
  assert.deepEqual(shellAttribution({}), { provider: "unknown", providerSource: "UNKNOWN", transport: "cli", transportSource: "OBSERVED" });
  const dc = shellAttribution({ DC_REMOTE_DEVICE: "true" }, { provider: "OpenAI", client: "chatgpt-mobile" });
  assert.equal(dc.transport, "cli-desktop-commander-remote");
  assert.equal(dc.provider, "openai");
  assert.equal(dc.providerSource, "AGENT_REPORTED");
  const codex = shellAttribution({ CODEX_THREAD_ID: "t" }, { provider: "anthropic" });
  assert.equal(codex.provider, "codex", "an observed marker wins over a self-report");
  assert.equal(codex.providerSource, "OBSERVED");
  assert.equal(shellAttribution({ CLAUDECODE: "1" }).provider, "claude");
  const remote = mcpAttribution({ transport: "mcp-http", clientInfo: { name: "openai-mcp" }, credential: "phone" });
  assert.equal(remote.provider, "openai");
  assert.equal(remote.providerSource, "AGENT_REPORTED", "clientInfo is what the client says it is");
  assert.equal(remote.credential, "phone");
  // Generic self-identification: any client names itself without a core change, as a report only.
  const generic = shellAttribution({ DEV_GUARD_AGENT_PROVIDER: "Gemini", DEV_GUARD_AGENT_CLIENT: "gemini-cli" });
  assert.equal(generic.provider, "gemini");
  assert.equal(generic.providerSource, "AGENT_REPORTED");
  assert.equal(generic.client, "gemini-cli");
  assert.equal(shellAttribution({ CODEX_THREAD_ID: "t", DEV_GUARD_AGENT_PROVIDER: "gemini" }).provider, "codex", "an env self-report never beats an observed marker");
  assert.equal(shellAttribution({ DEV_GUARD_AGENT_PROVIDER: "gemini" }, { provider: "cursor" }).provider, "cursor", "an explicit flag wins over the env report");
  const genericMcp = mcpAttribution({ transport: "mcp-stdio", clientInfo: { name: "some-new-agent" }, reported: { provider: "acme" } });
  assert.equal(genericMcp.provider, "acme");
  assert.equal(genericMcp.providerSource, "AGENT_REPORTED");
  assert.equal(genericMcp.client, "some-new-agent");
});

test("client support: every client has every capability with evidence; VERIFIED needs a real client or dogfood; the docs table is the generated one", async () => {
  const ids = new Set();
  for (const row of CLIENT_SUPPORT) {
    assert.ok(!ids.has(row.id), `duplicate id ${row.id}`);
    ids.add(row.id);
    assert.ok(row.setup.length && row.adapters.length, `${row.id} says how it connects`);
    for (const cap of SUPPORT_CAPABILITIES) {
      const cell = row.capabilities[cap];
      assert.ok(cell, `${row.id} ${cap}`);
      if (cell.status === "VERIFIED") assert.ok(["REAL_CLIENT", "DOGFOOD"].includes(cell.evidence), `${row.id} ${cap}: an SDK, docs or scripted run is not VERIFIED`);
      if (cell.status !== "VERIFIED" && cell.status !== "UNAVAILABLE") assert.ok(cell.note || cell.evidence !== "NONE", `${row.id} ${cap} says why it is not verified`);
    }
  }
  for (const id of ["codex-cli", "codex-desktop", "codex-ide", "chatgpt-desktop-commander", "chatgpt-connector", "claude-code", "claude-desktop", "claude-connector", "generic-mcp", "cli-agent", "watch-only"]) assert.ok(ids.has(id), `missing ${id}`);
  // Never claimed: risky-action blocking where DevGuard has no execution path.
  for (const id of ["chatgpt-connector", "claude-connector", "claude-desktop", "generic-mcp", "watch-only"]) assert.equal(CLIENT_SUPPORT.find((row) => row.id === id).capabilities.RISKY_ACTION_BLOCK.status, "UNAVAILABLE");
  const doc = await readFile(fileURLToPath(new URL("../../../docs/universal-agents.md", import.meta.url)), "utf8");
  const block = doc.split("<!-- client-support-matrix:start -->\n")[1]?.split("\n<!-- client-support-matrix:end -->")[0];
  assert.equal(block, supportMatrixMarkdown(), "docs/universal-agents.md matrix is stale: regenerate it from supportMatrixMarkdown()");
  // Connected only from local evidence.
  const none = { watchRunning: false, claudeMcp: false, codexMcp: false, claudePolicyHook: false, codexPolicyHook: false, dcShellGuard: false, remoteServer: false };
  for (const row of CLIENT_SUPPORT) assert.equal(configuredHere(row, none).configured, false, `${row.id} must not look connected with nothing set up`);
  const all = { watchRunning: true, claudeMcp: true, codexMcp: true, claudePolicyHook: true, codexPolicyHook: true, dcShellGuard: true, remoteServer: true };
  assert.equal(configuredHere(CLIENT_SUPPORT.find((row) => row.id === "chatgpt-connector"), all).configured, false, "a tunnel cannot be seen from here");
  assert.equal(configuredHere(CLIENT_SUPPORT.find((row) => row.id === "claude-code"), all).configured, true);
});

test("agent support CLI: matrix and local state, read-only; a new MCP client names itself through the server entry's env", { timeout: 60_000 }, async () => {
  const repo = await fixture();
  const before = await events(repo);
  const json = await cli(repo, ["agent", "support", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.local.watchRunning, false);
  assert.equal(parsed.clients.length, CLIENT_SUPPORT.length);
  assert.ok(parsed.clients.every((row) => row.here.configured === false), "nothing is set up in a bare fixture");
  const text = await cli(repo, ["agent", "support"]);
  assert.match(text.stdout, /\| Codex CLI \|/);
  assert.match(text.stdout, /not configured — dev-guard watch is not running/);
  assert.equal((await cli(repo, ["agent", "support", "--markdown"])).stdout.trim(), supportMatrixMarkdown().trim());
  assert.equal((await cli(repo, ["agent", "support", "--bogus"])).code, 2);
  assert.equal((await events(repo)).length, before.length, "agent support writes nothing");

  // `mcp --project`: a client that starts the server from its own directory
  // (Claude Desktop has no cwd setting) names the project.
  assert.equal((await cli(repo, ["mcp", "--bogus"])).code, 2, "unknown mcp option refused");
  const missing = await cli(repo, ["mcp", "--project", join(repo.home, "no-such-dir")]);
  assert.equal(missing.code, 2, missing.stderr);
  assert.match(missing.stderr, /is not a directory/);
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp", "--project", repo.root], cwd: repo.home, env: fixtureEnv({ ...CLEAN, HOME: repo.home, DEV_GUARD_AGENT_PROVIDER: "acme-ai", DEV_GUARD_AGENT_CLIENT: "acme-desktop" }), stderr: "pipe" });
  const client = new Client({ name: "acme-mcp-host", version: "1.0.0" });
  await client.connect(transport);
  try {
    await client.callTool({ name: "prepare_task_context", arguments: { task: "rename the value export" } });
  } finally {
    await client.close();
  }
  const started = (await events(repo, "TASK_STARTED")).at(-1);
  assert.equal(started.payload.agent.provider, "acme-ai");
  assert.equal(started.payload.agent.providerSource, "AGENT_REPORTED");
  assert.equal(started.payload.agent.client, "acme-mcp-host", "the MCP clientInfo name stays the client");
  assert.equal(started.payload.agent.transport, "mcp-stdio");
});

test("sessions: GPT (Desktop Commander) → Claude Code → GPT hand off one project state; status is derived, not stored", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  // 1. ChatGPT through Desktop Commander: shell adapter, self-reported provider.
  const gpt = lastJson((await cli(repo, ["agent", "start", "--task", "add value export", "--agent-provider", "openai", "--client", "chatgpt-mobile"], { env: { DC_REMOTE_DEVICE: "true" } })).stdout);
  await writeFile(join(repo.root, "src", "app.ts"), "export const value = 2;\n");
  const check = await cli(repo, ["agent", "run", "--task-id", gpt.adapter.taskId, "--kind", "TEST", "--name", "unit", "--", "node", "--version"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(check.code, 0, check.stderr);
  const finished = lastJson((await cli(repo, ["agent", "finish", "--task-id", gpt.adapter.taskId, "--status", "PASS", "--reason", "value exported"], { env: { DC_REMOTE_DEVICE: "true" } })).stdout);
  assert.equal(finished.finished, true);

  // 2. Claude Code over local MCP: observes the earlier work.
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo.root, env: fixtureEnv({ ...CLEAN, HOME: repo.home, CLAUDE_CODE_SESSION_ID: "claude-thread-1" }), stderr: "pipe" });
  const client = new Client({ name: "claude-code", version: "2.0.0" });
  await client.connect(transport);
  let claudePayload;
  try {
    claudePayload = JSON.parse((await client.callTool({ name: "prepare_task_context", arguments: { task: "document the value export" } })).content[0].text);
  } finally {
    await client.close();
  }
  assert.match(JSON.stringify(claudePayload.state), /PASS/, "the previous outcome reaches the next agent");

  const folded = await readFolded(repo.root);
  const [first, second] = folded.tasks.slice(-2);
  assert.equal(first.agent.transport, "cli-desktop-commander-remote");
  assert.equal(first.agent.provider, "openai");
  assert.equal(first.agent.providerSource, "AGENT_REPORTED");
  assert.equal(first.finishBy, "agent");
  assert.equal(second.agent.transport, "mcp-stdio");
  assert.equal(second.agent.provider, "claude");
  assert.equal(second.agent.providerSource, "OBSERVED");
  assert.equal(second.agent.client, "claude-code");
  assert.equal(second.agent.clientSource, "AGENT_REPORTED");

  const capability = { watchRunning: true, policyMode: "observe", claudePolicyHook: false, externalAdapters: 0 };
  const runtime = await readRuntimeState(repo.root);
  const now = Date.now();
  const view = deriveSessions({ folded, currentTaskId: runtime.sessionId, openTaskId: runtime.sessionId, capability, now });
  const [claudeSession, gptSession] = view.sessions;
  assert.equal(claudeSession.status, "RUNNING");
  assert.equal(gptSession.status, "COMPLETED");
  assert.equal(gptSession.validations.observed, 1, "agent run = OBSERVED");
  assert.equal(gptSession.location, "remote");
  assert.equal(gptSession.capability.EXECUTION_CONTROL, "UNAVAILABLE", "observe mode controls nothing");
  assert.equal(claudeSession.capability.SESSION_TRACKING, "PARTIAL", "no verified Stop hook in the fixture");

  // 3. GPT again, while Claude's task is still active: a plain start is refused
  //    (it would leave Claude's task unfinished and take over "current"); nothing is recorded.
  const startsBefore = (await events(repo, "TASK_STARTED")).length;
  const refused = await cli(repo, ["agent", "start", "--task", "polish docs", "--agent-provider", "openai"], { env: { DC_REMOTE_DEVICE: "true" } });
  assert.equal(refused.code, 2);
  const refusal = lastJson(refused.stdout);
  assert.equal(refusal.refused, "active_session_conflict");
  assert.equal(refusal.activeTask.taskId, second.taskId);
  assert.equal((await events(repo, "TASK_STARTED")).length, startsBefore, "a refused start records nothing");
  //    With --takeover (the user's call) it starts, and says what it left behind.
  const gpt2 = lastJson((await cli(repo, ["agent", "start", "--task", "polish docs", "--agent-provider", "openai", "--takeover"], { env: { DC_REMOTE_DEVICE: "true" } })).stdout);
  assert.match(JSON.stringify(gpt2.lifecycle ?? {}), /replaced-open/);
  assert.equal(gpt2.takeover.previousTask.taskId, second.taskId);
  await appendProjectEvents(repo.root, [{ type: "AGENT_ACTIVITY", taskId: second.taskId, provenance: "AGENT_REPORTED", payload: { kind: "heartbeat" } }]);
  const concurrent = deriveSessions({ folded: await readFolded(repo.root), currentTaskId: gpt2.adapter.taskId, openTaskId: gpt2.adapter.taskId, capability });
  assert.ok(concurrent.concurrent, "two sessions active at once");
  assert.deepEqual(new Set(concurrent.concurrent.taskIds), new Set([gpt2.adapter.taskId, second.taskId]));

  // Later: no activity for longer than the window — an agent-finished task is INTERRUPTED, never COMPLETED.
  const later = deriveSessions({ folded: await readFolded(repo.root), currentTaskId: gpt2.adapter.taskId, openTaskId: gpt2.adapter.taskId, capability, now: Date.now() + SESSION_ACTIVE_WINDOW_MS + 60_000 });
  const gpt2Later = later.sessions.find((session) => session.taskId === gpt2.adapter.taskId);
  assert.equal(gpt2Later.status, "INTERRUPTED");
  assert.match(gpt2Later.statusNote, /not completed/);

  // Heartbeats are rate-limited.
  const beat1 = lastJson((await cli(repo, ["agent", "heartbeat", "--task-id", gpt2.adapter.taskId])).stdout);
  const beat2 = lastJson((await cli(repo, ["agent", "heartbeat", "--task-id", gpt2.adapter.taskId])).stdout);
  assert.equal(beat1.recorded, true);
  assert.equal(beat2.recorded, false);

  // Status is read-only and machine-readable for agents.
  const status = lastJson((await cli(repo, ["agent", "status", "--json", "--no-desktop-commander"])).stdout);
  assert.equal(status.sessions[0].taskId, gpt2.adapter.taskId);
  assert.ok(status.policy.uncontrolled.length >= 3);
});

test("sessions: a session waiting for approval says so; watch restart loses nothing (the ledger is the record)", { timeout: 60_000 }, async () => {
  const repo = await fixture({ policy: { mode: "guard" } });
  const started = lastJson((await cli(repo, ["agent", "start", "--task", "deploy"])).stdout);
  await cli(repo, ["agent", "exec", "--", "vercel", "--prod"]);
  const status = lastJson((await cli(repo, ["agent", "status", "--json", "--no-desktop-commander"])).stdout);
  assert.equal(status.sessions[0].taskId, started.adapter.taskId);
  assert.equal(status.sessions[0].status, "WAITING_APPROVAL");
  assert.equal(status.approvals[0].state, "PENDING");
  // Dashboard reads the same derived view.
  const agents = await dashboardAgents(repo.root);
  assert.equal(agents.sessions[0].status, "WAITING_APPROVAL");
  assert.equal(agents.policyMode, "guard");
});

// --- ledger compatibility ---------------------------------------------------------------------

test("ledger: governance facts survive a checkpoint; pre-0.14 ledgers fold unchanged", async () => {
  const repo = await fixture();
  const fixtureState = JSON.parse(await readFile(new URL("./fixtures-replay-state.json", import.meta.url), "utf8").catch(() => "null"));
  const now = Date.now();
  await appendProjectEvents(repo.root, [
    { type: "TASK_STARTED", taskId: "t1", lineageId: "t1", provenance: "OBSERVED", payload: { task: "x", agent: { provider: "unknown", providerSource: "UNKNOWN", transport: "cli", transportSource: "OBSERVED" } } },
    { type: "APPROVAL_REQUESTED", taskId: "t1", provenance: "OBSERVED", payload: { approvalId: "apr_1", actions: ["PRODUCTION_DEPLOY"], command: "vercel --prod", candidateHash: "h1", cwd: ".", requestExpiresAt: new Date(now + 3_600_000).toISOString() } },
    { type: "AGENT_ACTIVITY", taskId: "t1", provenance: "OBSERVED", payload: { kind: "run-start", runId: "run_1", runKind: "check" } }
  ]);
  const folded = foldEvents(await readProjectEvents(repo.root));
  const checkpoint = compactForCheckpoint(folded);
  const restored = foldEvents([{ schemaVersion: 1, eventId: "ev_cp", timestamp: new Date().toISOString(), type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: checkpoint } }]);
  assert.equal(restored.agents.approvals[0].approvalId, "apr_1");
  assert.equal(restored.agents.activity[0].openRun.runId, "run_1");
  assert.equal(restored.tasks.find((task) => task.taskId === "t1").agent.transport, "cli");
  // A ledger with no governance events has no agents state at all (nothing invented).
  const plain = foldEvents([{ schemaVersion: 1, eventId: "ev_a", timestamp: new Date().toISOString(), type: "TASK_STARTED", taskId: "t9", provenance: "OBSERVED", payload: { task: "old" } }]);
  assert.equal(plain.agents, undefined);
  assert.equal(plain.tasks[0].agent, undefined);
  if (fixtureState) assert.ok(fixtureState, "existing replay fixture still parses");
});

// --- remote MCP (Streamable HTTP) ----------------------------------------------------------------

async function remoteClient(url, token, name = "test-mcp-client") {
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

test("remote MCP: bearer auth, project isolation, Host/Origin checks, least-privilege tools, finish and disconnect", { timeout: 120_000 }, async () => {
  const repo = await fixture();
  const otherRepo = await fixture();
  const agent = await createToken(repo.root, { label: "phone", scope: "agent" });
  const reader = await createToken(repo.root, { label: "viewer", scope: "read" });
  const foreign = await createToken(otherRepo.root, { label: "phone", scope: "agent" });
  const store = await readFile(join(repo.root, devguardPaths.remoteTokens), "utf8");
  assert.equal(store.includes(agent.token), false, "only the hash is stored");
  await assert.rejects(startRemoteServer(repo.root, { host: "0.0.0.0", port: 0 }), /loopback only/);

  const handle = await startRemoteServer(repo.root, { port: 0, allowedOrigins: [] });
  try {
    const raw = (headers, body = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } }) =>
      fetch(handle.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
    assert.equal((await raw({})).status, 401, "no credential");
    assert.equal((await raw({ authorization: `Bearer ${foreign.token}` })).status, 401, "another project's credential");
    assert.equal((await raw({ authorization: `Bearer ${agent.token}`, origin: "https://evil.example" })).status, 403, "foreign Origin");
    const badHost = await new Promise((resolveRequest) => {
      import("node:http").then(({ request }) => {
        const req = request({ host: "127.0.0.1", port: handle.port, path: "/mcp", method: "POST", headers: { host: "attacker.example", authorization: `Bearer ${agent.token}`, "content-type": "application/json" } }, (res) => resolveRequest(res.statusCode));
        req.end("{}");
      });
    });
    assert.equal(badHost, 421, "DNS-rebinding Host");

    // Read-only credential: session_status only.
    const viewer = await remoteClient(handle.url, reader.token);
    assert.deepEqual((await viewer.client.listTools()).tools.map((tool) => tool.name), ["session_status"]);
    await viewer.client.close();

    // Agent credential: the four tools plus session_status/finish_task; never a shell.
    const { client, transport } = await remoteClient(handle.url, agent.token, "openai-mcp");
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["finish_task", "prepare_task_context", "record_task_outcome", "record_user_decision", "record_validation_result", "session_status"]);
    const prepared = JSON.parse((await client.callTool({ name: "prepare_task_context", arguments: { task: "remote edit of app" } })).content[0].text);
    assert.ok(prepared.remote.taskId);
    const outside = await client.callTool({ name: "prepare_task_context", arguments: { task: "escape", projectRoot: otherRepo.root } });
    assert.equal(outside.isError, true, "a project outside the served root is refused");
    const started = (await readFolded(repo.root)).tasks.find((task) => task.taskId === prepared.remote.taskId);
    assert.equal(started.agent.transport, "mcp-http");
    assert.equal(started.agent.credential, "phone");
    assert.equal(started.agent.provider, "openai");
    assert.equal(started.agent.providerSource, "AGENT_REPORTED");
    assert.equal(started.finishBy, "agent");

    // A second credential cannot ride this session.
    const hijack = await fetch(handle.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${(await createToken(repo.root, { label: "other" })).token}`, "mcp-session-id": transport.sessionId }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) });
    assert.equal(hijack.status, 403);

    // Disconnect with the task open: DISCONNECTED, not completed.
    await transport.terminateSession();
    await client.close();
    const afterDrop = deriveSessions({ folded: await readFolded(repo.root), currentTaskId: prepared.remote.taskId, openTaskId: prepared.remote.taskId, capability: { watchRunning: false, policyMode: "observe", claudePolicyHook: false, externalAdapters: 0 } });
    assert.equal(afterDrop.sessions[0].status, "DISCONNECTED");

    // Reconnect and finish over the same credential.
    const again = await remoteClient(handle.url, agent.token, "openai-mcp");
    const foreignFinish = await (await remoteClient(handle.url, reader.token)).client.listTools();
    assert.equal(foreignFinish.tools.some((tool) => tool.name === "finish_task"), false);
    const finish = JSON.parse((await again.client.callTool({ name: "finish_task", arguments: { taskId: prepared.remote.taskId, status: "PASS", reason: "done remotely" } })).content[0].text);
    assert.equal(finish.finished, true);
    assert.equal(finish.outcome.provenance, "AGENT_REPORTED");
    const closed = (await readFolded(repo.root)).tasks.find((task) => task.taskId === prepared.remote.taskId);
    assert.ok(closed.closedAt);
    await again.client.close();

    // Revocation takes effect at the next request.
    await revokeToken(repo.root, "phone");
    assert.equal((await authenticate(repo.root, `Bearer ${agent.token}`)).ok, false);
    assert.equal((await raw({ authorization: `Bearer ${agent.token}` })).status, 401);
  } finally {
    await handle.close();
  }
});

// --- Claude Code PreToolUse policy hook -----------------------------------------------------------

test("Claude PreToolUse hook: observe says nothing, guard asks, strict denies until approved, then allows exactly that command", { timeout: 60_000 }, async () => {
  const repo = await fixture({ policy: { mode: "observe" } });
  const input = { tool_name: "Bash", cwd: repo.root, tool_input: { command: "git push --force origin feature" } };
  assert.deepEqual(await evaluateClaudePreTool(input), {});
  assert.deepEqual(await evaluateClaudePreTool({ ...input, tool_name: "Edit" }), {});
  await writeFile(join(repo.root, devguardPaths.config), `${JSON.stringify({ policy: { mode: "guard" } })}\n`);
  const guard = await evaluateClaudePreTool(input);
  assert.equal(guard.decision, "ask");
  assert.match(guard.reason, /GIT_FORCE_PUSH/);
  assert.deepEqual(await evaluateClaudePreTool({ ...input, tool_input: { command: "pnpm test" } }), {});
  await writeFile(join(repo.root, devguardPaths.config), `${JSON.stringify({ policy: { mode: "strict" } })}\n`);
  const strict = await evaluateClaudePreTool(input);
  assert.equal(strict.decision, "deny");
  const approvalId = /dev-guard approval grant (apr_[0-9a-f]+)/.exec(strict.reason)[1];
  await grant(repo, approvalId);
  const allowed = await evaluateClaudePreTool(input);
  assert.equal(allowed.decision, "allow");
  assert.equal((await evaluateClaudePreTool(input)).decision, "deny", "single use");
  // Installing the hook is opt-in and refused from an agent shell.
  const refused = await cli(repo, ["install-hooks", "--agent", "claude-policy"], { env: { CLAUDECODE: "1" } });
  assert.notEqual(refused.code, 0);
  const installed = await cli(repo, ["install-hooks", "--agent", "claude-policy"]);
  assert.equal(installed.code, 0, installed.stderr);
  const settings = JSON.parse(await readFile(join(repo.root, ".claude", "settings.json"), "utf8"));
  assert.equal(settings.hooks.PreToolUse[0].matcher, "Bash");
  // The installed script answers the Claude Code contract end to end.
  // A `dev-guard` on PATH that is this build.
  await writeFile(join(repo.bin, "dev-guard"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  await chmod(join(repo.bin, "dev-guard"), 0o755);
  const hookOut = await new Promise((resolveHook) => {
    const child = execFile(join(repo.root, ".devguard", "hooks", "claude-pretool.sh"), [], { cwd: repo.root, env: fixtureEnv({ ...CLEAN, HOME: repo.home, PATH: `${repo.bin}:${process.env.PATH}` }) }, (error, stdout) => resolveHook(stdout));
    child.stdin.end(JSON.stringify({ ...input, hook_event_name: "PreToolUse" }));
  });
  const answer = JSON.parse(hookOut).hookSpecificOutput;
  assert.equal(answer.hookEventName, "PreToolUse");
  assert.equal(answer.permissionDecision, "deny");
});

test("Codex PreToolUse hook: guard and strict both hold for a DevGuard approval (Codex has no ask); argv commands; install merges with the Stop hook, uninstall removes only it", { timeout: 60_000 }, async () => {
  const repo = await fixture({ policy: { mode: "observe" } });
  const input = { tool_name: "Bash", cwd: repo.root, tool_input: { command: "git push --force origin feature" } };
  const codex = (value) => evaluatePreToolPolicy(value, { client: "codex" });
  assert.deepEqual(await codex(input), {});
  await writeFile(join(repo.root, devguardPaths.config), `${JSON.stringify({ policy: { mode: "guard" } })}\n`);
  const guard = await codex(input);
  assert.equal(guard.decision, "deny", "no ask in Codex: guard holds for an approval");
  const approvalId = /dev-guard approval grant (apr_[0-9a-f]+)/.exec(guard.reason)[1];
  assert.match(guard.reason, /policy \(guard\)/);
  // An argv-shaped command is judged the same way.
  assert.equal((await codex({ ...input, tool_input: { command: ["git", "push", "--force", "origin", "feature"] } })).decision, "deny");
  assert.deepEqual(await codex({ ...input, tool_input: { command: ["npm", "test"] } }), {});
  await grant(repo, approvalId);
  assert.equal((await codex(input)).decision, "allow");
  const folded = await readFolded(repo.root);
  assert.ok(folded.agents.policy.some((entry) => entry.path === "codex-pretool" && entry.enforced));
  // Install: refused from an agent shell; merged next to an existing Stop hook; uninstall removes only the policy handler.
  await mkdir(join(repo.root, ".codex"), { recursive: true });
  await writeFile(join(repo.root, ".codex", "hooks.json"), `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "keep-me" }] }] } })}\n`);
  assert.notEqual((await cli(repo, ["install-hooks", "--agent", "codex-policy"], { env: { CODEX_THREAD_ID: "019a0000-0000-0000-0000-000000000002" } })).code, 0);
  const installed = await cli(repo, ["install-hooks", "--agent", "codex-policy"]);
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /trust it: review it with \/hooks/);
  const hooks = JSON.parse(await readFile(join(repo.root, ".codex", "hooks.json"), "utf8")).hooks;
  assert.equal(hooks.Stop[0].hooks[0].command, "keep-me");
  assert.equal(hooks.PreToolUse[0].matcher, "Bash");
  assert.match(hooks.PreToolUse[0].hooks[0].command, /codex-pretool\.sh/);
  assert.ok(existsSync(join(repo.root, ".devguard", "hooks", "codex-pretool.sh")));
  const removed = await cli(repo, ["install-hooks", "--agent", "codex-policy", "--uninstall"]);
  assert.equal(removed.code, 0, removed.stderr);
  const after = JSON.parse(await readFile(join(repo.root, ".codex", "hooks.json"), "utf8")).hooks;
  assert.equal(after.PreToolUse, undefined);
  assert.equal(after.Stop[0].hooks[0].command, "keep-me");
});

// --- external services and Desktop Commander ------------------------------------------------------

test("external: adapter observations are API_OBSERVED and recorded once; an agent's report stays AGENT_REPORTED", { timeout: 60_000 }, async () => {
  const repo = await fixture();
  await writeFile(join(repo.root, "deploys.json"), JSON.stringify([{ service: "vercel", action: "deploy", status: "SUCCEEDED", observedAt: "2026-12-01T00:00:00Z", ref: "dpl_1", detail: "token=abc123" }]));
  assert.deepEqual(await observeWith(repo.root, "fixture", { file: "deploys.json" }), { recorded: 1, skipped: 0 });
  assert.deepEqual(await observeWith(repo.root, "fixture", { file: "deploys.json" }), { recorded: 0, skipped: 1 });
  const reported = lastJson((await cli(repo, ["external", "record", "--service", "supabase", "--action", "migration", "--status", "SUCCEEDED"])).stdout);
  assert.equal(reported.evidence, "AGENT_REPORTED");
  const records = await events(repo, "EXTERNAL_ACTIVITY");
  assert.deepEqual(records.map((event) => [event.payload.evidence, event.provenance]), [["API_OBSERVED", "OBSERVED"], ["AGENT_REPORTED", "AGENT_REPORTED"]]);
  assert.equal(records[0].payload.detail.includes("abc123"), false);
  const catalog = lastJson((await cli(repo, ["external", "adapters"])).stdout);
  assert.ok(catalog.adapters.some((adapter) => adapter.id === "github" && adapter.status === "PLANNED"), "unbuilt adapters are named as planned, not available");
});

test("Desktop Commander history: counts calls that name the project and how many went through DevGuard — never the client", async () => {
  const repo = await fixture();
  const history = join(repo.parent, "tool-history.jsonl");
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  await writeFile(history, [
    { timestamp: at(30), toolName: "start_process", arguments: { command: `cd ${repo.root} && dev-guard agent start --task x` } },
    { timestamp: at(20), toolName: "start_process", arguments: { command: `cd ${repo.root} && git push` } },
    { timestamp: at(10), toolName: "write_file", arguments: { path: join(repo.root, "src", "app.ts"), content: "x" } },
    { timestamp: at(5), toolName: "start_process", arguments: { command: "ls /elsewhere" } },
    "torn line"
  ].map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n"));
  const activity = await readDesktopCommanderActivity([repo.root], { env: { DEV_GUARD_DC_HISTORY: history } });
  assert.equal(activity.available, true);
  assert.equal(activity.entries, 4);
  assert.equal(activity.projectCalls, 3);
  assert.equal(activity.viaDevGuard, 1);
  assert.equal(activity.writes, 1);
  assert.match(activity.note, /not which AI client/);
  assert.equal((await readDesktopCommanderActivity([repo.root], { env: { DEV_GUARD_DC_HISTORY: join(repo.parent, "missing.jsonl") } })).available, false);
});
