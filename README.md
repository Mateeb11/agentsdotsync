<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/wordmark-dark.svg">
  <img src=".github/assets/wordmark-light.svg" alt="AgentsDotSync" width="380">
</picture>

**See your agent sessions, usage, skills, plans, settings and memory, and sync them between your computers.**

[![npm](https://img.shields.io/npm/v/agentsdotsync?color=7c3aed&label=npm)](https://www.npmjs.com/package/agentsdotsync)
[![CI](https://github.com/Mateeb11/agentsdotsync/actions/workflows/ci.yml/badge.svg)](https://github.com/Mateeb11/agentsdotsync/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-7c3aed)](LICENSE)
[![Node](https://img.shields.io/node/v/agentsdotsync?color=7c3aed)](https://nodejs.org)

**[Website](https://agentsdotsync.com)** · [Quick start](#quick-start) · [Features](#features) · [Cloud sync](#cloud-sync) · [Privacy](#privacy-and-safety) · [Contributing](#contributing)

</div>

---

AgentsDotSync is a local app for everything your AI coding agents keep in their dot-folders: sessions, skills, plans,
settings, MCP servers and memory. It runs on your computer, opens in your browser, and changes nothing until you sync.

## Quick start

```bash
npx agentsdotsync
```

That starts a small server on `127.0.0.1` and opens the UI in your browser. Needs [Node.js](https://nodejs.org) 20 or
later, on macOS, Linux or Windows.

To keep it installed:

```bash
npm install -g agentsdotsync                 # adds the adsync and ads commands
brew install mateeb11/tap/agentsdotsync      # or with Homebrew (macOS, Linux)
```

Desktop downloads for macOS and Windows are coming soon.

## Supported agents

| Agent | Reads | Status |
|---|---|---|
| **Claude Code** | `~/.claude`, `~/.claude.json` | ✅ Supported (tested with 2.0 and 2.1) |
| Codex | `~/.codex` | Planned |
| Antigravity | `~/.gemini` | Planned |

Each agent is one entry: its terminal, editor and desktop apps keep their data in the same folder, so they are covered
together.

## Features

| Page | What it shows |
|---|---|
| **Overview** | Sessions, open sessions, skills, plans, MCP servers, disk use by category, and things that need attention (sessions close to Claude's 30-day cleanup, broken skill links, left-over session files) |
| **Usage** | Plan limits (5-hour and weekly, from your status line), which service answers your requests (Claude subscription, API key, Vertex AI, Bedrock…), tokens and estimated cost by day, model, session and command (slash commands, skills, typed prompts), busiest hours and projects. Costs are estimates at Anthropic's list prices |
| **Sessions** | Every conversation, grouped by project, with live status (working, idle, ended, stale), a readable conversation view (newest or oldest first), search, and the `claude --resume` command to copy. Each session's **Agents** tab shows its sub-agents as a graph and a timeline, with each agent's conversation |
| **Agents** | Sub-agents across all sessions: runs per day, models and agent types, the heaviest sub-agents and sessions, and ways to spend less |
| **Sync** | Cloud sync: preview of what would upload, download, update or merge, conflicts with a line diff to pick from, your devices, and clean up of old versions |
| **Skills** | Your skills with their name and description, rendered `SKILL.md`, linked skills followed, broken links flagged |
| **Plans** | Plans from plan mode, plans kept in project memory, and `*PLAN.md` files Claude wrote into your projects, each linked to the conversation that wrote it |
| **Config** | `settings.json` and `settings.local.json` with where each value comes from, permissions, hooks, plugins, MCP servers, `CLAUDE.md`, agents and commands |
| **App state** | The useful parts of `.claude.json`: remembered projects, skill/tool/plugin usage; caches summarized |
| **History** | Every prompt you typed, searchable by project, and each project's memory files |
| **Explorer** | The whole folder, with sizes and a category on everything: *your setup*, *sessions*, *rebuildable*, *this machine only*, *secret*, *not recognized* |

**Open in ▾** reveals a file or folder in Finder, opens a terminal there, or opens it in VS Code, Cursor and
other editors it finds.

Profiles are detected automatically: `~/.claude`, any `~/.claude-<name>` folder, `CLAUDE_CONFIG_DIR`, and the
`~/.claude-profiles.json` registry.

## Cloud sync

Sync your setup and sessions between computers through a folder your cloud app already syncs: **Google Drive**
(for desktop), **Dropbox**, **OneDrive** or **iCloud Drive**. Set it up in **Settings → Cloud**; AgentsDotSync finds
these folders and only writes inside `<folder>/AgentsDotSync/`. No account or server of ours is involved.

- **Encryption** is on by default: contents and file names are encrypted (AES-256-GCM) with a key protected by your
  passphrase. Each computer asks for the passphrase once, then keeps the key in the system keychain (macOS Keychain,
  Windows Credential Manager, Secret Service on Linux).
- **Recovery key:** 24 words shown once at setup. With the passphrase forgotten and no set-up computer left, it is
  the only way back in. Settings can change the passphrase or make a new recovery key.
- **What syncs:** skills (linked ones as files), agents, commands, `CLAUDE.md`, `settings.json`,
  `settings.local.json`, your scripts, plugin lists, sessions with their sub-agents, project memory, plans, prompt
  history, and from `.claude.json` only MCP servers and per-project MCP servers and allowed tools. Paths under your
  home folder are adjusted for each computer. AgentsDotSync's own "follows you" settings sync too.
- **What never syncs:** login files and other secrets, caches and anything rebuildable, and files that only make sense
  on one computer.
- **Merging, not overwriting:** a file changed on one side is taken; a session continued on two computers is kept as
  two sessions; prompt history is combined line by line; `.claude.json` is merged key by key. A config file changed
  on both sides is a **conflict**: nothing is written until you pick a version (a line diff shows the difference,
  secrets masked).
- **Open sessions** are never written on another computer until they have ended there. If that computer isn't seen
  for a day (switched off or gone with a session open), the session syncs as usual and the Sync page says so.
- **Backups, never deletes:** every local file that sync changes is copied to `~/.cache/agentsdotsync/backups/` first,
  and nothing is ever deleted from your agent folders.
- **Live view:** sessions open on another computer show up in Sessions and can be watched live (view only), as
  fast as your cloud app syncs.
- **Background sync:** `adsync daemon install` runs sync at login (macOS launchd, Linux systemd, Windows Task
  Scheduler) and applies changes that need no decision; conflicts wait for you on the Sync page.
- **Encryption switch:** turn encryption on or off later in Settings; other computers pause and follow along.
- **Start over** clears the `AgentsDotSync` folder (type `START OVER`) and uploads again from your local files.
  **Clean up old versions** removes contents no device uses any more. Deleted files go to your cloud app's trash.

## Menu bar (macOS)

A small menu in the macOS menu bar for a quick look without opening the full UI. The app comes with the npm package
(an optional package for your Mac's CPU, `agentsdotsync-tray-darwin-arm64` or `-x64`), so there is nothing else to
download.

```bash
ads tray                    # show it now (runs in the background; ads tray stop to quit)
adsync tray install         # show it at every login (--dry-run shows what it would change first)
adsync tray uninstall       # stop showing it at login
ads status [--json]         # the same information in the terminal (works on every OS)
```

The menu shows:

- **Sync:** state and last sync, with **Sync now** and **Pause sync**.
- **Usage today:** tokens and estimated cost; each profile shows this week's too.
- **Profiles:** each profile with its open sessions, command and account (claude.ai, Vertex project…).
- **Start in ▸** recent projects of that profile, your home folder, or **Choose folder…**: opens a new terminal tab in
  that folder running `ads <profile>`, so the profile's own setup is used. **Start with another terminal ▸** picks a
  different app once; **Start Claude in ▸** (at the bottom) changes the default.
- **Needs attention:** sync conflicts and errors, profiles without a login, and similar items.
- **Open AgentsDotSync** opens the full UI (starting it if needed).

<details>
<summary>Terminals and permissions</summary>

Terminals found: **cmux** (the default when installed), **Ghostty**, **iTerm2** and **Terminal**. cmux only accepts
commands from programs started inside cmux by default, so for cmux the menu bar app falls back to cmux's AppleScript
support to open a new tab and type the command. The first time you start a session in cmux, Ghostty, iTerm2 or
Terminal this way, macOS asks once for permission to control that app (**System Settings → Privacy & Security →
Automation**, where it may be listed under `node`, which runs AgentsDotSync); allow it, or Start can't open the tab.

The app is not notarized: it is installed by npm, which marks nothing as downloaded, so macOS opens it without a
warning. It only reads a small status file and talks to AgentsDotSync over a socket that only your user can open; no
network port is added.

</details>

## Privacy and safety

- **Read-only for your agent folders, except when you sync.** Viewing never changes them. Sync writes into them only
  when you sync (or the background sync you installed does), always with a backup first, and never deletes. Besides
  that, AgentsDotSync writes its own settings file (`~/.config/agentsdotsync/settings.json`, readable only by you),
  its cache in `~/.cache/agentsdotsync`, and, once set up, the `AgentsDotSync` folder in your cloud folder.
- **Secrets stay hidden.** Login files (`.credentials.json`, `*.key`, `.env`, …) are never opened. Values that
  look like keys or tokens, environment variables, MCP server env and headers, values after flags like
  `--api-key`, and account details are masked before anything reaches the browser. There is no "reveal" button.
- **Local only.** The server listens on `127.0.0.1`, needs the key from the link printed in your terminal
  (kept in `~/.cache/agentsdotsync/key`, readable only by you), and rejects requests from other sites.
- **No telemetry.** AgentsDotSync never contacts any server of its own: no analytics, no update checks, no crash
  reports. Cloud sync only copies files (encrypted by default) into a cloud folder you choose.
- **Open in** only reveals or opens paths the tool already lists, and never runs a file.

Masking catches things that *look* like secrets. A password typed as plain text in a prompt is shown as typed.

Every release is built and published by GitHub Actions from this repository, with npm provenance and build
attestations; binaries and checksums are on the [releases page](https://github.com/Mateeb11/agentsdotsync/releases).
Check an installed copy with `npm audit signatures`.

## Settings

The **Settings** page (bottom of the sidebar) and `~/.config/agentsdotsync/settings.json` hold your preferences: start page,
clock, warning thresholds, cost display and a price adjustment, Open in apps and order, profile names and hidden profiles,
extra secret patterns, and dismissed items. Choices you make while using the app (theme, message order, filters…) are
remembered there too, so they survive other browsers.

A few settings widen what the tool can do and can only be changed by editing the file: custom Open in commands, extra
profile folders, and env names whose values may be shown. Press **Reload from file** on the Settings page after editing.

## Command line

```
agentsdotsync [--port 4417] [--profile <dir>] [--no-open]
adsync sync [--preview] [--profile <dir>] [--json]
adsync daemon
adsync daemon install [--dry-run] | uninstall | status [--json]
```

- `--profile <dir>` shows that folder instead of the detected profiles (repeatable).
- `--no-open` prints the link without opening the browser.
- `adsync sync` syncs once: it shows what would change and applies it when there are no conflicts (exit code 2 when
  there are). `--preview` only shows.
- `adsync daemon` runs background sync in the terminal; `install` runs it at login, `uninstall` removes it, `status`
  shows whether it runs, its last run, what needs you, and the end of its log. `--dry-run` shows the files and
  commands without changing anything.

## Roadmap

- [x] **Viewer:** read-only UI for Claude Code.
- [x] **Cloud sync:** setup and sessions synced through a cloud folder, encrypted, with merging and backups.
- [ ] **Profiles** (next): create and manage Claude Code profiles (work, personal…) from the UI.
- [ ] **More agents:** Codex and Antigravity.
- [ ] **Desktop downloads** for macOS and Windows.

<details>
<summary>Insights backlog</summary>

More that the local files already record, planned for later:

- **Efficiency:** cache hit rate and the money it saved, thinking tokens, effort level per session, web searches and fetches.
- **What Claude did:** files changed per session (with diffs from `file-history/`), commands it ran, skills, slash commands
  and sub-agents used per session.
- **Time and work patterns:** how long answers took (average and slowest turns), active vs. idle time, permission mode
  use (auto, plan, default), pasted images and text.
- **History:** settings changes over time (from the `settings.json.bak-*` backups).
- **Health checks:** hook and status line scripts that don't exist, very broad permission rules, unused plugins,
  differences between profiles, very large session files, and things that could be cleaned up (listed only).

</details>

## Development

```bash
npm install && npm --prefix web install
npm run dev        # API on 127.0.0.1:4417
npm run dev:web    # UI with hot reload (proxies /api)
npm test
npm run build      # builds web/ into dist/web and the CLI into dist/cli.js
npm run build:tray # macOS: builds the menu bar app (tray/, Rust) and copies it into npm/tray-darwin-<arch>/bin
```

`ads tray` finds the menu bar app in this order: `$ADS_TRAY_BIN`, the installed `agentsdotsync-tray-darwin-<arch>`
package, then a local build in `tray/src-tauri/target/release`. CI builds both Mac CPUs and checks each binary's
architecture, its (ad-hoc) signature and its size with `scripts/pack-tray.mjs`.

Code layout: `src/core` holds the logic (one folder per agent under `providers/`), `src/server` is a thin HTTP
layer, `web/` is the React UI (shadcn/ui). The UI only talks to the server through `web/src/lib/api.ts`.

## Contributing

Bug reports, ideas and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[code of conduct](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).
How releases are made: [RELEASING.md](RELEASING.md). Changes per version: [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
