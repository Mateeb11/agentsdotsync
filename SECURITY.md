# Security policy

AgentsDotSync reads and writes the folders where AI coding agents keep their settings, sessions and logins, so we
treat security reports as the top priority.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through GitHub:
**Security → Report a vulnerability** on this repository
(https://github.com/Mateeb11/agentsdotsync/security/advisories/new).

Include what you found, how to reproduce it, and what an attacker could do with it. You will get a reply within
7 days. Once a fix is released we publish an advisory and credit you, unless you prefer not to be named.

## Supported versions

Only the latest release gets security fixes while the project is at `0.x`.

## What is in scope

- The local server (`127.0.0.1` only) and its API: cross-site requests, DNS rebinding, path traversal.
- Cloud sync: encryption, the passphrase and key handling, anything that could leak secrets or tokens.
- Profiles: command files, PATH changes, keychain entries.
- The menu bar app and its control socket.
- Release artifacts: npm packages, binaries and their build provenance.

## How we keep it safe

- The server only listens on `127.0.0.1` and rejects requests from other origins.
- Secrets (tokens, API keys) are masked in the UI and never synced in plain text; synced data is encrypted on your
  device before upload.
- Releases are published from GitHub Actions with npm provenance and build attestations, so you can check that a
  package was built from this repository: `npm audit signatures`.
