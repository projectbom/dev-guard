// A ledger shaped like the PartnerFlow one that stopped rotating on
// 2026-12-28 (648 tasks, 1,440 checks, 586 decisions, long changed-file lists
// on closed tasks): its 0.17.0 checkpoint is larger than 4 MiB. Synthetic.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function largeLedgerEvents({ tasks = 640, decisions = 560, startAt = Date.UTC(2026, 10, 20) } = {}) {
  let ms = startAt;
  let serial = 0;
  const events = [];
  const push = (type, taskId, payload, provenance = "OBSERVED") => {
    events.push({ schemaVersion: 1, eventId: `ev_${String((serial += 1)).padStart(6, "0")}`, timestamp: new Date((ms += 20_000)).toISOString(), type, provenance, ...(taskId ? { taskId, lineageId: taskId } : {}), payload });
  };
  const file = (task, index) => `apps/admin/src/features/area-${task % 40}/deeply/nested/components/module-${task}-part-${index}.tsx`;
  for (let index = 0; index < tasks; index += 1) {
    const id = `task_${index}`;
    push("TASK_STARTED", id, { task: `${["Alpha", "Bravo", "Cedar", "Delta"][index % 4]}${index} feature${index} rollout${index}: ${"detail ".repeat(20)}`, ownerThread: `thread_${index}` });
    if (index % 20 === 0) continue; // stays open
    for (let check = 0; check < 2; check += 1) {
      const scoped = check === 0;
      push("VALIDATION_RECORDED", id, {
        identity: `TEST::t${index}-${check}`, kind: "TEST", name: `t${index}-${check}`, status: index % 25 === 1 && scoped ? "FAIL" : "PASS", verification: "MATCHED", binding: "BOUND", completedAt: new Date(ms).toISOString(),
        command: `pnpm vitest run ${file(index, 0)} --check ${check}`, commandKey: `k${index}-${check}`, summary: "s".repeat(120),
        scope: scoped ? { mode: "SCOPED", files: Object.fromEntries(Array.from({ length: 14 }, (_, part) => [file(index, part), "-"])) } : { mode: "WORKTREE", codeStateHash: `state-${index}` }
      });
    }
    if (index < decisions) push("USER_DECISION_RECORDED", id, { decisionId: `dec_${index}`, decision: `Decision ${index}: ${"text ".repeat(40)}`, scope: ["TASK", "LINEAGE", "LINEAGE", "PROJECT"][index % 4] }, "USER_DECISION");
    push("TASK_OUTCOME_RECORDED", id, { status: index % 25 === 1 ? "BLOCKED" : "PASS", reason: "r".repeat(300), ...(index % 25 === 1 ? { blockedOn: `approval of item${index}` } : {}) }, "AGENT_REPORTED");
    const owned = Array.from({ length: 40 }, (_, part) => (part < 14 ? file(index, part) : `docs/releases/area-${index % 40}/run-${index}/notes-for-the-release-${part}.md`));
    push("TASK_CLOSED", id, { taskOwnedChanges: owned, taskOwnedCount: 40, ownedFingerprints: Object.fromEntries(owned.map((path) => [path, "0123456789abcdef"])), carriedDirtyCount: 0 });
  }
  return events;
}

export async function writeLargeLedger(ledger, options) {
  const events = largeLedgerEvents(options);
  await mkdir(dirname(ledger), { recursive: true });
  await writeFile(ledger, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  return events;
}
