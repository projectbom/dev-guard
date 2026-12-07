// Soak child for git-watch.test.js (run with --expose-gc): N real polls of
// the watch-side Git observer (ledger tail, budget, fingerprint) against a
// small fixture, with commits and two large fast-forward bursts mixed in.
// Prints one JSON line with heap/RSS samples and the fold's sizes.
import { execFileSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { GitObserver } from "../../dist/git-observer.js";
import { GitLedgerTail } from "../../dist/git-watch.js";

const [root, worktree, pollsText, ...bursts] = process.argv.slice(2);
const polls = Number(pollsText);
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Soak", GIT_AUTHOR_EMAIL: "soak@example.invalid", GIT_COMMITTER_NAME: "Soak", GIT_COMMITTER_EMAIL: "soak@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
delete gitEnv.INIT_CWD;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] });

const sample = () => {
  globalThis.gc();
  globalThis.gc();
  const usage = process.memoryUsage();
  return { heapUsed: usage.heapUsed, rss: usage.rss };
};

const tail = new GitLedgerTail(root);
const observer = new GitObserver(root, { ledger: tail });
let events = 0;
let written = 0;
let warm;
const samples = []; // one per 100 polls: bounded
const started = Date.now();
for (let index = 1; index <= polls; index += 1) {
  if (index % 10 === 0) git(worktree, "commit", "-q", "--allow-empty", "-m", `soak ${index}`);
  if (index === Math.floor(polls * 0.3) && bursts[0]) git(root, "merge", "-q", "--ff-only", bursts[0]);
  if (index === Math.floor(polls * 0.6) && bursts[1]) git(root, "merge", "-q", "--ff-only", bursts[1]);
  const result = await observer.poll();
  events += result.events.length;
  if (result.written) written += 1;
  if (index === 100) warm = sample();
  if (index % 100 === 0) samples.push({ poll: index, ...sample() });
}
const final = sample();
const state = observer.gitState;
const ledger = await stat(join(root, ".devguard/events/task-events.jsonl"));
console.log(
  JSON.stringify({
    polls,
    ms: Date.now() - started,
    warm,
    final,
    samples,
    events,
    writes: written,
    ledgerBytes: ledger.size,
    tail: tail.stats,
    sizes: { worktrees: state.worktrees.length, recent: state.recent.length, seenCommits: state.seenCommits.length, commits: state.counts.commits }
  })
);
