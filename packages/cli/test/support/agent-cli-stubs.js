// Setup installs a client's completion hook only when that client's CLI is on
// PATH (`command -v claude` / `command -v codex`, agent-strategies.ts). A
// developer machine has both; a fresh machine or a CI runner has neither.
// Tests that assert the Claude and Codex hooks put inert stubs first on PATH,
// so they do not depend on what the machine happens to have installed.
// The stubs are only ever detected, never meant to run: if one is executed it
// fails loudly (exit 97).
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export function agentCliStubPath(basePath = process.env.PATH ?? "") {
  const dir = mkdtempSync(join(tmpdir(), "devguard-agent-cli-stubs-"));
  for (const name of ["claude", "codex"]) {
    const path = join(dir, name);
    writeFileSync(path, '#!/bin/sh\necho "test stub: $0 must not be executed" >&2\nexit 97\n');
    chmodSync(path, 0o755);
  }
  return `${dir}${delimiter}${basePath}`;
}
