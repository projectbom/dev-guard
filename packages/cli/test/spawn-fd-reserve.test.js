/**
 * macOS: a watch holding >10,240 fds (chokidar, one per watched file) could
 * not start ANY child — posix_spawn refuses pipe fds >= OPEN_MAX (EBADF), so
 * the Git Observer never polled on PartnerFlow. The low-fd reserve keeps
 * spawning working. Runs in a child process: the reserve patches
 * ChildProcess#spawn process-wide.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { fixtureEnv } from "./support/fixture-env.js";

const run = promisify(execFile);
const CHILD = fileURLToPath(new URL("./support/spawn-fd-child.js", import.meta.url));

// The child opens 11,000 fds. Its soft limit is raised when the hard limit
// allows; a machine that still cannot hold them (e.g. a CI runner whose kernel
// caps a process at 10,240) makes the child report it, and the test skips with
// the reason instead of failing on EMFILE before the case under test.
const RAISE = "ulimit -n 12000 2>/dev/null";

test("with >10,240 fds open, git spawns only with the low-fd reserve (macOS posix_spawn EBADF)", { skip: process.platform !== "darwin" ? "macOS only" : false }, async (t) => {
  const child = async (mode) => JSON.parse((await run("sh", ["-c", `${RAISE}; exec "$0" "$@"`, process.execPath, CHILD, mode], { env: fixtureEnv({}), maxBuffer: 1024 * 1024 })).stdout);
  const without = await child("plain");
  if (without.cannotFill !== undefined) {
    t.skip(`needs 11,000 open files; this machine allows ${without.cannotFill}`);
    return;
  }
  assert.ok(without.maxFd >= 10_240, `fds filled past OPEN_MAX (${without.maxFd})`);
  assert.deepEqual([...new Set(without.results)], ["EBADF"], "the failure this guards against still reproduces without the reserve");
  const withReserve = await child("reserve");
  assert.ok(withReserve.maxFd >= 10_240);
  assert.deepEqual(withReserve.results, ["ok", "ok", "ok", "ok", "ok"], "sequential spawns keep working (the reserve refills after each child)");
  assert.deepEqual(withReserve.parallel, ["ok", "ok", "ok", "ok"], "concurrent spawns work");
});
