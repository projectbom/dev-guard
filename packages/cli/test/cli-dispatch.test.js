// Top-level argument triage (0.14). A mistyped command, a stray flag, or a
// whole command line passed as ONE argument (zsh does not word-split "$c")
// used to run the legacy natural-language task flow, which rewrote
// `.devguard/task.md`, `AI_CONTEXT.md` and the scan caches of a real project.
// Every rejected input here must exit 2 and leave the project and HOME
// byte-for-byte unchanged; read-only commands must not write either.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { classifyTopLevel, nearestCommand, TOP_LEVEL_COMMANDS } from "../dist/cli-dispatch.js";
import { ensureDevguardWorkspace } from "../dist/runtime-state.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CLEAN = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", DC_REMOTE_DEVICE: "", CODEX_SANDBOX: "", DEV_GUARD_AGENT: "" };
const gitIdentity = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

let repo;
const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

before(async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "devguard-dispatch-")));
  cleanup.push(parent);
  const root = join(parent, "project");
  const home = join(parent, "home");
  const bin = join(parent, "bin");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(home);
  await mkdir(bin);
  const git = (...args) => execFileAsync("git", args, { cwd: root, env: fixtureEnv(gitIdentity) });
  await git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".devguard/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { test: "true" } })}\n`);
  await writeFile(join(root, "src", "app.ts"), "export const value = 1;\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await ensureDevguardWorkspace(root);
  // A pre-existing task the legacy flow would overwrite.
  await writeFile(join(root, ".devguard", "task.md"), "## 목표\nthe user's real task\n");
  // `dev-guard` on PATH, so the shell tests call it the way a user does.
  await writeFile(join(bin, "dev-guard"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  repo = { parent, root, home, bin };
});

function env(extra = {}) {
  return fixtureEnv({ ...CLEAN, HOME: repo.home, PATH: `${repo.bin}:${process.env.PATH}`, ...extra });
}

async function cli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: repo.root, env: env(), maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function shell(binary, script) {
  try {
    const { stdout, stderr } = await execFileAsync(binary, ["-c", script], { cwd: repo.root, env: env() });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

/** path → size:mtime:sha1 of every file under the project (minus .git) and HOME. */
async function snapshot() {
  const out = new Map();
  async function walk(dir, base) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.set(`${base}:${relative(repo.parent, path)}/`, "dir");
        await walk(path, base);
      } else {
        const info = await stat(path);
        const hash = createHash("sha1").update(await readFile(path)).digest("hex");
        out.set(`${base}:${relative(repo.parent, path)}`, `${info.size}:${info.mtimeMs}:${hash}`);
      }
    }
  }
  await walk(repo.root, "project");
  await walk(repo.home, "home");
  return out;
}

function diff(before, after) {
  const changed = [];
  for (const [key, value] of after) if (before.get(key) !== value) changed.push(before.has(key) ? `changed ${key}` : `created ${key}`);
  for (const key of before.keys()) if (!after.has(key)) changed.push(`deleted ${key}`);
  return changed;
}

async function assertNoWrites(run, label) {
  const before = await snapshot();
  const result = await run();
  const changes = diff(before, await snapshot());
  assert.deepEqual(changes, [], `${label} wrote: ${changes.join(", ")}`);
  return result;
}

test("classifyTopLevel: commands, typos, unsplit command lines and requests", () => {
  for (const command of TOP_LEVEL_COMMANDS) {
    if (["init", "done", "knowledge", "status", "reset", "telemetry", "self-check", "check", "update", "handoff", "mcp"].includes(command)) continue;
    assert.deepEqual(classifyTopLevel([command, "anything"]), { kind: "command", command });
  }
  // mcp: only `--project <dir>` (a stray word used to be ignored silently).
  assert.deepEqual(classifyTopLevel(["mcp", "--project", "/abs/project"]), { kind: "command", command: "mcp" });
  assert.equal(classifyTopLevel(["mcp", "anything"]).kind, "error");
  assert.equal(classifyTopLevel(["mcp", "--project"]).kind, "error");
  const errors = [
    ["agent status --json"], // zsh: dev-guard $c
    ["agent status --json", "--no-desktop-commander"],
    ["agnet", "status"],
    ["agnet"],
    ["stauts"],
    ["doctr", "--governance"],
    ["dashbaord"],
    ["--governance"],
    ["-x"],
    [""],
    ["  "],
    ["status", "--json"], // status takes no flags
    ["reset", "now"],
    ["init", "."],
    ["done", "PASS"],
    ["check", "--everything"],
    ["foo"], // one bare word is ambiguous
    ["foo", "--json"],
    ["sudo", "status"],
    ["check the login flow"], // a request that starts with a command word
    ["fix --verbose handling"],
    ["remove", "unused", "imports"] // `remove` is one edit from `remote`
  ];
  for (const argv of errors) {
    const decision = classifyTopLevel(argv);
    assert.equal(decision.kind, "error", `${JSON.stringify(argv)} → ${JSON.stringify(decision)}`);
    assert.equal(decision.exitCode, 2);
    assert.match(decision.message, /Nothing was run or written/);
  }
  const requests = [
    ["add a login page"],
    ["로그인 페이지 추가"],
    ["add", "a", "login", "page"],
    ["add a login page", "--copy"],
    ["fix the status page", "--check", "--debug-context"],
    ["add", "a", "status", "badge"]
  ];
  for (const argv of requests) assert.deepEqual(classifyTopLevel(argv), { kind: "legacy-task", args: argv }, JSON.stringify(argv));
  assert.deepEqual(classifyTopLevel(["check", "--local"]), { kind: "command", command: "check" });
  assert.deepEqual(classifyTopLevel(["handoff", "--task", "x y", "--continue"]), { kind: "command", command: "handoff" });
  assert.deepEqual(classifyTopLevel(["reset", "--help"]), { kind: "command", command: "reset" });
  assert.deepEqual(classifyTopLevel([]), { kind: "command", command: "help" });
  assert.equal(nearestCommand("agnet"), "agent");
  assert.equal(nearestCommand("aprroval"), "approval");
  assert.equal(nearestCommand("test"), undefined, "test is two edits from reset: not a typo");
  assert.equal(nearestCommand("add"), undefined);
});

test("rejected input exits 2 and leaves the project and HOME unchanged (argv arrays)", async () => {
  const cases = [
    ["agent status --json"],
    ["agnet", "status", "--json"],
    ["agent status", "--json"],
    ["doctor --governance --json"],
    ["policy show"],
    ["approval list"],
    ["stauts"],
    ["--json"],
    ["reset", "now"],
    ["init", "--force"],
    ["done", "--status", "PASS"],
    ["foo"],
    ["check the login flow"],
    ["sudo", "agent", "status"]
  ];
  for (const args of cases) {
    const result = await assertNoWrites(() => cli(args), JSON.stringify(args));
    assert.equal(result.code, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.match(result.stderr, /Nothing was run or written/, JSON.stringify(args));
    assert.equal(result.stdout, "", JSON.stringify(args));
  }
  assert.equal(await readFile(join(repo.root, ".devguard", "task.md"), "utf8"), "## 목표\nthe user's real task\n");
  assert.equal(existsSync(join(repo.root, ".devguard", "AI_CONTEXT.md")), false);
});

test("zsh: an unsplit $c is refused; an array runs the command", { skip: !existsSync("/bin/zsh") && "zsh not installed" }, async () => {
  const unsplit = await assertNoWrites(() => shell("/bin/zsh", 'c="agent status --json"; dev-guard $c'), "zsh $c");
  assert.equal(unsplit.code, 2, unsplit.stderr);
  assert.match(unsplit.stderr, /arrived as ONE argument/);
  assert.match(unsplit.stderr, /dev-guard agent status --json/);

  const loop = await assertNoWrites(() => shell("/bin/zsh", 'for c in "agent status --json" "policy show"; do dev-guard $c; echo "rc=$?"; done'), "zsh loop");
  assert.deepEqual(loop.stdout.match(/rc=\d+/g), ["rc=2", "rc=2"]);

  const array = await shell("/bin/zsh", 'cmd=(agent status --json --no-desktop-commander); dev-guard "${cmd[@]}"');
  assert.equal(array.code, 0, array.stderr);
  assert.equal(JSON.parse(array.stdout).policy.mode, "observe");
});

test("bash: word-split $c runs the command; \"$c\" quoted is refused; spaces inside one argument stay one argument", async () => {
  const split = await shell("bash", 'c="agent status --json --no-desktop-commander"; dev-guard $c');
  assert.equal(split.code, 0, split.stderr);
  assert.equal(JSON.parse(split.stdout).policy.mode, "observe");

  const quoted = await assertNoWrites(() => shell("bash", 'c="agent status --json"; dev-guard "$c"'), "bash \"$c\"");
  assert.equal(quoted.code, 2);
  assert.match(quoted.stderr, /arrived as ONE argument/);

  // A value with spaces after a real flag is a value, not a command line.
  const check = await assertNoWrites(() => shell("bash", 'dev-guard policy check -- git commit -m "fix the login page"'), "policy check");
  assert.equal(check.code, 0, check.stderr);
  assert.match(check.stdout, /git commit/);
});

test("read-only commands write nothing", async () => {
  // Warm-up: the first status/doctor may legitimately create nothing either;
  // run every command twice so a lazily created cache would also show up.
  const readOnly = [
    ["--help"],
    ["--help-advanced"],
    ["help", "advanced"],
    ["reset", "--help"],
    ["agent", "status", "--json", "--no-desktop-commander"],
    ["agent", "status", "--no-desktop-commander"],
    ["doctor"],
    ["doctor", "--governance", "--json"],
    ["policy", "show"],
    ["policy", "check", "--", "git", "push", "--force"],
    ["approval", "list"],
    ["remote", "status"],
    ["ledger"],
    ["ledger", "--json"],
    ["ledger", "repair"]
  ];
  for (const args of readOnly) {
    for (let round = 0; round < 2; round += 1) {
      const result = await assertNoWrites(() => cli(args), JSON.stringify(args));
      assert.equal(result.code, 0, `${JSON.stringify(args)}: ${result.stderr}`);
    }
  }
});
