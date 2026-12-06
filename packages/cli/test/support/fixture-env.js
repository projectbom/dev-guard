// Environment for a CLI / hook / MCP child a test starts against its fixture.
//
// The CLI resolves its project root as `INIT_CWD || cwd` (src/index.ts), and
// pnpm sets INIT_CWD for every lifecycle script to the directory the command
// was started from. A test child that inherits it therefore acts on the
// developer's checkout (its AGENTS.md, CLAUDE.md and .devguard ledger) instead
// of the fixture passed as `cwd`. Dropping it makes `cwd` the only root the
// child sees — exactly what a bare `node --test` run already does. A test that
// exercises INIT_CWD itself can still pass it explicitly in `overrides`.
export function fixtureEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  if (!Object.hasOwn(overrides, "INIT_CWD")) delete env.INIT_CWD;
  return env;
}
