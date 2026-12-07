// Shared shapes for Phase 4 (menu bar "glance"). Plan: ~/.claude/plans/phase4-tray.md
// The Node glance service writes GlanceSnapshot to `glance.json` in the cache folder and answers control requests on
// a Unix socket; the menu bar app (tray/, Rust) only reads the file and sends requests. Change only in a
// backward-compatible way (the Rust side mirrors these names exactly).

export type TerminalId = 'cmux' | 'ghostty' | 'iterm' | 'terminal'

export interface GlanceTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface GlanceUsageSpan {
  tokens: GlanceTokens
  total: number // input + output + cacheRead + cacheWrite
  costUSD: number | null // null when cost display is off (settings cost.show)
}

export interface GlanceProject {
  path: string // absolute folder (exists on disk)
  name: string // last path segment, for menus
  lastUsed: number // ms
}

export interface GlanceProfile {
  name: string // registry name ("work"); for an unmanaged setup the detected name
  command: string // what you type: "claude-work"; "claude" for the primary
  primary: boolean
  managed: boolean // in ~/.claude-profiles.json
  /** Typed into the new terminal's interactive shell by "Start" ("ads work" when managed, else the alias/`claude`). */
  startCommand: string
  configDir: string // display form, e.g. "~/.claude-work"
  account: { type: 'claude-ai' | 'api-key' | 'vertex' | 'bedrock'; project?: string }
  openSessions: number
  openProjects: string[] // project names of open sessions
  lastUsed: number | null
  loginFound: boolean | null
  health: 'ok' | 'warn' | 'error'
  recentProjects: GlanceProject[] // newest first, max 8
  today: GlanceUsageSpan
  week: GlanceUsageSpan
}

export interface GlanceSync {
  configured: boolean // cloud sync set up on this device
  state: 'off' | 'idle' | 'syncing' | 'paused' | 'error' | 'conflicts'
  daemonRunning: boolean
  lastRunAt: string | null // ISO
  lastOutcome: string | null // e.g. "applied", "up-to-date", "conflicts", "error"
  lastAppliedAt: string | null
  nextRunAt: string | null
  conflicts: number
  errors: string[]
}

export interface GlanceAttention {
  level: 'warn' | 'error'
  kind: string // 'sync-conflicts' | 'sync-error' | 'login-missing' | 'profile-health' | 'adopt-available' | …
  message: string // one plain sentence
  profile?: string
  page?: string // full-UI route to open, e.g. "/sync", "/profiles"
}

export interface GlanceSnapshot {
  version: 2
  generatedAt: string // ISO
  pid: number // glance service process
  socket: string // control socket path
  device: string // device name (settings cloud.deviceName or hostname)
  profiles: GlanceProfile[] // primary first
  sync: GlanceSync
  usage: { today: GlanceUsageSpan; week: GlanceUsageSpan; showCost: boolean }
  attention: GlanceAttention[]
  terminals: { available: TerminalId[]; chosen: TerminalId | null }
  ui: { running: boolean; url: string | null } // full web UI (port 4417) up?
  /** Who serves this snapshot: the background daemon (started at login) or a standalone `ads tray` process. */
  host?: 'daemon' | 'tray'
}

// ---- control socket: one JSON object per line, request → one response line ----

export type ControlRequest =
  | { id: number; op: 'ping' }
  | { id: number; op: 'snapshot' }
  | { id: number; op: 'refresh' }
  | { id: number; op: 'syncNow' }
  /** `cwd`: an absolute folder, or `~` / `~/…` for the user's home. */
  | { id: number; op: 'startClaude'; profile: string; cwd: string; terminal?: TerminalId }
  | { id: number; op: 'openUi'; page?: string }
  | { id: number; op: 'setTerminal'; terminal: TerminalId }
  /** Asks for a folder (macOS folder picker), then starts the profile there. */
  | { id: number; op: 'chooseFolderAndStart'; profile: string; terminal?: TerminalId }
  /** Background sync on/off (settings cloud.autoSync); the snapshot's sync.state shows 'paused'. */
  | { id: number; op: 'pauseSync' }
  | { id: number; op: 'resumeSync' }

export type ControlResponse = { id: number; ok: true; result?: unknown } | { id: number; ok: false; error: string }

/** File names inside the cache folder (core/index-cache.ts cacheDir()). */
export const GLANCE_FILE = 'glance.json'
export const CONTROL_SOCKET = 'ctl.sock'
