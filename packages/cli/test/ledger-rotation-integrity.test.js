// Ledger rotation integrity (P0, 2026-11-17). A real PartnerFlow rotation
// re-seeded the live file with a checkpoint that kept 6 of 10 open tasks and
// 150 of 400 live checks, then deleted the previous generation. Invariant
// pinned here: across any number of rotations, every open task, unresolved
// blocker, check lifecycle, completion status and the Git cursor stay the
// same as a fold of every event ever written (settled history may shrink to
// counts, never change an answer). Small temp fixtures only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  appendProjectEvents,
  compactForCheckpoint,
  computeProjectState,
  currentFileStateFor,
  fingerprintFiles,
  foldEvents,
  parseLedgerText,
  planCheckpoint,
  projectFoldedState,
  readLedgerRotationRecord,
  readProjectEvents,
  resolveLedgerTexts,
  rotateProjectLedger
} from "../dist/project-state.js";
import { applyLedgerRepair, planLedgerRepair } from "../dist/ledger-repair.js";
import { compactVerifiedState, verifiedStateMarkdown } from "../dist/verified-state-view.js";
import { GitObserver } from "../dist/git-observer.js";
import { GitLedgerTail } from "../dist/git-watch.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const DEV_REPO = fileURLToPath(new URL("../../../", import.meta.url));
const sha256 = async (path) => createHash("sha256").update(await readFile(path).catch(() => "<missing>")).digest("hex");
const GUARDED = ["AGENTS.md", "CLAUDE.md", ".devguard/events/task-events.jsonl", ".devguard/events/task-events.jsonl.1", ".devguard/runtime.json"];
const devBefore = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const ROTATE_BYTES = 2 * 1024 * 1024;

async function project() {
  const root = await mkdtemp(join(tmpdir(), "devguard-ledger-"));
  cleanup.push(root);
  await mkdir(join(root, ".devguard/events"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  return { root, ledger: join(root, ".devguard/events/task-events.jsonl") };
}

/** Deterministic, strictly increasing event times. */
function clock(start = Date.UTC(2026, 10, 1, 0, 0)) {
  let ms = start;
  return () => new Date((ms += 1000)).toISOString();
}

function builders(tick) {
  return {
    started: (taskId, task, extra = {}) => ({ type: "TASK_STARTED", provenance: "OBSERVED", taskId, lineageId: taskId, timestamp: tick(), payload: { task, ...extra } }),
    outcome: (taskId, status, extra = {}) => ({ type: "TASK_OUTCOME_RECORDED", provenance: "AGENT_REPORTED", taskId, lineageId: taskId, timestamp: tick(), payload: { status, ...extra } }),
    closed: (taskId, files = []) => ({ type: "TASK_CLOSED", provenance: "OBSERVED", taskId, lineageId: taskId, timestamp: tick(), payload: { taskOwnedChanges: files, taskOwnedCount: files.length, carriedDirtyCount: 0 } }),
    validation: (taskId, name, status, scope, extra = {}) => {
      const timestamp = tick();
      return { type: "VALIDATION_RECORDED", provenance: "OBSERVED", taskId, lineageId: taskId, timestamp, payload: { identity: `${extra.kind ?? "TEST"}::${name}`, kind: extra.kind ?? "TEST", name, status, verification: "MATCHED", scope, binding: extra.binding ?? "BOUND", completedAt: timestamp, ...(extra.command ? { command: extra.command, commandKey: extra.command } : {}) } };
    },
    decision: (taskId, decisionId, decision, extra = {}) => ({ type: "USER_DECISION_RECORDED", provenance: "USER_DECISION", taskId, lineageId: taskId, timestamp: tick(), payload: { decisionId, decision, scope: "PROJECT", ...extra } })
  };
}

/** One ledger line that is not a DevGuard fact (the fold ignores it): pushes the live file past the rotation size. */
const fillerLine = (bytes = ROTATE_BYTES + 64 * 1024) => `${JSON.stringify({ schemaVersion: 1, eventId: `ev_fill_${Math.random().toString(16).slice(2)}`, timestamp: new Date().toISOString(), type: "FILLER_FOR_ROTATION", provenance: "DERIVED", payload: { pad: "x".repeat(bytes) } })}\n`;

/** The projection minus what a checkpoint changes by design (generation time, ledger revision). */
function stable(view) {
  const { generatedAt: _generatedAt, ledger: _ledger, ...rest } = view;
  return rest;
}

const openTasks = (folded) => folded.tasks.filter((task) => !task.closedAt).map((task) => task.taskId).sort();
const gitCursor = (folded) => (folded.git?.worktrees ?? []).map((worktree) => [worktree.key, worktree.cursor?.entryId ?? null, worktree.head ?? null]);

/** Writes events (through the real append path) and remembers them for the reference fold. */
function recorder(root) {
  const all = [];
  return {
    all,
    async append(...events) {
      all.push(...(await appendProjectEvents(root, events)));
    }
  };
}

async function rotate(ledger, root, rec, trigger) {
  await appendFile(ledger, fillerLine());
  await rec.append(trigger);
  const record = await readLedgerRotationRecord(root);
  assert.equal(record?.status, "OK", `rotation completed (${JSON.stringify(record)})`);
}

/** Every fact the ledger holds, judged now, equals the reference fold of every event ever written. */
async function assertSameAsReference(root, all, message) {
  const reference = foldEvents(all);
  const now = await currentFileStateFor(root, reference);
  const rotated = foldEvents(await readProjectEvents(root));
  assert.deepEqual(openTasks(rotated), openTasks(reference), `${message}: open tasks`);
  assert.deepEqual(gitCursor(rotated), gitCursor(reference), `${message}: Git cursor`);
  assert.deepEqual(stable(projectFoldedState(rotated, now, "t")), stable(projectFoldedState(reference, now, "t")), `${message}: projection`);
  return { reference, rotated, now };
}

/** A realistic mix: 10 open tasks first (no outcome, no evidence), then finished work with checks, blockers and a hold. */
async function seed(root, rec, b) {
  for (let index = 0; index < 10; index += 1) await rec.append(b.started(`open_${index}`, `Open task ${index} for module-${index} work`));
  await writeFile(join(root, "src/current.ts"), "export const current = 1;\n");
  await writeFile(join(root, "src/changed.ts"), "export const changed = 1;\n");
  const scoped = async (files) => ({ mode: "SCOPED", files: await fingerprintFiles(root, files) });
  // An old blocker in force (never resolved), and one put on hold by the user.
  await rec.append(b.started("blocked_old", "Deploy gate r07 for cluster-alpha"), b.outcome("blocked_old", "BLOCKED", { blockedOn: "prod approval r07" }), b.closed("blocked_old"));
  await rec.append(b.started("parked_old", "Migration m42 backfill"), b.outcome("parked_old", "STOPPED", { blockedOn: "data owner m42" }), b.closed("parked_old"));
  await rec.append(b.decision("parked_old", "dec_hold", "Hold migration m42 until the owner replies", { parks: ["parked_old"] }));
  // A failure nobody moved past: an unresolved check.
  await rec.append(b.started("failing", "Investigate flaky e2e suite"), b.validation("failing", "e2e-suite", "FAIL", { mode: "WORKTREE" }), b.closed("failing"));
  // Finished work: many per-run checks (settled history), some still CURRENT.
  for (let index = 0; index < 40; index += 1) {
    const id = `done_${index}`;
    await rec.append(b.started(id, `Finished step ${index} of rollout`));
    for (let run = 0; run < 6; run += 1) await rec.append(b.validation(id, `smoke-run-${index}-${run}`, "PASS", { mode: "SESSION" }, { kind: "RUNTIME_SMOKE" }));
    await rec.append(b.validation(id, `unit-${index}`, "PASS", await scoped(index % 2 ? ["src/current.ts"] : ["src/changed.ts"])));
    await rec.append(b.outcome(id, "PASS"), b.closed(id));
  }
  // A recent blocker, still in force.
  await rec.append(b.started("blocked_recent", "Release gate g9 for cluster-beta"), b.outcome("blocked_recent", "BLOCKED", { blockedOn: "security review g9" }), b.closed("blocked_recent"));
  // The changed file moves on: checks that cover it go STALE, the others stay CURRENT.
  await writeFile(join(root, "src/changed.ts"), "export const changed = 2;\n");
}

test("1+2+3+4+5. one rotation: 10 open tasks (no evidence) stay open, blockers/hold/unresolved FAIL/current checks unchanged, completed stays completed", async () => {
  const { root, ledger } = await project();
  const b = builders(clock());
  const rec = recorder(root);
  await seed(root, rec, b);
  const before = foldEvents(await readProjectEvents(root));
  assert.equal(openTasks(before).length, 10);
  await rotate(ledger, root, rec, b.started("trigger", "Trigger rotation"));
  const { rotated, reference, now } = await assertSameAsReference(root, rec.all, "after one rotation");
  // 2: open tasks without any outcome or check are not "nothing": still there, still open.
  for (let index = 0; index < 10; index += 1) {
    const task = rotated.tasks.find((entry) => entry.taskId === `open_${index}`);
    assert.ok(task && !task.closedAt && task.outcomes.length === 0, `open_${index} kept open`);
  }
  const view = projectFoldedState(rotated, now, "t");
  // 4: the in-force blocker, the old one (dormant: 40 unrelated tasks since, still unresolved) and the parked one.
  assert.ok(view.activeBlockers.some((blocker) => blocker.taskId === "blocked_recent" && blocker.lifecycle === "IN_FORCE"));
  assert.ok(view.unknownBlockers.some((blocker) => blocker.taskId === "blocked_old"));
  assert.ok(view.parkedBlockers.some((blocker) => blocker.taskId === "parked_old"));
  // 3: current checks still CURRENT, the unresolved failure still there.
  assert.ok(view.validations.counts.current > 0);
  assert.ok(rotated.validations.some((entry) => entry.name === "e2e-suite" && entry.status === "FAIL" && !entry.supersededBy));
  // 5: completed vs open, and settled history only as counts.
  assert.equal(rotated.tasks.filter((task) => task.closedAt).length <= reference.tasks.filter((task) => task.closedAt).length, true);
  assert.ok(rotated.tasks.filter((task) => task.outcomes.at(-1)?.status === "PASS").every((task) => task.closedAt));
  assert.ok(rotated.validations.length < reference.validations.length, "settled checks retired as counts");
  assert.ok(rotated.retired && rotated.retired.validations.stale + rotated.retired.validations.pointInTime > 0);
  // The checkpoint closes `.1` and names what it covers; the live file starts with its seed copy.
  const rotatedLines = (await readFile(`${ledger}.1`, "utf8")).split("\n").filter(Boolean);
  const checkpoint = JSON.parse(rotatedLines.at(-1));
  assert.equal(checkpoint.type, "STATE_CHECKPOINT");
  assert.ok(checkpoint.payload.covers.lastEventId);
  assert.equal(checkpoint.payload.retention.mode, "COMPACT");
  const liveFirst = JSON.parse((await readFile(ledger, "utf8")).split("\n")[0]);
  assert.equal(liveFirst.type, "STATE_CHECKPOINT", "seed at the live head");
  assert.deepEqual(liveFirst.payload.covers, checkpoint.payload.covers);
  assert.equal((await readLedgerRotationRecord(root)).seed, "WRITTEN");
});

test("6+13. four rotations in a row: state equals the never-rotated fold after each; Handoff state section and prepare state block unchanged", async () => {
  const { root, ledger } = await project();
  const tick = clock();
  const b = builders(tick);
  const rec = recorder(root);
  await seed(root, rec, b);
  for (let round = 0; round < 4; round += 1) {
    // New work between rotations: an open task, a blocker resolved later, a check.
    await rec.append(b.started(`round_${round}`, `Round ${round} follow-up for cluster-alpha`));
    await rec.append(b.validation(`round_${round}`, `round-check-${round}`, "PASS", { mode: "SESSION" }));
    if (round === 2) await rec.append(b.outcome(`round_${round}`, "PASS", { resolves: ["blocked_old"] }));
    await rotate(ledger, root, rec, b.started(`trigger_${round}`, `Rotation trigger ${round}`));
    const { rotated, reference, now } = await assertSameAsReference(root, rec.all, `after rotation ${round + 1}`);
    const viewRotated = projectFoldedState(rotated, now, "t");
    const viewReference = projectFoldedState(reference, now, "t");
    const withoutRevision = (lines) => lines.filter((line) => !line.includes("revision `"));
    assert.deepEqual(withoutRevision(verifiedStateMarkdown(viewRotated, "en-US")), withoutRevision(verifiedStateMarkdown(viewReference, "en-US")), "Handoff state section");
    const { revision: _r1, ...blockRotated } = compactVerifiedState(viewRotated);
    const { revision: _r2, ...blockReference } = compactVerifiedState(viewReference);
    assert.deepEqual(blockRotated, blockReference, "prepare_task_context state block");
  }
  // Bounded on disk: one live file and one rotated generation (≤ rotateBytes of events + one checkpoint).
  const sizes = await Promise.all([stat(ledger).then((info) => info.size).catch(() => 0), stat(`${ledger}.1`).then((info) => info.size)]);
  assert.ok(sizes[0] < ROTATE_BYTES && sizes[1] < 2 * ROTATE_BYTES + 1024 * 1024, `bounded: ${sizes}`);
  const final = foldEvents(await readProjectEvents(root));
  assert.ok(!final.tasks.find((task) => task.taskId === "blocked_old") || final.tasks.find((task) => task.taskId === "blocked_old").blockerClosure?.state === "RESOLVED");
});

async function gitFixture() {
  const { root, ledger } = await project();
  const env = fixtureEnv({ GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_CONFIG_NOSYSTEM: "1" });
  const git = (...args) => execFileAsync("git", args, { cwd: root, env });
  await git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
  return { root, ledger, commit: async (message) => { await git("commit", "-q", "--allow-empty", "-m", message); return (await git("rev-parse", "HEAD")).stdout.trim(); } };
}

const commitLines = async (path, sha) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter((line) => line.includes('"GIT_ACTIVITY_OBSERVED"') && line.includes(sha)).length;

test("7+8+9. Git: the cursor survives rotations, a watch restarted right after a rotation records nothing again, each commit is in the ledger once", async () => {
  const repo = await gitFixture();
  const b = builders(clock(Date.now() - 3_600_000));
  const rec = recorder(repo.root);
  const first = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  await first.poll();
  const shas = [];
  for (let round = 0; round < 3; round += 1) {
    shas.push(await repo.commit(`work ${round}`));
    await first.poll();
    const cursorBefore = gitCursor(foldEvents(await readProjectEvents(repo.root)));
    await rotate(repo.ledger, repo.root, rec, b.started(`trigger_${round}`, `Rotation trigger ${round}`));
    assert.deepEqual(gitCursor(foldEvents(await readProjectEvents(repo.root))), cursorBefore, `8: cursor after rotation ${round + 1}`);
    // 7: a fresh watch (new tail + observer, as after a restart) right after the rotation.
    const restarted = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
    assert.equal((await restarted.poll()).events.length, 0, "nothing re-recorded after the rotation and restart");
  }
  const sha = await repo.commit("after the rotations");
  const fresh = new GitObserver(repo.root, { ledger: new GitLedgerTail(repo.root) });
  const next = await fresh.poll();
  assert.deepEqual(next.events.filter((event) => event.payload.activity === "COMMITS_ADDED").flatMap((event) => event.payload.commits.map((commit) => commit.sha)), [sha]);
  // 9: every commit recorded exactly once across both generations (deleted generations aside, the last two are on disk).
  assert.equal((await commitLines(repo.ledger, sha)) + (await commitLines(`${repo.ledger}.1`, sha)), 1);
  const folded = foldEvents(await readProjectEvents(repo.root));
  assert.equal(folded.git.counts.commits >= shas.length + 1, true);
  assert.equal(new Set(folded.git.seenCommits).size, folded.git.seenCommits.length, "no duplicate in the dedupe set");
});

test("10a. a writer racing the rotation: events appended between the read and the checkpoint, and between the checkpoint and the rename, are both kept", async () => {
  const { root, ledger } = await project();
  const b = builders(clock());
  const rec = recorder(root);
  await seed(root, rec, b);
  await appendFile(ledger, fillerLine());
  const racing = [
    { schemaVersion: 1, eventId: "ev_race_before_checkpoint", timestamp: new Date().toISOString(), type: "TASK_STARTED", provenance: "OBSERVED", taskId: "race_1", lineageId: "race_1", payload: { task: "Written by another process before the checkpoint" } },
    { schemaVersion: 1, eventId: "ev_race_before_rename", timestamp: new Date().toISOString(), type: "TASK_STARTED", provenance: "OBSERVED", taskId: "race_2", lineageId: "race_2", payload: { task: "Written by another process before the rename" } }
  ];
  const { appendFile: realAppend, rename: realRename } = await import("node:fs/promises");
  let injected = false;
  const result = await rotateProjectLedger(root, {
    ops: {
      appendFile: async (path, text) => {
        // Only before the checkpoint write (the seed write after the rename is the second call).
        if (!injected) await realAppend(path, `${JSON.stringify(racing[0])}\n`);
        injected = true;
        await realAppend(path, text);
      },
      rename: async (from, to) => {
        await realAppend(from, `${JSON.stringify(racing[1])}\n`);
        await realRename(from, to);
      }
    }
  });
  assert.equal(result.status, "OK");
  rec.all.push(...racing);
  const { rotated } = await assertSameAsReference(root, rec.all, "racing writers");
  assert.ok(["race_1", "race_2"].every((id) => openTasks(rotated).includes(id)));
  // And one written into the old inode after the rename (a slow writer's open handle).
  await appendFile(`${ledger}.1`, `${JSON.stringify({ ...racing[0], eventId: "ev_race_late", taskId: "race_3", lineageId: "race_3", payload: { task: "Late write into the rotated file" } })}\n`);
  assert.ok(openTasks(foldEvents(await readProjectEvents(root))).includes("race_3"));
});

test("10b. several processes appending through repeated rotations: every event is read exactly once", async () => {
  const { root, ledger } = await project();
  const writers = 3;
  const perWriter = 30;
  const script = (writer) => `
    const { appendFileSync } = await import("node:fs");
    const { appendProjectEvents } = await import(${JSON.stringify(`${DIST}project-state.js`)});
    for (let index = 0; index < ${perWriter}; index += 1) {
      if (index % 10 === 5) appendFileSync(${JSON.stringify(ledger)}, ${JSON.stringify(fillerLine(800 * 1024))});
      await appendProjectEvents(${JSON.stringify(root)}, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "w${writer}_" + index, lineageId: "w${writer}_" + index, payload: { task: "writer ${writer} task " + index } }]);
    }`;
  await Promise.all(Array.from({ length: writers }, (_, writer) => execFileAsync(process.execPath, ["--input-type=module", "-e", script(writer)], { cwd: root, env: fixtureEnv(), timeout: 120_000 })));
  const events = await readProjectEvents(root);
  const started = events.filter((event) => event.type === "TASK_STARTED").map((event) => event.taskId);
  assert.equal(new Set(started).size, started.length, "no event applied twice");
  const folded = foldEvents(events);
  assert.equal(openTasks(folded).length, writers * perWriter, "every task from every writer is open");
  assert.ok((await stat(`${ledger}.1`)).size > 0, "rotations happened");
});

test("11+12. ENOSPC while writing the checkpoint: nothing renamed, state intact, reported; the retry succeeds and loses nothing", async () => {
  const { root, ledger } = await project();
  const b = builders(clock());
  const rec = recorder(root);
  await seed(root, rec, b);
  await appendFile(ledger, fillerLine());
  const liveBefore = await readFile(ledger, "utf8");
  const { appendFile: realAppend } = await import("node:fs/promises");
  const failed = await rotateProjectLedger(root, {
    ops: {
      appendFile: async (path, text) => {
        await realAppend(path, text.slice(0, 4096)); // a torn checkpoint fragment, like a real full disk
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
    }
  });
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.record.reason, "append-failed");
  assert.equal(failed.record.code, "ENOSPC");
  assert.ok((await readFile(ledger, "utf8")).startsWith(liveBefore), "nothing removed from the live file");
  await assert.rejects(stat(`${ledger}.1`), { code: "ENOENT" }, "nothing renamed");
  await assertSameAsReference(root, rec.all, "after the failed checkpoint");
  // Reported where every surface reads state.
  const view = await computeProjectState(root, { write: false });
  assert.equal(view.ledger.rotation?.status, "FAILED");
  assert.equal(view.ledger.rotation?.code, "ENOSPC");
  // The next append does not hammer the full disk again right away...
  await rec.append(b.started("after_failure", "Work recorded after the failed rotation"));
  assert.equal((await readLedgerRotationRecord(root)).at, failed.record.at, "no immediate retry");
  // ...and the event after the torn fragment is intact (own line).
  assert.ok(openTasks(foldEvents(await readProjectEvents(root))).includes("after_failure"));
  // 12: the retry completes and loses nothing.
  const retried = await rotateProjectLedger(root, { force: true });
  assert.equal(retried.status, "OK");
  await assertSameAsReference(root, rec.all, "after the retry");
  assert.equal((await computeProjectState(root, { write: false })).ledger.rotation, undefined, "issue cleared");
});

test("12b. a failed rename leaves the checkpoint waiting; the next attempt only renames (no second checkpoint)", async () => {
  const { root, ledger } = await project();
  const b = builders(clock());
  const rec = recorder(root);
  await seed(root, rec, b);
  await appendFile(ledger, fillerLine());
  const failed = await rotateProjectLedger(root, { ops: { rename: async () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } } });
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.record.reason, "rename-failed");
  await rec.append(b.started("between", "Recorded while the rename was pending"));
  await assertSameAsReference(root, rec.all, "checkpoint waiting in the live file");
  const retried = await rotateProjectLedger(root, { force: true });
  assert.equal(retried.status, "OK");
  const checkpoints = (await readFile(`${ledger}.1`, "utf8")).split("\n").filter((line) => line.includes('"type":"STATE_CHECKPOINT"'));
  assert.equal(checkpoints.length, 1, "the waiting checkpoint was reused");
  await assertSameAsReference(root, rec.all, "after the rename");
});

test("12c. not enough disk: BLOCKED and reported, nothing dropped or renamed; a checkpoint of any size never stops the rotation", async () => {
  const { root, ledger } = await project();
  const b = builders(clock());
  const rec = recorder(root);
  await seed(root, rec, b);
  await appendFile(ledger, fillerLine());
  const lowDisk = await rotateProjectLedger(root, { ops: { freeBytes: async () => 1024 } });
  assert.equal(lowDisk.status, "BLOCKED");
  assert.equal(lowDisk.record.reason, "disk-space");
  await assert.rejects(stat(`${ledger}.1`), { code: "ENOENT" });
  assert.equal((await computeProjectState(root, { write: false })).ledger.rotation?.reason, "disk-space");
  // A blocked rotation is not recomputed on every append (only after more growth).
  await rec.append(b.started("after_block", "Recorded after the blocked rotation"));
  assert.equal((await readLedgerRotationRecord(root)).at, lowDisk.record.at);
  // Open work that cannot be compacted (huge task texts, written by another writer): never trimmed to fit, never a reason to stop.
  for (let index = 0; index < 5; index += 1) {
    const event = { schemaVersion: 1, eventId: `ev_huge_${index}`, ...b.started(`huge_${index}`, `Huge ${index} ${"y".repeat(1024 * 1024)}`) };
    await appendFile(ledger, `${JSON.stringify(event)}\n`);
    rec.all.push(event);
  }
  const large = await rotateProjectLedger(root, { force: true });
  assert.equal(large.status, "OK");
  assert.equal(large.record.oversized, true, "and says that it is large");
  assert.ok(large.record.checkpointBytes > 4 * 1024 * 1024);
  const { rotated } = await assertSameAsReference(root, rec.all, "large checkpoint");
  assert.equal(openTasks(rotated).length, 16);
  assert.equal((await computeProjectState(root, { write: false })).ledger.rotation, undefined);
});

test("planCheckpoint: required state is never traded for size; a pure call retires only deterministic history", () => {
  const b = builders(clock());
  const events = [];
  for (let index = 0; index < 60; index += 1) events.push(b.started(`old_open_${index}`, `Old open ${index}`));
  for (let index = 0; index < 50; index += 1) events.push(b.started(`closed_${index}`, `Closed ${index}`), b.validation(`closed_${index}`, `pit-${index}`, "PASS", { mode: "SESSION" }, { kind: "RUNTIME_SMOKE" }), b.outcome(`closed_${index}`, "PASS"), b.closed(`closed_${index}`));
  const folded = foldEvents(events.map((event, index) => ({ schemaVersion: 1, eventId: `ev_${index}`, ...event })));
  const plan = planCheckpoint(folded);
  assert.equal(plan.mode, "COMPACT");
  assert.equal(openTasks(plan.folded).length, 60, "no cap on open tasks");
  assert.deepEqual(stable(projectFoldedState(plan.folded, { fingerprints: {} }, "t")), stable(projectFoldedState(folded, { fingerprints: {} }, "t")));
  assert.deepEqual(compactForCheckpoint(folded), plan.folded);
});

test("planCheckpoint retires settled UNCERTAIN checks (only closed tasks' later code changes make them uncertain); its own changed files keep it; counts stay whole", () => {
  // PartnerFlow 2026-12-06: 373 of 563 live checks were UNCERTAIN — opaque
  // local scripts after later tasks changed code — and none could retire, so
  // the checkpoint grew to 3.6 MB. History cannot be undone: such a check can
  // never be CURRENT again.
  const b = builders(clock());
  const events = [];
  const check = (taskId, name, files) => b.validation(taskId, name, "PASS", { mode: "SCOPED", files }, { kind: "MANUAL_QA", command: `python3 scripts/${name}.py` });
  events.push(b.started("old", "Old QA"), check("old", "verify-a", { "scripts/verify-a.py": "h1" }), check("old", "verify-b", { "scripts/verify-b.py": "h1", "scripts/notes.txt": "n1" }));
  // Three newer ones: the projection shows only the newest UNCERTAIN checks, and those always stay.
  for (const name of ["verify-c", "verify-d", "verify-e"]) events.push(check("old", name, { [`scripts/${name}.py`]: "h1" }));
  events.push(b.outcome("old", "PASS"), b.closed("old"));
  for (let index = 0; index < 8; index += 1) events.push(b.started(`later_${index}`, `Later ${index}`), b.outcome(`later_${index}`, "PASS"), b.closed(`later_${index}`, [`apps/api/src/m${index}.ts`]));
  // The newest window: enough newer checks that the old ones fall outside it.
  events.push(b.started("recent", "Recent work"));
  for (let index = 0; index < 160; index += 1) events.push(b.validation("recent", `unit-${index}`, "PASS", { mode: "SESSION" }));
  events.push(b.outcome("recent", "PASS"), b.closed("recent"));
  const folded = foldEvents(events.map((event, index) => ({ schemaVersion: 1, eventId: `ev_${index}`, ...event })));
  // Now: verify-a's own file is unchanged (uncertain only through later code changes);
  // verify-b's sibling notes.txt changed (its own data — could change back).
  const now = { fingerprints: { "scripts/verify-a.py": "h1", "scripts/verify-b.py": "h1", "scripts/notes.txt": "n2", "scripts/verify-c.py": "h1", "scripts/verify-d.py": "h1", "scripts/verify-e.py": "h1" } };
  const before = projectFoldedState(folded, now, "t");
  assert.equal(before.validations.counts.uncertain, 5);
  const shownBefore = before.validations.uncertain.map((entry) => entry.identity);
  assert.deepEqual(shownBefore, ["MANUAL_QA::verify-e", "MANUAL_QA::verify-d", "MANUAL_QA::verify-c"]);

  const plan = planCheckpoint(folded, now);
  assert.equal(plan.mode, "COMPACT");
  const kept = plan.folded.validations.map((entry) => entry.name);
  assert.ok(!kept.includes("verify-a"), "settled UNCERTAIN retired");
  assert.ok(kept.includes("verify-b"), "UNCERTAIN through its own changed files is kept");
  assert.equal(plan.retired.validations.uncertain, 1);
  const after = projectFoldedState(plan.folded, now, "t");
  assert.equal(after.validations.counts.uncertain, before.validations.counts.uncertain, "retired checks still count");
  assert.deepEqual(after.validations.uncertain.map((entry) => entry.identity), shownBefore, "the shown checks are untouched");
  // A second checkpoint over the first adds nothing twice.
  const again = planCheckpoint(foldEvents([{ schemaVersion: 1, eventId: "cp", timestamp: "2026-12-01T00:00:00.000Z", type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: plan.folded } }]), now);
  assert.equal(projectFoldedState(again.folded, now, "t").validations.counts.uncertain, before.validations.counts.uncertain);
});

test("replay: the synthetic ledger fixture projects the same after a checkpoint", async () => {
  const fixture = JSON.parse(await readFile(fileURLToPath(new URL("./fixtures-replay-state.json", import.meta.url)), "utf8"));
  const folded = foldEvents(fixture);
  const plan = planCheckpoint(folded);
  assert.notEqual(plan.mode, "FULL");
  const restored = foldEvents([{ schemaVersion: 1, eventId: "cp", timestamp: new Date().toISOString(), type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: plan.folded } }]);
  assert.deepEqual(stable(projectFoldedState(restored, { fingerprints: {} }, "t")), stable(projectFoldedState(folded, { fingerprints: {} }, "t")));
  assert.deepEqual(openTasks(restored), openTasks(folded));
});

// --- pre-0.13 ledgers ---------------------------------------------------------------

/** The old layout: `.1` with the original events, a live file re-seeded with a lossy checkpoint (here: the 4 oldest open tasks dropped). */
async function legacyLedger({ pad = 0 } = {}) {
  const { root, ledger } = await project();
  const b = builders(clock());
  const events = [];
  for (let index = 0; index < 10; index += 1) events.push(b.started(`open_${index}`, `Open ${index}${index === 9 && pad ? ` ${"p".repeat(pad)}` : ""}`));
  for (let index = 0; index < 35; index += 1) events.push(b.started(`done_${index}`, `Done ${index}`), b.outcome(`done_${index}`, "PASS"), b.closed(`done_${index}`));
  const stamped = events.map((event, index) => ({ schemaVersion: 1, eventId: `ev_legacy_${index}`, ...event }));
  await writeFile(`${ledger}.1`, stamped.map((event) => JSON.stringify(event)).join("\n") + "\n");
  const lossy = foldEvents(stamped);
  lossy.tasks = lossy.tasks.filter((task) => !["open_0", "open_1", "open_2", "open_3"].includes(task.taskId));
  await writeFile(ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_legacy_cp", timestamp: new Date().toISOString(), type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded: lossy } })}\n`);
  return { root, ledger, b };
}

test("legacy read path is unchanged: a pre-0.13 live checkpoint reads exactly as before", async () => {
  const { root } = await legacyLedger();
  assert.equal(openTasks(foldEvents(await readProjectEvents(root))).length, 6, "reads what the old checkpoint says (no silent repair on read)");
  const live = parseLedgerText(await readFile(join(root, ".devguard/events/task-events.jsonl"), "utf8"));
  assert.deepEqual(resolveLedgerTexts("", live.map((event) => JSON.stringify(event)).join("\n")), live);
});

test("repair: dry run shows the 4 recoverable open tasks; apply appends one checkpoint (nothing deleted); a second run is a no-op; a changed ledger is refused", async () => {
  const { root, ledger } = await legacyLedger();
  const liveBefore = await readFile(ledger, "utf8");
  const rotatedBefore = await readFile(`${ledger}.1`, "utf8");
  const plan = await planLedgerRepair(root);
  assert.equal(plan.needed, true);
  assert.deepEqual(plan.restoredOpenTasks.map((task) => task.taskId).sort(), ["open_0", "open_1", "open_2", "open_3"]);
  assert.equal(plan.before.openTasks.length, 6);
  assert.equal(plan.after.openTasks.length, 10);
  assert.equal(plan.preservesRefold, true);
  assert.equal(await readFile(ledger, "utf8"), liveBefore, "a dry run writes nothing");
  // Refused when the ledger moved on after the dry run.
  const changed = await applyLedgerRepair(root, { live: "0".repeat(64), rotated: plan.files.rotated.sha256 });
  assert.equal(changed.status, "CHANGED");
  const applied = await applyLedgerRepair(root, { live: plan.files.live.sha256, rotated: plan.files.rotated.sha256 });
  assert.equal(applied.status, "APPLIED");
  const liveAfter = await readFile(ledger, "utf8");
  assert.ok(liveAfter.startsWith(liveBefore), "only appended");
  assert.equal(liveAfter.split("\n").filter(Boolean).length, 2);
  assert.equal(await readFile(`${ledger}.1`, "utf8"), rotatedBefore, ".1 untouched");
  assert.equal(openTasks(foldEvents(await readProjectEvents(root))).length, 10);
  const again = await planLedgerRepair(root);
  assert.equal(again.needed, false, "idempotent");
  const second = await applyLedgerRepair(root, { live: again.files.live.sha256, rotated: again.files.rotated.sha256 });
  assert.equal(second.status, "NOT_NEEDED");
  assert.equal(await readFile(ledger, "utf8"), liveAfter);
});

test("legacy safety net: the first 0.13 rotation of a pre-0.13 ledger refolds `.1` before deleting it", async () => {
  const { root, ledger, b } = await legacyLedger();
  await appendFile(ledger, fillerLine());
  await appendProjectEvents(root, [b.started("trigger", "Trigger")]);
  const record = await readLedgerRotationRecord(root);
  assert.equal(record.status, "OK");
  assert.equal(record.source, "REFOLDED_ROTATED");
  assert.equal(openTasks(foldEvents(await readProjectEvents(root))).length, 11, "the 4 dropped tasks are back, plus the trigger");
});

test("repair leaves no rotation due: the live file is past 2 MiB only by checkpoints, so the next appends neither rotate nor delete the original `.1`", async () => {
  // Like PartnerFlow: a 1.17 MB legacy head checkpoint + a 0.93 MB repair checkpoint > 2 MiB raw.
  const { root, ledger, b } = await legacyLedger({ pad: 1_100_000 });
  const rotatedBefore = await readFile(`${ledger}.1`, "utf8");
  const plan = await planLedgerRepair(root);
  const applied = await applyLedgerRepair(root, { live: plan.files.live.sha256, rotated: plan.files.rotated.sha256 });
  assert.equal(applied.status, "APPLIED");
  assert.ok((await stat(ledger)).size > ROTATE_BYTES, `raw live size past the threshold (${(await stat(ledger)).size})`);
  for (let index = 0; index < 5; index += 1) await appendProjectEvents(root, [b.started(`after_${index}`, `After repair ${index}`)]);
  assert.equal(await readLedgerRotationRecord(root), undefined, "no rotation was attempted");
  assert.equal(await readFile(`${ledger}.1`, "utf8"), rotatedBefore, "the original `.1` is untouched");
  assert.equal(openTasks(foldEvents(await readProjectEvents(root))).length, 15, "10 restored + 5 new open tasks");
  // The budget is the events after the last checkpoint: 2 MiB of them do rotate.
  await appendFile(ledger, fillerLine());
  await appendProjectEvents(root, [b.started("after_fill", "After the filler")]);
  assert.equal((await readLedgerRotationRecord(root))?.status, "OK");
  assert.equal(openTasks(foldEvents(await readProjectEvents(root))).length, 16);
});

// --- a pre-0.13 build (a long-running MCP server started before the upgrade) ------------

/** v0.12's read rule, verbatim: the live file's last checkpoint + every other live event; without one, `.1` from its last checkpoint + live. */
function v012FromLastCheckpoint(events) {
  let index = -1;
  for (let cursor = events.length - 1; cursor >= 0; cursor -= 1) if (events[cursor].type === "STATE_CHECKPOINT") { index = cursor; break; }
  if (index < 0) return events;
  return [events[index], ...events.filter((event, cursor) => cursor !== index && event.type !== "STATE_CHECKPOINT")];
}
function v012Read(liveText, rotatedText) {
  const live = parseLedgerText(liveText);
  if (live.some((event) => event.type === "STATE_CHECKPOINT")) return v012FromLastCheckpoint(live);
  return [...v012FromLastCheckpoint(parseLedgerText(rotatedText)), ...live];
}
/** v0.12's checkpoint compaction, verbatim (lossy: the 30 newest tasks, live blockers, referenced tasks). */
function v012Compact(folded) {
  const validations = folded.validations.filter((entry) => !entry.supersededBy).slice(-150);
  const decisions = [...folded.decisions.filter((entry) => !entry.supersededBy), ...folded.decisions.filter((entry) => entry.supersededBy).slice(-10)];
  const referenced = new Set([...validations.map((entry) => entry.taskId), ...decisions.map((entry) => entry.taskId)]);
  const recent = new Set(folded.tasks.slice(-30).map((task) => task.taskId));
  const liveBlocker = (task) => !task.outcomeSupersededBy && ["BLOCKED", "STOPPED"].includes(task.outcomes.at(-1)?.status ?? "");
  const tasks = folded.tasks.filter((task) => recent.has(task.taskId) || liveBlocker(task) || referenced.has(task.taskId)).map((task) => ({ ...task, outcomes: task.outcomes.slice(-1) }));
  return { ...folded, tasks, validations, decisions, commands: folded.commands.slice(-20) };
}
/** v0.12's rotation, verbatim: rename live → `.1`, then a checkpoint of `.1` (from its last checkpoint) at the head of the new live file. */
async function v012Rotate(ledger) {
  await rename(ledger, `${ledger}.1`);
  const folded = v012Compact(foldEvents(v012FromLastCheckpoint(parseLedgerText(await readFile(`${ledger}.1`, "utf8")))));
  await appendFile(ledger, `${JSON.stringify({ schemaVersion: 1, eventId: "ev_v012_cp", timestamp: new Date().toISOString(), type: "STATE_CHECKPOINT", provenance: "DERIVED", payload: { folded } })}\n`);
}

test("old build vs the new layout: the seed at the live head gives a v0.12 reader the full state, and a v0.12 rotation of it never folds from empty — the next rotation of this build recovers everything", async () => {
  const { root, ledger } = await project();
  const b = builders(clock());
  const rec = recorder(root);
  await seed(root, rec, b);
  await rotate(ledger, root, rec, b.started("trigger_1", "First rotation"));
  await rec.append(b.started("after_rotation", "Recorded after the rotation"));
  const reference = foldEvents(rec.all);
  // A v0.12 process reads: the seed governs its view.
  const liveText = await readFile(ledger, "utf8");
  const rotatedText = await readFile(`${ledger}.1`, "utf8");
  assert.equal(parseLedgerText(liveText)[0].type, "STATE_CHECKPOINT", "the live file starts with the seed");
  assert.deepEqual(openTasks(foldEvents(v012Read(liveText, rotatedText))), openTasks(reference), "v0.12 reader: every open task");
  // Without the seed, its rotation would fold this generation from EMPTY (everything before it gone).
  const unseeded = parseLedgerText(liveText).filter((event) => event.type !== "STATE_CHECKPOINT");
  assert.ok(foldEvents(v012FromLastCheckpoint(unseeded)).tasks.length < 5, "why the seed exists");
  // A v0.12 rotation happens (its own 2 MiB rule): lossy as v0.12 always was, but from the seed.
  await appendFile(ledger, fillerLine());
  await v012Rotate(ledger);
  const v012Folded = foldEvents(v012Read(await readFile(ledger, "utf8"), await readFile(`${ledger}.1`, "utf8")));
  assert.ok(v012Folded.tasks.length >= 30, "v0.12 kept its usual window, not an empty fold");
  // This build's next rotation refolds `.1` (legacy head) and loses nothing.
  await rotate(ledger, root, rec, b.started("trigger_2", "Rotation by this build"));
  assert.equal((await readLedgerRotationRecord(root)).source, "REFOLDED_ROTATED");
  await assertSameAsReference(root, rec.all, "after a v0.12 rotation and a 0.13 rotation");
});

test("15. the developer checkout is untouched by this file", async () => {
  const devAfter = await Promise.all(GUARDED.map((name) => sha256(join(DEV_REPO, name))));
  assert.deepEqual(devAfter, devBefore);
});

test("0.15: tasks closed by `ledger reconcile` are never reopened by a rotation; untouched open tasks stay open", async () => {
  const { root, ledger } = await project();
  const tick = clock();
  const b = builders(tick);
  const rec = recorder(root);
  await seed(root, rec, b);
  const reconcile = (taskId, state) => ({ type: "TASK_RECONCILED", provenance: "DERIVED", taskId, lineageId: taskId, timestamp: tick(), payload: { state, reason: "fixture: no activity, never closed" } });
  await rec.append(reconcile("open_0", "ABANDONED"), reconcile("open_1", "INTERRUPTED"));
  await rotate(ledger, root, rec, b.started("trigger", "Trigger rotation"));
  const { rotated } = await assertSameAsReference(root, rec.all, "after reconciliation and a rotation");
  // A reconciled task is settled history: a rotation may retire it (as counts), but never reopens it.
  for (const [taskId, state] of [["open_0", "ABANDONED"], ["open_1", "INTERRUPTED"]]) {
    assert.ok(!openTasks(rotated).includes(taskId), `${taskId} never reopened`);
    const task = rotated.tasks.find((entry) => entry.taskId === taskId);
    if (task) assert.equal(task.reconciled?.state, state, `${taskId} kept with its label`);
  }
  assert.equal(openTasks(rotated).length, 8 + 1, "open_2…open_9 and the trigger stay open");
});
