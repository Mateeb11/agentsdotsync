# AgentsDotSync

See, and soon sync, everything your AI coding agents keep in their dot-folders: sessions, skills, plans,
settings, MCP servers and memory. **Claude Code** is supported today (`~/.claude` and `~/.claude.json`);
Codex and Gemini CLI are planned.

```bash
npx agentsdotsync        # or, once installed: adsync
```

It starts a small server on `127.0.0.1` and opens the UI in your browser. Nothing is uploaded and nothing in your
agent folders is changed.

## What you can see

| Page | What it shows |
|---|---|
| **Overview** | Sessions, open sessions, skills, plans, MCP servers, disk use by category, and things that need attention (sessions close to Claude's 30-day cleanup, broken skill links, left-over session files) |
| **Usage** | Plan limits (5-hour and weekly, from your status line), which service answers your requests (Claude subscription, API key, Vertex AI, Bedrock…), tokens and estimated cost by day, model and session, busiest hours and projects. Costs are estimates at Anthropic's list prices |
| **Sessions** | Every conversation, grouped by project, with live status (working, idle, ended, stale), a readable conversation view (newest or oldest first), search, and the `claude --resume` command to copy |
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

## Privacy and safety

- **Read-only for your agent folders.** The only file AgentsDotSync writes is its own settings file
  (`~/.config/agentsdotsync/settings.json`, readable only by you); its cache lives in `~/.cache/agentsdotsync`.
- **Secrets stay hidden.** Login files (`.credentials.json`, `*.key`, `.env`, …) are never opened. Values that
  look like keys or tokens, environment variables, MCP server env and headers, values after flags like
  `--api-key`, and account details are masked before anything reaches the browser. There is no "reveal" button.
- **Local only.** The server listens on `127.0.0.1`, needs the key from the link printed in your terminal
  (kept in `~/.cache/agentsdotsync/key`, readable only by you), and rejects requests from other sites.
- **Open in** only reveals or opens paths the tool already lists, and never runs a file.

Masking catches things that *look* like secrets. A password typed as plain text in a prompt is shown as typed.

## Settings

The **Settings** page (bottom of the sidebar) and `~/.config/agentsdotsync/settings.json` hold your preferences: start page,
clock, warning thresholds, cost display and a price adjustment, Open in apps and order, profile names and hidden profiles,
extra secret patterns, and dismissed items. Choices you make while using the app (theme, message order, filters…) are
remembered there too, so they survive other browsers.

A few settings widen what the tool can do and can only be changed by editing the file: custom Open in commands, extra
profile folders, and env names whose values may be shown. Press **Reload from file** on the Settings page after editing.

## Options

```
agentsdotsync [--port 4417] [--profile <dir>] [--no-open]
```

- `--profile <dir>` shows that folder instead of the detected profiles (repeatable).
- `--no-open` prints the link without opening the browser.

## Roadmap

1. **Viewer** (this release): read-only UI for Claude Code.
2. **Cloud sync**: your setup and finished sessions synced through Google Drive or Dropbox, with merging instead
   of overwriting and a "this session is open on another device" lock.
3. **Profiles**: create and manage Claude Code profiles (work, personal…) from the UI.
4. **More agents**: Codex (`~/.codex`) and Gemini CLI (`~/.gemini`).

### Insights backlog

More that the local files already record, planned for later:

- **Efficiency:** cache hit rate and the money it saved, thinking tokens, effort level per session, web searches and fetches.
- **What Claude did:** files changed per session (with diffs from `file-history/`), commands it ran, skills, slash commands
  and sub-agents used per session.
- **Time and work patterns:** how long answers took (average and slowest turns), active vs. idle time, permission mode
  use (auto, plan, default), pasted images and text.
- **History:** settings changes over time (from the `settings.json.bak-*` backups).
- **Health checks:** hook and status line scripts that don't exist, very broad permission rules, unused plugins,
  differences between profiles, very large session files, and things that could be cleaned up (listed only).

## Development

```bash
npm install && npm --prefix web install
npm run dev        # API on 127.0.0.1:4417
npm run dev:web    # UI with hot reload (proxies /api)
npm test
npm run build      # builds web/ into dist/web and the CLI into dist/cli.js
```

Code layout: `src/core` holds the logic (one folder per agent under `providers/`), `src/server` is a thin HTTP
layer, `web/` is the React UI (shadcn/ui). The UI only talks to the server through `web/src/lib/api.ts`.

## License

MIT
