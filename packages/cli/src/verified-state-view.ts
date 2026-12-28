/**
 * Every surface's rendering of the ONE current-state projection
 * (project-state.ts): the agent's prepare payload, the Quality Report and
 * Handoff markdown section, and the dashboard summary. None of these
 * re-derive freshness, supersession or provenance — they only format the
 * view they are handed, so the surfaces cannot disagree.
 */
import type { DevGuardLocale } from "./locale.js";
import type { BlockerLifecycle, ProjectStateView, ProjectedBlocker, ProjectedDecision, ProjectedValidation, TaskOutcomeStatus } from "./project-state.js";
import { selectDecisions } from "./project-state.js";
import { describeArchiveWarning } from "./ledger-archive.js";

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function provenanceLabel(validation: ProjectedValidation): string {
  if (validation.verification === "MISMATCH") return "MISMATCH: transcript disagrees";
  if (validation.verification === "AMBIGUOUS") return "ambiguous: runs of this command conflict";
  if (validation.provenance === "OBSERVED") return "observed";
  return validation.legacy ? "agent-reported, pre-0.12" : "agent-reported";
}

function validationLine(validation: ProjectedValidation): string {
  const name = validation.identity.replace("::", " ");
  return clip(`${name}: ${validation.status} (${provenanceLabel(validation)}${validation.because && validation.lifecycle !== "CURRENT" ? `; ${validation.because}` : ""})`, 160);
}

/** Totals for a projection, also from a current.json written before these fields existed. */
export function blockerTotals(view: ProjectStateView): ProjectStateView["blockerCounts"] {
  return view.blockerCounts ?? { inForce: view.activeBlockers.length, parked: 0, resolved: 0, superseded: 0, unknown: 0 };
}

function blockerLine(blocker: ProjectedBlocker, reasonToo: boolean, width = 240): string {
  const reason = reasonToo && blocker.reason ? ` — ${blocker.reason}` : "";
  const id = blocker.blockerId ? `${blocker.blockerId}: ` : "";
  return clip(`${id}${blocker.status}${blocker.blockedOn ? ` on ${blocker.blockedOn}` : ""}${reason} (task: ${clip(blocker.task || blocker.taskId, 60)})`, width);
}

function decisionLine(decision: ProjectedDecision): string {
  const source = decision.verbatim ? "user" : "relayed by agent";
  return clip(`${decision.decisionId}: ${decision.decision} [${source}, ${decision.scope.toLowerCase()}${decision.appliesBy === "linked-work" ? ", from linked work" : ""}${decision.holds ? `, holds ${decision.holds.join(" ")}` : ""}]`, 200);
}

export interface CompactVerifiedState {
  /** The projection snapshot: surfaces showing one revision show the same state. */
  revision: string;
  outcome: string | null;
  blockers?: string[];
  blockerCounts?: { inForce: number; showing: number; parked: number; unknown: number; closed: number };
  parked?: string[];
  decisions?: string[];
  /** Present when some that apply are not listed, or other work is on hold. */
  decisionCounts?: { applying: number; showing: number; heldElsewhere?: number };
  validations: {
    verified: string[];
    reported?: string[];
    mismatched?: string[];
    pointInTime?: string[];
    uncertain?: number;
    stale?: number;
    superseded?: number;
  };
  nextIntent: string | null;
  /** The ledger archive is large or growing fast: tell the user. */
  storageWarning?: string;
  note: string;
}

/** The prepare_task_context `state` block: small, bounded, newest first. Undefined when the ledger holds nothing yet. */
export function compactVerifiedState(view: ProjectStateView | undefined): CompactVerifiedState | undefined {
  if (!view) return undefined;
  const totals = blockerTotals(view);
  const hasState = view.outcome || view.activeBlockers.length || totals.parked || view.activeDecisions.length || view.validations.counts.current || view.validations.counts.stale || view.validations.counts.mismatched || view.validations.counts.pointInTime || view.validations.counts.uncertain;
  if (!hasState) return undefined;
  const outcome = view.outcome
    ? clip(`${view.outcome.status}${view.outcome.reason ? ` — ${view.outcome.reason}` : ""}${view.outcome.isCurrentTask ? "" : ` (previous task: ${clip(view.outcome.task || view.outcome.taskId, 80)})`}`, 240)
    : null;
  const verified = view.validations.current.filter((entry) => entry.provenance === "OBSERVED").slice(0, 5).map(validationLine);
  const reported = view.validations.current.filter((entry) => entry.provenance !== "OBSERVED").slice(0, 3).map(validationLine);
  const mismatched = view.validations.mismatched.slice(0, 3).map(validationLine);
  const pointInTime = (view.validations.pointInTime ?? []).slice(0, 2).map((entry) => clip(`${entry.identity.replace("::", " ")}: ${entry.status} at ${entry.completedAt}, a moment, not the present`, 120));
  const shown = view.activeBlockers.slice(0, 3);
  const closed = totals.resolved + totals.superseded;
  const decisions = selectDecisions(view.activeDecisions, 6);
  return {
    revision: view.ledger.lastEventId ?? "empty",
    outcome,
    // The outcome's own blocker already carries its reason above.
    ...(shown.length ? { blockers: shown.map((blocker) => blockerLine(blocker, blocker.taskId !== view.outcome?.taskId)) } : {}),
    ...(totals.inForce || totals.parked || totals.unknown || closed ? { blockerCounts: { inForce: totals.inForce, showing: shown.length, parked: totals.parked, unknown: totals.unknown, closed } } : {}),
    ...(view.parkedBlockers?.length ? { parked: view.parkedBlockers.slice(0, 2).map((blocker) => blockerLine(blocker, false, 130)) } : {}),
    ...(decisions.length ? { decisions: decisions.map(decisionLine) } : {}),
    ...(view.decisions.active > decisions.length || view.decisions.heldElsewhere ? { decisionCounts: { applying: view.decisions.active, showing: decisions.length, ...(view.decisions.heldElsewhere ? { heldElsewhere: view.decisions.heldElsewhere } : {}) } } : {}),
    validations: {
      verified,
      ...(reported.length ? { reported } : {}),
      ...(mismatched.length ? { mismatched } : {}),
      ...(pointInTime.length ? { pointInTime } : {}),
      ...(view.validations.counts.uncertain ? { uncertain: view.validations.counts.uncertain } : {}),
      ...(view.validations.counts.stale ? { stale: view.validations.counts.stale } : {}),
      ...(view.validations.counts.superseded ? { superseded: view.validations.counts.superseded } : {})
    },
    nextIntent: view.nextIntent ? clip(view.nextIntent.text, 300) : null,
    ...(view.ledger.archive ? { storageWarning: `Tell the user: ${describeArchiveWarning(view.ledger.archive)}` } : {}),
    note: "`verified` = command and exit code observed; `reported` = the agent's word; `pointInTime` = a live system at that moment. A defect may still be behind a stop. `blockers` are in force: pass blk_ ids this task settles to `resolves`, a replaced dec_ id to `supersedes`. Parked = on hold, not resolved."
  };
}

const COPY = {
  "en-US": {
    title: "Verified Project State",
    outcome: "Outcome",
    none: "none recorded",
    previous: "previous task",
    blockers: "Blockers in force",
    showing: "showing",
    of: "of",
    parked: "Parked (on hold, not resolved)",
    unknownBlockers: "Unknown (no related work since)",
    closed: "Resolved or superseded",
    decisions: "Active user decisions",
    verified: "Verified (observed)",
    reported: "Current, agent-reported only",
    mismatched: "Mismatched (agent report disagrees with the transcript)",
    pointInTime: "Observed at a point in time",
    uncertain: "Uncertain (changed files with an unknown relation)",
    stale: "Stale",
    superseded: "Superseded",
    next: "Next intent",
    gitActivity: "External Git activity (observed, task owner UNKNOWN)",
    commits: "commits",
    switches: "branch switches",
    worktrees: "worktrees",
    latest: "latest",
    gitNote: "Git observations only; not a task completion, validation or deployment.",
    stopNote: "STOPPED/BLOCKED says work stopped at a gate or waits on a dependency; a defect may still be behind the stop.",
    source: "Source: `.devguard/state/current.json` (projection of `.devguard/events/task-events.jsonl`), revision"
  },
  "ko-KR": {
    title: "검증된 프로젝트 상태",
    outcome: "결과",
    none: "기록 없음",
    previous: "이전 작업",
    blockers: "유효한 차단 요인",
    showing: "표시",
    of: "/",
    parked: "보류됨 (해결 아님)",
    unknownBlockers: "알 수 없음 (이후 관련 작업 없음)",
    closed: "해결 또는 대체됨",
    decisions: "유효한 사용자 결정",
    verified: "검증됨 (관측)",
    reported: "유효, 에이전트 보고만",
    mismatched: "불일치 (에이전트 보고와 transcript가 다름)",
    pointInTime: "특정 시점 관측",
    uncertain: "불확실 (관계를 알 수 없는 파일 변경)",
    stale: "오래됨(stale)",
    superseded: "대체됨(superseded)",
    next: "다음 의도",
    gitActivity: "외부 Git 활동 (관측, 작업 주체 UNKNOWN)",
    commits: "커밋",
    switches: "브랜치 전환",
    worktrees: "worktree",
    latest: "최근",
    gitNote: "Git 관측일 뿐이며 작업 완료·검증·배포가 아닙니다.",
    stopNote: "STOPPED/BLOCKED는 gate에서 멈췄거나 의존성을 기다린다는 뜻이며, 중단 뒤에 결함이 있을 수 있습니다.",
    source: "출처: `.devguard/state/current.json` (`.devguard/events/task-events.jsonl`의 projection), revision"
  }
} as const;

/** Markdown section (heading + bullets) for Quality Report and Handoff. Empty when the ledger holds nothing. */
export function verifiedStateMarkdown(view: ProjectStateView | undefined, locale: DevGuardLocale, heading = "##"): string[] {
  if (!compactVerifiedState(view) || !view) return [];
  const copy = COPY[locale === "ko-KR" ? "ko-KR" : "en-US"];
  const lines: string[] = [`${heading} ${copy.title}`, ""];
  const outcome = view.outcome;
  lines.push(`- ${copy.outcome}: ${outcome ? `**${outcome.status}**${outcome.reason ? ` — ${outcome.reason}` : ""} (${outcome.provenance}${outcome.isCurrentTask ? "" : `; ${copy.previous}: ${clip(outcome.task || outcome.taskId, 80)}`})` : copy.none}`);
  const totals = blockerTotals(view);
  lines.push(`- ${copy.blockers}: ${totals.inForce}${totals.inForce > view.activeBlockers.length ? ` (${copy.showing} ${view.activeBlockers.length} ${copy.of} ${totals.inForce})` : ""}`);
  for (const blocker of view.activeBlockers) lines.push(`  - ${blockerLine(blocker, true, 400)}`);
  const group = (label: string, total: number, shown: readonly ProjectedBlocker[] | undefined) => {
    if (!total) return;
    lines.push(`- ${label}: ${total}`);
    for (const blocker of shown ?? []) lines.push(`  - ${blockerLine(blocker, false, 240)}`);
  };
  group(copy.parked, totals.parked, view.parkedBlockers);
  group(copy.unknownBlockers, totals.unknown, view.unknownBlockers?.slice(0, 3));
  if (totals.resolved + totals.superseded) lines.push(`- ${copy.closed}: ${totals.resolved + totals.superseded}`);
  if (view.activeDecisions.length) {
    lines.push(`- ${copy.decisions}: ${view.decisions.active}`);
    for (const decision of view.activeDecisions) lines.push(`  - ${decisionLine(decision)} (USER_DECISION)`);
  }
  const verified = view.validations.current.filter((entry) => entry.provenance === "OBSERVED");
  const reported = view.validations.current.filter((entry) => entry.provenance !== "OBSERVED");
  if (verified.length) lines.push(`- ${copy.verified}: ${verified.map(validationLine).join("; ")}`);
  if (reported.length) lines.push(`- ${copy.reported}: ${reported.map(validationLine).join("; ")}`);
  if (view.validations.mismatched.length) lines.push(`- ${copy.mismatched}: ${view.validations.mismatched.map(validationLine).join("; ")}`);
  if (view.validations.pointInTime?.length) lines.push(`- ${copy.pointInTime}: ${view.validations.counts.pointInTime} — ${view.validations.pointInTime.slice(0, 3).map((entry) => `${entry.identity.replace("::", " ")}: ${entry.status} @ ${entry.completedAt}`).join("; ")}`);
  if (view.validations.counts.uncertain) lines.push(`- ${copy.uncertain}: ${view.validations.counts.uncertain} — ${(view.validations.uncertain ?? []).map(validationLine).join("; ")}`);
  if (view.validations.counts.stale) lines.push(`- ${copy.stale}: ${view.validations.counts.stale} — ${view.validations.stale.slice(0, 3).map(validationLine).join("; ")}`);
  if (view.validations.counts.superseded) lines.push(`- ${copy.superseded}: ${view.validations.counts.superseded}`);
  lines.push(`- ${copy.next}: ${view.nextIntent ? `${view.nextIntent.text} (${view.nextIntent.provenance})` : copy.none}`);
  const git = view.gitActivity;
  if (git?.activityCount) {
    lines.push(`- ${copy.gitActivity}: ${git.counts.commits} ${copy.commits}, ${git.counts.branchSwitches} ${copy.switches}, ${git.worktrees.total} ${copy.worktrees} (${git.observationMode}${git.latestActivityAt ? `, ${copy.latest} ${git.latestActivityAt}` : ""}) — ${copy.gitNote}`);
  }
  if (outcome && (outcome.status === "STOPPED" || outcome.status === "BLOCKED")) lines.push(`- ${copy.stopNote}`);
  if (view.ledger.archive) lines.push(`- ⚠️ ${describeArchiveWarning(view.ledger.archive, locale === "ko-KR")}`);
  lines.push(`- ${copy.source} \`${view.ledger.lastEventId ?? "empty"}\`.`, "");
  return lines;
}

/** Inserts the section right after the document's first heading line. */
export function withVerifiedStateSection(markdown: string, section: string[]): string {
  if (section.length === 0) return markdown;
  const lines = markdown.split("\n");
  const titleIndex = lines.findIndex((line) => /^# /.test(line));
  const insertAt = titleIndex >= 0 ? titleIndex + 1 : 0;
  return [...lines.slice(0, insertAt), "", ...section, ...lines.slice(insertAt).filter((line, index) => !(index === 0 && line === ""))].join("\n");
}

/** Dashboard summary: STATE / VERIFIED / BLOCKED ON / ACTIVE DECISIONS. */
export interface DashboardVerifiedState {
  state: TaskOutcomeStatus | "NONE";
  stateReason?: string;
  verified: number;
  current: number;
  stale: number;
  mismatched: number;
  blockedOn?: string;
  /** Blockers in force (never a display cap). */
  blockers: number;
  parked: number;
  resolved: number;
  unknown: number;
  uncertain: number;
  pointInTime: number;
  revision: string;
  decisions: number;
  topDecision?: string;
  nextIntent?: string;
}

export type { BlockerLifecycle };

export function dashboardVerifiedState(view: ProjectStateView | undefined): DashboardVerifiedState | undefined {
  if (!compactVerifiedState(view) || !view) return undefined;
  const blocker = view.activeBlockers[0];
  const totals = blockerTotals(view);
  return {
    state: view.outcome?.status ?? "NONE",
    ...(view.outcome?.reason ? { stateReason: clip(view.outcome.reason, 160) } : {}),
    verified: view.validations.counts.verified,
    current: view.validations.counts.current,
    stale: view.validations.counts.stale,
    mismatched: view.validations.counts.mismatched,
    ...(blocker ? { blockedOn: clip(blocker.blockedOn ?? blocker.reason ?? blocker.status, 120) } : {}),
    blockers: totals.inForce,
    parked: totals.parked,
    resolved: totals.resolved + totals.superseded,
    unknown: totals.unknown,
    uncertain: view.validations.counts.uncertain ?? 0,
    pointInTime: view.validations.counts.pointInTime ?? 0,
    revision: view.ledger.lastEventId ?? "empty",
    decisions: view.decisions.active,
    ...(view.activeDecisions[0] ? { topDecision: clip(view.activeDecisions[0].decision, 120) } : {}),
    ...(view.nextIntent ? { nextIntent: clip(view.nextIntent.text, 160) } : {})
  };
}
