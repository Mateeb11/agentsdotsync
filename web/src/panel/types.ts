// Mirror of src/core/glance/types.ts (the Node glance service's shapes). Copied, not imported: the web app is a
// separate package. Keep in step with that file (it only changes in backward-compatible ways).

export type TerminalId = 'cmux' | 'ghostty' | 'iterm' | 'terminal'

export interface GlanceTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface GlanceUsageSpan {
  tokens: GlanceTokens
  total: number
  costUSD: number | null
}

export interface GlanceProject {
  path: string
  name: string
  lastUsed: number
}

export interface GlanceProfile {
  name: string
  command: string
  primary: boolean
  managed: boolean
  startCommand: string
  configDir: string
  account: { type: 'claude-ai' | 'api-key' | 'vertex' | 'bedrock'; project?: string }
  openSessions: number
  openProjects: string[]
  lastUsed: number | null
  loginFound: boolean | null
  health: 'ok' | 'warn' | 'error'
  recentProjects: GlanceProject[]
  today: GlanceUsageSpan
  week: GlanceUsageSpan
}

export interface GlanceSync {
  configured: boolean
  state: 'off' | 'idle' | 'syncing' | 'paused' | 'error' | 'conflicts'
  daemonRunning: boolean
  lastRunAt: string | null
  lastOutcome: string | null
  lastAppliedAt: string | null
  nextRunAt: string | null
  conflicts: number
  errors: string[]
}

export interface GlanceAttention {
  level: 'warn' | 'error'
  kind: string
  message: string
  profile?: string
  page?: string
}

export interface GlanceSnapshot {
  version: 2
  generatedAt: string
  pid: number
  socket: string
  device: string
  profiles: GlanceProfile[]
  sync: GlanceSync
  usage: { today: GlanceUsageSpan; week: GlanceUsageSpan; showCost: boolean }
  attention: GlanceAttention[]
  terminals: { available: TerminalId[]; chosen: TerminalId | null }
  ui: { running: boolean; url: string | null }
  host?: 'daemon' | 'tray'
}

/** What the panel may send through `glance_request` (a ControlRequest without `id`; the Rust side allows only these). */
export type PanelRequest =
  | { op: 'refresh' }
  | { op: 'syncNow' }
  | { op: 'pauseSync' }
  | { op: 'resumeSync' }
  | { op: 'startClaude'; profile: string; cwd: string; terminal?: TerminalId }
  | { op: 'chooseFolderAndStart'; profile: string; terminal?: TerminalId }
  | { op: 'openUi'; page?: string }
  | { op: 'setTerminal'; terminal: TerminalId }

export type PanelResponse = { ok: true; result?: unknown } | { ok: false; error: string }
