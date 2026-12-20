/**
 * Slim entry for the Desktop Commander shell guard (`~/.zshenv` block):
 * `node dist/dc-shell-hook.js start|end`. Same as `dev-guard hook dc-shell
 * start|end`, without loading the whole CLI on every remote command.
 */
import { runDcShellHook } from "./dc-shell-guard.js";

await runDcShellHook(process.argv.slice(2));
