# Menu bar panel: bridge between the web panel and the Rust app

The menu bar app (`tray/src-tauri`) shows a small **panel** (borderless webview window) under the menu bar icon on
left click. The panel UI is React (`web/src/panel/`), built by Vite (`npm --prefix web run build:panel`) into `tray/dist/` and
embedded in the binary. `tray/dist/` is build output, not committed: when it has no `index.html`,
`tray/src-tauri/build.rs` writes a placeholder page ("Build the panel: …") so a fresh checkout still compiles;
`npm run build:tray` and CI build the panel before cargo, and `scripts/pack-tray.mjs` refuses the placeholder.
Data still comes only from the Node glance service: the Rust side reads `glance.json` and talks to `ctl.sock`; the
panel never touches files or sockets itself. Design: https://claude.ai/artifact/G7USk8oq9hQzFE3pYUUpyN

## Tauri commands (invoke from the panel)

| Command | Args | Returns |
|---|---|---|
| `glance_snapshot` | – | the current `GlanceSnapshot` JSON object (as in `src/core/glance/types.ts`) or `null` when the service isn't running (the app's latest copy from its glance.json watcher; the file is read only before the first watch) |
| `glance_request` | `{ req: object }` — a `ControlRequest` without `id` (e.g. `{op:"startClaude",profile:"work",cwd:"/x",terminal:"cmux"}`) | `{ ok: true, result?: any }` or `{ ok: false, error: string }` (never throws for service errors) |
| `panel_hide` | – | – (hides the panel, e.g. after starting Claude) |
| `panel_resize` | `{ height: number }` — content height in logical px | – (clamped to 120..640; the window becomes 360×height, keeping the edge next to the icon in place: top under the macOS menu bar, bottom above a Windows bottom taskbar) |

Allowed `op`s through `glance_request`: `startClaude`, `chooseFolderAndStart`, `syncNow`, `pauseSync`, `resumeSync`,
`openUi`, `setTerminal`, `refresh` — the variants of `control::Op` in `tray/src-tauri/src/control.rs`. The Rust side
parses the request into an `Op` and refuses anything that isn't one (unknown op, missing required field), with
`{ok:false, error:"request refused: …"}`; unknown extra fields (e.g. an `id`) are dropped. A `startClaude` `cwd` of
`~` or `~/…` is passed through as is: the Node service resolves it to the user's home folder (for every caller).

## Events (listen in the panel)

| Event | Payload |
|---|---|
| `glance://snapshot` | the new `GlanceSnapshot` (or `null`) whenever glance.json changes, only while the panel is visible (on `panel://shown` the panel fetches `glance_snapshot`) |
| `panel://shown` | – (panel became visible: refetch the snapshot, restart the relative-time clock, reset scroll/expanded state) |
| `panel://hidden` | – (panel was hidden: stop timers) |

Events are listened to through `window.__TAURI_INTERNALS__` (`plugin:event|listen` / `unlisten`, as `@tauri-apps/api`
does), which needs `core:event:allow-listen` / `allow-unlisten` in `capabilities/panel.json`; `app.withGlobalTauri` is
off.

## Panel window

- Label `panel`, size 360×(content, max 640) logical px, no decorations, transparent background, always on top,
  skip taskbar, not resizable, hidden at start.
- Left click on the icon toggles it, placed under the icon (macOS), above it (Windows taskbar at the bottom), clamped
  to the screen. Losing focus hides it. Right click shows the existing native menu (and the native menu stays the
  only UI where a desktop doesn't deliver icon clicks, e.g. some Linux desktops).
- The window is created on first show and kept hidden (never destroyed) afterwards: a hidden window costs about
  nothing extra (measured) and re-opening is instant.
- The panel follows the system light/dark appearance (`prefers-color-scheme`).

## Browser preview

`web/src/panel/` must also run in a normal browser (`npm --prefix web run dev`, `/panel.html`) with a mock bridge
(fixture `tray/fixtures/glance-sample.json`), so it can be developed and screenshot-tested without Tauri. The mock is
dev-server only (`import.meta.env.DEV`): built panels don't contain it, and outside the app they show "service not
running" and refuse requests ("Not running inside the AgentsDotSync app").
