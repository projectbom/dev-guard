// Environment for a CLI / hook / MCP child a test starts against its fixture.
//
// pnpm sets INIT_CWD for every lifecycle script to the directory the command
// was started from, and the CLI re-roots up to INIT_CWD when its working
// directory is inside it (src/project-root.ts). A test child that inherits it
// and runs inside the checkout would act on the developer's checkout (its
// AGENTS.md, CLAUDE.md and .devguard ledger) instead of the fixture. Dropping
// it makes `cwd` the only root the child sees — exactly what a bare
// `node --test` run already does. A test that
// exercises INIT_CWD itself can still pass it explicitly in `overrides`.
//
// DEV_GUARD_NO_BROWSER: a test never opens the developer's browser, even for
// a dashboard-enabled watch run from a terminal.
export function fixtureEnv(overrides = {}) {
  const env = { ...process.env, DEV_GUARD_NO_BROWSER: "1", ...overrides };
  if (!Object.hasOwn(overrides, "INIT_CWD")) delete env.INIT_CWD;
  return env;
}
