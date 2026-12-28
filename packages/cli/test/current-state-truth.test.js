// Current-State Truth (v0.13): what DevGuard calls CURRENT must actually be
// current. Blocker lifecycle, file-role freshness, logical check identity,
// hold semantics, AMBIGUOUS provenance and one count per surface. A synthetic
// ledger replay (deterministic placeholder text and identifiers, same task
// transitions) pins the cases that once went wrong.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { prepareTaskContext, processDoneEvent, recordTaskOutcome, recordUserDecision, recordValidationEvidence, toAgentContextPayload } from "../dist/runtime-state.js";
import { blockerIdFor, compactForCheckpoint, computeProjectState, foldEvents, projectFoldedState, readProjectStateCache, validationLifecycleIndex } from "../dist/project-state.js";
import { checkCoverage, classifyFile, logicalCommand, logicalName, strongTokens, validationNature } from "../dist/project-state-rules.js";
import { codexCommandFromItem, matchReportedValidation, resetObservedCommandCache } from "../dist/observed-commands.js";
import { compactVerifiedState, dashboardVerifiedState, verifiedStateMarkdown } from "../dist/verified-state-view.js";
import { buildDashboardOverview } from "../dist/dashboard-view.js";

process.env.LC_ALL = "en-US";
process.env.LC_MESSAGES = "en-US";
process.env.LANG = "en-US";

const execFileAsync = promisify(execFile);
const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

const at = (n) => new Date(Date.UTC(2026, 9, 21, 1, n)).toISOString();
let serial = 0;
const event = (type, taskId, timestamp, payload, provenance = "AGENT_REPORTED") => ({ schemaVersion: 1, eventId: `ev_${(serial += 1)}`, timestamp, taskId, lineageId: taskId, type, provenance, payload });
const started = (id, n, task, extra = {}) => event("TASK_STARTED", id, at(n), { task, ...extra }, "OBSERVED");
const outcome = (id, n, status, extra = {}) => event("TASK_OUTCOME_RECORDED", id, at(n), { status, ...extra });
const decision = (id, n, decisionId, text, extra = {}) => event("USER_DECISION_RECORDED", id, at(n), { decisionId, decision: text, scope: "TASK", ...extra }, "USER_DECISION");
const validation = (id, n, name, status, extra = {}) => event("VALIDATION_RECORDED", id, at(n), { identity: `${extra.kind ?? "TEST"}::${name}`, kind: extra.kind ?? "TEST", name, status, verification: "MATCHED", scope: extra.scope ?? { mode: "SCOPED", files: {} }, binding: "BOUND", completedAt: at(n), ...(extra.command ? { command: extra.command, commandKey: extra.command } : {}) }, "OBSERVED");
const closed = (id, n, files) => event("TASK_CLOSED", id, at(n), { taskOwnedChanges: files, taskOwnedCount: files.length, ownedFingerprints: Object.fromEntries(files.map((file) => [file, "x"])), carriedDirtyCount: 0 }, "OBSERVED");

const lifecycleOf = (view, taskId) => [...view.activeBlockers, ...view.parkedBlockers, ...view.unknownBlockers, ...view.closedBlockers].find((blocker) => blocker.taskId === taskId)?.lifecycle;
const project = (events, now = {}) => projectFoldedState(foldEvents(events), { fingerprints: {}, ...now });

// --- synthetic ledger replay ---------------------------------------------------

const fixture = JSON.parse(await readFile(fileURLToPath(new URL("./fixtures-replay-state.json", import.meta.url)), "utf8"));
function realTask(pattern) {
  const found = fixture.filter((entry) => entry.type === "TASK_STARTED" && pattern.test(entry.payload.task));
  assert.ok(found.length > 0, `fixture holds ${pattern}`);
  return found;
}

test("replay: r07, r09 and two QA gates are closed; r10 is parked, not resolved", () => {
  const folded = foldEvents(fixture);
  const view = projectFoldedState(folded, { fingerprints: {} });
  const blockerOf = (pattern, status) => realTask(pattern).map((entry) => entry.taskId).find((id) => folded.tasks.find((task) => task.taskId === id)?.outcomes.at(-1)?.status === status);
  const state = (id) => {
    const task = folded.tasks.find((entry) => entry.taskId === id);
    return { closure: task.blockerClosure?.state, inForce: view.activeBlockers.some((blocker) => blocker.taskId === id) };
  };
  const r07 = blockerOf(/ruzitu the dilo pa-b1-e8-20260303-resumable-07/, "STOPPED");
  const r09 = blockerOf(/TibubenInik r09 fesi B1 Gulov E2E/, "STOPPED");
  const gateA = blockerOf(/^QA ZEB vadu Gate/, "BLOCKED");
  const gateB = blockerOf(/^galiba QA sebi gate/, "BLOCKED");
  const r10 = blockerOf(/Rizitip keforum paronano TibubenInik r10/, "BLOCKED");
  assert.deepEqual(state(r07), { closure: "RESOLVED", inForce: false });
  assert.deepEqual(state(r09), { closure: "RESOLVED", inForce: false });
  assert.deepEqual(state(gateA), { closure: "RESOLVED", inForce: false });
  assert.deepEqual(state(gateB), { closure: "SUPERSEDED", inForce: false });
  assert.equal(view.parkedBlockers[0].taskId, r10);
  assert.equal(lifecycleOf(view, r10), "PARKED");
  // The hold stays in force for what it holds; the current task is other work,
  // so it is counted there, not handed to it as its own decision (0.17.1).
  assert.ok(view.decisions.heldElsewhere >= 1);
  assert.ok(!view.activeDecisions.some((decision) => decision.holds?.includes(blockerIdFor(r10))));
  assert.ok(projectFoldedState(folded, { fingerprints: {}, focusTaskId: r10 }).activeDecisions.some((decision) => decision.holds?.includes(blockerIdFor(r10))), "the held work itself gets it");
  // Nothing closed is shown as blocking any more, and the outcome still reads PASS.
  assert.equal(view.outcome.status, "PASS");
  assert.equal(view.blockerCounts.inForce, 0);
});

test("replay: the old B1 FAIL leaves current; the evidence-JSON check stays usable; identity holds across the checkpoint", () => {
  const folded = foldEvents(fixture);
  const view = projectFoldedState(folded, { fingerprints: {} });
  const index = validationLifecycleIndex(view);
  const entry = (name) => folded.validations.find((candidate) => candidate.name === name);
  const first = entry("b1-initial-timaropiz-gulov-teles");
  assert.equal(first.status, "FAIL");
  assert.notEqual(index.get(`${first.identity}@${first.completedAt}`), "CURRENT");
  const enable = entry("gulov-gafek-botoga-vekogo");
  assert.equal(index.get(`${enable.identity}@${enable.completedAt}`), "POINT_IN_TIME");
  // A checkpoint keeps every answer: rotation must not revive what was closed.
  const reloaded = projectFoldedState(foldEvents([{ schemaVersion: 1, eventId: "cp", timestamp: at(0), type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: compactForCheckpoint(folded) } }]), { fingerprints: {} });
  assert.deepEqual(reloaded.blockerCounts.inForce, view.blockerCounts.inForce);
  assert.deepEqual(reloaded.blockerCounts.parked, view.blockerCounts.parked);
  assert.equal(reloaded.parkedBlockers[0].blockerId, view.parkedBlockers[0].blockerId);
});

test("a 0.12 checkpoint without any 0.13 field gets the same lifecycle answers", () => {
  const legacy = {
    tasks: [
      { taskId: "A", lineageId: "A", task: "Execute r07 run", startedAt: at(1), outcomes: [{ status: "STOPPED", blockedOn: "lease", eventId: "o1", taskId: "A", recordedAt: at(2), provenance: "AGENT_REPORTED" }] },
      { taskId: "B", lineageId: "B", task: "r07 safe closure", startedAt: at(3), outcomes: [{ status: "PASS", eventId: "o2", taskId: "B", recordedAt: at(4), provenance: "AGENT_REPORTED" }] }
    ],
    validations: [],
    decisions: [],
    commands: [],
    events: 2
  };
  const view = project([{ schemaVersion: 1, eventId: "cp", timestamp: at(0), type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: legacy } }]);
  assert.equal(lifecycleOf(view, "A"), "RESOLVED");
  assert.equal(view.blockerCounts.inForce, 0);
});

// --- adversarial: blockers -----------------------------------------------------

test("A/B: a PASS settles the blocker it continues and never an independent one", () => {
  const view = project([
    started("A", 1, "Deploy gate for run r07"),
    outcome("A", 2, "BLOCKED", { blockedOn: "approval" }),
    started("X", 3, "Rotate the payments webhook secret"),
    outcome("X", 4, "BLOCKED", { blockedOn: "vendor" }),
    started("B", 5, "Finish r07 after approval"),
    outcome("B", 6, "PASS")
  ]);
  assert.equal(lifecycleOf(view, "A"), "RESOLVED");
  assert.equal(lifecycleOf(view, "X"), "IN_FORCE");
  assert.deepEqual(view.activeBlockers.map((blocker) => blocker.taskId), ["X"]);
  assert.equal(view.blockerCounts.inForce, 1);
});

test("explicit resolves/supersedes take blocker ids and settle only what they name", () => {
  const view = project([
    started("A", 1, "First independent dependency"),
    outcome("A", 2, "BLOCKED", { blockedOn: "a" }),
    started("B", 3, "Second independent thing"),
    outcome("B", 4, "BLOCKED", { blockedOn: "b" }),
    started("C", 5, "Third unrelated piece"),
    outcome("C", 6, "BLOCKED", { blockedOn: "c" }),
    started("D", 7, "Other work entirely"),
    outcome("D", 8, "PASS", { resolves: [blockerIdFor("A")], supersedes: [blockerIdFor("B")] })
  ]);
  assert.equal(lifecycleOf(view, "A"), "RESOLVED");
  assert.equal(lifecycleOf(view, "B"), "SUPERSEDED");
  assert.equal(lifecycleOf(view, "C"), "IN_FORCE");
  assert.match(view.closedBlockers.find((blocker) => blocker.taskId === "A").because, /named by a later outcome/);
});

test("blocker ids are stable across rebuilds and tasks", () => {
  const events = [started("A", 1, "One"), outcome("A", 2, "BLOCKED", { blockedOn: "x" })];
  const first = project(events).activeBlockers[0].blockerId;
  const second = project([...events, started("Z", 3, "Something else"), outcome("Z", 4, "PASS")]).activeBlockers[0].blockerId;
  assert.equal(first, second);
  assert.equal(first, blockerIdFor("A"));
  assert.match(first, /^blk_[a-f0-9]{10}$/);
});

test("C/D: a parked blocker is no current action; a new decision releases the hold", () => {
  const base = [
    started("A", 1, "Execute r10 cloud run"),
    outcome("A", 2, "BLOCKED", { blockedOn: "human token" }),
    started("B", 3, "Pause r10 and survey other options"),
    decision("B", 4, "dec_hold", "r10 보류: do not resume until further notice"),
    outcome("B", 5, "PASS"),
    started("C", 6, "Different feature work"),
    outcome("C", 7, "PASS")
  ];
  const parked = project(base);
  assert.equal(lifecycleOf(parked, "A"), "PARKED");
  assert.equal(parked.activeBlockers.length, 0);
  // TASK-scoped, another task started, and the hold still parks A. Unrelated
  // work is told only that something is on hold; work that names r10 gets it.
  assert.deepEqual(parked.activeDecisions, []);
  assert.equal(parked.decisions.heldElsewhere, 1);
  const resumed = project([...base, started("D", 8, "Resume r10 cloud run")]);
  assert.deepEqual(resumed.activeDecisions.map((entry) => entry.decisionId), ["dec_hold"]);
  assert.equal(dashboardVerifiedState(parked).blockedOn, undefined);
  assert.equal(dashboardVerifiedState(parked).parked, 1);
  assert.equal(buildDashboardOverview({ initialized: true, watchRunning: true, sessionFileCount: 0 }, undefined, undefined, dashboardVerifiedState(parked)).action.id === "RESOLVE_BLOCKER", false);

  const released = project([...base, decision("C", 8, "dec_go", "r10 may resume now", { supersedes: ["dec_hold"] })]);
  assert.equal(lifecycleOf(released, "A"), "IN_FORCE", "the hold's own task closed nothing: the blocker is back");
  assert.ok(!released.activeDecisions.some((entry) => entry.decisionId === "dec_hold"));
});

test("a hold named by id parks exactly that blocker, and `resolves` still ends it", () => {
  const events = [
    started("A", 1, "Thing one"),
    outcome("A", 2, "BLOCKED", { blockedOn: "x" }),
    started("B", 3, "Thing two"),
    outcome("B", 4, "BLOCKED", { blockedOn: "y" }),
    decision("B", 5, "dec_p", "Leave that one for later", { parks: [blockerIdFor("A")] })
  ];
  const view = project(events);
  assert.equal(lifecycleOf(view, "A"), "PARKED");
  assert.equal(lifecycleOf(view, "B"), "IN_FORCE");
  const done = project([...events, started("C", 6, "Thing three"), outcome("C", 7, "PASS", { resolves: [blockerIdFor("A")] })]);
  assert.equal(lifecycleOf(done, "A"), "RESOLVED");
});

test("a word like 'hold' alone parks nothing: it needs an identifier it shares with the blocker", () => {
  const view = project([
    started("A", 1, "Gate the launch"),
    outcome("A", 2, "BLOCKED", { blockedOn: "x" }),
    started("B", 3, "Unrelated cleanup"),
    decision("B", 4, "dec_h", "Hold off on the logo redesign")
  ]);
  assert.equal(lifecycleOf(view, "A"), "IN_FORCE");
});

test("E: being next in time links nothing; an unrelated FAIL and STOP survive a later PASS", () => {
  const view = project([
    started("A", 1, "run gated rollout"),
    validation("A", 2, "rollout-check", "FAIL", { command: "node rollout.js" }),
    outcome("A", 3, "STOPPED", { blockedOn: "fresh baseline" }),
    started("C", 4, "unrelated docs fix"),
    outcome("C", 5, "PASS")
  ]);
  assert.equal(lifecycleOf(view, "A"), "IN_FORCE");
  const index = validationLifecycleIndex(view);
  assert.equal(index.get(`TEST::rollout-check@${at(2)}`), "CURRENT");
});

test("next-intent link needs real overlap with what the previous task said it needed", () => {
  const related = project([
    started("A", 1, "Prepare release"),
    outcome("A", 2, "BLOCKED", { blockedOn: "Production invoker conflict and Cloud Asset analysis scope", nextIntent: "Separate the production invoker baseline" }),
    started("B", 3, "Fix production invoker baseline in isolation gate"),
    outcome("B", 4, "PASS")
  ]);
  assert.equal(lifecycleOf(related, "A"), "RESOLVED");
  const weak = project([
    started("A", 1, "Prepare release"),
    outcome("A", 2, "BLOCKED", { blockedOn: "Production invoker conflict", nextIntent: "Separate the baseline" }),
    started("B", 3, "Polish production copy on the landing page"),
    outcome("B", 4, "PASS")
  ]);
  assert.equal(lifecycleOf(weak, "A"), "IN_FORCE");
});

test("same-thread signal: linked with shared words, not by the thread alone", () => {
  const linked = project([
    started("A", 1, "Migrate billing tables", { ownerThread: "t1" }),
    outcome("A", 2, "BLOCKED", { blockedOn: "x" }),
    started("B", 3, "Finish billing migrate", { ownerThread: "t1" }),
    outcome("B", 4, "PASS")
  ]);
  assert.equal(lifecycleOf(linked, "A"), "RESOLVED");
  const separate = project([
    started("A", 1, "Migrate billing tables", { ownerThread: "t1" }),
    outcome("A", 2, "BLOCKED", { blockedOn: "x" }),
    started("B", 3, "Rename landing hero", { ownerThread: "t1" }),
    outcome("B", 4, "PASS")
  ]);
  assert.equal(lifecycleOf(separate, "A"), "IN_FORCE");
});

test("a blocker nothing touched for many tasks turns UNKNOWN: not in force, not resolved", () => {
  const events = [started("A", 1, "Old independent work"), outcome("A", 2, "BLOCKED", { blockedOn: "x" })];
  for (let i = 0; i < 16; i += 1) events.push(started(`T${i}`, 10 + i * 2, `Separate item number ${"abcdefghijklmnop"[i]}`), outcome(`T${i}`, 11 + i * 2, "PASS"));
  const view = project(events);
  assert.equal(lifecycleOf(view, "A"), "UNKNOWN");
  assert.equal(view.blockerCounts.inForce, 0);
  assert.equal(view.blockerCounts.unknown, 1);
  assert.match(view.unknownBlockers[0].because, /nothing shows/);
});

test("strong identifiers: run tags and digests qualify; plain or generic words do not", () => {
  const tokens = strongTokens("ex-a1-c4-20260301-resumable-07 r07 A1-06 100000000042 4f3c2a19e8d7b605 DEMO_VIEW17_READ2 sha-256 top-10 Production RELEASE_GATE_READY");
  for (const yes of ["ex-a1-c4-20260301-resumable-07", "r07", "a1-06", "100000000042", "4f3c2a19e8d7b605", "demo_view17_read2"]) assert.ok(tokens.has(yes), yes);
  for (const no of ["sha-256", "top-10", "production", "release_gate_ready"]) assert.ok(!tokens.has(no), no);
});

// --- freshness -----------------------------------------------------------------

const WORKSPACE = {
  admin: { dir: "apps/admin", deps: ["@x/db"] },
  "@x/db": { dir: "packages/db", deps: [] },
  web: { dir: "apps/web", deps: [] }
};

function freshnessOf({ command, kind = "TEST", scope, after = [], later = [], now = {} }) {
  const events = [
    started("A", 1, "Change reporting"),
    validation("A", 2, "check", "PASS", { command, kind, scope: { mode: "SCOPED", files: scope } }),
    closed("A", 3, Object.keys(scope).concat(after))
  ];
  if (later.length) events.push(started("L", 4, "Another line"), closed("L", 5, later));
  const view = project(events, { fingerprints: { ...scope, ...now }, workspace: WORKSPACE });
  return validationLifecycleIndex(view).get(`${kind}::check@${at(2)}`);
}

const TEST_RUN = "pnpm --filter admin exec vitest run tests/a.test.ts";
const SCOPE = { "apps/admin/src/a.ts": "1", "apps/admin/tests/a.test.ts": "2" };

test("A: a supporting source change → STALE", () => {
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, now: { "apps/admin/src/a.ts": "changed" } }), "STALE");
});
test("B: a test config change → STALE, whichever task made it", () => {
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, after: ["apps/admin/vitest.config.ts"] }), "STALE");
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, later: ["apps/admin/vitest.config.ts"] }), "STALE");
});
test("C: generated evidence only → CURRENT", () => {
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, after: ["docs/qa/evidence/result.json", "docs/qa/analysis-01-response.json"] }), "CURRENT");
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, after: [".local/run-1/out.json", ".local/supabase/.temp/cli-latest"] }), "CURRENT");
});
test("D: unrelated docs → CURRENT", () => {
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, after: ["docs/guide.md"], later: ["README.md"] }), "CURRENT");
  // A scoped doc changing is not an input either, unless the command names it.
  assert.equal(freshnessOf({ command: TEST_RUN, scope: { ...SCOPE, "docs/report.md": "3" }, now: { "docs/report.md": "edited" } }), "CURRENT");
});
test("E: a .local file the command really reads → STALE; extension and dot-dir do not excuse an input", () => {
  const command = "node --import tsx scripts/rehearse.ts --test-env .local/cluster/test-env.json";
  assert.equal(freshnessOf({ command, kind: "CUSTOM", scope: { ".local/cluster/test-env.json": "1", "scripts/rehearse.ts": "2" }, now: { ".local/cluster/test-env.json": "changed" } }), "STALE");
  const tsx = "tsx --tsconfig .local/run/tsconfig.json .local/run/bootstrap.ts";
  assert.equal(freshnessOf({ command: tsx, kind: "TEST", scope: { ".local/run/bootstrap.ts": "1" }, after: [".local/run/helper.ts"] }), "STALE", "a sibling module");
});
test("F: a package typecheck goes STALE when an imported package changes, not when an unrelated one does", () => {
  const command = "pnpm --filter admin exec tsc --noEmit";
  const scope = { "apps/admin/src/a.ts": "1" };
  assert.equal(freshnessOf({ command, kind: "TYPECHECK", scope, later: ["packages/db/src/repo.ts"] }), "STALE");
  assert.equal(freshnessOf({ command, kind: "TYPECHECK", scope, later: ["apps/admin/src/other.tsx"] }), "STALE");
  assert.equal(freshnessOf({ command, kind: "TYPECHECK", scope, later: ["apps/web/src/page.tsx"] }), "CURRENT");
  assert.equal(freshnessOf({ command, kind: "TYPECHECK", scope, later: ["scripts/release/run.ts"] }), "UNCERTAIN", "root code may be imported");
});
test("G: an unknown dependency scope is never CURRENT once code moved", () => {
  // Opaque local script, unresolvable tsconfig, a package name nobody knows.
  assert.equal(freshnessOf({ command: "python3 /tmp/verify.py", kind: "CUSTOM", scope: { "docs/a.json": "1" }, later: ["apps/admin/src/a.ts"] }), "UNCERTAIN");
  assert.equal(freshnessOf({ command: "pnpm exec tsc --noEmit --project /tmp/x.json", kind: "TYPECHECK", scope: { "apps/admin/src/a.ts": "1" }, later: ["apps/web/src/b.ts"] }), "UNCERTAIN");
  assert.equal(freshnessOf({ command: "pnpm --filter nobody exec vitest run", scope: { "apps/admin/src/a.ts": "1" }, later: ["apps/web/src/b.ts"] }), "UNCERTAIN");
  // Data beside the script it runs may be read by it.
  assert.equal(freshnessOf({ command: "python3 docs/releases/x/verify.py", kind: "CUSTOM", scope: { "docs/releases/x/verify.py": "1" }, after: ["docs/releases/x/manifest.json"] }), "UNCERTAIN");
});
test("explicit-file lint ignores other code; a project-wide build does not", () => {
  assert.equal(freshnessOf({ command: "pnpm exec eslint apps/admin/src/a.ts", kind: "LINT", scope: { "apps/admin/src/a.ts": "1" }, after: ["apps/admin/src/b.ts"] }), "CURRENT");
  assert.equal(freshnessOf({ command: "pnpm -r build", kind: "BUILD", scope: { "package.json": "1" }, later: ["apps/web/src/b.ts"] }), "STALE");
});
test("a targeted test run is not staled by a neighbouring test file, but is by source", () => {
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, later: ["apps/admin/tests/other.test.ts"] }), "CURRENT");
  assert.equal(freshnessOf({ command: TEST_RUN, scope: SCOPE, later: ["apps/admin/src/other.ts"] }), "STALE");
});

test("file roles follow the relation to the check, not the extension", () => {
  const coverage = checkCoverage({ kind: "TEST", command: TEST_RUN }, WORKSPACE);
  assert.deepEqual(coverage.dirs.sort(), ["apps/admin", "packages/db"]);
  const role = (file, command = TEST_RUN) => classifyFile(file, { kind: "TEST", command }, coverage, WORKSPACE);
  assert.equal(role("apps/admin/src/a.ts"), "INPUT");
  assert.equal(role("apps/admin/tsconfig.json"), "INPUT");
  assert.equal(role("docs/evidence/run.json"), "OBSERVATION_EVIDENCE");
  assert.equal(role(".local/out.txt"), "OUTPUT_ARTIFACT");
  assert.equal(role("docs/x.md"), "UNRELATED");
  assert.equal(role("apps/web/src/b.ts"), "UNRELATED");
  assert.equal(role("packages/db/tests/fixtures/rows.json"), "UNKNOWN_DEPENDENCY");
  assert.equal(role("data/rows.json", "node run.js data/rows.json"), "INPUT");
});

// --- point in time ---------------------------------------------------------------

test("point-in-time observations are facts about a moment: file edits never stale them, nothing counts them as current", () => {
  assert.equal(validationNature({ kind: "MANUAL_QA", command: "gcloud run services describe core" }), "POINT_IN_TIME");
  assert.equal(validationNature({ kind: "RUNTIME_SMOKE", command: "curl -sf https://example.test/ready" }), "POINT_IN_TIME");
  assert.equal(validationNature({ kind: "MANUAL_QA", command: "Official Service Usage REST single enable and readback" }), "POINT_IN_TIME");
  assert.equal(validationNature({ kind: "MANUAL_QA" }), "POINT_IN_TIME");
  assert.equal(validationNature({ kind: "TEST", command: "curl-parser vitest run" }), "REPRODUCIBLE");
  assert.equal(validationNature({ kind: "RUNTIME_SMOKE", command: "node scripts/smoke.js" }), "REPRODUCIBLE");
  const view = project([
    started("A", 1, "Enable the API"),
    validation("A", 2, "ready", "PASS", { kind: "RUNTIME_SMOKE", command: "curl -sf https://example.test/ready", scope: { mode: "SCOPED", files: { "src/a.ts": "1" } } }),
    closed("A", 3, ["src/a.ts", "src/b.ts", "docs/evidence.json"])
  ], { fingerprints: { "src/a.ts": "changed" } });
  assert.equal(view.validations.counts.pointInTime, 1);
  assert.equal(view.validations.counts.current, 0);
  assert.equal(view.validations.counts.verified, 0);
  assert.match(view.validations.pointInTime[0].because, /observed at .*can change after that/);
  assert.match(compactVerifiedState(view).validations.pointInTime[0], /a moment, not the present/);
});

// --- supersession ------------------------------------------------------------------

test("run-unique names: same masked command supersedes across runs, a different check never merges", () => {
  assert.equal(logicalCommand("node .local/resumable-07/bootstrap.ts"), "node .local/#/bootstrap.ts");
  assert.equal(logicalCommand("pnpm --filter x exec tsc"), undefined);
  assert.equal(logicalName("run-017-cloud-asset-check"), logicalName("run-018-cloud-asset-check"));
  assert.notEqual(logicalName("api-tests"), logicalName("admin-tests"));
  const view = project([
    started("A", 1, "First"),
    validation("A", 2, "r07-setup", "FAIL", { kind: "CUSTOM", command: "node .local/resumable-07/bootstrap.ts" }),
    started("B", 3, "Unrelated"),
    validation("B", 4, "r08-setup", "PASS", { kind: "CUSTOM", command: "node .local/resumable-08/bootstrap.ts" }),
    validation("B", 5, "other-check", "PASS", { kind: "CUSTOM", command: "node .local/resumable-08/rollback.ts" })
  ]);
  const index = validationLifecycleIndex(view);
  assert.equal(index.get(`CUSTOM::r07-setup@${at(2)}`), "SUPERSEDED");
  assert.equal(index.get(`CUSTOM::r08-setup@${at(4)}`), "CURRENT");
  assert.equal(index.get(`CUSTOM::other-check@${at(5)}`), "CURRENT");
});

test("per-run names merge only inside one line of work; similar words across lines stay separate", () => {
  const chained = project([
    started("A", 1, "Run r07 check"),
    validation("A", 2, "run-017-cloud-asset-check", "FAIL", { kind: "CUSTOM" }),
    started("B", 3, "Continue r07 check"),
    validation("B", 4, "run-018-cloud-asset-check", "PASS", { kind: "CUSTOM" })
  ]);
  assert.equal(validationLifecycleIndex(chained).get(`CUSTOM::run-017-cloud-asset-check@${at(2)}`), "SUPERSEDED");
  const separate = project([
    started("A", 1, "Work alpha"),
    validation("A", 2, "run-017-cloud-asset-check", "FAIL", { kind: "CUSTOM" }),
    started("B", 3, "Work beta"),
    validation("B", 4, "run-018-cloud-asset-check", "PASS", { kind: "CUSTOM" })
  ]);
  assert.equal(validationLifecycleIndex(separate).get(`CUSTOM::run-017-cloud-asset-check@${at(2)}`), "CURRENT");
});

test("old FAIL lifecycle: matching PASS supersedes it; then a dependency change leaves no CURRENT PASS", () => {
  const events = [
    started("A", 1, "Fix r07"),
    validation("A", 2, "unit", "FAIL", { command: "pnpm --filter admin exec vitest run tests/a.test.ts", scope: { mode: "SCOPED", files: SCOPE } }),
    started("B", 3, "Fix r07 for real"),
    validation("B", 4, "unit", "PASS", { command: "pnpm --filter admin exec vitest run tests/a.test.ts", scope: { mode: "SCOPED", files: SCOPE } })
  ];
  const clean = project(events, { fingerprints: SCOPE, workspace: WORKSPACE });
  let index = validationLifecycleIndex(clean);
  assert.equal(index.get(`TEST::unit@${at(2)}`), "SUPERSEDED");
  assert.equal(index.get(`TEST::unit@${at(4)}`), "CURRENT");
  const edited = project(events, { fingerprints: { ...SCOPE, "apps/admin/src/a.ts": "changed" }, workspace: WORKSPACE });
  index = validationLifecycleIndex(edited);
  assert.equal(index.get(`TEST::unit@${at(2)}`), "SUPERSEDED");
  assert.equal(index.get(`TEST::unit@${at(4)}`), "STALE");
  assert.equal(edited.validations.counts.current, 0);
  // Every surface reports that same answer.
  const compact = compactVerifiedState(edited);
  assert.equal(compact.validations.verified.length, 0);
  assert.equal(compact.validations.stale, 1);
  assert.equal(dashboardVerifiedState(edited).stale, 1);
  assert.equal(dashboardVerifiedState(edited).current, 0);
  assert.match(verifiedStateMarkdown(edited, "en-US").join("\n"), /Stale: 1 — TEST unit: PASS/);
});

test("a FAIL recorded after its later fix never replaces the PASS of the later run", () => {
  const run = (name, status, observedAt, n) => {
    const entry = validation("A", n, name, status, { command: "pnpm test" });
    entry.payload.observedAt = observedAt;
    return entry;
  };
  const view = project([started("A", 1, "Task"), run("final", "PASS", at(5), 6), run("initial", "FAIL", at(3), 7)]);
  const index = validationLifecycleIndex(view);
  assert.equal(index.get(`TEST::final@${at(6)}`), "CURRENT");
  assert.equal(index.get(`TEST::initial@${at(7)}`), "SUPERSEDED");
});

test("a failed check from an attempt the line moved past is stale, not a current defect and not a fix", () => {
  const view = project([
    started("A", 1, "Attempt r07"),
    validation("A", 2, "attempt-a", "FAIL", { kind: "CUSTOM", command: "node a.js" }),
    outcome("A", 3, "STOPPED", { blockedOn: "x" }),
    started("B", 4, "Close r07"),
    outcome("B", 5, "PASS")
  ]);
  assert.equal(validationLifecycleIndex(view).get(`CUSTOM::attempt-a@${at(2)}`), "STALE");
  assert.match(view.validations.stale[0].because, /moved on without rerunning/);
});

// --- provenance ------------------------------------------------------------------

const seen = (cmd, exit, n) => codexCommandFromItem({ type: "CommandExecution", command: ["/bin/zsh", "-lc", cmd], ...(exit === undefined ? {} : { exit_code: exit }) }, at(n), "t");
const CHECK = "pnpm --filter @x/db exec vitest run tests/time-gate.test.ts";

test("I: a rerun at the end of a heredoc script is seen (the real false MISMATCH): MATCHED", () => {
  const script = `python3 - <<'PY'\nfrom pathlib import Path\nPath('a').write_text("x && y; z")\nPY\n${CHECK}`;
  const result = matchReportedValidation({ command: CHECK, status: "PASS", exitCode: 0 }, [seen(CHECK, 1, 1), seen(script, 0, 2)]);
  assert.equal(result.verification, "MATCHED");
  assert.equal(result.provenance, "OBSERVED");
  // ...also when the script's own text pushes the step past the bounded core.
  const long = `python3 - <<'PY'\n${"# filler\n".repeat(200)}PY\n${"echo step-with-a-long-enough-text; ".repeat(10)}\n${CHECK}`;
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(CHECK, 1, 1), seen(long, 0, 2)]).verification, "MATCHED");
});

test("I: a rerun mid-script cannot prove the result: AMBIGUOUS when an older run failed, never MATCHED", () => {
  const script = `${CHECK}\nnode other.js`;
  const result = matchReportedValidation({ command: CHECK, status: "PASS", exitCode: 0 }, [seen(CHECK, 1, 1), seen(script, 0, 2)]);
  assert.equal(result.verification, "AMBIGUOUS");
  assert.equal(result.provenance, "AGENT_REPORTED");
  assert.equal(result.note, "later-run-inconclusive");
});

test("I: a FAIL recorded after a passing rerun agrees with the earlier run: AMBIGUOUS, not MISMATCH", () => {
  const result = matchReportedValidation({ command: CHECK, status: "FAIL", exitCode: 1 }, [seen(CHECK, 1, 1), seen(CHECK, 0, 2)]);
  assert.equal(result.verification, "AMBIGUOUS");
  assert.equal(result.note, "runs-conflict");
});

test("J: real disagreements stay MISMATCH", () => {
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS", exitCode: 0 }, [seen(CHECK, 0, 1), seen(CHECK, 1, 2)]).verification, "MISMATCH", "latest run failed");
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(CHECK, 1, 1)]).verification, "MISMATCH", "only run failed");
  assert.equal(matchReportedValidation({ command: "python3 run.py", status: "PASS", exitCode: 2 }, [seen("python3 run.py", 2, 1)]).verification, "MISMATCH", "exit 2 reported as PASS");
  // A script ending in this command, failing, is still decisive.
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(`cat a\n${CHECK}`, 1, 1)]).verification, "MISMATCH");
});

test("an exit echoed or filtered at the end of a script never confirms the command", () => {
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(`${CHECK}\necho "exit=$?"`, 0, 1)]).verification, "UNVERIFIED");
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(`${CHECK}; echo $?`, 0, 1)]).verification, "UNVERIFIED");
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(`cat a\n${CHECK} | tail -5`, 0, 1)]).verification, "UNVERIFIED");
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(`set -e\n${CHECK}\nnode other.js`, 0, 1)]).verification, "MATCHED", "set -e: exit 0 proves each step");
});

test("a heredoc body is data: commands inside it are not observed runs", () => {
  const script = `cat > x.sh <<'EOF'\n${CHECK}\nEOF\nnode other.js`;
  assert.equal(matchReportedValidation({ command: CHECK, status: "PASS" }, [seen(script, 0, 1)]).verification, "UNVERIFIED");
});

test("H: a similar command is not matched: not-observed stays UNVERIFIED, never promoted", () => {
  const result = matchReportedValidation({ command: CHECK, status: "PASS" }, [seen("pnpm --filter @x/db exec vitest run tests/other.test.ts", 0, 1), seen(`${CHECK} --watch`, 0, 2)]);
  assert.equal(result.verification, "UNVERIFIED");
  assert.equal(result.note, "not-observed");
});

// --- every surface, one snapshot (integration) --------------------------------------

async function makeRepo() {
  const root = await mkdtemp(join(tmpdir(), "devguard-cst-"));
  cleanup.push(root);
  const git = (...args) => execFileAsync("git", args, { cwd: root });
  await git("init", "-q");
  await git("config", "user.email", "t@example.com");
  await git("config", "user.name", "T");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "sample", scripts: { build: "true", test: "node --test" } }, null, 2));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "test"), { recursive: true });
  await writeFile(join(root, "src/own.ts"), "export const own = 1;\n");
  await writeFile(join(root, "test/own.test.js"), "import test from 'node:test';\ntest('own', () => {});\n");
  await git("add", "-A");
  await git("commit", "-qm", "init");
  return root;
}

async function transcript(sessionId) {
  const dir = await mkdtemp(join(tmpdir(), "devguard-claude-"));
  cleanup.push(dir);
  process.env.CLAUDE_CONFIG_DIR = dir;
  await mkdir(join(dir, "projects", "fixture"), { recursive: true });
  const file = join(dir, "projects", "fixture", `${sessionId}.jsonl`);
  await writeFile(file, "");
  return {
    add: async (command, exitCode) => {
      const id = `tu_${Math.random().toString(36).slice(2)}`;
      const ts = new Date().toISOString();
      await appendFile(file, `${JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } })}\n`);
      const result = exitCode === 0 ? { type: "tool_result", tool_use_id: id, content: "ok" } : { type: "tool_result", tool_use_id: id, is_error: true, content: `Exit code ${exitCode}\nfailed` };
      await appendFile(file, `${JSON.stringify({ type: "user", timestamp: ts, message: { content: [result] } })}\n`);
    }
  };
}
const caller = (threadId) => ({ provider: "claude", threadId, source: "mcp-env" });

test("K: prepare, current.json, Handoff, Quality Report and dashboard show one snapshot; the MCP contract round-trips ids", async () => {
  resetObservedCommandCache();
  const root = await makeRepo();
  const sid = `sess-${Date.now()}-k`;
  const log = await transcript(sid);

  // Task 1 blocks; task 2 (unrelated) blocks too; task 3 settles only the first by id.
  await prepareTaskContext({ root, task: "Ship the export gate in src/own.ts", caller: caller(sid) });
  await recordTaskOutcome({ root, status: "BLOCKED", reason: "Waiting.", blockedOn: "security approval" });
  await processDoneEvent(root, { completionSource: "cli-done" });
  const second = await prepareTaskContext({ root, task: "Rotate vendor webhook secret", caller: caller(`${sid}-2`) });
  const secondPayload = toAgentContextPayload(second);
  const firstLine = secondPayload.state.blockers[0];
  const firstId = /^(blk_[a-f0-9]{10}):/.exec(firstLine)?.[1];
  assert.ok(firstId, `prepare offers the id: ${firstLine}`);
  assert.equal(secondPayload.state.blockerCounts.inForce, 1);
  await recordTaskOutcome({ root, status: "BLOCKED", reason: "Waiting.", blockedOn: "vendor reply" });
  await processDoneEvent(root, { completionSource: "cli-done" });
  await prepareTaskContext({ root, task: "Finish approval follow-up", caller: caller(sid) });
  await appendFile(join(root, "src/own.ts"), "export const gate = true;\n");
  await log.add("node --test test/own.test.js", 0);
  const recorded = await recordValidationEvidence({ root, workingDirectory: ".", kind: "TEST", status: "PASS", name: "gate-unit", command: "node --test test/own.test.js", source: "mcp-agent", caller: caller(sid) });
  assert.equal(recorded.provenance, "OBSERVED");
  const hold = await recordUserDecision({ root, decision: "Do not deploy to production.", verbatim: true });
  const unknown = await recordTaskOutcome({ root, status: "PASS", reason: "Approved and shipped.", resolves: [firstId, "blk_doesnotexist"] });
  assert.deepEqual(unknown.unknownReferences, ["blk_doesnotexist"], "a wrong id is reported, not silently dropped");
  await processDoneEvent(root, { completionSource: "cli-done" });

  const cache = await readProjectStateCache(root);
  const quality = await readFile(join(root, ".devguard/reports/quality-report.md"), "utf8");
  const handoff = await readFile(join(root, ".devguard/reports/project-handoff.md"), "utf8");
  const dash = dashboardVerifiedState(cache);
  const compact = compactVerifiedState(cache);
  // Same snapshot, same numbers.
  assert.equal(compact.revision, dash.revision);
  assert.equal(cache.blockerCounts.inForce, 1);
  assert.equal(cache.blockerCounts.resolved, 1);
  assert.equal(dash.blockers, 1);
  assert.equal(dash.resolved, 1);
  assert.equal(compact.blockerCounts.inForce, 1);
  assert.equal(compact.blockerCounts.closed, 1);
  assert.equal(compact.validations.verified.length, cache.validations.counts.verified);
  assert.equal(dash.verified, cache.validations.counts.verified);
  assert.equal(dash.stale, cache.validations.counts.stale);
  assert.equal(dash.decisions, cache.decisions.active);
  for (const doc of [quality, handoff]) {
    assert.match(doc, /Outcome: \*\*PASS\*\*/);
    assert.match(doc, /Blockers in force: 1\b/);
    assert.match(doc, /vendor reply/, "the independent blocker stays");
    assert.ok(!/in force[^\n]*\n[^\n]*security approval/i.test(doc), "the settled one is gone");
    assert.match(doc, /Resolved or superseded: 1/);
    assert.match(doc, new RegExp(`revision \`${cache.ledger.lastEventId}\``));
    assert.match(doc, new RegExp(`${hold.decisionId}: Do not deploy to production\\. \\[user,`), "verbatim is shown as the user's words");
  }
  // Handoff speaks the recorded outcome, not the change-review heuristic.
  assert.match(handoff, /- Current status: completed/);
  assert.ok(!/- Current status: partially completed/.test(handoff));

  // Prepare in the next task reads the same totals; legacy staleCount cannot disagree.
  const next = toAgentContextPayload(await prepareTaskContext({ root, task: "Look at something else", caller: caller(sid) }));
  const after2 = await readProjectStateCache(root);
  assert.equal(next.validation.staleCount, after2.validations.counts.stale);
  assert.equal(next.validation.unboundCount, after2.validations.counts.unbound);
  assert.match(next.state.note, /A defect may still be behind a stop/);
  assert.ok(!JSON.stringify(next).includes("not a defect"));
});

test("dashboard action: a blocker in force outranks tuning advice; counts are totals, not a display cap", () => {
  const events = [];
  for (let i = 0; i < 7; i += 1) events.push(started(`B${i}`, 1 + i * 2, `Independent matter ${"abcdefg"[i]}`), outcome(`B${i}`, 2 + i * 2, "BLOCKED", { blockedOn: `dep ${i}` }));
  const view = project(events);
  assert.equal(view.activeBlockers.length, 5);
  const verified = dashboardVerifiedState(view);
  assert.equal(verified.blockers, 7);
  assert.equal(compactVerifiedState(view).blockers.length, 3);
  assert.deepEqual(compactVerifiedState(view).blockerCounts, { inForce: 7, showing: 3, parked: 0, unknown: 0, closed: 0 });
  assert.match(verifiedStateMarkdown(view, "en-US").join("\n"), /Blockers in force: 7 \(showing 5 of 7\)/);
  const report = { now: { thread: { state: "CONTINUE", reason: "ok", evidence: "OBSERVED" }, primaryIssue: { id: "UNUSED_SUGGESTIONS", severity: "strong", issue: "x", why: "y", action: "read less", evidence: "INFERRED" }, otherIssues: [], task: "t" } };
  const overview = buildDashboardOverview({ initialized: true, watchRunning: true, sessionFileCount: 0 }, report, undefined, verified);
  assert.equal(overview.action.id, "RESOLVE_BLOCKER");
  assert.equal(overview.action.text, verified.blockedOn);
});

test("L: legacy compatibility: old events and an old current.json still read correctly", () => {
  // A 0.12 current.json has no lifecycle fields.
  const old = { schemaVersion: 1, generatedAt: at(1), ledger: { events: 1, lastEventId: "ev" }, task: null, outcome: { taskId: "A", task: "t", status: "BLOCKED", recordedAt: at(1), provenance: "AGENT_REPORTED", isCurrentTask: false }, activeBlockers: [{ taskId: "A", task: "t", status: "BLOCKED", blockedOn: "x", recordedAt: at(1) }], activeDecisions: [], decisions: { active: 0, superseded: 0, dormant: 0, recentlySuperseded: [] }, validations: { current: [], stale: [], superseded: [], mismatched: [], counts: { current: 0, verified: 0, stale: 0, superseded: 0, mismatched: 0, unbound: 0 } }, currentEvidence: [], nextIntent: null };
  const dash = dashboardVerifiedState(old);
  assert.equal(dash.blockers, 1);
  assert.equal(dash.parked, 0);
  assert.equal(dash.blockedOn, "x");
  assert.ok(compactVerifiedState(old).blockers[0].startsWith("BLOCKED on x"));
  assert.ok(verifiedStateMarkdown(old, "ko-KR").length > 0);
  // A 0.12 outcome's `supersedes` naming a task id keeps its meaning.
  const view = project([started("A", 1, "One"), outcome("A", 2, "BLOCKED", { blockedOn: "x" }), started("C", 3, "Two"), outcome("C", 4, "PASS", { supersedes: ["A"] })]);
  assert.equal(lifecycleOf(view, "A"), "SUPERSEDED");
  assert.equal(view.activeBlockers.length, 0);
});

test("TASK-scoped approvals expire across derived links, and long chains do not resurrect old LINEAGE decisions", () => {
  const events = [started("T0", 1, "Execute r07 stage zero"), decision("T0", 2, "dec_task", "Approved exactly this r07 run"), event("USER_DECISION_RECORDED", "T0", at(3), { decisionId: "dec_line", decision: "Old line rule", scope: "LINEAGE" }, "USER_DECISION")];
  for (let i = 1; i <= 7; i += 1) events.push(started(`T${i}`, 10 + i, `r07 follow-up ${i}`));
  const view = project(events);
  assert.ok(!view.activeDecisions.some((entry) => entry.decisionId === "dec_task"));
  assert.ok(!view.activeDecisions.some((entry) => entry.decisionId === "dec_line"));
  const near = project(events.slice(0, 5));
  assert.ok(near.activeDecisions.some((entry) => entry.decisionId === "dec_line"), "still travels over recent tasks of the line");
});

test("project-state projection stays deterministic and cheap enough to run on every call", async () => {
  const events = [];
  for (let i = 0; i < 200; i += 1) events.push(started(`T${i}`, i, `Task ${i} r${String(i % 90).padStart(2, "0")}`), validation(`T${i}`, i, `check-${i}`, "PASS", { command: `pnpm --filter admin exec vitest run tests/t${i}.test.ts`, scope: { mode: "SCOPED", files: { "apps/admin/src/a.ts": "1" } } }), closed(`T${i}`, i, ["apps/admin/src/a.ts"]), outcome(`T${i}`, i, i % 2 ? "BLOCKED" : "PASS", { blockedOn: "x" }));
  const started_ = process.hrtime.bigint();
  const a = project(events, { workspace: WORKSPACE, fingerprints: { "apps/admin/src/a.ts": "1" } });
  const ms = Number(process.hrtime.bigint() - started_) / 1e6;
  const b = project(events, { workspace: WORKSPACE, fingerprints: { "apps/admin/src/a.ts": "1" } });
  assert.deepEqual({ ...a, generatedAt: "" }, { ...b, generatedAt: "" });
  assert.ok(ms < 1000, `fold + projection of 200 tasks took ${ms}ms`);
});

test("computeProjectState resolves workspace packages from the repository without touching anything else", async () => {
  const root = await makeRepo();
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
  await mkdir(join(root, "apps/a"), { recursive: true });
  await writeFile(join(root, "apps/a/package.json"), JSON.stringify({ name: "a" }));
  const sid = `sess-${Date.now()}-w`;
  const log = await transcript(sid);
  await prepareTaskContext({ root, task: "Check package a", caller: caller(sid) });
  await log.add("pnpm --filter a exec vitest run", 0);
  await writeFile(join(root, "apps/a/index.js"), "export const a = 1;\n");
  await recordValidationEvidence({ root, workingDirectory: ".", kind: "TEST", status: "PASS", name: "pkg", command: "pnpm --filter a exec vitest run", source: "mcp-agent", caller: caller(sid) });
  const view = await computeProjectState(root);
  assert.equal(view.validations.counts.verified, 1);
  const ledger = await readFile(join(root, ".devguard/events/task-events.jsonl"), "utf8");
  assert.match(ledger, /apps\/a\/package\.json/, "the package manifest joins the check's scope");
});
