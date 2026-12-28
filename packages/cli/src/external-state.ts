import type { ExternalActivityPayload, FoldedExternal } from "./agent-governance.js";

/**
 * What is known about a change to an external service. Three separate facts,
 * never one derived from another:
 *
 * 1. the command ended (its exit code);
 * 2. the service accepted the request;
 * 3. the change itself finished — said by a command that waits for it, or by
 *    a later observation. Accepting `gcloud builds submit --async` is not it.
 *
 * REQUESTED = 1 and 2, with 3 not known. Whatever cannot be told is UNKNOWN.
 */
export type ExternalStatus = ExternalActivityPayload["status"];

/** Flags that make a CLI return once the request is accepted. */
const NO_WAIT_FLAGS = ["--async", "--no-wait", "--detach", "--no-block"];

function on(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg === `${flag}=true` || arg === `${flag}=1`);
}

function valueOf(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index !== -1 ? args[index + 1] : args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

/**
 * Why this service command returns before its change is done, or undefined
 * when it waits. `args` = the program's arguments.
 */
export function returnsBeforeDone(program: string, args: readonly string[]): string | undefined {
  const flag = NO_WAIT_FLAGS.find((candidate) => on(args, candidate));
  if (flag) return flag;
  const words = args.filter((arg) => !arg.startsWith("-"));
  switch (program) {
    case "vercel":
    case "vc":
      return /^0+[a-z]*$/.test(valueOf(args, "--timeout") ?? "") ? "--timeout 0" : undefined;
    case "railway":
      return args.includes("-d") || words[0] === "redeploy" ? "railway does not wait for the deployment" : undefined;
    case "kubectl":
    case "oc":
      if (words[0] === "delete") return args.includes("--wait=false") ? "--wait=false" : undefined;
      if (words[0] === "rollout") return words[1] === "status" ? undefined : `${program} rollout ${words[1] ?? ""} only submits the change`.trim();
      return ["apply", "create", "replace", "patch", "set", "scale"].includes(words[0] ?? "") && valueOf(args, "--wait") !== "true" && !args.includes("--wait") ? `${program} ${words[0]} only submits the change` : undefined;
    case "helm":
      return /^(?:install|upgrade|rollback|uninstall|delete)$/.test(words[0] ?? "") && !args.some((arg) => /^--(?:wait|atomic)(?:=(?!false)|$)/.test(arg)) ? "helm without --wait" : undefined;
    case "aws":
      if (words[0] === "cloudformation" && /^(?:create|update|delete)-stack$/.test(words[1] ?? "")) return `aws cloudformation ${words[1]} only starts the change`;
      if (words[0] === "ec2" && /^(?:terminate|stop)-instances$/.test(words[1] ?? "")) return `aws ec2 ${words[1]} only starts the change`;
      if (words[0] === "rds" && /^(?:delete|stop|modify)-db/.test(words[1] ?? "")) return `aws rds ${words[1]} only starts the change`;
      if (words[0] === "route53" && words[1] === "change-resource-record-sets") return "Route 53 applies the change later";
      return undefined;
    default:
      return undefined;
  }
}

/** What a managed run's end says about one service action. */
export interface RunFacts {
  /** The command returns once the request is accepted. */
  requestOnly?: string;
  /** Exit 0 of the whole command does not prove this step succeeded (`deploy | tail`, `deploy; echo done`). */
  successUnproven?: boolean;
  /** A non-zero exit may come from another step. */
  failureUnproven?: boolean;
  /** The command could not be started: nothing reached the service. */
  notStarted?: boolean;
}

/** Exit codes of a command that was cut off (`timeout`, or 128 + a signal): what it had already sent may still be running. */
function interrupted(exitCode: number): boolean {
  return exitCode === 124 || (exitCode > 128 && exitCode <= 128 + 31);
}

export function outcomeOfRun(exitCode: number | undefined, facts: RunFacts): Pick<ExternalActivityPayload, "status" | "request" | "completion" | "basis"> {
  if (facts.notStarted) return { status: "FAILED", request: "UNKNOWN", completion: "NOT_OBSERVED", basis: "the command could not be started" };
  if (exitCode === undefined) return { status: "UNKNOWN", request: "UNKNOWN", completion: "NOT_OBSERVED", basis: "the command's exit was not seen" };
  if (interrupted(exitCode)) return { status: "UNKNOWN", request: "UNKNOWN", completion: "NOT_OBSERVED", basis: `the command was cut off (exit ${exitCode}); what it had sent may still be running` };
  if (exitCode !== 0) {
    return facts.failureUnproven
      ? { status: "UNKNOWN", request: "UNKNOWN", completion: "NOT_OBSERVED", basis: `exit ${exitCode} of a command with several steps: which one failed is not known` }
      : { status: "FAILED", request: "UNKNOWN", completion: "NOT_OBSERVED", basis: `the command failed (exit ${exitCode})` };
  }
  if (facts.successUnproven) return { status: "UNKNOWN", request: "UNKNOWN", completion: "NOT_OBSERVED", basis: "exit 0 belongs to a later step or an output filter, not to this one" };
  if (facts.requestOnly) return { status: "REQUESTED", request: "ACCEPTED", completion: "NOT_OBSERVED", basis: `accepted, not finished: ${facts.requestOnly}` };
  return { status: "SUCCEEDED", request: "ACCEPTED", completion: "REPORTED_BY_COMMAND", basis: "the command waits for the change and exited 0" };
}

export interface ExternalState {
  status: ExternalStatus;
  because?: string;
  /** What decided `status`, when it is not the record itself. */
  source: "RECORDED" | "REJUDGED" | "CORRECTION" | "OBSERVATION";
}

/**
 * What a record means now. A later observation of the outcome wins, then a
 * recorded correction; a record written before requests and outcomes were
 * told apart (0.17.0 and older) is judged again from its command. The record
 * itself is never changed.
 */
export function externalStateOf(entry: FoldedExternal): ExternalState {
  if (entry.settled) return { status: entry.settled.status, source: "OBSERVATION", because: `${entry.settled.evidence} at ${entry.settled.at}` };
  if (entry.correction) return { status: entry.correction.status, source: "CORRECTION", because: entry.correction.basis };
  const judged = rejudgeOldRecord(entry);
  return judged ? { ...judged, source: "REJUDGED" } : { status: entry.status, source: "RECORDED", ...(entry.basis ? { because: entry.basis } : {}) };
}

const DETAIL_SUFFIX = " — the command's exit code, not the service's state";

/** The state an old exit-code-only SUCCEEDED really supports, or undefined when it stands. */
export function rejudgeOldRecord(entry: Pick<ExternalActivityPayload, "adapter" | "status" | "completion" | "detail">): { status: ExternalStatus; because: string } | undefined {
  if (entry.adapter !== "managed-command" || entry.status !== "SUCCEEDED" || entry.completion) return undefined;
  const detail = entry.detail ?? "";
  const cut = detail.indexOf(" — the command's exit code");
  const whole = detail.endsWith(DETAIL_SUFFIX) || (cut !== -1 && !detail.slice(0, cut).endsWith("…"));
  const command = cut === -1 ? detail : detail.slice(0, cut);
  const words = command.split(/\s+/).map((word) => word.replace(/^['"]+|['"]+$/g, "")).filter(Boolean);
  const flag = NO_WAIT_FLAGS.find((candidate) => on(words, candidate));
  const first = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  const reason = flag ?? (first === -1 ? undefined : returnsBeforeDone(words[first].slice(words[first].lastIndexOf("/") + 1), words.slice(first + 1)));
  if (reason) return { status: "REQUESTED", because: `recorded from exit 0 alone; the request was accepted, its completion was never observed (${reason})` };
  if (!whole) return { status: "UNKNOWN", because: "recorded from exit 0 alone and the stored command is cut, so whether it waited for the result cannot be told" };
  if (/[|;&]/.test(command) || /^(?:\S*\/)?(?:sh|bash|zsh)$/.test(words[first] ?? "")) return { status: "UNKNOWN", because: "recorded from the exit code of a command with several steps" };
  return undefined;
}
