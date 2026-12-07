// Read-plan routing tier (PartnerFlow 2026-12-06 audit, 137 prepares): routed
// Code Index CANDIDATEs were almost never read — 4 of 397 code files, 0 of
// 318 documents — while routed TARGET documents were (24 of 120, old ones
// most). So routed CANDIDATEs are capped and never documents; TARGETs and the
// stronger tiers (user inputs, references, execution lineage) are untouched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { ensureCodeIndex, ensureDevguardWorkspace, prepareTaskContext } from "../dist/runtime-state.js";

const execFileAsync = promisify(execFile);
const cleanup = [];
after(async () => {
  await Promise.all(cleanup.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

test("routed CANDIDATEs: at most 3, code/config only — documents only as TARGETs; user-named documents stay", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "devguard-routing-"));
  cleanup.push(root);
  const git = (...args) => execFileAsync("git", args, { cwd: root, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" } });
  await git("init", "-q");
  await put(root, ".gitignore", ".devguard/\n");
  await put(root, "package.json", JSON.stringify({ name: "fixture", private: true }));
  for (let index = 0; index < 8; index += 1) {
    await put(root, `src/ledger/rotation-${index}.ts`, `export function ledgerRotationCheckpoint${index}(bytes: number) {\n  // ledger rotation checkpoint budget\n  return bytes > ${index} * 1024;\n}\n`);
    await put(root, `docs/ledger/rotation-notes-${index}.md`, `# Ledger rotation checkpoint ${index}\n\nThe ledger rotation checkpoint budget and seed.\n`);
    await put(root, `evidence/ledger-rotation-${index}.json`, `${JSON.stringify({ ledger: "rotation", checkpoint: index, budget: index * 1024 })}\n`);
  }
  await git("add", "-A");
  await git("commit", "-q", "-m", "fixture");
  await ensureDevguardWorkspace(root);
  await ensureCodeIndex(root);

  const result = await prepareTaskContext({ root, task: "Fix the ledger rotation checkpoint budget in src/ledger.", persistTask: true });
  const routed = result.files.filter((file) => !file.source && file.role === "CANDIDATE");
  assert.ok(routed.length <= 3, `routed CANDIDATEs capped (${routed.map((file) => file.path).join(", ")})`);
  for (const file of routed) assert.match(file.path, /\.ts$/, `a routed CANDIDATE is code: ${file.path}`);
  assert.ok(result.files.length > 0, "the plan still routes");

  // A document the user names is a TARGET as before.
  const named = await prepareTaskContext({ root, task: "Update the ledger rotation notes.", explicitInputs: ["docs/ledger/rotation-notes-3.md"], persistTask: true });
  const note = named.files.find((file) => file.path === "docs/ledger/rotation-notes-3.md");
  assert.equal(note?.role, "TARGET");
});
