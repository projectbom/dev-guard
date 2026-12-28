// 0.17.1 — a user decision reaches the work it was said about. In 0.17.0
// every live hold went to every task, first in the list: a resumed PR got five
// decisions and all five were about other work (PartnerFlow, 2026-12-28).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAgentTask } from "../dist/agent-lifecycle.js";
import { checkpointEvent, foldEvents, planCheckpoint, projectFoldedState, readProjectEvents } from "../dist/project-state.js";
import { ensureDevguardWorkspace, recordUserDecision } from "../dist/runtime-state.js";
import { compactVerifiedState } from "../dist/verified-state-view.js";

const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }))));

let serial = 0;
const at = (minute) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
const event = (type, taskId, minute, payload, extra = {}) => ({ schemaVersion: 1, eventId: `ev_${(serial += 1)}`, timestamp: at(minute), type, provenance: "OBSERVED", taskId, lineageId: extra.lineageId ?? taskId, payload });
const started = (id, minute, task, extra = {}) => event("TASK_STARTED", id, minute, { task, ...extra.payload }, extra);
const blocked = (id, minute, blockedOn) => event("TASK_OUTCOME_RECORDED", id, minute, { status: "BLOCKED", blockedOn });
const decided = (id, minute, decisionId, decision, scope, extra = {}) => event("USER_DECISION_RECORDED", id, minute, { decisionId, decision, scope, ...extra.payload }, extra);
const view = (events, now = {}) => projectFoldedState(foldEvents(events), { fingerprints: {}, ...now }, "t");
const ids = (state) => state.activeDecisions.map((entry) => `${entry.decisionId}:${entry.appliesBy}`);

/** Five held, unrelated pieces of work, then PR 127 with its own decisions. */
function partnerflowShape() {
  const events = [
    started("policy", 0, "Set house rules"),
    decided("policy", 1, "no_prod", "Do not write to production data without approval", "PROJECT"),
    decided("policy", 2, "policy_task", "Skip the changelog this once", "TASK")
  ];
  ["Publisher rename", "Platform console login", "Issuance screens", "Device identifier format", "Partner invoices"].forEach((name, index) => {
    const id = `held_${index}`;
    events.push(started(id, 10 + index * 3, `${name} work`), blocked(id, 11 + index * 3, "user sign-in"), decided(id, 12 + index * 3, `hold_${index}`, `${name}: hold`, "LINEAGE", { payload: { parks: [id] } }));
  });
  events.push(
    started("pr", 40, "PR #127 integration, candidate 251e80ae11"),
    decided("pr", 41, "pr_line", "Reuse the evidence of 251e80ae11", "LINEAGE"),
    decided("pr", 42, "pr_task", "Approve this one migration run", "TASK"),
    started("next", 50, "Totally separate gardening", {})
  );
  return events;
}

test("resumed work gets its own decisions and the project's, none of other work's holds; those are counted", () => {
  const events = [...partnerflowShape(), started("resume", 60, "Continue PR #127 with candidate 251e80ae11", { lineageId: "pr", payload: { continues: "pr", continuesBy: "continue-request" } })];
  const state = view(events);
  assert.deepEqual(ids(state).sort(), ["no_prod:project", "pr_line:lineage", "pr_task:lineage"]);
  assert.equal(state.decisions.heldElsewhere, 5);
  assert.equal(state.blockerCounts.parked, 5, "every hold is still in force where it applies");
  const compact = compactVerifiedState(state);
  assert.equal(compact.decisions.length, 3);
  assert.deepEqual(compact.decisionCounts, { applying: 3, showing: 3, heldElsewhere: 5 });
  // The same after a checkpoint.
  const folded = foldEvents(events);
  const reread = foldEvents([checkpointEvent(planCheckpoint(folded, { fingerprints: {} }), { events: events.length })]);
  assert.deepEqual(ids(projectFoldedState(reread, { fingerprints: {} }, "t")), ids(state));
});

test("TASK stays with its task and recorded continuations, LINEAGE with its line, PROJECT with everyone", () => {
  assert.deepEqual(ids(view(partnerflowShape())), ["no_prod:project"], "separate work: only the project's policy");
  // Linked only by an identifier: the line's decision, not the one-task approval.
  const linked = view([...partnerflowShape(), started("linked", 60, "Check 251e80ae11 dashboards")]);
  assert.deepEqual(ids(linked), ["pr_line:linked-work", "no_prod:project"]);
  assert.match(compactVerifiedState(linked).decisions[0], /from linked work/);
  // The held work itself is picked up again.
  const held = view([...partnerflowShape(), started("again", 60, "Publisher rename once more", { payload: { continues: "held_0", continuesBy: "workstream" } })]);
  assert.deepEqual(ids(held), ["hold_0:lineage", "no_prod:project"]);
});

test("project policies are never crowded out by a long line's own decisions", () => {
  const events = [started("p", 0, "Rules")];
  for (let index = 0; index < 4; index += 1) events.push(decided("p", 1 + index, `policy_${index}`, `Policy ${index}`, "PROJECT"));
  events.push(started("work", 10, "Long work"));
  for (let index = 0; index < 12; index += 1) events.push(decided("work", 11 + index, `own_${index}`, `Own ${index}`, "LINEAGE"));
  const compact = compactVerifiedState(view(events));
  assert.equal(compact.decisions.filter((line) => line.includes(", project]")).length, 3);
  assert.deepEqual(compact.decisionCounts, { applying: 16, showing: 6 });
});

test("with several tasks open, a view is for the task that asks, not the one started last", () => {
  const state = view([...partnerflowShape(), started("other", 60, "Other lane"), decided("other", 61, "other_line", "Only for the other lane", "LINEAGE")], { focusTaskId: "pr" });
  assert.deepEqual(ids(state).sort(), ["no_prod:project", "pr_line:task", "pr_task:task"]);
});

test("a decision said in another agent thread is not written onto the open task", async () => {
  const root = await mkdtemp(join(tmpdir(), "dg-decision-"));
  cleanup.push(root);
  await ensureDevguardWorkspace(root);
  const thread = (threadId) => ({ provider: "claude", threadId, source: "test" });
  const { taskId } = await startAgentTask({ root, task: "Work A", caller: thread("a"), channel: "mcp", agent: { provider: "claude", providerSource: "OBSERVED", transport: "mcp-stdio" } });
  await assert.rejects(recordUserDecision({ root, decision: "Approve B's release", caller: thread("b") }), /another agent thread/);
  await recordUserDecision({ root, decision: "House rule", scope: "PROJECT", caller: thread("b") });
  assert.equal((await recordUserDecision({ root, decision: "Approve A's step", scope: "TASK", caller: thread("a") })).taskId, taskId);
  assert.deepEqual((await readProjectEvents(root)).filter((entry) => entry.type === "USER_DECISION_RECORDED").map((entry) => entry.payload.decision), ["House rule", "Approve A's step"]);
});
