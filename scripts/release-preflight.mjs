#!/usr/bin/env node
// Release preflight for @dev-guard/cli. Read-only: it never pushes, tags,
// publishes, or changes any account. It packs the CLI into a temp dir and asks
// git, gh and npm questions, then prints one PASS/WARN/FAIL row per check.
//
//   node scripts/release-preflight.mjs --tag next [--expect-sha1 <sha1>] [--offline] [--json]
//
// Exit 0 when nothing FAILs, 1 otherwise, 2 on bad arguments.
// Why it exists: docs/releasing.md ("Past failures").

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_DIR = join(ROOT, "packages/cli");
const ALLOWED_TOP_FILES = new Set(["package.json", "README.md", "LICENSE"]);

// ---------- pure helpers (unit-tested) ----------

export function parseArgs(argv) {
  const opts = { tag: undefined, expectSha1: undefined, offline: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tag") opts.tag = argv[++i];
    else if (a === "--expect-sha1") opts.expectSha1 = argv[++i];
    else if (a === "--offline") opts.offline = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.help && (!opts.tag || opts.tag.startsWith("--"))) throw new Error("--tag <dist-tag> is required (next for a release candidate, latest for a final release)");
  if (opts.expectSha1 !== undefined && !/^[0-9a-f]{40}$/.test(opts.expectSha1)) throw new Error("--expect-sha1 needs a 40-hex sha1");
  return opts;
}

export function isPrerelease(version) {
  return /^\d+\.\d+\.\d+-/.test(version);
}

// npm: publishing without --tag sets `latest`, prerelease or not (checked with
// npm 10.9.0: "Publishing ... with tag latest" for 0.15.0-rc.0). The guard is ours.
export function checkTagPolicy(version, tag) {
  if (/^v?\d/.test(tag)) return { status: "FAIL", detail: `dist-tag "${tag}" starts with a digit or "v"; npm rejects or discourages tags that look like versions` };
  if (isPrerelease(version) && tag === "latest") return { status: "FAIL", detail: `${version} is a prerelease; publishing it as latest would make \`npm i -g @dev-guard/cli\` install it` };
  if (!isPrerelease(version) && tag !== "latest") return { status: "WARN", detail: `${version} is a final version published under "${tag}"; latest will not move` };
  return { status: "PASS", detail: `${version} → ${tag}` };
}

export function checkPackFiles(files) {
  const unexpected = files.filter((f) => !f.startsWith("dist/") && !ALLOWED_TOP_FILES.has(f));
  const missing = ["package.json", "dist/index.js"].filter((f) => !files.includes(f));
  if (unexpected.length || missing.length) {
    return { status: "FAIL", detail: [unexpected.length && `unexpected: ${unexpected.slice(0, 5).join(", ")}`, missing.length && `missing: ${missing.join(", ")}`].filter(Boolean).join("; ") };
  }
  return { status: "PASS", detail: `${files.length} files, dist-only` };
}

export function checkPackedManifest(manifest) {
  const deps = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
  const ws = Object.entries(deps).filter(([, v]) => String(v).startsWith("workspace:"));
  if (ws.length) return { status: "FAIL", detail: `workspace: ranges left in the tarball (${ws.map(([k]) => k).join(", ")}); pack with pnpm, not npm` };
  return { status: "PASS", detail: Object.entries(deps).map(([k, v]) => `${k}@${v}`).join(", ") };
}

export function normalizeRepoUrl(url) {
  return String(url || "")
    .trim()
    .replace(/^git\+/, "")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/")
    .replace(/\.git$/, "")
    .replace(/\/$/, "")
    .toLowerCase();
}

export function ownerRepo(url) {
  const m = normalizeRepoUrl(url).match(/github\.com\/([^/]+)\/([^/]+)$/);
  return m ? { owner: m[1], repo: m[2] } : undefined;
}

// GitHub check runs for one commit. Jobs whose name says "experimental" are reported, not required.
export function classifyCheckRuns(runs) {
  const required = runs.filter((r) => !/experimental/i.test(r.name));
  if (!required.length) return { status: "FAIL", detail: "no CI check runs on this commit (push it and wait for CI)" };
  const pending = required.filter((r) => r.status !== "completed");
  const bad = required.filter((r) => r.status === "completed" && !["success", "skipped", "neutral"].includes(r.conclusion));
  if (bad.length) return { status: "FAIL", detail: `failed: ${bad.map((r) => `${r.name} (${r.conclusion})`).join("; ")}` };
  if (pending.length) return { status: "FAIL", detail: `still running: ${pending.map((r) => r.name).join("; ")}` };
  const experimental = runs.length - required.length;
  return { status: "PASS", detail: `${required.length} required job(s) succeeded${experimental ? `, ${experimental} experimental not required` : ""}` };
}

export function gitHubPermission(permissions) {
  if (!permissions) return "unknown";
  for (const level of ["admin", "maintain", "push", "triage", "pull"]) if (permissions[level]) return level;
  return "none";
}

export function exitCodeFor(results) {
  return results.some((r) => r.status === "FAIL") ? 1 : 0;
}

// ---------- probes ----------

function run(cmd, args, opts = {}) {
  try {
    const stdout = execFileSync(cmd, args, { cwd: opts.cwd ?? ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: opts.timeout ?? 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env } });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout ?? "").trim(), stderr: String(error.stderr ?? error.message).trim(), code: error.status };
  }
}

function firstLine(text) {
  return String(text).split("\n").find((l) => l.trim()) ?? "";
}

async function main(opts) {
  const results = [];
  const add = (id, r, fix) => results.push({ id, status: r.status, detail: r.detail, ...(r.status !== "PASS" && fix ? { fix } : {}) });

  const cliPkg = JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8"));
  const version = cliPkg.version;
  const tagName = `v${version}`;
  const head = run("git", ["rev-parse", "HEAD"]).stdout;
  const branch = run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout || "(detached)";

  // Local
  const dirty = run("git", ["status", "--porcelain"]).stdout;
  add("git.clean", dirty ? { status: "FAIL", detail: `${dirty.split("\n").length} changed/untracked path(s)` } : { status: "PASS", detail: `${branch} @ ${head.slice(0, 12)}` }, "commit or stash; the release is cut from a clean, pushed commit");
  add("npm.tag-policy", checkTagPolicy(version, opts.tag), "use --tag next for an rc; latest only for a final version");
  // Agent plugins (0.17) ship from this repository's marketplace in lockstep with the CLI.
  const plugins = run(process.execPath, [join(ROOT, "scripts/sync-plugins.mjs"), "--check"], { cwd: ROOT });
  add("plugins.sync", plugins.ok ? { status: "PASS", detail: firstLine(plugins.stdout) } : { status: "FAIL", detail: firstLine(plugins.stderr) || "plugins out of sync" }, "node scripts/sync-plugins.mjs, then commit the generated plugin files");

  let packed;
  if (!existsSync(join(CLI_DIR, "dist/index.js"))) {
    add("package.build", { status: "FAIL", detail: "packages/cli/dist is missing" }, "pnpm install --frozen-lockfile && pnpm -r build");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "devguard-preflight-"));
    try {
      const p = run("pnpm", ["pack", "--pack-destination", dir], { cwd: CLI_DIR, timeout: 120_000 });
      const tgz = readdirSync(dir).find((f) => f.endsWith(".tgz"));
      if (!p.ok || !tgz) {
        add("package.pack", { status: "FAIL", detail: firstLine(p.stderr) || "pnpm pack produced no tarball" }, "run pnpm pack in packages/cli and read the error");
      } else {
        const file = join(dir, tgz);
        const bytes = readFileSync(file);
        const sha1 = createHash("sha1").update(bytes).digest("hex");
        const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        const files = run("tar", ["-tzf", file]).stdout.split("\n").filter(Boolean).map((f) => f.replace(/^package\//, ""));
        const manifest = JSON.parse(run("tar", ["-xOzf", file, "package/package.json"]).stdout);
        const shebang = run("tar", ["-xOzf", file, "package/dist/index.js"]).stdout.startsWith("#!/usr/bin/env node");
        packed = { tgz, sha1, integrity, bytes: bytes.length, manifest };
        add("package.files", checkPackFiles(files), "fix packages/cli/package.json \"files\"");
        add("package.manifest", checkPackedManifest(manifest), "pack with pnpm (it rewrites workspace:*)");
        add("package.shebang", shebang ? { status: "PASS", detail: "dist/index.js starts with #!/usr/bin/env node" } : { status: "FAIL", detail: "dist/index.js has no node shebang" });
        add(
          "package.sha1",
          opts.expectSha1 ? (opts.expectSha1 === sha1 ? { status: "PASS", detail: `${sha1} matches the approved candidate` } : { status: "FAIL", detail: `${sha1} ≠ approved ${opts.expectSha1}` }) : { status: "WARN", detail: `${sha1} (no --expect-sha1 given; record it in the release request)` },
          "rebuild from the approved commit with the locked toolchain, or re-approve the new tarball",
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (opts.offline) return finish(results, { version, head, branch, packed, tag: opts.tag });

  // GitHub: one repository, two credentials (git push uses the git credential helper, gh uses its own token).
  const origin = run("git", ["remote", "get-url", "origin"]).stdout;
  const want = cliPkg.repository?.url;
  const sameRepo = normalizeRepoUrl(origin) === normalizeRepoUrl(want);
  add("github.origin", sameRepo ? { status: "PASS", detail: normalizeRepoUrl(origin) } : { status: "FAIL", detail: `origin ${origin} ≠ package repository ${want}` }, "npm provenance and trusted publishing require repository.url to match the GitHub repo");
  const target = ownerRepo(want);

  const remoteHeads = run("git", ["ls-remote", "--heads", "origin"]);
  const pushed = remoteHeads.ok && remoteHeads.stdout.split("\n").some((l) => l.startsWith(head));
  add("git.pushed", pushed ? { status: "PASS", detail: `${head.slice(0, 12)} is a branch head on origin` } : { status: "FAIL", detail: remoteHeads.ok ? "HEAD is not a branch head on origin" : firstLine(remoteHeads.stderr) }, "push the release branch first");

  if (branch !== "(detached)") {
    const dry = run("git", ["push", "--dry-run", "--porcelain", "origin", `HEAD:refs/heads/${branch}`], { timeout: 60_000 });
    add("git.push-credential", dry.ok ? { status: "PASS", detail: "git push authenticates with write access (dry run)" } : { status: "FAIL", detail: firstLine(dry.stderr) }, "the account in your git credential helper needs write access to the repository");
  }

  const ghUser = run("gh", ["api", "user", "--jq", ".login"]);
  if (!ghUser.ok) {
    add("github.gh-account", { status: "FAIL", detail: firstLine(ghUser.stderr) || "gh is not logged in" }, "gh auth login (as the repository owner or a collaborator)");
  } else if (target) {
    const perm = run("gh", ["api", `repos/${target.owner}/${target.repo}`, "--jq", ".permissions"]);
    const level = perm.ok ? gitHubPermission(JSON.parse(perm.stdout || "null")) : "unknown";
    const canWrite = ["admin", "maintain", "push"].includes(level);
    add(
      "github.gh-account",
      canWrite ? { status: "PASS", detail: `gh account ${ghUser.stdout} has ${level} on ${target.owner}/${target.repo} (PR + Release possible)` } : { status: "FAIL", detail: `gh account ${ghUser.stdout} has ${level} on ${target.owner}/${target.repo}: pull requests from a branch of this repo and GitHub Releases will be refused` },
      `either \`gh auth login\` as ${target.owner} then \`gh auth switch --user ${target.owner}\`, or ${target.owner} adds ${ghUser.stdout} as a collaborator; never copy the git credential into gh`,
    );

    const checks = run("gh", ["api", `repos/${target.owner}/${target.repo}/commits/${head}/check-runs?per_page=100`, "--jq", "[.check_runs[] | {name, status, conclusion}]"]);
    add("github.ci", checks.ok ? classifyCheckRuns(JSON.parse(checks.stdout || "[]")) : { status: "FAIL", detail: firstLine(checks.stderr) }, "wait for CI on this exact commit; fix required failures");

    const tags = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tagName}`, `refs/tags/${tagName}^{}`]);
    const tagLines = tags.stdout.split("\n").filter(Boolean);
    const peeled = (tagLines.find((l) => l.endsWith("^{}")) ?? tagLines[0] ?? "").split(/\s+/)[0];
    add("github.tag", !tagLines.length ? { status: "PASS", detail: `${tagName} not on origin yet` } : peeled === head ? { status: "PASS", detail: `${tagName} already points at HEAD` } : { status: "FAIL", detail: `${tagName} exists on origin at ${peeled.slice(0, 12)}, not HEAD` }, "never move a pushed tag; bump the version instead");

    const rel = run("gh", ["release", "view", tagName, "--repo", `${target.owner}/${target.repo}`, "--json", "isPrerelease,isDraft,url"]);
    add("github.release", rel.ok ? { status: "WARN", detail: `a release for ${tagName} already exists: ${rel.stdout}` } : { status: "PASS", detail: `no release for ${tagName} yet` });
  }

  // npm
  const name = cliPkg.name;
  const already = run("npm", ["view", `${name}@${version}`, "version"]);
  add("npm.version-free", already.ok && already.stdout ? { status: "FAIL", detail: `${name}@${version} is already on the registry (versions are immutable)` } : { status: "PASS", detail: `${name}@${version} not published yet` }, "bump the version");
  const tagsNow = run("npm", ["view", name, "dist-tags", "--json"]);
  add("npm.dist-tags", tagsNow.ok ? { status: "PASS", detail: `now: ${tagsNow.stdout.replace(/\s+/g, " ")}` } : { status: "WARN", detail: firstLine(tagsNow.stderr) });
  const coreRange = packed?.manifest?.dependencies?.["@dev-guard/core"];
  if (coreRange) {
    const core = run("npm", ["view", `@dev-guard/core@${coreRange}`, "version"]);
    add("npm.core-dependency", core.ok && core.stdout ? { status: "PASS", detail: `@dev-guard/core@${coreRange} is on the registry` } : { status: "FAIL", detail: `@dev-guard/core@${coreRange} is not on the registry` }, "publish @dev-guard/core first");
  }
  const who = run("npm", ["whoami"]);
  if (!who.ok) {
    add("npm.login", { status: "FAIL", detail: firstLine(who.stderr) || "npm whoami failed" }, "npm login (web login; classic tokens were removed by npm in 2025-11)");
  } else {
    const owners = run("npm", ["owner", "ls", name]);
    const isOwner = owners.ok && owners.stdout.split("\n").some((l) => l.split(/\s+/)[0] === who.stdout);
    add("npm.login", isOwner ? { status: "PASS", detail: `npm user ${who.stdout} is a maintainer of ${name}` } : { status: "FAIL", detail: `npm user ${who.stdout} is not listed by npm owner ls ${name}` }, "log in as a package maintainer");
  }

  return finish(results, { version, head, branch, packed, tag: opts.tag });
}

function finish(results, meta) {
  return { results, meta };
}

function print({ results, meta }, json) {
  if (json) {
    process.stdout.write(JSON.stringify({ ...meta, packed: meta.packed && { tgz: meta.packed.tgz, sha1: meta.packed.sha1, integrity: meta.packed.integrity, bytes: meta.packed.bytes }, results }, null, 2) + "\n");
    return;
  }
  const w = Math.max(...results.map((r) => r.id.length));
  console.log(`release preflight: @dev-guard/cli ${meta.version} → --tag ${meta.tag}  (${meta.branch} @ ${meta.head.slice(0, 12)})`);
  for (const r of results) {
    console.log(`${r.status.padEnd(4)}  ${r.id.padEnd(w)}  ${r.detail}`);
    if (r.fix) console.log(`${" ".repeat(6 + w)}  → ${r.fix}`);
  }
  if (meta.packed) console.log(`tarball ${meta.packed.tgz}: sha1 ${meta.packed.sha1}, ${meta.packed.bytes} bytes, ${meta.packed.integrity}`);
  const fails = results.filter((r) => r.status === "FAIL").length;
  console.log(fails ? `NOT READY: ${fails} check(s) failed` : "READY: no check failed (publishing still needs its own approval)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`release-preflight: ${error.message}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log("usage: node scripts/release-preflight.mjs --tag <next|latest> [--expect-sha1 <sha1>] [--offline] [--json]");
    process.exit(0);
  }
  const out = await main(opts);
  print(out, opts.json);
  process.exit(exitCodeFor(out.results));
}
