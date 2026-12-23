/**
 * Top-level argument triage for `dev-guard <command> …`.
 *
 * Before 0.14 every first argument that was not a known command and did not
 * start with `-` ran the legacy natural-language task flow, which rewrites
 * `.devguard/task.md`, `AI_CONTEXT.md` and the scan caches. A typo
 * (`dev-guard agnet status`) or a whole command line passed as ONE argument
 * (zsh does not word-split `$c`, so `dev-guard $c` with c="agent status --json"
 * arrives as a single argv entry) therefore overwrote project state.
 *
 * The rule now: anything that looks like a command — a reserved word, a near
 * miss of one, a flag, or a command line squeezed into one argument — is a
 * usage error that writes nothing. Only input that reads as a request runs the
 * legacy flow, and `dev-guard self "<request>"` is always the explicit form.
 */

/** Every top-level command `main()` dispatches. Keep in step with index.ts. */
export const TOP_LEVEL_COMMANDS = [
  "setup",
  "init",
  "done",
  "handoff",
  "mcp",
  "knowledge",
  "install-hooks",
  "install-agent-instructions",
  "infer-task",
  "status",
  "reset",
  "check",
  "configure",
  "config",
  "scan",
  "refresh",
  "watch",
  "dashboard",
  "doctor",
  "telemetry",
  "ledger",
  "privacy",
  "report",
  "review",
  "fix-prompt",
  "update",
  "prompt",
  "task-ai",
  "self",
  "self-check",
  "agent",
  "approval",
  "lease",
  "policy",
  "hook",
  "remote",
  "external",
  "record-validation",
  "record-outcome",
  "record-decision",
  "help"
] as const;

/**
 * Commands whose handler takes a fixed set of flags (or none) and would
 * otherwise ignore the rest. `reset` and `init` write state, so a stray word
 * after them must not run them.
 */
const FIXED_ARGUMENTS: Record<string, { flags: string[]; valued?: string[] }> = {
  init: { flags: [] },
  done: { flags: [] },
  handoff: { flags: ["--continue"], valued: ["--task"] },
  knowledge: { flags: [] },
  status: { flags: [] },
  reset: { flags: [] },
  check: { flags: ["--include-context-files", "--local"] },
  telemetry: { flags: [] },
  update: { flags: ["--write", "--include-context-files"] },
  "self-check": { flags: [] },
  // A client that cannot set the server's working directory (Claude Desktop,
  // most MCP clients) names the project instead.
  mcp: { flags: [], valued: ["--project", "--workspace", "--plugin-protocol"] }
};

/** Flags the legacy task flow (`runSelf`) understands. */
const LEGACY_FLAGS = new Set(["--copy", "--check", "--debug-context"]);

/** Exit code of a top-level usage error (same as `dev-guard agent …`). */
export const USAGE_EXIT_CODE = 2;

export type TopLevelDecision =
  | { kind: "command"; command: string }
  | { kind: "legacy-task"; args: string[] }
  | { kind: "error"; message: string; exitCode: number };

const KNOWN = new Set<string>(TOP_LEVEL_COMMANDS);

export function isTopLevelCommand(word: string): boolean {
  return KNOWN.has(word);
}

/**
 * Decide what `argv` (process.argv.slice(2)) means. Pure: no I/O, so a
 * rejected input provably wrote nothing.
 */
export function classifyTopLevel(argv: readonly string[]): TopLevelDecision {
  const [first, ...rest] = argv;
  if (first === undefined) return { kind: "command", command: "help" };
  if (KNOWN.has(first)) {
    const allowed = FIXED_ARGUMENTS[first];
    if (allowed) {
      const own = rest.indexOf("--") === -1 ? rest : rest.slice(0, rest.indexOf("--"));
      let i = 0;
      while (i < own.length) {
        const arg = own[i]!;
        if (arg === "--help" || arg === "-h") return { kind: "command", command: first };
        if (allowed.flags.includes(arg)) {
          i += 1;
          continue;
        }
        if (allowed.valued?.includes(arg) && own[i + 1] !== undefined) {
          i += 2;
          continue;
        }
        return error(
          `dev-guard ${first}: unexpected argument ${quote(arg)}. Nothing was run or written.\n` +
            `dev-guard ${first} accepts ${allowed.flags.length || allowed.valued?.length ? [...allowed.flags, ...(allowed.valued ?? []).map((flag) => `${flag} <value>`)].join(", ") : "no arguments"}.`
        );
      }
    }
    return { kind: "command", command: first };
  }

  const trimmed = first.trim();
  if (!trimmed) {
    return error(`dev-guard: the command is an empty argument. Nothing was run or written.\n${HELP_HINT}`);
  }

  if (first.startsWith("-")) {
    return error(`dev-guard: unknown option ${quote(first)}. Nothing was run or written.\n${HELP_HINT}`);
  }

  const words = trimmed.split(/\s+/);
  const head = words[0]!;
  if (words.length > 1) {
    // One argv entry holding several words. A request is fine; a command line is not.
    const near = nearestCommand(head);
    if (KNOWN.has(head) || near || head.startsWith("-") || words.some((word) => /^--?[a-z]/i.test(word))) {
      return error(
        [
          `dev-guard: ${quote(trimmed)} arrived as ONE argument, so it looks like a whole command line, not a request.`,
          "Nothing was run or written.",
          "Your shell passed it unsplit (zsh does not word-split \"$var\"; a quoted string is one argument).",
          `Pass the words separately: dev-guard ${words.map(shellWord).join(" ")}`,
          "  zsh:  cmd=(agent status --json); dev-guard \"${cmd[@]}\"",
          "  bash: cmd=(agent status --json); dev-guard \"${cmd[@]}\"",
          `To run the legacy task flow for this text on purpose: dev-guard self ${shellWord(trimmed)}`
        ].join("\n")
      );
    }
  } else {
    const near = nearestCommand(head);
    if (near) {
      return error(
        `dev-guard: unknown command ${quote(head)}. Did you mean ${quote(near)}? Nothing was run or written.\n` +
          (rest.length ? `If this was a request for the legacy task flow, run: dev-guard self ${shellWord(argv.join(" "))}\n` : "") +
          HELP_HINT
      );
    }
    if (rest.length === 0) {
      return error(
        `dev-guard: unknown command ${quote(head)}. Nothing was run or written.\n` +
          `A one-word request is ambiguous. To run the legacy task flow on purpose: dev-guard self ${shellWord(head)}\n${HELP_HINT}`
      );
    }
  }

  const unknownFlag = rest.find((arg) => arg.startsWith("-") && !LEGACY_FLAGS.has(arg));
  if (unknownFlag) {
    return error(
      `dev-guard: ${quote(head)} is not a command, and ${quote(unknownFlag)} is not an option of the legacy task flow (${[...LEGACY_FLAGS].join(", ")}). Nothing was run or written.\n${HELP_HINT}`
    );
  }
  const reserved = rest[0] !== undefined && KNOWN.has(rest[0]) && rest[0] !== "help" ? rest[0] : undefined;
  if (words.length === 1 && reserved) {
    // `dev-guard sudo status`, `dev-guard npx agent …`: a command word in a
    // command position is far likelier a mistake than a request.
    return error(
      `dev-guard: ${quote(head)} is not a command, and the input also contains the command ${quote(reserved)}. Nothing was run or written.\n` +
        `If this is a request for the legacy task flow, quote it: dev-guard self ${shellWord(argv.filter((arg) => !LEGACY_FLAGS.has(arg)).join(" "))}\n${HELP_HINT}`
    );
  }
  return { kind: "legacy-task", args: [...argv] };
}

const HELP_HINT = "Commands: dev-guard --help (and --help-advanced).";

function error(message: string): TopLevelDecision {
  return { kind: "error", message, exitCode: USAGE_EXIT_CODE };
}

function quote(value: string): string {
  return `'${value.length > 80 ? `${value.slice(0, 77)}...` : value}'`;
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** The known command `word` most plausibly mistypes, if any. */
export function nearestCommand(word: string): string | undefined {
  const lower = word.toLowerCase();
  if (KNOWN.has(lower)) return lower;
  let best: { command: string; distance: number } | undefined;
  for (const command of TOP_LEVEL_COMMANDS) {
    const limit = Math.min(lower.length, command.length) >= 6 ? 2 : 1;
    if (Math.abs(command.length - lower.length) > limit) continue;
    const distance = osaDistance(lower, command);
    if (distance <= limit && (!best || distance < best.distance)) best = { command, distance };
  }
  return best?.command;
}

/** Optimal-string-alignment distance: Levenshtein plus adjacent transpositions. */
function osaDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, d[i - 2]![j - 2]! + 1);
      d[i]![j] = value;
    }
  }
  return d[a.length]![b.length]!;
}
