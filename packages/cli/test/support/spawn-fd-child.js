// Child for spawn-fd-reserve.test.js: fills the low fd numbers like a large chokidar watch, then spawns git.
import { closeSync, openSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
const withReserve = process.argv[2] === "reserve";
if (withReserve) {
  const { installSpawnFdReserve } = await import("../../dist/spawn-fd-reserve.js");
  installSpawnFdReserve({ force: true });
}
const fds = [];
while (fds.length < 11_000) {
  try {
    fds.push(openSync("/dev/null", "r"));
  } catch (error) {
    // The machine cannot hold 11,000 fds (open-file limit or the kernel's
    // per-process cap): the case under test cannot be built here.
    if (error.code !== "EMFILE" && error.code !== "ENFILE") throw error;
    const held = fds.length;
    for (const fd of fds) closeSync(fd); // stdout itself needs a free fd
    console.log(JSON.stringify({ cannotFill: held }));
    process.exit(0);
  }
}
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
