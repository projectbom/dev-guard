// 0.15 precision fixes (dogfood audit 2026-12-18): code index policy,
// record-time privacy masking, independent-clone identity, a verdict that
// agrees with this task's evidence and outcome, explicit task
// reconciliation, storage hygiene, MCP binding diagnosis and Knowledge
// freshness. Each test states the failure it guards against.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { CODE_INDEX_LIMITS, codeIndexTier, enforceCodeIndexPolicy, resolveCodeIndexMaxFiles } from "../dist/code-index-policy.js";
import { findSensitive, redactDeep, redactGeneratedDocument, redactSensitive } from "../dist/privacy.js";
import { discoverGit, normalizeRemoteUrl } from "../dist/git-observer.js";
import { appendProjectEvents, foldEvents, projectFoldedState, readProjectEvents } from "../dist/project-state.js";
import { RECONCILE_LABELS, reconcileQualityReport } from "../dist/quality-reconcile.js";
import { applyProjectReconciliation, planReconciliation } from "../dist/task-reconcile.js";
import { sweepStaleArtifacts } from "../dist/storage-hygiene.js";
import { diagnoseMcpBinding, parseCodexMcpServers } from "../dist/mcp-binding.js";
import { knowledgeFreshnessWarning } from "../dist/knowledge-freshness.js";
import { boundQaResults } from "../dist/runtime-state.js";
import { scanDevguardPrivacy } from "../dist/privacy-scan.js";

const execFileAsync = promisify(execFile);
const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1"
};
const git = async (cwd, ...args) => (await execFileAsync("git", args, { cwd, env: gitEnv })).stdout.trim();

async function repoWithCommit(dir, file = "a.txt", content = "a\n") {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  await writeFile(join(dir, file), content);
  await git(dir, "add", file);
  await git(dir, "commit", "-q", "-m", `add ${file}`);
}

// --- D2 code index policy -----------------------------------------------------------

test("code index: data JSON outside source directories is not admitted; config JSON and source are", () => {
  assert.equal(codeIndexTier("apps/web/src/page.tsx"), "SOURCE");
  assert.equal(codeIndexTier("package.json"), "SOURCE");
  assert.equal(codeIndexTier("apps/web/tsconfig.json"), "SOURCE");
  assert.equal(codeIndexTier("docs/guide.md"), "DOC");
  assert.equal(codeIndexTier("apps/web/src/locales/ko.json"), "DATA");
  assert.equal(codeIndexTier("infra/gcp/evidence/run-123/MANIFEST.json"), undefined, "evidence dumps never enter the index");
  assert.equal(codeIndexTier("docs/releases/2026-12/result.json"), undefined);
  assert.equal(codeIndexTier("assets/logo.png"), undefined);
});

test("code index: the budget evicts data, then docs, then the oldest — never a protected (just-touched) file", () => {
  const files = {};
  const at = (n) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
  for (let index = 0; index < 5; index += 1) files[`src/s${index}.ts`] = { updatedAt: at(index) };
  for (let index = 0; index < 3; index += 1) files[`docs/d${index}.md`] = { updatedAt: at(10 + index) };
  for (let index = 0; index < 3; index += 1) files[`src/fixtures/f${index}.json`] = { updatedAt: at(20 + index) };
  files["infra/evidence/x.json"] = { updatedAt: at(30) };
  const result = enforceCodeIndexPolicy(files, 6, new Set(["src/fixtures/f2.json"]), (path) => path.startsWith("docs/d0"));
  const kept = Object.keys(result.files);
  assert.equal(result.droppedUnadmitted, 2, "the unadmitted JSON and the watch.exclude'd doc are dropped");
  assert.ok(kept.includes("src/fixtures/f2.json"), "a just-touched file is protected");
  assert.equal(kept.length, 6);
  assert.deepEqual(kept.filter((file) => file.endsWith(".ts")).length, 5, "source outranks docs and data");
  assert.equal(result.changed, true);
  const again = enforceCodeIndexPolicy(result.files, 6);
  assert.equal(again.changed, false, "idempotent: a compliant index is not rewritten");
});

test("code index: codeIndex.maxFiles is clamped; absent or invalid means the default", () => {
  assert.equal(resolveCodeIndexMaxFiles(undefined), CODE_INDEX_LIMITS.defaultMaxFiles);
  assert.equal(resolveCodeIndexMaxFiles({ codeIndex: { maxFiles: "lots" } }), CODE_INDEX_LIMITS.defaultMaxFiles);
  assert.equal(resolveCodeIndexMaxFiles({ codeIndex: { maxFiles: 5 } }), CODE_INDEX_LIMITS.minMaxFiles);
  assert.equal(resolveCodeIndexMaxFiles({ codeIndex: { maxFiles: 10 ** 9 } }), CODE_INDEX_LIMITS.maxMaxFiles);
  assert.equal(resolveCodeIndexMaxFiles({ codeIndex: { maxFiles: 3000 } }), 3000);
});

// --- D7 privacy -------------------------------------------------------------------

const SAMPLE_JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"].join(".");
const FAKE_KEY = `sk-${"A1b2C3d4".repeat(4)}`;

test("privacy: credentials and personal emails are masked; hashes, refs, machine identities and prose are not", () => {
  const masked = redactSensitive(
    [
      `Authorization: Bearer ${"abc123XYZ".repeat(3)}`,
      `token=${SAMPLE_JWT}`,
      `OPENAI_API_KEY=${FAKE_KEY}`,
      "postgres://admin:hunter2secret@db.internal:5432/app",
      "contact jane.doe@gmail.com about it",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----"
    ].join("\n")
  );
  for (const secret of ["abc123XYZabc", SAMPLE_JWT, FAKE_KEY, "hunter2secret", "jane.doe@gmail.com", "MIIEvQIBADANBg"]) {
    assert.ok(!masked.includes(secret), `masked: ${secret.slice(0, 6)}…`);
  }
  assert.match(masked, /\[redacted:email\]/);
  assert.match(masked, /postgres:\/\/admin:\[redacted:password\]@db\.internal/);

  const kept = [
    "fingerprint=0123456789abcdef0123456789abcdef",
    "token: $GITHUB_TOKEN",
    "apiKey = process.env.OPENAI_API_KEY",
    "token=req.headers.authorization.split(",
    "password: <your-password>",
    "deployer@example-pilot.iam.gserviceaccount.com",
    "12345+someone@users.noreply.github.com",
    "git@github.com:org/repo.git",
    "Bearer authentication-required",
    "\\ntoken=abcdefgh.ijk.lmn",
    `"auth-token.ts":"0123456789abcdef"`,
    "createdTokenScope: 'Readonly'",
    "credentialGate = FEATURE_CREDENTIAL_GATE_V2"
  ];
  for (const text of kept) assert.equal(redactSensitive(text), text, `not masked: ${text}`);
});

test("privacy: masking is idempotent, keeps JSON valid, and UUIDs are opt-in", () => {
  const once = redactSensitive(`a@b.co token=${FAKE_KEY}`);
  assert.equal(redactSensitive(once), once);
  const value = { task: "email ops@acme.io the key", nested: [{ note: `key ${FAKE_KEY}` }], n: 3 };
  const deep = redactDeep(value);
  assert.equal(deep.n, 3);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(deep)));
  assert.ok(!JSON.stringify(deep).includes("ops@acme.io"));
  const uuid = "3f2b8c1e-9d4a-4f6b-8e2c-1a2b3c4d5e6f";
  assert.equal(redactSensitive(uuid), uuid);
  assert.equal(redactSensitive(uuid, { maskUuids: true }), "[redacted:uuid]");
  const doc = redactGeneratedDocument(".devguard/reports/project-handoff.md", "owner: jane.doe@gmail.com");
  assert.ok(!doc.includes("jane.doe@gmail.com"));
  assert.equal(redactGeneratedDocument("src/user.ts", "jane.doe@gmail.com"), "jane.doe@gmail.com", "never source files");
  assert.deepEqual(findSensitive(`x@y.dev ${FAKE_KEY}`), { email: 1, "api-key": 1 });
});

test("privacy: the ledger masks new event payloads at append time; earlier records are kept as written", async () => {
  const root = await tempDir("devguard-privacy-");
  await mkdir(join(root, ".devguard", "events"), { recursive: true });
  const legacy = { schemaVersion: 1, eventId: "legacy", timestamp: "2026-12-01T00:00:00.000Z", taskId: "T0", lineageId: "T0", type: "TASK_STARTED", provenance: "OBSERVED", payload: { task: "mail old@corp.example" } };
  await writeFile(join(root, ".devguard", "events", "task-events.jsonl"), `${JSON.stringify(legacy)}\n`);
  await appendProjectEvents(root, [{ type: "TASK_STARTED", taskId: "T1", provenance: "OBSERVED", payload: { task: `deploy with ${FAKE_KEY} and tell new@corp.example` } }]);
  const raw = await readFile(join(root, ".devguard", "events", "task-events.jsonl"), "utf8");
  assert.ok(raw.includes("old@corp.example"), "append-only: an earlier record is never rewritten");
  assert.ok(!raw.includes(FAKE_KEY) && !raw.includes("new@corp.example"), "a new record is masked before it is written");
  const events = await readProjectEvents(root);
  assert.equal(events.length, 2);
  const scan = await scanDevguardPrivacy(root);
  assert.equal(scan.files.find((file) => file.path.endsWith("task-events.jsonl"))?.counts.email, 1, "privacy scan reports what earlier records still hold");
});

// --- D1 independent clones ------------------------------------------------------------

test("clones: remote URLs normalize across ssh/https/.git forms", () => {
  const forms = ["git@github.com:Org/Repo.git", "https://github.com/Org/Repo", "ssh://git@github.com/Org/Repo.git", "https://user:pw@github.com/Org/Repo.git/"];
  const normalized = new Set(forms.map((url) => normalizeRemoteUrl(url)));
  assert.equal(normalized.size, 1, [...normalized].join(" | "));
});

test("clones: same-origin and local clones are this project; a different origin or unrelated history is foreign", async () => {
  const parent = await tempDir("devguard-clones-");
  const root = join(parent, "project");
  await repoWithCommit(root);
  await git(root, "remote", "add", "origin", "https://github.com/acme/app.git");
  await writeFile(join(root, ".gitignore"), "clones/\n.devguard/\n");
  // 1. same origin URL in another form
  await git(parent, "clone", "-q", root, join(root, "clones", "same-origin"));
  await git(join(root, "clones", "same-origin"), "remote", "set-url", "origin", "git@github.com:acme/app.git");
  // 2. a clone of a clone (local-path origin chain)
  await git(parent, "clone", "-q", join(root, "clones", "same-origin"), join(root, "clones", "chained"));
  // 3. a different project with its own origin
  await repoWithCommit(join(root, "clones", "other"), "b.txt", "b\n");
  await git(join(root, "clones", "other"), "remote", "add", "origin", "https://github.com/acme/other.git");
  // 4. no origin, shared root commit
  await git(parent, "clone", "-q", root, join(root, "clones", "detached"));
  await git(join(root, "clones", "detached"), "remote", "remove", "origin");
  // 5. no origin, unrelated history
  await repoWithCommit(join(root, "clones", "scratch"), "c.txt", "c\n");

  const discovery = await discoverGit(root, { cloneDirs: ["clones/same-origin", "clones/chained", "clones/other", "clones/detached", "clones/scratch"] });
  const main = discovery.worktrees.find((worktree) => worktree.kind === "MAIN");
  const clones = Object.fromEntries(discovery.worktrees.filter((worktree) => worktree.kind === "CLONE").map((worktree) => [worktree.path, worktree]));
  assert.deepEqual(Object.keys(clones).sort(), ["clones/chained", "clones/detached", "clones/same-origin"]);
  for (const clone of Object.values(clones)) assert.equal(clone.lineage, main.repo, `${clone.path} shares the project's lineage`);
  const evidence = Object.fromEntries(discovery.repos.filter((repo) => repo.kind === "CLONE").map((repo) => [repo.root ?? repo.path ?? repo.repo, repo.evidence]));
  assert.ok(Object.values(evidence).includes("origin"));
  assert.ok(Object.values(evidence).includes("local-origin"));
  assert.ok(Object.values(evidence).includes("root-commit"));
  assert.deepEqual(discovery.foreign.map((entry) => entry.path).sort(), ["clones/other", "clones/scratch"], "another project's work is never recorded here");
});

// --- D3 verdict reconciliation -----------------------------------------------------

const baseReport = (extra = {}) => ({ verdict: "PASS", checklist: [], why: [], qaResults: {}, ...extra });
const qa = (sessionId, status, name = "unit", kind = "TEST") => ({ sessionId, kind, name, status, verification: "MATCHED", completedAt: "2026-12-18T10:00:00.000Z", command: "pnpm test" });

test("verdict: a BLOCKED outcome can no longer sit under a PASS summary", () => {
  const t = (n) => new Date(Date.UTC(2026, 11, 18, 0, n)).toISOString();
  const event = (type, taskId, timestamp, payload, extra = {}) => ({ schemaVersion: 1, eventId: `${type}-${timestamp}`, timestamp, taskId, lineageId: taskId, type, provenance: "OBSERVED", payload, ...extra });
  const view = projectFoldedState(
    foldEvents([event("TASK_STARTED", "A", t(1), { task: "ship onboarding" }), event("TASK_OUTCOME_RECORDED", "A", t(2), { status: "BLOCKED", blockedOn: "staging credentials" }, { provenance: "AGENT_REPORTED" })]),
    {}
  );
  const report = reconcileQualityReport(baseReport({ taskId: "A", codeChanged: false }), view);
  assert.equal(report.changeSetVerdict, "PASS", "the change-set heuristics are kept, labelled");
  assert.equal(report.verdict, "BLOCKED");
  assert.equal(report.checklist.find((item) => item.label === RECONCILE_LABELS.outcome)?.status, "BLOCKED");
  assert.match(report.why[0], /staging credentials/);
  assert.deepEqual(reconcileQualityReport(report, view), report, "idempotent");
});

test("verdict: an unrelated earlier task's stop is NEEDS_REVIEW for a new task (never PASS, not its failure); a continuation inherits BLOCKED", () => {
  const t = (n) => new Date(Date.UTC(2026, 11, 18, 0, n)).toISOString();
  const event = (type, taskId, timestamp, payload, extra = {}) => ({ schemaVersion: 1, eventId: `${type}-${timestamp}`, timestamp, taskId, lineageId: taskId, type, provenance: "OBSERVED", payload, ...extra });
  const stopped = [event("TASK_STARTED", "A", t(1), { task: "gated rollout" }), event("TASK_OUTCOME_RECORDED", "A", t(2), { status: "STOPPED", blockedOn: "QA 403" }, { provenance: "AGENT_REPORTED" }), event("TASK_CLOSED", "A", t(3), { taskOwnedChanges: [], taskOwnedCount: 0, carriedDirtyCount: 0 })];
  const unrelated = projectFoldedState(foldEvents([...stopped, event("TASK_STARTED", "B", t(4), { task: "docs typo" })]), {});
  const report = reconcileQualityReport(baseReport({ taskId: "B", codeChanged: false }), unrelated);
  assert.equal(report.verdict, "NEEDS_REVIEW");
  assert.match(report.checklist.find((item) => item.label === RECONCILE_LABELS.outcome).detail, /earlier task A outcome STOPPED .*not resolved by this task/);
  const continuing = projectFoldedState(foldEvents([...stopped, event("TASK_STARTED", "C", t(4), { task: "resume gated rollout", continues: "A" })]), {});
  assert.equal(reconcileQualityReport(baseReport({ taskId: "C", codeChanged: false }), continuing).verdict, "BLOCKED");
});

test("verdict: changed code with no check of this task is not PASS; earlier tasks' checks do not count", () => {
  const report = reconcileQualityReport(baseReport({ taskId: "B", codeChanged: true, qaResults: { old: qa("A", "PASS") } }), undefined);
  assert.equal(report.verdict, "NEEDS_REVIEW");
  assert.equal(report.evidenceScope.earlierTaskChecks, 1);
  assert.equal(report.checklist.find((item) => item.label === RECONCILE_LABELS.evidence)?.status, "WARN");
  const verified = reconcileQualityReport(baseReport({ taskId: "B", codeChanged: true, qaResults: { mine: qa("B", "PASS") } }), undefined);
  assert.equal(verified.verdict, "PASS");
  const failed = reconcileQualityReport(baseReport({ taskId: "B", codeChanged: true, qaResults: { mine: qa("B", "FAIL") } }), undefined);
  assert.equal(failed.verdict, "BLOCKED");
});

test("qaResults: bounded, keeping every check of the current task", () => {
  const results = {};
  for (let index = 0; index < 600; index += 1) results[`old-${index}`] = { ...qa("OLD", "PASS"), completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() };
  results.mine = { ...qa("NOW", "PASS"), completedAt: "2020-01-01T00:00:00.000Z" };
  const bounded = boundQaResults(results, "NOW", 400);
  assert.equal(Object.keys(bounded).length, 400);
  assert.ok(bounded.mine, "the current task's check survives even though it is the oldest");
  assert.ok(bounded["old-599"] && !bounded["old-0"], "the newest of the rest are kept");
});

// --- D4 task reconciliation -----------------------------------------------------------

test("tasks: reconcile marks long-open replaced tasks INTERRUPTED without deleting; a later done still wins", async () => {
  const root = await tempDir("devguard-reconcile-");
  await mkdir(join(root, ".devguard", "events"), { recursive: true });
  const day = 86_400_000;
  const now = Date.UTC(2026, 11, 19);
  const at = (daysAgo) => new Date(now - daysAgo * day).toISOString();
  const event = (type, taskId, daysAgo, payload) => ({ schemaVersion: 1, eventId: `${type}-${taskId}-${daysAgo}`, timestamp: at(daysAgo), taskId, lineageId: taskId, type, provenance: "OBSERVED", payload });
  const ledger = [event("TASK_STARTED", "OLD", 30, { task: "old work" }), event("TASK_STARTED", "STALE", 20, { task: "abandoned work" }), event("TASK_STARTED", "RECENT", 2, { task: "recent work" }), event("TASK_STARTED", "NOW", 1, { task: "current" })];
  await writeFile(join(root, ".devguard", "events", "task-events.jsonl"), ledger.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const plan = planReconciliation(foldEvents(ledger), { openTaskId: "NOW", olderThanDays: 7, now });
  assert.deepEqual(plan.candidates.map((candidate) => candidate.taskId).sort(), ["OLD", "STALE"]);
  assert.deepEqual(plan.kept.map((entry) => entry.taskId).sort(), ["NOW", "RECENT"]);
  assert.ok(plan.kept.find((entry) => entry.taskId === "NOW").why.includes("current task"));

  const applied = await applyProjectReconciliation(root, { olderThanDays: 7, now });
  assert.ok(applied.appended >= 2);
  const events = await readProjectEvents(root);
  assert.equal(events.filter((entry) => entry.type === "TASK_STARTED").length, 4, "nothing is deleted");
  const reconciled = events.filter((entry) => entry.type === "TASK_RECONCILED");
  assert.ok(reconciled.every((entry) => entry.provenance === "DERIVED"));
  const folded = foldEvents(events);
  const old = folded.tasks.find((task) => task.taskId === "OLD");
  assert.ok(old.closedAt && old.reconciled, "closed by reconciliation, labelled as such");

  const closedLate = foldEvents([...events, event("TASK_CLOSED", "OLD", 0, { outcome: "PASS" })]).tasks.find((task) => task.taskId === "OLD");
  assert.equal(closedLate.reconciled, undefined, "a real done replaces the reconciliation label");
  const second = await applyProjectReconciliation(root, { olderThanDays: 7, now });
  assert.equal(second.appended, 0, "idempotent");
});

// --- D5 storage hygiene ---------------------------------------------------------------

test("hygiene: orphaned temp files and month-old rotated logs are removed; a live writer's temp file is kept", async () => {
  const root = await tempDir("devguard-hygiene-");
  await mkdir(join(root, ".devguard", "logs"), { recursive: true });
  const old = Date.now() - 2 * 60 * 60_000;
  const deadPid = 2 ** 22 + 12345;
  const orphan = join(root, ".devguard", `runtime.json.${deadPid}.${old}.ab12cd.tmp`);
  const live = join(root, ".devguard", `runtime.json.${process.pid}.${old}.ef34gh.tmp`);
  const fresh = join(root, ".devguard", `state.json.${deadPid}.${Date.now()}.ij56kl.tmp`);
  const rotated = join(root, ".devguard", "logs", "codex-notify.log.1");
  const current = join(root, ".devguard", "logs", "codex-notify.log");
  for (const file of [orphan, live, fresh, rotated, current]) await writeFile(file, "x");
  const monthAgo = new Date(Date.now() - 31 * 86_400_000);
  for (const file of [orphan, live]) await utimes(file, new Date(old), new Date(old));
  await utimes(rotated, monthAgo, monthAgo);
  const result = await sweepStaleArtifacts(root);
  assert.equal(result.tempFilesRemoved, 1);
  assert.equal(result.rotatedLogsRemoved, 1);
  const left = [...(await readdir(join(root, ".devguard"))), ...(await readdir(join(root, ".devguard", "logs")))];
  assert.ok(!left.includes(`runtime.json.${deadPid}.${old}.ab12cd.tmp`));
  assert.ok(left.includes(`runtime.json.${process.pid}.${old}.ef34gh.tmp`), "the writer is alive");
  assert.ok(left.some((name) => name.startsWith(`state.json.${deadPid}.`)), "too recent to judge: kept");
  assert.ok(left.includes("codex-notify.log"), "the live log is never touched");
  await stat(current);
});

// --- D8 MCP binding -------------------------------------------------------------------

test("mcp binding: a project entry pointing at another project and a pinned user-level entry are errors", async () => {
  const parent = await tempDir("devguard-mcpbind-");
  const home = join(parent, "home");
  const here = join(parent, "here");
  const other = join(parent, "other");
  for (const dir of [home, join(here, ".devguard"), join(other, ".devguard"), join(home, ".codex")]) await mkdir(dir, { recursive: true });
  await writeFile(join(here, ".mcp.json"), JSON.stringify({ mcpServers: { "dev-guard": { command: "dev-guard", args: ["mcp", "--project", other] } } }));
  await writeFile(join(home, ".codex", "config.toml"), `[mcp_servers.dev-guard]\ncommand = "dev-guard"\nargs = ["mcp", "--project", "${other}"]\n`);
  const report = await diagnoseMcpBinding(here, { home, modulePath: join(parent, "node_modules", "dev-guard", "dist", "index.js") });
  const codes = report.findings.map((finding) => `${finding.level}:${finding.code}`);
  assert.ok(codes.includes("ERROR:CROSS_PROJECT"), codes.join(", "));
  assert.ok(codes.includes("ERROR:USER_LEVEL_PINNED"), codes.join(", "));
  assert.equal(report.ok, false);
  assert.ok(report.findings.every((finding) => finding.level === "OK" || finding.fix), "every problem names its fix");

  await writeFile(join(here, ".mcp.json"), JSON.stringify({ mcpServers: { "dev-guard": { command: "dev-guard", args: ["mcp"] } } }));
  await writeFile(join(home, ".codex", "config.toml"), "");
  await mkdir(join(here, ".codex"), { recursive: true });
  await writeFile(join(here, ".codex", "config.toml"), `[mcp_servers.dev-guard]\ncommand = "dev-guard"\nargs = ["mcp"]\n`);
  const fixed = await diagnoseMcpBinding(here, { home, modulePath: join(parent, "node_modules", "dev-guard", "dist", "index.js") });
  assert.equal(fixed.ok, true, fixed.findings.map((finding) => finding.message).join("\n"));
  assert.ok(fixed.findings.filter((finding) => finding.code === "BOUND_HERE").length >= 2);
});

test("mcp binding: Codex TOML server tables are parsed with args and cwd", () => {
  const servers = parseCodexMcpServers(`model = "x"\n\n[mcp_servers.dev-guard]\ncommand = "node"\nargs = ["/opt/dg/dist/index.js", "mcp"]\ncwd = "/work/app"\n\n[mcp_servers.other]\ncommand = "other"\n`);
  assert.deepEqual(servers.find((server) => server.name === "dev-guard"), { name: "dev-guard", command: "node", args: ["/opt/dg/dist/index.js", "mcp"], cwd: "/work/app" });
});

// --- D11 Knowledge freshness ----------------------------------------------------------

test("knowledge: a stale fingerprint or a checkout far behind its upstream is reported, never trusted silently", () => {
  assert.equal(knowledgeFreshnessWarning({ exists: false, fingerprintStale: false, staleInputs: [] }), undefined);
  assert.equal(knowledgeFreshnessWarning({ exists: true, fingerprintStale: false, staleInputs: [], behindUpstream: 3, upstream: "origin/main" }), undefined, "a few commits behind is normal");
  assert.match(knowledgeFreshnessWarning({ exists: true, fingerprintStale: true, staleInputs: ["package.json"], generatedAt: "2026-12-15T00:00:00.000Z" }), /stale \(package\.json/);
  assert.match(knowledgeFreshnessWarning({ exists: true, fingerprintStale: false, staleInputs: [], behindUpstream: 131, upstream: "origin/main" }), /131 commit\(s\) behind origin\/main/);
});
