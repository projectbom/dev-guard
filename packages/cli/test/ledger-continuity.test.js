// 0.17.1 — the ledger keeps rotating. 0.17.0 refused every rotation once the
// checkpoint passed 4 MiB, so the live file grew without end (PartnerFlow,
// 2026-12-28). A rotation is no longer refused for size, finished detail
// leaves the checkpoint only when it cannot change an answer, and the
// generation it replaces is archived byte for byte instead of deleted.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readdir, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { archiveGeneration, ledgerArchiveWarning, LEDGER_ARCHIVE_WARN, readLedgerArchive, summarizeLedgerArchive } from "../dist/ledger-archive.js";
import { compactVerifiedState, verifiedStateMarkdown } from "../dist/verified-state-view.js";
import { runLedger } from "../dist/ledger-repair.js";
import { appendProjectEvents, checkpointEvent, computeProjectState, currentFileStateFor, foldEvents, planCheckpoint, planRotationCheckpoint, projectFoldedState, readLedgerRotationRecord, readProjectEvents, rotateProjectLedger } from "../dist/project-state.js";
import { scanDevguardPrivacy } from "../dist/privacy-scan.js";
import { fixtureEnv } from "./support/fixture-env.js";
import { largeLedgerEvents, writeLargeLedger } from "./support/large-ledger.js";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const MiB = 1024 * 1024;
const cleanup = [];
after(() => Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined))));
const project = async () => {
  const root = await mkdtemp(join(tmpdir(), "dg-continuity-"));
  cleanup.push(root);
  return { root, ledger: join(root, ".devguard/events/task-events.jsonl") };
};
const sha = (data) => createHash("sha256").update(data).digest("hex");
const filler = (bytes = 2 * MiB + 4096) => `${JSON.stringify({ schemaVersion: 1, eventId: `ev_fill_${Math.random()}`, timestamp: new Date().toISOString(), type: "FILLER", provenance: "DERIVED", payload: { pad: "x".repeat(bytes) } })}\n`;
const open = (folded) => folded.tasks.filter((task) => !task.closedAt).map((task) => task.taskId).sort();
const failures = (folded) => folded.validations.filter((entry) => entry.status !== "PASS" && !entry.supersededBy).map((entry) => entry.identity).sort();
const facts = (folded, now) => {
  const { generatedAt: _g, ledger: _l, ...view } = projectFoldedState(folded, now, "t");
  return { ...view, open: open(folded), failures: failures(folded), decisions: folded.decisions.map((entry) => entry.decisionId).sort(), decisionCounts: view.decisions };
};
const archives = async (ledger) => {
  const all = [];
  for await (const entry of readLedgerArchive(ledger)) all.push(entry);
  return all;
};

test("a checkpoint past 4 MiB: the rotation completes, every answer stays, no decision, open task, failure or valid check leaves", async () => {
  const { root, ledger } = await project();
  const events = await writeLargeLedger(ledger);
  const before = foldEvents(await readProjectEvents(root));
  const now = await currentFileStateFor(root, before);
  // The record 0.17.0 left behind: it must not hold the first rotation back.
  await writeFile(`${ledger}.rotation.json`, JSON.stringify({ status: "BLOCKED", reason: "checkpoint-too-large", at: new Date().toISOString(), liveBytes: (await stat(ledger)).size }));
  assert.ok(Buffer.byteLength(JSON.stringify(before)) > 4 * MiB, "the fixture is as large as the real one");
  const [added] = await appendProjectEvents(root, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "next", lineageId: "next", payload: { task: "zz" } }]);
  const record = await readLedgerRotationRecord(root);
  assert.equal(record.status, "OK", JSON.stringify(record));
  assert.equal(record.oversized, undefined);
  assert.ok((await stat(ledger)).size < 4 * MiB);
  const expected = foldEvents([...events, added]);
  assert.deepEqual(facts(foldEvents(await readProjectEvents(root)), now), facts(expected, now));
  assert.equal((await computeProjectState(root, { write: false })).ledger.rotation, undefined);
});

test("only past the target do old passed checks of closed tasks leave, counted as archived; work state is judged after reading back", async () => {
  const { root } = await project();
  // Old checks that are still valid (a lint of one unchanged file): nothing but size could ever move them out.
  let ms = Date.UTC(2026, 9, 1);
  const valid = Array.from({ length: 260 }, (_, index) => {
    const id = `old_${index}`;
    const event = (type, payload, provenance = "OBSERVED") => ({ schemaVersion: 1, eventId: `ev_${id}_${type}`, timestamp: new Date((ms += 20_000)).toISOString(), type, provenance, taskId: id, lineageId: id, payload });
    return [
      event("TASK_STARTED", { task: `Omega${index} tool${index}` }),
      event("VALIDATION_RECORDED", { identity: `LINT::o${index}`, kind: "LINT", name: `o${index}`, status: "PASS", verification: "MATCHED", binding: "BOUND", completedAt: new Date(ms).toISOString(), command: `eslint tools/tool-${index}.js`, commandKey: `o${index}`, summary: "s".repeat(200), scope: { mode: "SCOPED", files: { [`tools/tool-${index}.js`]: "-" } } }),
      event("TASK_OUTCOME_RECORDED", { status: "PASS" }, "AGENT_REPORTED"),
      event("TASK_CLOSED", { taskOwnedChanges: [], taskOwnedCount: 0, carriedDirtyCount: 0 })
    ];
  }).flat();
  const folded = foldEvents([...valid, ...largeLedgerEvents()]);
  const now = await currentFileStateFor(root, folded);
  const compact = planCheckpoint(folded, now);
  const plan = planRotationCheckpoint(folded, now, Buffer.byteLength(JSON.stringify(compact.folded)) - 20_000);
  assert.equal(planRotationCheckpoint(folded, now, 1000).mode, "COMPACT", "a target that cannot be met costs no valid check");
  assert.equal(plan.mode, "ARCHIVED");
  const [a, b] = [folded, foldEvents([checkpointEvent(plan, { events: 1 })])].map((state) => ({ state, view: projectFoldedState(state, now, "t") }));
  for (const key of ["task", "outcome", "activeBlockers", "blockerCounts", "parkedBlockers", "unknownBlockers", "activeDecisions", "decisions", "nextIntent"]) assert.deepEqual(b.view[key], a.view[key], key);
  assert.deepEqual([open(b.state), failures(b.state), b.state.decisions.length], [open(a.state), failures(a.state), a.state.decisions.length]);
  assert.ok(b.view.validations.counts.archived > 0);
  assert.equal(b.view.validations.counts.current + b.view.validations.counts.archived, a.view.validations.counts.current, "archived ones are counted, and not offered as current evidence");
  assert.ok(JSON.stringify(plan.folded).length < JSON.stringify(compact.folded).length);
});

test("every replaced generation is archived byte for byte; a failed archive stops the rotation with nothing changed", async () => {
  const { root, ledger } = await project();
  await writeLargeLedger(ledger, { tasks: 60 });
  const generations = [];
  for (let round = 0; round < 4; round += 1) {
    await appendFile(ledger, filler());
    const replaced = await readFile(`${ledger}.1`).catch(() => undefined);
    if (replaced) generations.push(sha(replaced));
    if (round === 2) {
      const [live, rotated] = [await readFile(ledger), await readFile(`${ledger}.1`)];
      const failed = await rotateProjectLedger(root, { force: true, ops: { archive: async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } } });
      assert.deepEqual([failed.status, failed.record.reason, failed.record.code], ["FAILED", "archive-failed", "ENOSPC"]);
      assert.ok(live.equals(await readFile(ledger)) && rotated.equals(await readFile(`${ledger}.1`)), "both files untouched");
    }
    assert.equal((await rotateProjectLedger(root, { force: true })).status, "OK");
  }
  const kept = await archives(ledger);
  assert.deepEqual(kept.map((entry) => sha(entry.text)).sort(), generations.sort());
  assert.ok(kept.every((entry) => entry.intact));
  // Archiving the same generation again writes nothing; a damaged copy is noticed and replaced.
  const again = await archiveGeneration(ledger, Buffer.from(kept[0].text), kept[0].file.slice(12, 28).replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
  assert.deepEqual([again.existing, (await archives(ledger)).length], [true, kept.length]);
  await writeFile(join(root, ".devguard/events/archive", kept[0].file), "damaged");
  assert.equal((await archives(ledger)).find((entry) => entry.file === kept[0].file).intact, false);
});

test("SIGKILL at every step of a rotation: a restart reads the same state, rotates on, and no event is lost or read twice", async () => {
  for (const step of ["archive", "archived", "checkpoint", "appended", "renamed", "seed-torn"]) {
    const { root, ledger } = await project();
    const events = await writeLargeLedger(ledger, { tasks: 80 });
    await writeFile(`${ledger}.1`, `${JSON.stringify({ ...events[0], eventId: "ev_older", timestamp: "2026-11-01T00:00:00.000Z", taskId: "older", lineageId: "older", payload: { task: "older open work" } })}\n`);
    await appendFile(ledger, filler());
    const before = foldEvents(await readProjectEvents(root));
    const now = await currentFileStateFor(root, before);
    const expected = facts(before, now);
    const script = `
      import { appendFile, rename, writeFile, mkdir } from "node:fs/promises";
      const { rotateProjectLedger } = await import(${JSON.stringify(`${DIST}project-state.js`)});
      const { archiveGeneration } = await import(${JSON.stringify(`${DIST}ledger-archive.js`)});
      const step = ${JSON.stringify(step)}; let appends = 0;
      const die = async () => { process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); };
      await rotateProjectLedger(${JSON.stringify(root)}, { force: true, ops: {
        archive: async (path, content, at) => {
          if (step === "archive") { await mkdir(${JSON.stringify(join(root, ".devguard/events/archive"))}, { recursive: true }); await writeFile(${JSON.stringify(join(root, ".devguard/events/archive/half.tmp"))}, content.subarray(0, 10)); await die(); }
          const kept = await archiveGeneration(path, content, at);
          if (step === "archived") await die();
          return kept;
        },
        appendFile: async (path, text) => {
          appends += 1;
          if (step === "checkpoint" && appends === 1) { await appendFile(path, text.slice(0, 5000)); await die(); }
          if (step === "seed-torn" && appends === 2) { await appendFile(path, text.slice(0, 5000)); await die(); }
          await appendFile(path, text);
          if (step === "appended" && appends === 1) await die();
        },
        rename: async (from, to) => { await rename(from, to); if (step === "renamed") await die(); }
      } });`;
    const signal = await new Promise((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script], { env: fixtureEnv(), stdio: "ignore" }).on("exit", (_code, name) => resolve(name)));
    assert.equal(signal, "SIGKILL", step);
    assert.deepEqual(facts(foldEvents(await readProjectEvents(root)), now), expected, `${step}: state after the crash`);

    // The dead process left its lock; it goes stale, work goes on, the next rotation completes.
    await rm(`${ledger}.rotate.lock`, { force: true });
    const [added] = await appendProjectEvents(root, [{ type: "TASK_STARTED", provenance: "OBSERVED", taskId: "after_crash", lineageId: "after_crash", payload: { task: "qq" } }]);
    await appendFile(ledger, filler());
    const next = await rotateProjectLedger(root, { force: true });
    assert.equal(next.status, "OK", `${step}: ${JSON.stringify(next)}`);
    const reference = foldEvents([...(await Promise.resolve([{ ...events[0], eventId: "ev_older", timestamp: "2026-11-01T00:00:00.000Z", taskId: "older", lineageId: "older", payload: { task: "older open work" } }])), ...events, added]);
    assert.deepEqual(facts(foldEvents(await readProjectEvents(root)), now), facts(reference, now), `${step}: state after the next rotation`);
    const kept = (await archives(ledger)).filter((entry) => entry.intact).map((entry) => entry.text).join("");
    assert.equal(kept.split('"ev_older"').length - 1, 1, `${step}: the oldest generation is archived once`);
  }
});

test("a rotation that lost its lock to another process steps back instead of replacing the new generation", async () => {
  const { root, ledger } = await project();
  await writeLargeLedger(ledger, { tasks: 40 });
  await appendFile(ledger, filler());
  await writeFile(`${ledger}.1`, "{}\n");
  let nested;
  const outer = await rotateProjectLedger(root, {
    force: true,
    ops: {
      archive: async (path, content, at) => {
        if (!nested) {
          await rm(`${ledger}.rotate.lock`); // reclaimed as stale
          nested = await rotateProjectLedger(root, { force: true });
        }
        return archiveGeneration(path, content, at);
      }
    }
  });
  assert.equal(nested.status, "OK");
  assert.equal(outer.status, "BUSY");
  assert.ok((await readFile(`${ledger}.1`, "utf8")).includes('"ev_000001"'), "the other rotation's generation is still there");
  assert.equal(open(foldEvents(await readProjectEvents(root))).length, 2);
});

test("privacy scan reads archived generations too", async () => {
  const { root, ledger } = await project();
  await writeLargeLedger(ledger, { tasks: 5 });
  await archiveGeneration(ledger, Buffer.from(`${JSON.stringify({ note: "owner someone.real@company-example.com" })}\n`), "2026-12-01T00:00:00.000Z");
  const scan = await scanDevguardPrivacy(root);
  assert.ok(scan.files.some((file) => file.path.startsWith(".devguard/events/archive/")), JSON.stringify(scan.files));
  assert.equal((await readdir(join(root, ".devguard/events/archive"))).length, 1);
});

test("the archive's size and growth are reported to the user; nothing is ever deleted", async () => {
  const { root, ledger } = await project();
  await appendProjectEvents(root, [{ type: "TASK_OUTCOME_RECORDED", provenance: "AGENT_REPORTED", taskId: "t", payload: { status: "PASS" } }]);
  assert.equal(await ledgerArchiveWarning(ledger), undefined, "no archive yet");
  await archiveGeneration(ledger, Buffer.from("one\n"), "2026-01-01T00:00:00Z");
  assert.equal(await ledgerArchiveWarning(ledger), undefined);
  assert.equal((await computeProjectState(root, { write: false })).ledger.archive, undefined);

  // A sparse file stands in for many generations.
  const dir = join(ledger, "..", "archive");
  const big = join(dir, `task-events.20260101T000000Z.${"a".repeat(64)}.jsonl.gz`);
  await writeFile(big, "");
  await truncate(big, LEDGER_ARCHIVE_WARN.recentBytes);
  assert.deepEqual((await ledgerArchiveWarning(ledger)).reasons, ["GROWTH"]);
  const old = new Date(Date.now() - 30 * 86_400_000);
  await utimes(big, old, old);
  assert.equal(await ledgerArchiveWarning(ledger), undefined, "old and not large");
  await truncate(big, LEDGER_ARCHIVE_WARN.totalBytes);
  await utimes(big, old, old);
  assert.deepEqual((await ledgerArchiveWarning(ledger)).reasons, ["SIZE"]);

  const before = await readdir(dir);
  const view = await computeProjectState(root, { write: false });
  assert.match(compactVerifiedState(view).storageWarning, /Tell the user: Ledger archive size: .*2 file\(s\), 64\.0 MiB.*never deletes/);
  assert.match(verifiedStateMarkdown(view, "ko-KR").join("\n"), /원장 보관본 용량 경고: .*64\.0 MiB/);
  const printed = [];
  const log = console.log;
  console.log = (line) => printed.push(line);
  try {
    await runLedger(root, []);
  } finally {
    console.log = log;
  }
  assert.ok(printed.some((line) => /WARNING:.*64\.0 MiB/.test(line)));
  assert.deepEqual(await readdir(dir), before);
  assert.equal((await summarizeLedgerArchive(ledger)).generations, 2);
});
