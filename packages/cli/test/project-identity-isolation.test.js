// Project identity and policy isolation (release blocker found in the real
// ChatGPT + Desktop Commander E2E, 0.14.0-rc.0).
//
// Desktop Commander's remote was started with `npm exec` from project A, so
// every remote shell inherited INIT_CWD=A. The CLI chose its root as
// `INIT_CWD || cwd`: `cd B && dev-guard policy show` answered with A's policy,
// and `agent status` listed A's sessions. The shell guard, meanwhile, judged a
// script only by its first `cd`.
//
// Every scenario runs in temp projects with their own HOME/ZDOTDIR; on macOS
// they live under /tmp so /tmp vs /private/tmp spellings are exercised.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ensureDevguardWorkspace } from "../dist/runtime-state.js";
import { devguardPaths } from "../dist/paths.js";
import { readFolded } from "../dist/governance.js";
import { resolveCliRoot, describeCliRoot } from "../dist/project-root.js";
import { dcCommandTargets } from "../dist/dc-shell-guard.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CLEAN = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", DC_REMOTE_DEVICE: "", CODEX_SANDBOX: "", DEV_GUARD_AGENT: "", DEV_GUARD_DC_GUARD: "", ZDOTDIR: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const HAS_ZSH = existsSync("/bin/zsh");
// /tmp is a symlink to /private/tmp on macOS: the spelling the E2E used.
const TMP_LINKED = existsSync("/private/tmp") && (await realpath("/tmp").catch(() => "/tmp")) === "/private/tmp";

const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

const run = async (file, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, ...options });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
};
const lastJson = (stdout) => {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return line.startsWith("{") ? JSON.parse(line) : undefined;
};
const sha = async (file) => createHash("sha256").update(await readFile(file).catch(() => Buffer.alloc(0))).digest("hex");

async function gitProject(root, policy) {
  await mkdir(root, { recursive: true });
  const git = (...args) => execFileAsync("git", args, { cwd: root, env: fixtureEnv(gitIdentity) });
  await git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await writeFile(join(root, "README.md"), "# fixture\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  if (policy) await writeFile(join(root, devguardPaths.config), `${JSON.stringify({ policy }, null, 2)}\n`);
  return root;
}

/** Two independent Git projects: A observe (like PartnerFlow), B guard (like the E2E fixture). */
async function world() {
  const base = TMP_LINKED ? "/tmp" : tmpdir();
  const spelled = await mkdtemp(join(base, "devguard-pid-"));
  const parent = await realpath(spelled);
  cleanup.push(parent);
  const a = await gitProject(join(parent, "project-a"), { mode: "observe" });
  const b = await gitProject(join(parent, "project-b"), { mode: "guard" });
  const home = join(parent, "home");
  const bin = join(parent, "bin");
  await mkdir(home);
  await mkdir(bin);
  // `dev-guard` on PATH is this build; `vercel` is a fake deploy that proves whether it ran.
  await writeFile(join(bin, "dev-guard"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  await writeFile(join(bin, "vercel"), `#!/bin/sh\necho "$PWD $@" >> "${join(parent, "vercel-ran.txt")}"\n`, { mode: 0o755 });
  return { parent, spelledParent: spelled, a, b, home, bin, ranMarker: join(parent, "vercel-ran.txt") };
}

function envOf(w, extra = {}) {
  const value = fixtureEnv({ ...CLEAN, HOME: w.home, ZDOTDIR: w.home, PATH: `${w.bin}:${process.env.PATH}`, ...extra });
  delete value.NODE_TEST_CONTEXT;
  return value;
}

/** The environment Desktop Commander's remote hands its shells when it was started with `npm exec` in `from`. */
const npmExecEnv = (from) => ({ INIT_CWD: from, npm_config_local_prefix: from, npm_package_json: join(from, "package.json"), npm_command: "exec", npm_lifecycle_event: "npx", PWD: from });

const cli = (w, args, { cwd, extra = {} }) => run(process.execPath, [CLI, ...args], { cwd, env: envOf(w, extra) });
/** Desktop Commander start_process: `zsh -l -c '<command>'`, started in `start`, DC_REMOTE_DEVICE=true, INIT_CWD=`start`. */
const dcShell = (w, start, script, extra = {}) => run("/bin/zsh", ["-l", "-c", script], { cwd: start, env: envOf(w, { DC_REMOTE_DEVICE: "true", ...npmExecEnv(start), ...extra }) });

async function installGuard(w) {
  const installed = await cli(w, ["install-hooks", "--agent", "desktop-commander"], { cwd: w.b });
  assert.equal(installed.code, 0, installed.stderr);
}

const approvalsOf = async (root) => (await readFolded(root)).agents?.approvals ?? [];
const policyOf = async (root) => (await readFolded(root)).agents?.policy ?? [];

// --- 1. root resolution ---------------------------------------------------------

test("resolveCliRoot: the working directory decides; INIT_CWD only re-roots from below it, in the same tree", async () => {
  const w = await world();
  const sub = join(w.b, "packages", "web");
  await mkdir(sub, { recursive: true });
  const nested = await gitProject(join(w.b, "vendor", "nested"));

  assert.deepEqual(resolveCliRoot({}, w.b), { root: w.b, source: "cwd", cwd: w.b });
  // The reported defect: an inherited INIT_CWD of another project.
  const foreign = resolveCliRoot({ INIT_CWD: w.a }, w.b);
  assert.equal(foreign.root, w.b);
  assert.equal(foreign.ignored?.reason, "outside-cwd");
  assert.match(describeCliRoot(foreign), /INIT_CWD=.*project-a ignored/);
  // pnpm --filter: cwd below INIT_CWD, same tree.
  assert.deepEqual(resolveCliRoot({ INIT_CWD: w.b }, sub), { root: w.b, source: "INIT_CWD", cwd: sub, initCwd: w.b });
  // A nested repository in between is its own project.
  const across = resolveCliRoot({ INIT_CWD: w.b }, nested);
  assert.equal(across.root, nested);
  assert.equal(across.ignored?.reason, "separate-tree");
  // An agent server started from a non-project directory (e.g. HOME) never becomes the root.
  const home = resolveCliRoot({ INIT_CWD: w.parent }, w.b);
  assert.equal(home.root, w.b);
  assert.equal(home.ignored?.reason, "not-a-project");
  assert.equal(resolveCliRoot({ INIT_CWD: "relative/dir" }, w.b).ignored?.reason, "not-absolute");
  assert.equal(resolveCliRoot({ INIT_CWD: join(w.parent, "gone") }, w.b).ignored?.reason, "missing");

  // Spellings: a symlink to B and (macOS) /tmp vs /private/tmp are the same directory.
  const link = join(w.parent, "link-to-b");
  await symlink(w.b, link);
  assert.deepEqual(resolveCliRoot({ INIT_CWD: link }, sub), { root: link, source: "INIT_CWD", cwd: sub, initCwd: link });
  assert.equal(resolveCliRoot({ INIT_CWD: link }, w.b).source, "cwd", "same directory: the working directory");
  if (TMP_LINKED) {
    const viaTmp = join(w.spelledParent, "project-b");
    assert.ok(viaTmp.startsWith("/tmp/") && w.b.startsWith("/private/tmp/"));
    assert.equal(resolveCliRoot({ INIT_CWD: viaTmp }, sub).source, "INIT_CWD");
    assert.equal(resolveCliRoot({ INIT_CWD: join(w.spelledParent, "project-a") }, w.b).ignored?.reason, "outside-cwd");
  }
});

test("dcCommandTargets: every top-level cd is followed; unfollowable changes are flagged", () => {
  const t = (script, env) => dcCommandTargets(script, "/start", "/home/u", env);
  assert.deepEqual(t("cd /b && vercel deploy"), { directories: ["/b"] });
  assert.deepEqual(t("ls; cd /b; rm x"), { directories: ["/start", "/b"] });
  assert.deepEqual(t("cd /a && git status && cd /b && vercel deploy"), { directories: ["/a", "/b"] });
  assert.deepEqual(t("cd /a\ncd ../b\nls"), { directories: ["/b"] });
  assert.deepEqual(t("cd ~/p && ls"), { directories: ["/home/u/p"] });
  assert.deepEqual(t("cd '/my dir' && ls"), { directories: ["/my dir"] });
  assert.deepEqual(t("git commit -m 'cd into it' && echo \"cd /x\""), { directories: ["/start"] }, "quoted text is not a cd");
  assert.deepEqual(t("cd $X && rm -rf y"), { directories: [], dynamic: "cd $X" });
  assert.deepEqual(t("cd $X && rm -rf y", { X: "/b" }), { directories: [], dynamic: "cd $X", reached: ["/b"] }, "an exported variable's target is involved");
  assert.deepEqual(t("(cd /b && vercel deploy)"), { directories: ["/b"] }, "a literal cd scoped to a subshell is followed, the shell stays put");
  assert.deepEqual(t("cd /a; v=$(cd /a/w && git rev-parse HEAD); echo $v"), { directories: ["/a", "/a/w"] });
  assert.deepEqual(t("(cd $X && vercel deploy)").dynamic, "(cd $X && vercel deploy)", "a scoped cd that cannot be followed stays unfollowable");
  assert.deepEqual(t("cd /a && cat > x.py <<'PY'\ncd /elsewhere\nimport os\nPY\npython3 x.py"), { directories: ["/a"] }, "a here-document body is data, not commands");
  assert.deepEqual(t("cd - && ls").dynamic, "cd -");
  assert.equal(t("pushd /b && vercel deploy").dynamic, "pushd /b");
  assert.equal(t("ls | cd /b").dynamic, "ls | cd /b");
  assert.equal(t("if cd /b; then ls; fi").dynamic, "if cd /b");
  assert.equal(t("cd a b").dynamic, "cd a b", "zsh two-argument cd substitutes");
  assert.equal(t("cd sub && ls", { CDPATH: "/elsewhere" }).dynamic, "cd sub");
  assert.deepEqual(t("cd $X; cd /b && ls"), { directories: ["/b"], dynamic: "cd $X" }, "an absolute cd is followed again");
  assert.deepEqual(t("cd \"$X\" && ls", { X: "/b" }).reached, ["/b"]);
});

// --- 2. CLI: the project of the working directory, never the inherited INIT_CWD's ----------

test("CLI with A's INIT_CWD inherited: cd B → B's policy, sessions, doctor; and the other way round", { timeout: 120_000 }, async () => {
  const w = await world();
  // A has an open agent task (like PartnerFlow's Codex work).
  const startA = await cli(w, ["agent", "start", "--task", "release work in A"], { cwd: w.a, extra: { DEV_GUARD_AGENT_PROVIDER: "codex" } });
  assert.equal(startA.code, 0, startA.stderr);
  const aTask = (await readFolded(w.a)).tasks.at(-1).taskId;
  const aLedger = await sha(join(w.a, devguardPaths.projectEvents));

  const policyB = lastJson((await cli(w, ["policy", "show", "--json"], { cwd: w.b, extra: npmExecEnv(w.a) })).stdout);
  assert.equal(policyB.mode, "guard");
  assert.equal(policyB.project, w.b);
  assert.match(policyB.resolvedFrom, /ignored/);
  const policyA = lastJson((await cli(w, ["policy", "show", "--json"], { cwd: w.a, extra: npmExecEnv(w.b) })).stdout);
  assert.equal(policyA.mode, "observe");
  assert.equal(policyA.project, w.a);

  const statusB = lastJson((await cli(w, ["agent", "status", "--json", "--no-desktop-commander"], { cwd: w.b, extra: npmExecEnv(w.a) })).stdout);
  assert.equal(statusB.project, w.b);
  assert.equal(statusB.policy.mode, "guard");
  assert.ok(!JSON.stringify(statusB).includes(aTask), "A's task is not listed for B");
  const statusA = lastJson((await cli(w, ["agent", "status", "--json", "--no-desktop-commander"], { cwd: w.a, extra: npmExecEnv(w.b) })).stdout);
  assert.ok(statusA.sessions.some((session) => session.taskId === aTask));

  const doctor = lastJson((await cli(w, ["doctor", "--governance", "--json"], { cwd: w.b, extra: npmExecEnv(w.a) })).stdout);
  assert.equal(doctor.project.devguardProject, w.b);
  assert.match(doctor.project.resolvedFrom, /INIT_CWD=.*project-a ignored/);

  // Read-only lookups wrote nothing to A.
  assert.equal(await sha(join(w.a, devguardPaths.projectEvents)), aLedger);
});

test("explicit --project must contain the directory the command runs in", { timeout: 60_000 }, async () => {
  const w = await world();
  const bLedger = await sha(join(w.b, devguardPaths.projectEvents));
  const mismatch = await cli(w, ["agent", "run", "--project", w.b, "--kind", "TEST", "--", "node", "-e", "0"], { cwd: w.a, extra: npmExecEnv(w.a) });
  assert.notEqual(mismatch.code, 0);
  assert.match(`${mismatch.stdout}${mismatch.stderr}`, /outside/);
  assert.equal(await sha(join(w.b, devguardPaths.projectEvents)), bLedger, "nothing recorded in B");
});

// --- 3. Desktop Commander shell started in A --------------------------------------

test("DC shell started in A (observe, INIT_CWD=A): cd B → B's policy and B's approvals only", { skip: !HAS_ZSH && "zsh not installed", timeout: 180_000 }, async () => {
  const w = await world();
  await installGuard(w);
  const aLedger = await sha(join(w.a, devguardPaths.projectEvents));

  // The exact E2E command.
  const shown = await dcShell(w, w.a, `cd ${w.b} && dev-guard policy show`);
  assert.equal(shown.code, 0, shown.stderr);
  const view = lastJson(shown.stdout);
  assert.equal(view.mode, "guard");
  assert.equal(view.project, w.b);

  // A risky command after cd B is held under B's guard policy.
  const held = await dcShell(w, w.a, `cd ${w.b} && vercel deploy --prod`);
  assert.equal(held.code, 3, held.stderr);
  const refusal = lastJson(held.stdout);
  assert.equal(refusal.refused, "approval_required");
  assert.equal(existsSync(w.ranMarker), false, "not run");
  assert.deepEqual((await approvalsOf(w.b)).map((entry) => entry.approvalId), [refusal.approvalId], "the approval request is B's");
  assert.equal((await approvalsOf(w.a)).length, 0);
  assert.equal(await sha(join(w.a, devguardPaths.projectEvents)), aLedger, "A's ledger untouched");

  // Other spellings of B: /tmp vs /private/tmp, a symlink.
  const link = join(w.parent, "link-to-b");
  await symlink(w.b, link);
  const spellings = [link, ...(TMP_LINKED ? [join(w.spelledParent, "project-b")] : [])];
  for (const spelled of spellings) {
    const again = await dcShell(w, w.a, `cd ${spelled} && vercel deploy --prod`);
    assert.equal(again.code, 3, `${spelled}: ${again.stderr}`);
    assert.equal(lastJson(again.stdout).refused, "approval_required");
  }
  assert.equal((await approvalsOf(w.b)).length, 1 + spellings.length);

  // Without cd, the same command in A runs (observe) and is recorded in A only.
  const inA = await dcShell(w, w.a, "vercel deploy --prod");
  assert.equal(inA.code, 0, inA.stderr);
  assert.match(await readFile(w.ranMarker, "utf8"), new RegExp(`${w.a} deploy --prod`));
  assert.equal((await policyOf(w.a)).at(-1).mode, "observe");
  assert.ok((await policyOf(w.b)).every((entry) => entry.mode === "guard"));

  // The reverse: a shell started in B (guard), cd A → A's observe policy.
  const toA = await dcShell(w, w.b, `cd ${w.a} && dev-guard policy show --json`);
  assert.equal(lastJson(toA.stdout).mode, "observe");
});

test("DC shell: a script that spans projects, or changes directory unfollowably, is stopped when a guard project is involved", { skip: !HAS_ZSH && "zsh not installed", timeout: 180_000 }, async () => {
  const w = await world();
  await installGuard(w);
  const before = { a: await sha(join(w.a, devguardPaths.projectEvents)), b: await sha(join(w.b, devguardPaths.projectEvents)) };

  const spans = await dcShell(w, w.a, `cd ${w.a} && git status --short && cd ${w.b} && vercel deploy --prod`);
  assert.equal(spans.code, 3, spans.stderr);
  const refusal = lastJson(spans.stdout);
  assert.equal(refusal.refused, "ambiguous_project");
  assert.deepEqual(refusal.projects.map((entry) => entry.mode).sort(), ["guard", "observe"]);

  const dynamic = await dcShell(w, w.b, 'cd "$TARGET" && vercel deploy --prod', { TARGET: w.a });
  assert.equal(dynamic.code, 3, "started in a guard project, cd to an unknown place: stopped");
  assert.equal(lastJson(dynamic.stdout).refused, "ambiguous_project");
  const viaVariable = await dcShell(w, w.a, 'cd "$TARGET" && vercel deploy --prod', { TARGET: w.b });
  assert.equal(viaVariable.code, 3, "started in A (observe), cd to an exported B path: B is involved");

  assert.equal(existsSync(w.ranMarker), false, "nothing ran");
  assert.equal(await sha(join(w.a, devguardPaths.projectEvents)), before.a, "nothing recorded in A");
  assert.equal(await sha(join(w.b, devguardPaths.projectEvents)), before.b, "nothing recorded in B");

  // A literal cd scoped to a subshell is followed: the deploy runs in B, so B's policy (guard) decides — and records it in B.
  const subshell = await dcShell(w, w.a, `(cd ${w.b} && vercel deploy --prod)`);
  assert.equal(subshell.code, 3, "subshell cd into B from A: B's guard policy holds it");
  assert.equal(lastJson(subshell.stdout).refused, "approval_required");
  assert.equal(existsSync(w.ranMarker), false, "still nothing ran");
  assert.equal(await sha(join(w.a, devguardPaths.projectEvents)), before.a, "nothing recorded in A");

  // Only observe projects involved: it runs, recorded in no project (never in the wrong one).
  const c = await gitProject(join(w.parent, "project-c"), { mode: "observe" });
  const cLedger = await sha(join(c, devguardPaths.projectEvents));
  const observeOnly = await dcShell(w, w.a, `cd ${w.a} && git status --short && cd ${c} && vercel deploy --prod`);
  assert.equal(observeOnly.code, 0, observeOnly.stderr);
  assert.match(observeOnly.stderr, /not recorded in any project/);
  assert.equal(await sha(join(w.a, devguardPaths.projectEvents)), before.a);
  assert.equal(await sha(join(c, devguardPaths.projectEvents)), cLedger);
});

test("DC shell: a linked Git worktree of B is B (policy, approvals); the CLI agrees", { skip: !HAS_ZSH && "zsh not installed", timeout: 180_000 }, async () => {
  const w = await world();
  await installGuard(w);
  const worktree = join(w.parent, "b-feature");
  await execFileAsync("git", ["worktree", "add", "-q", "-b", "feature", worktree], { cwd: w.b, env: fixtureEnv(gitIdentity) });

  const shown = lastJson((await dcShell(w, w.a, `cd ${worktree} && dev-guard policy show --json`)).stdout);
  assert.equal(shown.mode, "guard");
  assert.equal(shown.project, w.b);
  assert.equal(shown.worktree, worktree);

  const held = await dcShell(w, w.a, `cd ${worktree} && vercel deploy --prod`);
  assert.equal(held.code, 3, held.stderr);
  const approval = (await approvalsOf(w.b)).at(-1);
  assert.equal(approval.approvalId, lastJson(held.stdout).approvalId);
  assert.equal((await policyOf(w.b)).at(-1).worktree, "<outside>/b-feature");
  assert.equal(existsSync(join(worktree, ".devguard")), false, "no state is created in the worktree");
  assert.equal((await approvalsOf(w.a)).length, 0);
});

test("DC shells in several projects at once: each command is judged and recorded by its own project", { skip: !HAS_ZSH && "zsh not installed", timeout: 240_000 }, async () => {
  const w = await world();
  await installGuard(w);
  const runs = [];
  for (let index = 0; index < 4; index += 1) {
    // Shells start in the opposite project each time, as a long-lived remote would.
    runs.push(dcShell(w, w.b, `cd ${w.a} && vercel deploy --prod --tag a${index}`).then((result) => ({ project: "a", result })));
    runs.push(dcShell(w, w.a, `cd ${w.b} && vercel deploy --prod --tag b${index}`).then((result) => ({ project: "b", result })));
    runs.push(dcShell(w, w.a, `cd ${w.b} && dev-guard policy show --json`).then((result) => ({ project: "b-show", result })));
  }
  const results = await Promise.all(runs);
  for (const { project, result } of results) {
    if (project === "a") assert.equal(result.code, 0, result.stderr);
    if (project === "b") assert.equal(result.code, 3, result.stderr);
    if (project === "b-show") assert.equal(lastJson(result.stdout).mode, "guard");
  }
  const ran = (await readFile(w.ranMarker, "utf8")).trim().split("\n");
  assert.equal(ran.length, 4);
  assert.ok(ran.every((line) => line.startsWith(`${w.a} deploy --prod --tag a`)), "only A's deploys ran, in A");
  const aPolicy = await policyOf(w.a);
  const bPolicy = await policyOf(w.b);
  assert.equal(aPolicy.length, 4);
  assert.ok(aPolicy.every((entry) => entry.mode === "observe" && /--tag a\d/.test(entry.command)), "A records only A's commands");
  assert.equal(bPolicy.length, 4);
  assert.ok(bPolicy.every((entry) => entry.mode === "guard" && /--tag b\d/.test(entry.command)), "B records only B's commands");
  assert.equal((await approvalsOf(w.a)).length, 0);
  assert.equal((await approvalsOf(w.b)).length, 4);
});
