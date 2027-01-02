# Releasing

[release-please](https://github.com/googleapis/release-please) makes the releases. It works out the version, `CHANGELOG.md`, the git tag, the GitHub Release, and `npm publish` from the commit messages, so don't edit or run any of those by hand.

## Flow

1. **Branch and commit.** Make your change on a branch, and commit it.
2. **Open a PR with a Conventional Commit title.** When the PR is squash-merged into `main`, the title decides the next version:

   | PR title prefix | Example | Version bump (examples assume a 1.0.0 baseline) |
   | --- | --- | --- |
   | `fix:` | `fix: rate-limit REST subscribe success path` | patch (1.0.0 → 1.0.1) |
   | `feat:` | `feat: expose Protect humidity` | minor (1.0.0 → 1.1.0) |
   | `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer | `feat!: require Homebridge 2 and Node 22` | major (1.0.0 → 2.0.0) |
   | `chore:`, `docs:`, `refactor:`, `test:`, `ci:` | `docs: fix typo` | no release |

   To choose an exact version yourself (for example to move to `1.0.0`), put `Release-As: 1.0.0` in the footer of the commit or the PR body. release-please then opens a Release PR for that version.

3. **Let the checks pass, then squash-merge to `main`.** The **Tests** workflow runs on the PR. It tests on Node 22, 24 and 26, the versions that Homebridge 2 supports. It also checks the types, checks that the committed `dist` matches the source, and runs a security audit.
4. **release-please opens or updates a Release PR** titled `chore(main): release X.Y.Z`. GitHub holds its checks until you approve them. See [Approve the Release PR checks](#approve-the-release-pr-checks).
5. **Merge the Release PR.** `release.yml` then creates the `vX.Y.Z` tag, publishes a GitHub Release, and runs the `build`, `verify` and `publish` jobs described in [Release jobs](#release-jobs).

## Release jobs

A release has three jobs in `release.yml`. They're separate so that no development tool ever runs in a place where it could change or publish the package:

- **`build`** installs with `--ignore-scripts`, audits the runtime dependencies, builds with `tsc`, checks the build against the committed `dist/`, and packs the tarball. Only npm and the TypeScript compiler run here. The `dist/` check makes sure that the published files are exactly the ones in git.
- **`verify`** runs the code checks and the tests on the same commit. It can't publish, and it never touches the tarball.
- **`publish`** downloads that tarball and publishes it with provenance. It's the only job with `id-token: write`, and publishing a tarball doesn't run any of the package's scripts.

`publish` only runs if `build` and `verify` both pass. If an advisory comes out between the merge and the release, the runtime audit in `build` stops the release.

### If a release job fails

release-please has already tagged `vX.Y.Z` and published the GitHub Release by the time these jobs run, so if one fails, you have a release that never reached npm. The most likely cause is the runtime audit, because an advisory came out after the Release PR was merged.

1. Fix the cause on a branch. For an advisory, update the runtime dependency it's about. Dependabot's `fix:` pull requests do this for you.
2. Merge it. release-please opens the next Release PR, `vX.Y.Z+1`, and that one publishes as usual.
3. Edit the GitHub Release for `vX.Y.Z` to say it was never published to npm. Don't delete or move the tag, because release-please reads it.

## Approve the Release PR checks

`github-actions[bot]` opens the Release PR, because `release.yml` passes `github.token` to release-please. GitHub creates its checks, but holds them until someone with write access approves them.

**Approve them before you merge.** Click "Approve and run" on the Release PR's Checks tab, or do it from the command line:

```bash
sha=$(gh pr view <PR> --json headRefOid --jq .headRefOid)
gh api "repos/tbaur/homebridge-mynest/actions/runs?head_sha=$sha" --jq '.workflow_runs[] | select(.conclusion=="action_required" or .status=="action_required") | .id'
gh api -X POST repos/tbaur/homebridge-mynest/actions/runs/<RUN_ID>/approve
```

- Approve each run id that the list returns. A Release PR usually has two.
- You have to do this for every release, and again each time release-please updates an open Release PR.
- **If you merge without approving, the runs turn red.** They show up as `failure`, with no jobs and no logs. Nothing is broken. They just never ran.

GitHub added this step when it [changed how pull requests from bots work](https://github.blog/changelog/2026-06-11-bot-created-pull-requests-can-run-workflows-if-approved/), and it reached these repos in late August 2026. It applies to branches in the same repository too, not just to forks, and there's no setting in the repository to turn it off. The only way around it is to open the Release PR as somebody else, which needs a GitHub App or a PAT. Neither is set up here, and approving each release is less work.

## Branch protection

The settings that protect `main` work with the automated flow above:

- **A pull request is required before merging** (0 required approvals). Nobody can push straight to `main`, but a maintainer who works alone can still merge.
- **Force-pushes and deletions are blocked.**
- **`main` is protected** by the repository ruleset `main` (Settings → Rules → Rulesets): a PR is required (0 approvals) and merged by squash, history stays linear, force-pushes and deletions are blocked, and two checks from GitHub Actions must pass before a PR can merge: `Tests passed` and `scan-pr / osv-scan`. `Tests passed` is green only when the whole `test` matrix and `security` are. The branch also has to be up to date with `main`. If `main` has moved, run `gh pr update-branch <PR>` and wait for the checks again. Nobody is on the bypass list, so not even the maintainer can merge past a red check. If you rename `Tests passed` or the job of the OSV scan, update the ruleset in the same change, or every PR waits for a check that never comes. If you add a job to `test.yml` that has to pass, add it to the `needs` of `tests-passed`. The checks on a Release PR wait until someone approves them, so it can't be merged before they pass. The `build` and `verify` jobs run the runtime audit, build, lint and tests again before `publish` starts, so nothing reaches npm untested.

## Publishing authentication

Publishing uses **npm Trusted Publishing (OIDC)**, so there's no `NPM_TOKEN` secret. Before you merge the first Release PR, link the package to this repo's `release.yml` workflow on npmjs.com:

- Package → **Settings → Trusted Publisher**
- GitHub Actions publisher: organization/user `tbaur`, repository `homebridge-mynest`, workflow `release.yml`, no environment.

You only have to do this once, not for each release.

## Notes

- **PR titles drive releases.** PRs are squash-merged, so the PR title becomes the commit that release-please reads. Titles that start with `chore:`, `docs:` or `ci:` don't make a release, and that's on purpose.
- **The Release PR's checks wait for approval.** They don't run on their own, and they turn red if the PR is merged first. See [Approve the Release PR checks](#approve-the-release-pr-checks). The code was already tested on its own PR, and the `build` and `verify` jobs build, lint and test it again before `publish` starts, so nothing reaches npm untested.
- **Don't edit** `CHANGELOG.md` or the version in `package.json` by hand after the first public release, because release-please owns both. The version comes from `.release-please-manifest.json`.
- **`dist/` is committed,** so `npm install` from git works. CI fails if `dist/` is different from a fresh build of `src/`.

## Manual fallback

You'll rarely need this. It skips the provenance from CI and doesn't update the manifest. If there's no other way:

```bash
npm run clean && npm run build && npm run lint && npm test
npm publish --dry-run   # verify contents
npm publish             # requires npm login + OTP
```
