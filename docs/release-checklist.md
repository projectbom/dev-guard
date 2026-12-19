# Release Checklist

[English](../README.md) | [한국어](../README.ko.md)

The short form of [releasing.md](./releasing.md). Tick every line in order. A failed line stops the release. Each **approval** line is a separate explicit decision by the owner.

## Accounts (once per machine, re-check every release)

- [ ] `gh auth status`: the active account has write access to `projectbom/dev-guard` (the owner, or a collaborator the owner invited). A gh account with read-only access is the cause of the 0.13–0.15 PR and Release failures.
- [ ] `git push --dry-run origin <branch>` authenticates.
- [ ] `npm whoami` prints a maintainer listed by `npm owner ls @dev-guard/cli` (otherwise run `npm login`).
- [ ] No credential was copied between git, gh and npm, and `gh auth setup-git` was not run on a machine with per-path git credentials.

## Candidate

- [ ] Clean checkout of the release commit, in a worktree if the main checkout's `dist` is a live binary.
- [ ] `pnpm install --frozen-lockfile && pnpm -r build`
- [ ] `pnpm --filter @dev-guard/cli test` passes, run in the foreground.
- [ ] Versions: `packages/cli` and the root `package.json` show the release version; `@dev-guard/core` is bumped only if it changed.
- [ ] Release notes `docs/release-notes-vX.Y.Z.md` describe what users get from the current npm `latest`.
- [ ] `git status --short` is empty and the branch is pushed; CI is green on that commit.
- [ ] `(cd packages/cli && pnpm pack --pack-destination ../../.release)`, record the sha1.
- [ ] `node scripts/release-preflight.mjs --tag <next|latest> --expect-sha1 <sha1>` prints `READY`.
- [ ] **Approval:** the candidate (commit and sha1).

## GitHub

- [ ] PR to `main` opened (`gh pr create … --base main`), CI green on its head.
- [ ] **Approval:** merge, using *Create a merge commit*.
- [ ] **Approval:** annotated tag `vX.Y.Z[-rc.N]` on the approved commit, pushed with `git push origin refs/tags/<tag>`.
- [ ] **Approval:** `gh release create <tag> --verify-tag --notes-file .release/notes.md` with `--prerelease --latest=false` for an rc, or `--latest` for a final release.

## npm

- [ ] **Approval:** publish.
- [ ] `npm publish .release/<tgz> --tag <next|latest> --access public --dry-run` says the intended tag and shows the approved shasum.
- [ ] `npm publish .release/<tgz> --tag <next|latest> --access public`. Never omit `--tag`: npm then uses `latest`, even for an rc.
- [ ] `npm view @dev-guard/cli dist-tags` shows the expected tags, and `npm view @dev-guard/cli@<version> dist.shasum` shows the approved sha1.
- [ ] A clean-prefix install runs `dev-guard --version`.

## Afterwards

- [ ] **Approval:** upgrading any production install; then restart its MCP servers and watch.
- [ ] Merge or close the release branch before cutting the next one.

## Package hygiene (checked by the preflight and CI)

- Repository URL is `https://github.com/projectbom/dev-guard.git`, and `repository.url` matches the origin.
- The tarball is dist-only (`dist/`, `package.json`, `README.md`, `LICENSE`), has no `workspace:` ranges, and `dist/index.js` keeps the node shebang.
- License is MIT. The CLI package keeps `bin.dev-guard`.
- No personal data, secrets or local paths in the tarball or in the commits being released.
