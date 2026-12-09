# Releasing

Releases are automatic once the one-time setup below is done (`.github/workflows/release.yml`):

1. Pull requests are squash-merged with Conventional Commits titles (`feat: …`, `fix: …`; see CONTRIBUTING.md).
2. On every push to `main`, release-please keeps a **release pull request** open (`chore: release X.Y.Z`) with the
   version bump in every package and the new `CHANGELOG.md` section.
3. Merging it tags `vX.Y.Z` and creates the GitHub release. The workflow then builds the menu bar app and **waits for
   approval** in the `release` environment.
4. After approval it publishes `agentsdotsync-tray-darwin-*` and then `agentsdotsync` to npm (with provenance),
   uploads tarballs, binaries and `SHA256SUMS` to the GitHub release with build attestations, and updates the
   Homebrew tap.

A failed publish can be re-run from the Actions page: versions already on npm are skipped.

Check a published release: `npm audit signatures` (npm provenance) or
`gh attestation verify agentsdotsync-X.Y.Z.tgz --repo Mateeb11/agentsdotsync` (GitHub attestation).

## One-time setup

Do these in order. Steps 1–3 need the repository to be **public** (provenance, attestations, required reviewers
and branch rules are free only for public repositories on a personal account).

### 1. Make the repository public
- Settings → General → Danger zone → Change visibility → Public.
- Settings → General → Pull requests: allow **squash merging** only, default message **Pull request title**;
  turn on "Automatically delete head branches".
- Settings → General → Features: turn on **Discussions**.
- Settings → Code security: turn on **Private vulnerability reporting**, **Dependabot alerts**,
  **Dependabot security updates**, **Secret scanning** and **Push protection**. CodeQL runs from
  `.github/workflows/codeql.yml` (it skips while the repository is private).

### 2. Protect `main`
Settings → Rules → Rulesets → New branch ruleset, target the default branch:
- Require a pull request before merging; require conversation resolution.
- Require status checks: `macos-latest / Node 22`, `ubuntu-latest / Node 22`, `windows-latest / Node 22`,
  `tray / macOS (arm64 + x64)`, `secret scan`, `release config`, `Conventional Commits title`.
- Block force pushes and deletions.

### 3. Create the `release` environment
Settings → Environments → New environment `release`:
- **Required reviewers:** yourself.
- **Deployment branches and tags:** selected tags only, pattern `v*`.

### 4. npm: first publish and trusted publishing
Trusted publishing can only be set up for a package that already exists, so the first version of each package is
published by hand (this also reserves the names):

```bash
npm login                                   # account with 2FA turned on
npm publish npm/tray-darwin-arm64 --access public   # needs the built binary: npm run build:tray first
npm publish npm/tray-darwin-x64 --access public
npm run build && npm publish --access public
```

Then for **each** of the three packages on npmjs.com → Settings → Trusted publishing → GitHub Actions:
- Organization or user `Mateeb11`, repository `agentsdotsync`, workflow `release.yml`, environment `release`.
- After it works once: Settings → Publishing access → "Require two-factor authentication and disallow tokens".

No npm token is stored in GitHub.

### 5. Homebrew tap (optional)
- Create the public repository `Mateeb11/homebrew-tap` with an empty `Formula/` folder.
- Create a fine-grained personal access token with **Contents: read and write** on that repository only.
- In this repository: Settings → Secrets and variables → Actions → `HOMEBREW_TAP_TOKEN`.

Users then install with `brew install mateeb11/tap/agentsdotsync`. Until the secret exists, the release skips this
step with a notice.

### 6. CI on the release pull request (optional)
Pull requests opened with the default `GITHUB_TOKEN` don't start other workflows, so CI won't run on the release
pull request. To get CI there, add a fine-grained token (Contents and Pull requests: read and write on this
repository) as the secret `RELEASE_PLEASE_TOKEN`.

## Version numbers

While the version is `0.x`, `feat:` bumps the minor version (0.1.0 → 0.2.0), `fix:` the patch version, and breaking
changes also bump the minor version. To force a specific version, add `"release-as": "X.Y.Z"` to the `"."` package
in `release-please-config.json`, and remove it after that release.

`scripts/check-release.mjs` (run in CI) fails if the main package, the platform packages, `optionalDependencies`
and the lockfile ever disagree on the version. A new platform package under `npm/` must also be added to
`optionalDependencies` and to `extra-files` in `release-please-config.json`; the check reports what is missing.
