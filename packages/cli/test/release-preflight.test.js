// scripts/release-preflight.mjs: the pure checks behind the release gate (docs/releasing.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseArgs,
  isPrerelease,
  checkTagPolicy,
  checkPackFiles,
  checkPackedManifest,
  normalizeRepoUrl,
  ownerRepo,
  classifyCheckRuns,
  gitHubPermission,
  exitCodeFor,
} from "../../../scripts/release-preflight.mjs";

test("a prerelease is never published as latest; a final version under another tag only warns", () => {
  assert.equal(isPrerelease("0.15.0-rc.0"), true);
  assert.equal(isPrerelease("0.15.0"), false);
  assert.equal(checkTagPolicy("0.15.0-rc.0", "latest").status, "FAIL");
  assert.equal(checkTagPolicy("0.15.0-rc.0", "next").status, "PASS");
  assert.equal(checkTagPolicy("0.15.0", "latest").status, "PASS");
  assert.equal(checkTagPolicy("0.15.0", "next").status, "WARN");
  assert.equal(checkTagPolicy("0.15.0-rc.0", "v0.15").status, "FAIL", "tags that look like versions are refused");
});

test("--tag is required and arguments are strict", () => {
  assert.throws(() => parseArgs([]), /--tag/);
  assert.throws(() => parseArgs(["--tag"]), /--tag/);
  assert.throws(() => parseArgs(["--tag", "next", "--publish"]), /unknown argument/);
  assert.throws(() => parseArgs(["--tag", "next", "--expect-sha1", "abc"]), /40-hex/);
  assert.deepEqual(parseArgs(["--tag", "next", "--offline", "--json"]), { tag: "next", expectSha1: undefined, offline: true, json: true });
  assert.equal(parseArgs(["--help"]).help, true);
});

test("the tarball is dist-only and carries no workspace: ranges", () => {
  assert.equal(checkPackFiles(["package.json", "README.md", "LICENSE", "dist/index.js", "dist/a.js.map"]).status, "PASS");
  assert.equal(checkPackFiles(["package.json", "dist/index.js", "src/index.ts"]).status, "FAIL");
  assert.equal(checkPackFiles(["package.json", "README.md"]).status, "FAIL", "dist/index.js missing");
  assert.equal(checkPackedManifest({ dependencies: { "@dev-guard/core": "0.11.0", zod: "3" } }).status, "PASS");
  assert.equal(checkPackedManifest({ dependencies: { "@dev-guard/core": "workspace:*" } }).status, "FAIL");
});

test("repository URLs compare across git+https, ssh and .git forms", () => {
  const forms = ["git+https://github.com/projectbom/dev-guard.git", "https://github.com/projectbom/dev-guard", "git@github.com:projectbom/dev-guard.git", "https://github.com/ProjectBom/dev-guard/"];
  for (const f of forms) assert.equal(normalizeRepoUrl(f), "https://github.com/projectbom/dev-guard", f);
  assert.deepEqual(ownerRepo(forms[0]), { owner: "projectbom", repo: "dev-guard" });
  assert.equal(ownerRepo("https://gitlab.com/a/b"), undefined);
});

test("CI gate: every required job succeeded; experimental jobs are reported only", () => {
  const ok = { status: "completed", conclusion: "success" };
  assert.equal(classifyCheckRuns([]).status, "FAIL");
  assert.equal(classifyCheckRuns([{ name: "build (macos, node 22)", ...ok }, { name: "build (ubuntu) — experimental", status: "completed", conclusion: "failure" }]).status, "PASS");
  assert.equal(classifyCheckRuns([{ name: "build (macos, node 22)", status: "completed", conclusion: "failure" }]).status, "FAIL");
  assert.equal(classifyCheckRuns([{ name: "build (macos, node 22)", status: "in_progress", conclusion: null }]).status, "FAIL");
  assert.equal(classifyCheckRuns([{ name: "only experimental", status: "completed", conclusion: "success" }].map((r) => ({ ...r, name: "x — experimental" }))).status, "FAIL", "no required job at all");
});

test("gh permission: pull-only (the 0.13–0.15 release blocker) is not enough", () => {
  assert.equal(gitHubPermission({ admin: false, maintain: false, push: false, triage: false, pull: true }), "pull");
  assert.equal(gitHubPermission({ admin: true, push: true, pull: true }), "admin");
  assert.equal(gitHubPermission(undefined), "unknown");
  assert.equal(exitCodeFor([{ status: "PASS" }, { status: "WARN" }]), 0);
  assert.equal(exitCodeFor([{ status: "PASS" }, { status: "FAIL" }]), 1);
});
