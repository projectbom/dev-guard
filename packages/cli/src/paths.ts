export const DEVGUARD_DIR = ".devguard";
export const LEGACY_DEVGUARD_DIR = "devguard";

export const devguardPaths = {
  config: `${DEVGUARD_DIR}/config.json`,
  task: `${DEVGUARD_DIR}/task.md`,
  rules: `${DEVGUARD_DIR}/rules.md`,
  mistakes: `${DEVGUARD_DIR}/mistakes.md`,
  project: `${DEVGUARD_DIR}/project.md`,
  architecture: `${DEVGUARD_DIR}/architecture.md`,
  decisions: `${DEVGUARD_DIR}/decisions.md`,
  tasks: `${DEVGUARD_DIR}/tasks.md`,
  runtime: `${DEVGUARD_DIR}/runtime.json`,
  state: `${DEVGUARD_DIR}/state.json`,
  history: `${DEVGUARD_DIR}/history.jsonl`,
  taskTelemetry: `${DEVGUARD_DIR}/telemetry.jsonl`,
  /** Exclusive-create finalization lock — see acquireFinalizeLock in runtime-state.ts. */
  finalizeLock: `${DEVGUARD_DIR}/finalize.lock`,
  /** Exclusive-create lock for using an approval (governance.ts consumeApproval). */
  approvalLock: `${DEVGUARD_DIR}/approvals.lock`,
  /** Remote MCP credentials: hashes only, mode 0600 (remote-mcp.ts). */
  remoteTokens: `${DEVGUARD_DIR}/remote/tokens.json`,
  hooksDir: `${DEVGUARD_DIR}/hooks`,
  logsDir: `${DEVGUARD_DIR}/logs`,
  reportsDir: `${DEVGUARD_DIR}/reports`,
  promptsDir: `${DEVGUARD_DIR}/prompts`,
  contextDir: `${DEVGUARD_DIR}/context`,
  projectDir: `${DEVGUARD_DIR}/project`,
  memoryDir: `${DEVGUARD_DIR}/memory`,
  claudeHook: `${DEVGUARD_DIR}/hooks/claude-stop.sh`,
  codexHook: `${DEVGUARD_DIR}/hooks/codex-stop.sh`,
  codexNotifyHook: `${DEVGUARD_DIR}/hooks/codex-notify.sh`,
  codexEventListener: `${DEVGUARD_DIR}/hooks/codex-event-listener.ts`,
  claudeLog: `${DEVGUARD_DIR}/logs/claude-hook.log`,
  codexLog: `${DEVGUARD_DIR}/logs/codex-hook.log`,
  codexNotifyLog: `${DEVGUARD_DIR}/logs/codex-notify.log`,
  watchLog: `${DEVGUARD_DIR}/logs/watch.log`,
  // Hook verification state — one tiny file per hook/kind written by the
  // hook scripts themselves (see readHookStates in hooks.ts). The hook
  // logs above are diagnostic-only and rotated; runtime verification
  // reads only these bounded single-line files, never the logs.
  hookStateDir: `${DEVGUARD_DIR}/hook-state`,
  hookStatus: `${DEVGUARD_DIR}/reports/hook-status.md`,
  lastRunReport: `${DEVGUARD_DIR}/reports/last-run.md`,
  historySummary: `${DEVGUARD_DIR}/reports/history-summary.md`,
  decisionCandidates: `${DEVGUARD_DIR}/reports/decision-candidates.md`,
  qualityReport: `${DEVGUARD_DIR}/reports/quality-report.md`,
  // Structured sidecar for the same QualityReport object rendered into
  // quality-report.md. Handoff (and anything else that needs QA facts)
  // reads this instead of re-parsing the rendered markdown, so QA state has
  // one authoritative structured source instead of a lossy text round-trip.
  // Additive/optional: absent on older projects, in which case callers fall
  // back to parsing the markdown, so this never breaks old .devguard state.
  qualityReportState: `${DEVGUARD_DIR}/reports/quality-report-state.json`,
  projectHandoff: `${DEVGUARD_DIR}/reports/project-handoff.md`,
  readMap: `${DEVGUARD_DIR}/reports/read-map.md`,
  codeMap: `${DEVGUARD_DIR}/reports/code-map.md`,
  workingContext: `${DEVGUARD_DIR}/reports/working-context.md`,
  nextCodexPrompt: `${DEVGUARD_DIR}/prompts/next-codex-prompt.md`,
  nextClaudePrompt: `${DEVGUARD_DIR}/prompts/next-claude-prompt.md`,
  agentContext: `${DEVGUARD_DIR}/context/agent-context.md`,
  agentBrief: `${DEVGUARD_DIR}/context/agent-brief.md`,
  /** The last prepare_task_context agent payload (canonical task state for the dashboard). */
  taskContextState: `${DEVGUARD_DIR}/context/task-context.json`,
  projectKnowledge: `${DEVGUARD_DIR}/project/project-knowledge.json`,
  codeIndex: `${DEVGUARD_DIR}/memory/code-index.json`,
  /** Verified Project State — append-only structured task events (canonical history, bounded). */
  projectEvents: `${DEVGUARD_DIR}/events/task-events.jsonl`,
  /** Verified Project State — the deterministic current-state projection (a rebuildable cache). */
  projectStateCurrent: `${DEVGUARD_DIR}/state/current.json`,
  /** The running watch's own record: pid, build, Git Observer health (single writer: the watch). Never Git state. */
  watchProcess: `${DEVGUARD_DIR}/state/watch-process.json`,
  /** One `dev-guard watch` per project: the holder's pid (created exclusively, removed by the holder on exit). */
  watchLock: `${DEVGUARD_DIR}/state/watch.lock`,
  /** Every file the last `done` finalized (overwritten), so history rows need not carry thousands of paths. */
  finalizedFiles: `${DEVGUARD_DIR}/state/finalized-files.json`,
  changeLog: `${DEVGUARD_DIR}/memory/change-log.jsonl`
} as const;
