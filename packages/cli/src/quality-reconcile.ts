/**
 * One verdict per report (0.15).
 *
 * Before 0.15 the Quality Report's `verdict` came only from change-set
 * heuristics (generated files, lockfile, breadth, risky areas, a suggested
 * build command). It could read PASS while:
 *  - the task's own outcome was BLOCKED/STOPPED (shown just above it, in the
 *    "Verified project state" header, from the same ledger);
 *  - no check at all had been run for the task (a suggested command was
 *    enough);
 *  - its QA Summary listed checks of earlier tasks — weeks old — as if they
 *    verified this one.
 *
 * Reconciliation, applied whenever the report is rendered (at `done`, and
 * again when a later outcome/check/decision re-renders it):
 *  - the change-set verdict is kept as `changeSetVerdict` (never compounded);
 *  - a task outcome BLOCKED / STOPPED / FAIL makes the report BLOCKED, UNKNOWN
 *    makes it NEEDS_REVIEW;
 *  - this task's checks: a current FAIL → BLOCKED; a MISMATCH or UNKNOWN →
 *    NEEDS_REVIEW; code changed with no passing check → NEEDS_REVIEW ("not
 *    verified"). Unverified is never PASS;
 *  - the QA Summary shows this task's checks; earlier tasks' still-current
 *    checks are counted on one line, never presented as this task's proof.
 *
 * Pure: the same report and projection always reconcile the same way.
 */
import type { ProjectStateView } from "./project-state.js";
import type { QualityCheckItem, QualityReport } from "./runtime-state.js";

/** Labels of the items reconciliation adds (recognized and replaced on every pass). */
export const RECONCILE_LABELS = { outcome: "verified task outcome", evidence: "validation evidence for this task" } as const;

const CHECK_KINDS_FOR_CODE = new Set(["BUILD", "TYPECHECK", "TEST", "LINT", "RUNTIME_SMOKE", "MANUAL_QA", "CUSTOM"]);

type Verdict = QualityReport["verdict"];
const RANK: Record<Verdict, number> = { PASS: 0, NEEDS_REVIEW: 1, BLOCKED: 2 };
const worst = (a: Verdict, b: Verdict): Verdict => (RANK[a] >= RANK[b] ? a : b);

export interface TaskEvidenceSummary {
  passed: string[];
  failed: string[];
  unsure: string[];
  /** Still-current checks recorded by earlier tasks (not this task's verification). */
  earlierTasks: number;
}

function identityOf(entry: { kind?: string; name?: string }): string {
  return `${entry.kind ?? "CUSTOM"}::${entry.name ?? ""}`;
}

/** This task's checks, from the report's own snapshot and the projection (which also has checks recorded after `done`). */
export function taskEvidence(report: Pick<QualityReport, "qaResults" | "taskId">, view: ProjectStateView | undefined, taskId: string | undefined): TaskEvidenceSummary {
  const summary: TaskEvidenceSummary = { passed: [], failed: [], unsure: [], earlierTasks: 0 };
  if (!taskId) return summary;
  const latest = new Map<string, { status: string; at: string; mismatch: boolean }>();
  const note = (identity: string, status: string, at: string, mismatch: boolean) => {
    const previous = latest.get(identity);
    if (!previous || at >= previous.at) latest.set(identity, { status, at, mismatch });
  };
  for (const entry of Object.values(report.qaResults ?? {})) {
    if (entry.sessionId !== taskId) {
      summary.earlierTasks += 1;
      continue;
    }
    note(identityOf(entry), entry.status, entry.completedAt, entry.verification === "MISMATCH");
  }
  if (view) {
    for (const validation of [...view.validations.current, ...view.validations.pointInTime, ...view.validations.mismatched]) {
      if (validation.taskId !== taskId) continue;
      note(validation.identity, validation.status, validation.completedAt, validation.verification === "MISMATCH");
    }
  }
  for (const [identity, entry] of latest) {
    const kind = identity.split("::")[0];
    if (!CHECK_KINDS_FOR_CODE.has(kind)) continue;
    const label = identity.replace("::", " ");
    if (entry.mismatch || entry.status === "UNKNOWN") summary.unsure.push(label);
    else if (entry.status === "FAIL") summary.failed.push(label);
    else if (entry.status === "PASS") summary.passed.push(label);
  }
  return summary;
}

function outcomeItem(view: ProjectStateView | undefined, taskId: string | undefined): QualityCheckItem | undefined {
  const outcome = view?.outcome;
  if (!outcome) return undefined;
  // This task's own outcome, or that of the task it directly continues, is this work's result.
  const continued = view?.task && view.task.taskId === taskId ? view.task.continues : undefined;
  const own = outcome.taskId === taskId || (continued !== undefined && outcome.taskId === continued);
  const whose = outcome.taskId === taskId ? "this task" : own ? `continued task ${outcome.taskId}` : `earlier task ${outcome.taskId}`;
  const reason = outcome.blockedOn ?? outcome.reason;
  const detail = `${whose} outcome ${outcome.status} (${outcome.provenance})${reason ? `: ${reason}` : ""}`;
  if (outcome.status === "PASS") return own || !taskId ? { label: RECONCILE_LABELS.outcome, status: "PASS", detail } : undefined;
  if (outcome.status === "UNKNOWN") return { label: RECONCILE_LABELS.outcome, status: "WARN", detail };
  // An unrelated earlier task's stop is still the project's state (the report's header shows it):
  // never PASS under it, but not this task's failure either.
  if (!own && taskId) return { label: RECONCILE_LABELS.outcome, status: "WARN", detail: `${detail} — still in force and not resolved by this task` };
  return { label: RECONCILE_LABELS.outcome, status: "BLOCKED", detail };
}

function evidenceItem(evidence: TaskEvidenceSummary, codeChanged: boolean, hasTask: boolean): QualityCheckItem | undefined {
  if (!hasTask) return undefined;
  if (evidence.failed.length > 0) return { label: RECONCILE_LABELS.evidence, status: "BLOCKED", detail: `failed check(s) of this task: ${evidence.failed.slice(0, 3).join(", ")}` };
  if (evidence.unsure.length > 0) return { label: RECONCILE_LABELS.evidence, status: "WARN", detail: `check(s) with an unknown or contradicted result: ${evidence.unsure.slice(0, 3).join(", ")}` };
  if (evidence.passed.length > 0) return { label: RECONCILE_LABELS.evidence, status: "PASS", detail: `passed for this task: ${evidence.passed.slice(0, 4).join(", ")}${evidence.passed.length > 4 ? ", …" : ""}` };
  if (codeChanged) return { label: RECONCILE_LABELS.evidence, status: "WARN", detail: "no check was recorded for this task's code changes — not verified (a suggested command is not a result)" };
  return undefined;
}

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|swift|sql|sh)$/i;

/**
 * The report as it must be rendered with this projection. Idempotent:
 * reconciling a reconciled report gives the same result.
 */
export function reconcileQualityReport(report: QualityReport, view: ProjectStateView | undefined): QualityReport {
  const base = report.changeSetVerdict ?? report.verdict;
  const checklist = report.checklist.filter((item) => item.label !== RECONCILE_LABELS.outcome && item.label !== RECONCILE_LABELS.evidence);
  const taskId = report.taskId ?? view?.task?.taskId;
  const codeChanged = report.codeChanged ?? (report.documentationSummary?.fileChanges ?? []).some((change) => CODE_FILE.test(change.file));
  const evidence = taskEvidence(report, view, taskId);
  const added = [outcomeItem(view, taskId), evidenceItem(evidence, codeChanged, Boolean(taskId))].filter((item): item is QualityCheckItem => Boolean(item));
  let verdict = base;
  for (const item of added) verdict = worst(verdict, item.status === "BLOCKED" ? "BLOCKED" : item.status === "WARN" ? "NEEDS_REVIEW" : "PASS");
  const lead = added.filter((item) => item.status !== "PASS").map((item) => `${item.label}: ${item.detail}`);
  const why = verdict === base ? report.why : [...lead, ...report.why.filter((line) => !lead.includes(line))];
  return {
    ...report,
    changeSetVerdict: base,
    verdict,
    checklist: [...checklist, ...added],
    why,
    ...(taskId ? { taskId } : {}),
    evidenceScope: { taskId, earlierTaskChecks: evidence.earlierTasks }
  };
}

/** The report's checks that belong to its own task (the QA Summary rows). Legacy reports without a task keep all. */
export function ownTaskQaResults(report: QualityReport): QualityReport["qaResults"] {
  if (!report.taskId || !report.qaResults) return report.qaResults;
  return Object.fromEntries(Object.entries(report.qaResults).filter(([, entry]) => entry.sessionId === report.taskId));
}
