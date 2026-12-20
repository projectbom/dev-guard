# Releasing DevGuard

The official procedure for cutting a GitHub Release and publishing `@dev-guard/cli` to npm. The short form is [release-checklist.md](./release-checklist.md). Every rule here comes from a release that failed (see [Past failures](#past-failures-and-their-root-causes)) or from the GitHub and npm documentation listed under [References](#references).

Nothing in this guide works around a missing permission. When a step needs an account that the release machine lacks, the step stops and the account owner does it.

## Accounts

A release touches three separately authenticated systems. Each one must be checked on its own: one working does not mean the others will.

| System | Who acts | How it authenticates | Needs |
|---|---|---|---|
| `git push` to `projectbom/dev-guard` | the release machine | the git credential helper (macOS: `osxkeychain`, optionally per path with `credential.useHttpPath`) | write access (owner or collaborator) |
| `gh`: pull requests, GitHub Releases, CI status | the release machine | gh's own token (`gh auth status`) | write access for PRs from a branch of this repo and for Releases |
| npm publish / dist-tags | a maintainer of `@dev-guard/cli` | `npm login` session (or OIDC trusted publishing, see [Future](#future-publish-from-github-actions)) | maintainer listed by `npm owner ls @dev-guard/cli` |

Rules:

- The repository is owned by the **personal account** `projectbom`. On a personal-account repository a collaborator always has write access (push, pull requests, Releases), and only the owner can invite collaborators. There is no read-only collaborator role (GitHub, *Permission levels for a personal account repository*).
- `gh` must be logged in as an account with write access: the owner, or a collaborator the owner invited. One gh install can hold several accounts per host; `gh auth switch --user <login>` picks the active one, and `gh auth status` shows it.
- Never copy a git credential into gh (or the reverse). If the machine stores per-path git credentials for repositories of other accounts, do not run `gh auth setup-git`: it makes gh the git credential helper for every authenticated host and would change which account other repositories push with.
- npm: classic tokens were removed by npm in November 2025, so an old `~/.npmrc` token fails with `E401`. Log in with `npm login` before publishing; publishing then asks for the 2FA code if the account or package requires it.

`node scripts/release-preflight.mjs` checks all three before anything is changed.

## Policy

**Versions.** `@dev-guard/cli` and the root `package.json` carry the release version. `@dev-guard/core` is versioned separately and republished only when its contents change; the CLI depends on an exact core version that must already be on the registry.

**Release candidates** (`X.Y.Z-rc.N`):

- Published to npm under the dist-tag `next`. `latest` does not move, so `npm i -g @dev-guard/cli` keeps installing the last final release; testers use `npm i -g @dev-guard/cli@next`.
- npm puts a version under `latest` whenever `--tag` is omitted, prerelease or not (npm docs; confirmed with npm 10.9.0: `Publishing … with tag latest` for `0.15.0-rc.0`). `--tag next` is therefore mandatory, and the preflight refuses `--tag latest` for a prerelease.
- Tagged `vX.Y.Z-rc.N` (annotated) on **the exact commit whose tarball was approved**. A GitHub Release for that tag is marked *pre-release* and *not latest*.
- What gets published is **the approved tarball itself**, verified by its sha1, not a fresh pack. (`pnpm publish` re-packs, and by default refuses to run off `main`.)

**Final releases** (`X.Y.Z`):

- Merged to `main` first (a merge commit, so the approved commits stay on `main` unchanged), tagged `vX.Y.Z` on `main`, published under `latest`, and marked *Latest* on GitHub.

**Tags** are annotated (`git tag -a`) and never moved or deleted once pushed. A mistake gets a new version. Old lightweight tags (`v0.1.0`, `v0.3.1`, `v0.4.x`, `v0.7.0`) stay as they are.

**Branches.** A release branch is merged (or closed) before the next release branch is cut from it. 0.15 was cut from the unmerged 0.14 RC, so its pull request carries the 0.14 commits as well; avoid repeating that.

**Approvals.** Each of these needs its own explicit approval: merging the PR, pushing the tag, creating the GitHub Release, `npm publish`, moving `latest`, and upgrading any production install of DevGuard. A passing preflight approves none of them.

## Procedure

All commands run from the repository root of a clean checkout of the release commit. Use a separate worktree if the main checkout's `dist` is a live binary (`doctor --mcp` warns `DEV_CHECKOUT`): building it would change every running MCP server, hook and watch.

### 1. Candidate

```bash
pnpm install --frozen-lockfile
pnpm -r build
pnpm --filter @dev-guard/cli test          # foreground; all pass
git status --short                         # empty
git push origin <release-branch>           # CI runs on the push
```

Then pack once and record the candidate:

```bash
(cd packages/cli && pnpm pack --pack-destination ../../.release)
shasum .release/dev-guard-cli-<version>.tgz   # this sha1 is what gets approved
```

`pnpm pack`, not `npm pack`: only pnpm rewrites `workspace:*` to the real core version. `.release/` is git-ignored. Packing is reproducible: the same commit and lockfile give the same sha1.

### 2. Preflight

```bash
node scripts/release-preflight.mjs --tag next --expect-sha1 <sha1>
```

It checks, without changing anything: clean tree, tag policy, tarball contents (dist-only, no `workspace:` ranges, shebang, sha1), origin and `repository.url`, that the commit is pushed, that `git push` authenticates (dry run), the gh account's permission on the repository, required CI jobs on this exact commit (jobs marked *experimental* are reported only), that the git tag and the GitHub Release do not exist yet or already point here, that the npm version is free, that the core dependency is on the registry, and that `npm whoami` is a package maintainer. Exit 1 lists each failure with its fix. `--offline` runs only the local checks.

Do not continue past a FAIL.

### 3. Pull request

```bash
gh pr create --repo projectbom/dev-guard --base main --head <release-branch> \
  --title "release: v<version>" --body-file <body.md>
```

The PR's CI must be green on its head commit. Merging is the owner's decision: use **Create a merge commit**, so the approved commit hash stays on `main`. Squash and rebase merges create new commits that were never verified.

### 4. Tag and GitHub Release

```bash
git tag -a v<version> <approved-commit> -m "DevGuard v<version>"
git push origin refs/tags/v<version>

# Release notes use links relative to docs/; make them absolute for the release page.
sed 's#](\./#](https://github.com/projectbom/dev-guard/blob/v<version>/docs/#g' \
  docs/release-notes-v<X.Y.Z>.md > .release/notes.md

gh release create v<version> --repo projectbom/dev-guard --verify-tag \
  --title "DevGuard v<version>" --notes-file .release/notes.md \
  --prerelease --latest=false            # rc; for a final release: --latest
```

`--verify-tag` aborts if the tag is not on GitHub; without it, gh would create the tag from the default branch's latest state. Attaching the tarball (`gh release create … .release/dev-guard-cli-<version>.tgz`) is optional. If you attach it, put the sha1 in the notes.

### 5. npm

```bash
npm login                                   # if npm whoami fails
npm publish .release/dev-guard-cli-<version>.tgz --tag next --access public --dry-run
#   check: "with tag next", shasum and file count = the approved candidate
npm publish .release/dev-guard-cli-<version>.tgz --tag next --access public
```

Publishing the packed tarball is the approved artifact byte for byte, and needs no git or branch state.

### 6. Verify

```bash
npm view @dev-guard/cli dist-tags                 # latest unchanged, next = <version>
npm view @dev-guard/cli@<version> dist.shasum     # = approved sha1
mkdir -p "$TMPDIR/dg-verify" && npm i -g --prefix "$TMPDIR/dg-verify" @dev-guard/cli@next
"$TMPDIR/dg-verify/bin/dev-guard" --version
gh release view v<version> --repo projectbom/dev-guard
```

### 7. Promote, withdraw

- Final release: publish `X.Y.Z` with `--tag latest` (step 5 with the final version), then `npm dist-tag add @dev-guard/cli@X.Y.Z next` if `next` should follow.
- A bad rc: published versions are immutable. Point `next` back (`npm dist-tag add @dev-guard/cli@<previous> next`), `npm deprecate @dev-guard/cli@<version> "<reason>"`, and fix forward with `-rc.N+1`.

## Past failures and their root causes

| Release | What failed | Cause |
|---|---|---|
| 0.13.0 (2026-12-07) | `gh pr create` refused (`must be a collaborator`); `gh release create` 404; `npm publish` E401 | gh was logged in as `project-bom`, which is not a collaborator, while `git push` used the owner's keychain credential. The npm token in `~/.npmrc` was stale. The owner opened PR #1 and created the Release; npm was published from another environment. |
| 0.14.0-rc.0 (2026-12-11) | PR refused; never merged, tagged or published | Same gh account. The RC was then held for an external test and left unmerged. |
| 0.15.0-rc.0 (2026-12-19) | PR refused; `npm whoami` E401 | Same gh account and npm session. The branch was cut from the unmerged 0.14 RC, so it carries 8 extra commits. |
| earlier | tag `v0.12.0` exists but 0.12.0 was never on npm; 0.6.x and 0.8.x are on npm without tags; GitHub Releases exist only for `v0.1.0-alpha` and `v0.13.0` | no written procedure tying tag, Release and npm version together |
| 0.14 release notes | stated "npm 10 also refuses a prerelease without `--tag`" | wrong: npm 10.9.0 publishes it as `latest` |

**The root cause** is that the release depended on credentials nobody checked before starting. `git push` succeeding hid the fact that gh (a different account) could do nothing but read, and npm had no valid session. The procedure itself was undocumented, so each release rediscovered the same gaps halfway through. The fix is the account section above, plus a preflight that checks every credential and every precondition first. The account change itself is the owner's decision; nothing in this repository can grant it.

## Future: publish from GitHub Actions

npm trusted publishing (OIDC) removes the local npm session entirely and adds provenance. npm also announced that direct publishing with granular tokens ends in January 2027, which leaves interactive 2FA publishing or trusted publishing. Requirements from the npm docs:

- a GitHub-hosted runner, `permissions: id-token: write`, and npm CLI ≥ 11.5.1 on Node ≥ 22.14;
- the trusted publisher configured on npmjs.com by a package maintainer, naming the workflow file in `.github/workflows/`;
- `repository.url` matching the GitHub repository exactly (it already does).

The npm docs only describe `npm publish`, so such a workflow would pack with pnpm and publish the tarball with npm, like step 5. This is not set up yet. It needs the owner on npmjs.com and its own approval.

## References

- GitHub: [Permission levels for a personal account repository](https://docs.github.com/en/account-and-profile/reference/permission-levels-for-a-personal-account-repository), [Creating a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/creating-a-pull-request), [Managing releases](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository), [Immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases)
- GitHub CLI: [gh auth login](https://cli.github.com/manual/gh_auth_login), [gh auth switch](https://cli.github.com/manual/gh_auth_switch), [gh auth status](https://cli.github.com/manual/gh_auth_status), [gh auth setup-git](https://cli.github.com/manual/gh_auth_setup-git), [gh release create](https://cli.github.com/manual/gh_release_create)
- npm: [npm publish](https://docs.npmjs.com/cli/v10/commands/npm-publish), [npm dist-tag](https://docs.npmjs.com/cli/v10/commands/npm-dist-tag), [Adding dist-tags](https://docs.npmjs.com/adding-dist-tags-to-packages), [About access tokens](https://docs.npmjs.com/about-access-tokens), [Requiring 2FA](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification), [Trusted publishers](https://docs.npmjs.com/trusted-publishers), [Provenance](https://docs.npmjs.com/generating-provenance-statements)
