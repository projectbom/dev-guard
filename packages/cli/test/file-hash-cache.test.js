// Baseline file hashes (0.16): thousands of dirty files are hashed through
// stdin (no E2BIG), and a stat-keyed cache in the tree's Git dir re-hashes
// only files whose size/mtime/inode changed — never a file modified within
// the racy window of the cache's write.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { hashWorkingFiles } from "../dist/git.js";
import { fixtureEnv } from "./support/fixture-env.js";

const execFileAsync = promisify(execFile);
const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function repo() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "devguard-hash-")));
  cleanup.push(root);
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: root, env: fixtureEnv({}) });
  return root;
}

const gitHash = async (root, file) => (await execFileAsync("git", ["hash-object", "--no-filters", "--", file], { cwd: root })).stdout.trim();

test("hashWorkingFiles: thousands of files (past the argument limit) all get their blob ids", { timeout: 120_000 }, async () => {
  const root = await repo();
  const files = [];
  await mkdir(join(root, "a-rather-long-directory-name-to-make-the-argument-list-large", "nested-evidence-folder"), { recursive: true });
  for (let index = 0; index < 12_000; index += 1) {
    const file = `a-rather-long-directory-name-to-make-the-argument-list-large/nested-evidence-folder/evidence-file-number-${index}.json`;
    files.push(file);
  }
  // In batches: a CI runner caps a process near 10K open files.
  for (let start = 0; start < files.length; start += 200) {
    await Promise.all(files.slice(start, start + 200).map((file, offset) => writeFile(join(root, file), `{"n":${start + offset}}\n`)));
  }
  const hashes = await hashWorkingFiles(root, files);
  assert.equal(Object.keys(hashes).length, files.length, "every file hashed (the old argv form returned none here)");
  assert.equal(hashes[files[7]], await gitHash(root, files[7]));
});

test("hashWorkingFiles: the cache is reused only for unchanged, non-racy files", async () => {
  const root = await repo();
  await writeFile(join(root, "old.txt"), "old content\n");
  await writeFile(join(root, "new.txt"), "aaaa\n");
  const past = new Date(Date.now() - 60_000);
  await utimes(join(root, "old.txt"), past, past);
  const first = await hashWorkingFiles(root, ["old.txt", "new.txt", "missing.txt"]);
  assert.equal(first["old.txt"], await gitHash(root, "old.txt"));
  assert.equal(first["new.txt"], await gitHash(root, "new.txt"));
  assert.equal(first["missing.txt"], undefined, "a deleted file has no hash");
  const cachePath = join(root, ".git", "devguard-file-hashes.json");
  assert.ok(existsSync(cachePath), "kept in the tree's Git dir, not in the working tree");

  // Same size, rewritten right away (same tick possible): the racy rule re-hashes it.
  await writeFile(join(root, "new.txt"), "bbbb\n");
  const second = await hashWorkingFiles(root, ["old.txt", "new.txt"]);
  assert.equal(second["new.txt"], await gitHash(root, "new.txt"));
  assert.notEqual(second["new.txt"], first["new.txt"]);

  // An old, unchanged file is taken from the cache (proved by a planted entry).
  const cache = JSON.parse(await readFile(cachePath, "utf8"));
  cache.entries["old.txt"][3] = "planted-cached-id";
  cache.writtenAt = Date.now();
  await writeFile(cachePath, JSON.stringify(cache));
  assert.equal((await hashWorkingFiles(root, ["old.txt"]))["old.txt"], "planted-cached-id");
  // Changed size or mtime: hashed again, the cache is not trusted.
  await writeFile(join(root, "old.txt"), "old content, edited\n");
  await utimes(join(root, "old.txt"), past, past);
  assert.equal((await hashWorkingFiles(root, ["old.txt"]))["old.txt"], await gitHash(root, "old.txt"));
  // A corrupt cache is ignored, never trusted.
  await writeFile(cachePath, "{not json");
  assert.equal((await hashWorkingFiles(root, ["old.txt"]))["old.txt"], await gitHash(root, "old.txt"));
});
