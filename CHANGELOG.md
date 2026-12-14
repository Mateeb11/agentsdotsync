# Changelog

All notable changes are listed here. From 0.2.0 on, this file is written by
[release-please](https://github.com/googleapis/release-please) from pull request titles
(see [CONTRIBUTING.md](CONTRIBUTING.md#pull-request-titles-this-drives-releases)).

## [0.2.0](https://github.com/Mateeb11/agentsdotsync/compare/v0.1.0...v0.2.0) (2026-12-14)


### Features

* **menubar:** native macOS look for the panel, no adopt suggestion ([#1](https://github.com/Mateeb11/agentsdotsync/issues/1)) ([78c0b77](https://github.com/Mateeb11/agentsdotsync/commit/78c0b77c6130169ef30ca82c2bc25a423390ab1e))


### Bug fixes

* **sync:** retry reads that fail with "Unknown system error -11" ([#8](https://github.com/Mateeb11/agentsdotsync/issues/8)) ([0c1efa1](https://github.com/Mateeb11/agentsdotsync/commit/0c1efa1e46e4d80f0de5ed577a7e48ee54c68bd9))

## 0.1.0 (not published)

First internal version:

- **Viewer:** sessions, skills, plans, settings, MCP servers and memory of Claude Code (`~/.claude`), in a local web UI.
- **Cloud sync:** encrypted sync of agent folders between devices, with a background service, conflict handling,
  backups and undo.
- **Profiles:** several Claude Code accounts side by side (`ads <profile>`), with command files, shared items and
  per-profile settings.
- **Menu bar app (macOS):** profiles, open sessions, usage, sync state, and starting Claude in a folder and terminal.
