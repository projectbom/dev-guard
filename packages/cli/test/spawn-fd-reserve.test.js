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

test("with >10,240 fds open, git spawns only with the low-fd reserve (macOS posix_spawn EBADF)", { skip: process.platform !== "darwin" }, async () => {
  const child = async (mode) => JSON.parse((await run(process.execPath, [CHILD, mode], { env: fixtureEnv({}), maxBuffer: 1024 * 1024 })).stdout);
  const without = await child("plain");
  assert.ok(without.maxFd >= 10_240, `fds filled past OPEN_MAX (${without.maxFd})`);
  assert.deepEqual([...new Set(without.results)], ["EBADF"], "the failure this guards against still reproduces without the reserve");
  const withReserve = await child("reserve");
  assert.ok(withReserve.maxFd >= 10_240);
  assert.deepEqual(withReserve.results, ["ok", "ok", "ok", "ok", "ok"], "sequential spawns keep working (the reserve refills after each child)");
  assert.deepEqual(withReserve.parallel, ["ok", "ok", "ok", "ok"], "concurrent spawns work");
});
