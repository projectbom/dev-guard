/**
 * Low-fd reserve for child processes of a long-running watch (macOS).
 *
 * chokidar 4 (no fsevents) holds one kqueue fd per watched FILE: on a real
 * project (a large monorepo, ~22K files) the watch has every fd number below
 * 10,240 in use. libuv starts children with posix_spawn on macOS, and
 * posix_spawn_file_actions_adddup2 refuses a source fd >= OPEN_MAX (10,240)
 * with EBADF — so once the file watcher was READY, EVERY child of the watch
 * process failed with `spawn EBADF`: the Git Observer's `git` calls, the
 * main-worktree `git` reads, `open` for the dashboard. (Measured: 10,200
 * open fds → git spawns; 10,300 → EBADF; 23,000 with 8 low fds free → OK.)
 *
 * The reserve holds a few LOW fd numbers (/dev/null, O_CLOEXEC) taken before
 * the file watcher starts. Around each `ChildProcess#spawn` — the one method
 * `spawn`, `execFile` and `exec` all go through — it closes them, so the new
 * child's stdio pipes get low numbers, and takes back whatever low numbers
 * are free again right after the call and when the child closes. Nothing is
 * signalled or inherited; `spawnSync` is not covered (the watch does not use
 * it once the file watcher runs).
 */
import { ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";

/** A reserve fd must stay well below OPEN_MAX (10,240) to be usable for a child's pipe. */
const LOW_FD_LIMIT = 8_192;
/** One spawn with three piped stdio streams needs ~7 fds while it is created; room for a few at once. */
const DEFAULT_RESERVE = 48;

export interface SpawnFdReserve {
  /** Low fds held right now. */
  held(): number;
  uninstall(): void;
}

let installed: SpawnFdReserve | undefined;

export function installSpawnFdReserve(options: { size?: number; force?: boolean } = {}): SpawnFdReserve | undefined {
  if (installed) return installed;
  if (process.platform !== "darwin" && !options.force) return undefined;
  const target = Math.max(8, options.size ?? DEFAULT_RESERVE);
  const reserve: number[] = [];
  const refill = (): void => {
    while (reserve.length < target) {
      let fd: number;
      try {
        fd = openSync("/dev/null", "r");
      } catch {
        return;
      }
      if (fd >= LOW_FD_LIMIT) {
        // No low number free right now (children still hold theirs): retried when one closes.
        closeSync(fd);
        return;
      }
      reserve.push(fd);
    }
  };
  const release = (): void => {
    for (const fd of reserve.splice(0)) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  };
  refill();
  const proto = ChildProcess.prototype as unknown as { spawn: (this: ChildProcess, options: unknown) => unknown };
  const original = proto.spawn;
  proto.spawn = function spawnWithLowFds(this: ChildProcess, spawnOptions: unknown) {
    release();
    try {
      return original.call(this, spawnOptions);
    } finally {
      refill();
      this.once("close", refill);
      this.once("error", refill);
    }
  };
  installed = {
    held: () => reserve.length,
    uninstall: () => {
      proto.spawn = original;
      release();
      installed = undefined;
    }
  };
  return installed;
}
