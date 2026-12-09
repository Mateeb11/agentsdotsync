# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Before you start

- **Bugs and ideas:** open an issue first (templates are provided), so we can agree on the fix before you write it.
- **Security problems:** never in a public issue; see [SECURITY.md](SECURITY.md).
- Small fixes (typos, docs, obvious bugs) can go straight to a pull request.

## Set up

You need **Node 22** (Node 20 works for running, 22 for development).

```bash
git clone https://github.com/Mateeb11/agentsdotsync && cd agentsdotsync
npm install && npm --prefix web install
npm run dev        # API on 127.0.0.1:4417
npm run dev:web    # UI with hot reload (proxies /api)
```

Only for the menu bar app (macOS): a Rust toolchain, then `npm run build:tray`.

Development never touches your real agent folders unless you point it at them: tests use the fake homes under
`test/fixtures/`.

## Before you open a pull request

```bash
npm run typecheck && npm test && npm run build
```

- Add or update tests for what you change. Every bug fix gets a test that fails without the fix.
- Keep the layering: logic in `src/core` (one folder per agent under `providers/`), HTTP in `src/server`, UI in
  `web/` (talks to the server only through `web/src/lib/api.ts`).
- Never log or sync secrets. Anything that writes into an agent folder must make a backup first and be undoable.
- UI text: short, plain words, sentence case.

## Pull request titles (this drives releases)

We squash-merge, so the **pull request title becomes the commit message**, and releases are made from those
messages. Titles must follow [Conventional Commits](https://www.conventionalcommits.org/):

| Title | Goes into | Version bump (while 0.x) |
|---|---|---|
| `feat: show cache hits in usage` | Features | minor (0.2.0 → 0.3.0) |
| `fix(sync): keep CRLF line endings` | Bug fixes | patch |
| `perf: …`, `docs: …`, `refactor: …`, `test: …`, `ci: …`, `chore: …` | (not user-facing) | none on their own |
| `feat!: …` or a `BREAKING CHANGE:` footer | Breaking changes | minor while 0.x |

A check on every pull request makes sure the title fits.

## How releases work

1. Merged pull requests collect in an automatic **release pull request** that bumps the version and writes
   `CHANGELOG.md`.
2. When the maintainer merges it, GitHub Actions tags the release, builds the menu bar app, publishes all npm
   packages with provenance, attaches binaries and checksums to the GitHub release, and updates the Homebrew tap.
3. Publishing waits for the maintainer's approval in the `release` environment.

## License

By contributing you agree that your work is released under the [MIT License](LICENSE).
