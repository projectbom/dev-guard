// Test-suite isolation: a CLI child started by a test must act on the fixture
// it was given, never on the checkout the suite was launched from. pnpm sets
// INIT_CWD for `pnpm --filter @dev-guard/cli test`, and the CLI re-roots up to
// INIT_CWD when its working directory is inside it (project-root.ts), so a
// child started inside the checkout would act on the developer's real repo
// (AGENTS.md, CLAUDE.md, .devguard ledger).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const CLI = new URL("../dist/index.js", import.meta.url).pathname;
const TEST_DIR = new URL(".", import.meta.url).pathname;
const CANARY_TEXT = "# canary — must never be rewritten by a test\n";

async function canaryAndFixture() {
  const canary = await mkdtemp(join(tmpdir(), "devguard-iso-canary-"));
  const fixture = await mkdtemp(join(tmpdir(), "devguard-iso-fixture-"));
  await writeFile(join(canary, "AGENTS.md"), CANARY_TEXT);
  return { canary, fixture };
}

async function withInitCwd(value, run) {
  const saved = process.env.INIT_CWD;
  process.env.INIT_CWD = value;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.INIT_CWD;
    else process.env.INIT_CWD = saved;
  }
}

test("fixtureEnv: an inherited INIT_CWD no longer redirects a CLI child away from its fixture", async () => {
  const { canary, fixture } = await canaryAndFixture();
  await withInitCwd(canary, () =>
    execFileAsync(process.execPath, [CLI, "install-agent-instructions", "--force"], { cwd: fixture, env: fixtureEnv() })
  );
  assert.equal(await readFile(join(canary, "AGENTS.md"), "utf8"), CANARY_TEXT, "the INIT_CWD directory is untouched");
  assert.deepEqual(await readdir(canary), ["AGENTS.md"], "nothing was created in the INIT_CWD directory");
  assert.match(await readFile(join(fixture, "AGENTS.md"), "utf8"), /DevGuard/, "the fixture received the instructions");
  assert.ok(existsSync(join(fixture, "CLAUDE.md")));
});

test("negative control: the raw parent environment does leak INIT_CWD into a child below it (why fixtureEnv exists)", async () => {
  // `pnpm --filter @dev-guard/cli test`: INIT_CWD is the checkout, the child runs below it in the same tree.
  const { canary } = await canaryAndFixture();
  await mkdir(join(canary, ".git"));
  const fixture = join(canary, "packages", "cli");
  await mkdir(fixture, { recursive: true });
  await withInitCwd(canary, () =>
    execFileAsync(process.execPath, [CLI, "install-agent-instructions", "--force"], { cwd: fixture, env: { ...process.env } })
  );
  assert.notEqual(await readFile(join(canary, "AGENTS.md"), "utf8"), CANARY_TEXT, "the child wrote to INIT_CWD, not to its cwd");
  assert.equal(existsSync(join(fixture, "AGENTS.md")), false);
});

test("a foreign INIT_CWD (not above the working directory) is ignored even in the raw environment", async () => {
  const { canary, fixture } = await canaryAndFixture();
  await mkdir(join(canary, ".git"));
  await withInitCwd(canary, () =>
    execFileAsync(process.execPath, [CLI, "install-agent-instructions", "--force"], { cwd: fixture, env: { ...process.env } })
  );
  assert.equal(await readFile(join(canary, "AGENTS.md"), "utf8"), CANARY_TEXT, "the INIT_CWD project is untouched");
  assert.match(await readFile(join(fixture, "AGENTS.md"), "utf8"), /DevGuard/, "the working directory received the instructions");
});

test("fixtureEnv keeps an explicitly requested INIT_CWD and every other variable", async () => {
  await withInitCwd("/somewhere/real", async () => {
    assert.equal(fixtureEnv().INIT_CWD, undefined);
    assert.equal(fixtureEnv({ INIT_CWD: "/fixture" }).INIT_CWD, "/fixture");
    assert.equal(fixtureEnv({ HOME: "/h" }).HOME, "/h");
    assert.equal(fixtureEnv().PATH, process.env.PATH);
    assert.equal(process.env.INIT_CWD, "/somewhere/real", "the parent env is not mutated");
  });
});

// Static guard for new tests: every direct CLI / MCP child must receive an
// explicit env, and a file that starts the CLI must not hand it a raw copy
// of process.env unless that file strips INIT_CWD itself.
function callText(source, start) {
  let depth = 0;
  for (let i = source.indexOf("(", start); i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")" && --depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

test("every CLI or MCP child spawned by a test file gets an isolated env", async () => {
  const files = (await readdir(TEST_DIR)).filter((name) => name.endsWith(".test.js"));
  const cliCall = /\b(?:execFileAsync|execFile|execFileSync|spawn|spawnSync)\(\s*process\.execPath,\s*\[\s*(?:cliEntry|CLI)\b|new StdioClientTransport\(/g;
  const problems = [];
  let calls = 0;
  for (const name of files) {
    if (name === "test-isolation.test.js") continue;
    const source = await readFile(join(TEST_DIR, name), "utf8");
    const starts = [...source.matchAll(cliCall)].map((match) => match.index);
    if (starts.length === 0) continue;
    for (const start of starts) {
      calls += 1;
      if (!/\benv\b/.test(callText(source, start))) {
        problems.push(`${name}:${source.slice(0, start).split("\n").length} starts the CLI without an explicit env`);
      }
    }
    if (/\.\.\.process\.env\b/.test(source) && !/delete env\.INIT_CWD/.test(source)) {
      problems.push(`${name} copies process.env for a CLI child without dropping INIT_CWD — use fixtureEnv()`);
    }
  }
  assert.ok(calls >= 15, `the guard found the suite's CLI children (${calls})`);
  assert.deepEqual(problems, []);
});
