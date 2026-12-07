// Child for spawn-fd-reserve.test.js: fills the low fd numbers like a large chokidar watch, then spawns git.
import { openSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
const withReserve = process.argv[2] === "reserve";
if (withReserve) {
  const { installSpawnFdReserve } = await import("../../dist/spawn-fd-reserve.js");
  installSpawnFdReserve({ force: true });
}
const fds = [];
while (fds.length < 11_000) fds.push(openSync("/dev/null", "r"));
const results = [];
for (let i = 0; i < 5; i += 1) {
  try {
    await run("git", ["--version"]);
    results.push("ok");
  } catch (error) {
    results.push(error.code ?? "error");
  }
}
// Concurrent spawns too (the observer and the main-worktree reads can overlap).
const attempt = async () => {
  try {
    await run("git", ["--version"]); // may also throw synchronously (spawn EBADF)
    return "ok";
  } catch (error) {
    return error.code ?? "error";
  }
};
const parallel = await Promise.all(Array.from({ length: 4 }, attempt));
process.stdout.write(JSON.stringify({ maxFd: Math.max(...fds), results, parallel }));
