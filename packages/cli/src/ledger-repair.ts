/**
 * Ledger integrity: `dev-guard ledger` (read-only status) and
 * `dev-guard ledger repair [--apply]`.
 *
 * A pre-0.13 rotation re-seeded the live file with a checkpoint built by a
 * lossy compaction (open tasks without evidence and older live checks
 * dropped by count). Until the next rotation, `.1` still holds the original
 * events. A repair refolds `.1` (+ the live events) and appends ONE new
 * checkpoint that covers the whole ledger — nothing is deleted, truncated or
 * rewritten, and no event is invented. The default is a dry run; `--apply`
 * re-checks under the rotation lock that both files are byte-identical to
 * what was planned. Running it again finds nothing to repair (idempotent).
 */
import { createHash } from "node:crypto";
import { readFile, stat, unlink } from "node:fs/promises";
import { PROJECT_CHECKPOINT_MAX_BYTES, PROJECT_EVENTS_RETENTION, ROTATED_SUFFIX, acquireRotateLock } from "./artifact-retention.js";
import { appendTextFile, fromRoot } from "./fs.js";
import { describeArchiveWarning, ledgerArchiveWarning, summarizeLedgerArchive } from "./ledger-archive.js";
import { devguardPaths } from "./paths.js";
import {
  checkpointEvent,
  completeLedgerEvents,
  currentFileStateFor,
  foldEvents,
  planCheckpoint,
  projectFoldedState,
  readLedgerRotationRecord,
  resolveLedgerTexts,
  type CurrentFileState,
  type FoldedState,
  type LedgerRotationRecord,
  type ProjectStateView,
  type RetiredHistory
} from "./project-state.js";
import { verifiedStateMarkdown } from "./verified-state-view.js";
import { applyProjectReconciliation, planProjectReconciliation, printReconcilePlan } from "./task-reconcile.js";

export interface LedgerFileInfo {
  bytes: number;
  sha256: string;
}

export interface LedgerStateSummary {
  tasks: number;
  openTasks: string[];
  liveValidations: number;
  unresolvedFailures: number;
  validationCounts: ProjectStateView["validations"]["counts"];
  blockerCounts: ProjectStateView["blockerCounts"];
  blockersInForce: string[];
  outcome: string | null;
  nextIntent: string | null;
  /** Git Observer read-through position per worktree (key → reflog entry id). */
  gitCursor: Record<string, string>;
  seenCommits: number;
  /** The Verified Project State section Handoff / Quality Report render. */
  handoffSection: string[];
}

export interface LedgerRepairPlan {
  needed: boolean;
  reason: string;
  files: { live: LedgerFileInfo; rotated: LedgerFileInfo };
  before: LedgerStateSummary;
  after: LedgerStateSummary;
  /** Open tasks the repair brings back (in `.1`, missing from the current projection). */
  restoredOpenTasks: Array<{ taskId: string; task: string; startedAt: string; lastChangedAt: string; continues?: string; outcome?: string; validations: number }>;
  checkpointBytes: number;
  mode: string;
  retired: RetiredHistory;
  /** The repaired projection equals the full refold's (the repair loses nothing that is still held). */
  preservesRefold: boolean;
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function summarize(folded: FoldedState, now: CurrentFileState): LedgerStateSummary {
  const view = projectFoldedState(folded, now, "1970-01-01T00:00:00.000Z");
  const live = folded.validations.filter((entry) => !entry.supersededBy);
  const ended = (taskId: string | undefined) => {
    const task = folded.tasks.find((entry) => entry.taskId === taskId);
    return task?.outcomes.at(-1)?.status === "PASS" || Boolean(task?.outcomeSupersededBy);
  };
  const { generatedAt: _g, ledger: _l, ...stable } = view;
  return {
    tasks: folded.tasks.length,
    openTasks: folded.tasks.filter((task) => !task.closedAt).map((task) => task.taskId).sort(),
    liveValidations: live.length,
    unresolvedFailures: live.filter((entry) => entry.status !== "PASS" && entry.binding !== "UNBOUND" && !ended(entry.taskId)).length,
    validationCounts: view.validations.counts,
    blockerCounts: view.blockerCounts,
    blockersInForce: view.activeBlockers.map((blocker) => blocker.blockerId),
    outcome: view.outcome ? `${view.outcome.status} (${view.outcome.taskId})` : null,
    nextIntent: view.nextIntent?.text ?? null,
    gitCursor: Object.fromEntries((folded.git?.worktrees ?? []).map((worktree) => [worktree.key, worktree.cursor?.entryId ?? "-"])),
    seenCommits: folded.git?.seenCommits.length ?? 0,
    // The revision line names the newest event id, which a new checkpoint changes by design.
    handoffSection: verifiedStateMarkdown({ ...stable, generatedAt: "", ledger: { events: 0 } } as ProjectStateView, "en-US")
  };
}

async function readTexts(root: string): Promise<{ path: string; live: string; rotated: string }> {
  const path = fromRoot(root, devguardPaths.projectEvents);
  const [live, rotated] = await Promise.all([readFile(path, "utf8").catch(() => ""), readFile(`${path}${ROTATED_SUFFIX}`, "utf8").catch(() => "")]);
  return { path, live, rotated };
}

/** Read-only: what a repair would change. `now` defaults to the project's current file fingerprints. */
export async function planLedgerRepair(root: string, options: { now?: CurrentFileState; texts?: { live: string; rotated: string } } = {}): Promise<LedgerRepairPlan & { line: string }> {
  const texts = options.texts ?? (await readTexts(root));
  const current = foldEvents(resolveLedgerTexts(texts.rotated, texts.live));
  const complete = completeLedgerEvents(texts.rotated, texts.live);
  const full = foldEvents(complete.events);
  const now = options.now ?? (await currentFileStateFor(root, full));
  const plan = planCheckpoint(full, now);
  const event = checkpointEvent(plan, { lastEventId: complete.lastEventId, events: complete.lines });
  const line = `${JSON.stringify(event)}\n`;
  const repaired = foldEvents([event]);
  const before = summarize(current, now);
  const after = summarize(repaired, now);
  const refold = summarize(full, now);
  const preservesRefold = JSON.stringify({ ...refold, tasks: 0, liveValidations: 0 }) === JSON.stringify({ ...after, tasks: 0, liveValidations: 0 });
  const differs = JSON.stringify({ ...before, tasks: 0, liveValidations: 0 }) !== JSON.stringify({ ...after, tasks: 0, liveValidations: 0 });
  const needed = complete.source === "REFOLDED_ROTATED" && differs;
  const reason = complete.source !== "REFOLDED_ROTATED"
    ? "the current checkpoint already covers the ledger: nothing to repair"
    : differs
      ? "the live checkpoint was built by the pre-0.13 compaction and omits state `.1` still holds"
      : "the live checkpoint is pre-0.13 but omits nothing current";
  const restoredOpenTasks = full.tasks
    .filter((task) => !task.closedAt && !before.openTasks.includes(task.taskId) && after.openTasks.includes(task.taskId))
    .map((task) => ({
      taskId: task.taskId,
      task: task.task,
      startedAt: task.startedAt,
      lastChangedAt: [task.startedAt, ...task.outcomes.map((outcome) => outcome.recordedAt), ...full.validations.filter((entry) => entry.taskId === task.taskId).map((entry) => entry.recordedAt)].sort().at(-1) ?? task.startedAt,
      ...(task.continues ? { continues: task.continues } : {}),
      ...(task.outcomes.at(-1) ? { outcome: task.outcomes.at(-1)?.status } : {}),
      validations: full.validations.filter((entry) => entry.taskId === task.taskId).length
    }));
  return {
    needed,
    reason,
    files: { live: { bytes: Buffer.byteLength(texts.live), sha256: sha(texts.live) }, rotated: { bytes: Buffer.byteLength(texts.rotated), sha256: sha(texts.rotated) } },
    before,
    after,
    restoredOpenTasks,
    checkpointBytes: Buffer.byteLength(line),
    mode: plan.mode,
    retired: plan.retired,
    preservesRefold,
    line
  };
}

export interface LedgerRepairResult {
  status: "APPLIED" | "NOT_NEEDED" | "CHANGED" | "BUSY" | "REFUSED";
  reason: string;
  plan?: LedgerRepairPlan;
}

/**
 * Appends the planned checkpoint — only when both ledger files are still
 * byte-identical to `expected` (what the dry run showed), under the rotation
 * lock, and only when the repaired projection keeps everything the refold
 * holds. Never deletes, truncates or rewrites a line.
 */
export async function applyLedgerRepair(root: string, expected: { live: string; rotated: string }, options: { now?: CurrentFileState } = {}): Promise<LedgerRepairResult> {
  const path = fromRoot(root, devguardPaths.projectEvents);
  if (!(await acquireRotateLock(`${path}.rotate.lock`))) return { status: "BUSY", reason: "another DevGuard process is rotating the ledger; run it again" };
  try {
    const texts = await readTexts(root);
    if (sha(texts.live) !== expected.live || sha(texts.rotated) !== expected.rotated) return { status: "CHANGED", reason: "the ledger changed since the dry run; nothing was written — review the new dry run" };
    const plan = await planLedgerRepair(root, { texts, ...(options.now ? { now: options.now } : {}) });
    const { line, ...shown } = plan;
    if (!plan.needed) return { status: "NOT_NEEDED", reason: plan.reason, plan: shown };
    if (!plan.preservesRefold) return { status: "REFUSED", reason: "the repaired checkpoint would not project the same state as the refold; nothing was written", plan: shown };
    if (plan.checkpointBytes > PROJECT_CHECKPOINT_MAX_BYTES) return { status: "REFUSED", reason: `the checkpoint (${plan.checkpointBytes} bytes) exceeds ${PROJECT_CHECKPOINT_MAX_BYTES}; nothing was written`, plan: shown };
    await appendTextFile(path, line);
    return { status: "APPLIED", reason: "one checkpoint appended to the live ledger file", plan: shown };
  } finally {
    await unlink(`${path}.rotate.lock`).catch(() => undefined);
  }
}

// --- CLI ---------------------------------------------------------------------------

function list(values: readonly string[], max = 6): string {
  if (values.length === 0) return "-";
  return `${values.slice(0, max).join(", ")}${values.length > max ? `, … (+${values.length - max})` : ""}`;
}

function printComparison(plan: LedgerRepairPlan): void {
  const row = (label: string, before: unknown, after: unknown) => console.log(`  ${label.padEnd(28)} ${String(before).padEnd(14)} → ${after}`);
  const counts = (summary: LedgerStateSummary) => `${summary.validationCounts.current}/${summary.validationCounts.stale}/${summary.validationCounts.uncertain}/${summary.validationCounts.pointInTime}`;
  const blockers = (summary: LedgerStateSummary) => `${summary.blockerCounts.inForce}/${summary.blockerCounts.parked}/${summary.blockerCounts.unknown}`;
  console.log("                               before         → after (simulated)");
  row("Open tasks", plan.before.openTasks.length, plan.after.openTasks.length);
  row("Live validations", plan.before.liveValidations, `${plan.after.liveValidations} (+ settled history as counts)`);
  row("Unresolved failures", plan.before.unresolvedFailures, plan.after.unresolvedFailures);
  row("Checks cur/stale/unc/pit", counts(plan.before), counts(plan.after));
  row("Blockers inForce/park/unk", blockers(plan.before), blockers(plan.after));
  row("Outcome in force", plan.before.outcome ?? "-", plan.after.outcome ?? "-");
  row("Git cursor (worktrees)", Object.keys(plan.before.gitCursor).length, `${Object.keys(plan.after.gitCursor).length} (${JSON.stringify(plan.before.gitCursor) === JSON.stringify(plan.after.gitCursor) ? "identical" : "DIFFERENT"})`);
  row("Handoff state section", `${plan.before.handoffSection.length} lines`, `${plan.after.handoffSection.length} lines (${plan.before.handoffSection.join("\n") === plan.after.handoffSection.join("\n") ? "unchanged" : "changed"})`);
}

function printRecord(record: LedgerRotationRecord | undefined): void {
  if (!record) {
    console.log("  Last rotation:   none recorded");
    return;
  }
  console.log(`  Last rotation:   ${record.status} at ${record.at}${record.reason ? ` (${record.reason}${record.code ? `, ${record.code}` : ""})` : ""}`);
  if (record.checkpointBytes !== undefined) console.log(`  Checkpoint:      ${record.checkpointBytes} bytes${record.mode ? `, ${record.mode}` : ""}${record.oversized ? " — above its target size; everything left in it is still needed" : ""}`);
  if (record.deleted && record.deleted.lines > 0) {
    const span = `${record.deleted.lines} lines, ${record.deleted.from ?? "?"} … ${record.deleted.to ?? "?"}`;
    if (record.archive) console.log(`  Archived then:   ${span} → ${record.archive.file} (${record.archive.compressedBytes} bytes, verified)`);
    else if (record.status === "OK") console.log(`  Deleted then:    ${span} (audit detail only; its state is in the checkpoint)`);
  }
}

export async function runLedger(root: string, args: string[]): Promise<void> {
  const json = args.includes("--json");
  const olderIndex = args.indexOf("--older-than");
  const olderValue = olderIndex >= 0 ? args[olderIndex + 1] : undefined;
  const sub = args.find((arg, index) => !arg.startsWith("-") && !(olderIndex >= 0 && index === olderIndex + 1));
  if (sub && sub !== "repair" && sub !== "tasks" && sub !== "reconcile") {
    console.error("Usage: dev-guard ledger [repair [--apply] | tasks | reconcile [--apply] [--older-than <days>]] [--json]");
    process.exitCode = 1;
    return;
  }
  if (sub === "tasks" || sub === "reconcile") {
    const days = olderValue !== undefined ? Number(String(olderValue).replace(/d$/i, "")) : undefined;
    if (days !== undefined && (!Number.isFinite(days) || days < 0)) {
      console.error(`dev-guard ledger ${sub}: --older-than needs a number of days (e.g. 7). Nothing was written.`);
      process.exitCode = 2;
      return;
    }
    const options = days !== undefined ? { olderThanDays: days } : {};
    if (sub === "reconcile" && args.includes("--apply")) {
      const result = await applyProjectReconciliation(root, options);
      if (json) console.log(JSON.stringify({ applied: true, appended: result.appended, ...result.plan }, null, 2));
      else printReconcilePlan(result.plan, "applied", result.appended);
      return;
    }
    const plan = await planProjectReconciliation(root, options);
    if (json) console.log(JSON.stringify({ dryRun: sub === "reconcile", ...plan }, null, 2));
    else printReconcilePlan(plan, sub === "tasks" ? "tasks" : "dry-run");
    return;
  }
  if (!sub) {
    const texts = await readTexts(root);
    const path = texts.path;
    const [live, rotated] = await Promise.all([stat(path).catch(() => undefined), stat(`${path}${ROTATED_SUFFIX}`).catch(() => undefined)]);
    const record = await readLedgerRotationRecord(root);
    const plan = await planLedgerRepair(root, { texts });
    const archive = await summarizeLedgerArchive(path);
    const warning = await ledgerArchiveWarning(path);
    const status = { live: live?.size ?? 0, rotated: rotated?.size ?? 0, rotateBytes: PROJECT_EVENTS_RETENTION.rotateBytes, lastRotation: record ?? null, repairNeeded: plan.needed, repairReason: plan.reason, openTasks: plan.before.openTasks.length, archive, archiveWarning: warning ?? null };
    if (json) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log("DevGuard ledger");
    console.log(`  Live file:       ${status.live} bytes (rotates past ${status.rotateBytes})`);
    console.log(`  Rotated (.1):    ${status.rotated} bytes — the previous generation; archived at the next rotation, after its state is checkpointed`);
    console.log(`  Archive:         ${archive.generations} older generation(s), ${archive.compressedBytes} bytes compressed (${archive.dir}); DevGuard never deletes them`);
    if (warning) console.log(`  WARNING:         ${describeArchiveWarning(warning)}`);
    printRecord(record);
    console.log(`  Open tasks:      ${status.openTasks}`);
    console.log(`  Repair:          ${plan.needed ? `available — ${plan.reason} (dev-guard ledger repair)` : plan.reason}`);
    return;
  }
  const apply = args.includes("--apply");
  const texts = await readTexts(root);
  const planned = await planLedgerRepair(root, { texts });
  const { line: _line, ...plan } = planned;
  if (!apply) {
    if (json) {
      console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
      return;
    }
    console.log(`DevGuard ledger repair — dry run (nothing written)\n  ${plan.reason}`);
    printComparison(plan);
    for (const task of plan.restoredOpenTasks) console.log(`  + open task ${task.taskId} (started ${task.startedAt}, last change ${task.lastChangedAt}, ${task.validations} check(s)): ${task.task.slice(0, 90)}`);
    console.log(`  Checkpoint: ${plan.checkpointBytes} bytes, mode ${plan.mode}; preserves the refold: ${plan.preservesRefold ? "yes" : "NO"}`);
    if (plan.needed) console.log("  Apply with: dev-guard ledger repair --apply   (appends one checkpoint; deletes nothing)");
    return;
  }
  const result = await applyLedgerRepair(root, { live: sha(texts.live), rotated: sha(texts.rotated) });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`DevGuard ledger repair: ${result.status} — ${result.reason}`);
    if (result.plan && result.status === "APPLIED") printComparison(result.plan);
  }
  if (result.status !== "APPLIED" && result.status !== "NOT_NEEDED") process.exitCode = 1;
}
