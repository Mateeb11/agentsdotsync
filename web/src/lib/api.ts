// The only place the UI talks to the server. Relative URLs, so a desktop shell can host the same UI later.

export type Category = 'config' | 'sessions' | 'rebuildable' | 'machine' | 'secret' | 'unknown'

export interface Provider {
  id: string
  displayName: string
}

export interface Profile {
  id: string
  name: string
  root: string
  appStateFile: string | null
  isDefault: boolean
}

export interface Entry {
  name: string
  relPath: string
  isDir: boolean
  isSymlink: boolean
  linkTarget: string | null
  brokenLink: boolean
  size: number
  mtimeMs: number
  category: Category
}

export type FileView = { category: Category } & (
  | { kind: 'secret'; size: number }
  | { kind: 'binary'; size: number }
  | { kind: 'json'; size: number; data: unknown }
  | { kind: 'markdown'; size: number; text: string; frontmatter: Record<string, string>; truncated: boolean }
  | { kind: 'text'; size: number; text: string; truncated: boolean }
  | { kind: 'jsonl'; size: number; lines: number; types: Record<string, number>; preview: unknown[] }
)

export interface SessionSummary {
  id: string
  projectDir: string
  title: string
  titleSource: 'ai' | 'prompt' | 'none'
  startedAt: number | null
  lastAt: number | null
  prompts: number
  replies: number
  model: string | null
  costUSD: number | null
  gitBranch: string | null
  cwd: string | null
  size: number
  mtimeMs: number
  tokens: TokenCounts
  context: ContextInfo | null
  agentCount?: number // sub-agents this session spawned (all depths)
  agentsCostUSD?: number | null
}

export interface ContextInfo {
  tokens: number
  peak: number
  window: number
  model: string | null
  compactions: number
}

export interface ContextPoint {
  at: number | null
  tokens: number
}

export interface Compaction {
  at: number | null
  trigger: string | null
  before: number | null
  after: number | null
}

export interface ProjectGroup {
  dir: string
  path: string
  pathGuessed: boolean
  sessions: SessionSummary[] // empty when Claude's cleanup already deleted every conversation
  memoryFiles: number
  lastAt: number | null
}

export type LiveStatus = 'working' | 'idle' | 'stale'

export interface LiveSession {
  sessionId: string
  pid: number
  name: string | null
  cwd: string | null
  kind: string | null
  status: LiveStatus
  rawStatus: string | null
  startedAt: number | null
  statusUpdatedAt: number | null
}

export type SessionItem =
  | { kind: 'prompt'; text: string; at: number | null; command?: boolean }
  | { kind: 'text'; text: string; at: number | null; model: string | null }
  | { kind: 'tool'; id: string; name: string; input: string; result: string | null; isError: boolean; at: number | null }
  | { kind: 'event'; label: string; text?: string; at: number | null }

export interface SessionDetail {
  summary: SessionSummary
  items: SessionItem[]
  thinkingBlocks: number
  context: ContextPoint[]
  compactions: Compaction[]
  tools: ToolUsage[]
  skills: SkillUsage[]
}

export interface SearchHit {
  session: SessionSummary
  snippet: string
}

export interface Skill {
  name: string
  description: string
  relPath: string
  isSymlink: boolean
  linkTarget: string | null
  brokenLink: boolean
  files: number
  size: number
  mtimeMs: number
}

export type PlanKind = 'plan-mode' | 'memory' | 'project'

export interface PlanSession {
  id: string
  projectDir: string
  title: string
  cwd: string | null
  available: boolean
}

export interface Plan {
  id: string
  kind: PlanKind
  name: string
  title: string
  path: string
  relPath: string | null
  project: string | null
  exists: boolean
  size: number
  mtimeMs: number
  sessions: PlanSession[]
}

export type SettingsSource = 'user' | 'local'

export interface ConfigView {
  files: { source: SettingsSource; relPath: string; exists: boolean; isSymlink: boolean; linkTarget: string | null }[]
  settings: { key: string; value: unknown; source: SettingsSource; overridden: boolean }[]
  permissions: { defaultMode: { value: string; source: SettingsSource } | null; rules: { kind: 'allow' | 'deny' | 'ask'; rule: string; source: SettingsSource }[] }
  hooks: { event: string; matcher: string; command: string; source: SettingsSource }[]
  env: { name: string; source: SettingsSource }[]
  statusLine: { command: string; source: SettingsSource } | null
  plugins: { id: string; name: string; marketplace: string; enabled: boolean | null; version: string | null; installedAt: string | null; scope: string | null }[]
  marketplaces: { name: string; source: string; lastUpdated: string | null }[]
  mcpServers: { name: string; scope: 'user' | 'project'; project: string | null; type: string; target: string }[]
  instructions: { relPath: string; exists: boolean }
  agents: { name: string; description: string; relPath: string }[]
  commands: { name: string; description: string; relPath: string }[]
}

export interface UsageRow {
  name: string
  count: number
  lastUsedAt: number | null
}

export interface AppStateView {
  file: string | null
  size: number
  signedIn: boolean
  projects: { path: string; trusted: boolean; allowedTools: number; mcpServers: number; exists: boolean }[]
  skillUsage: UsageRow[]
  toolUsage: UsageRow[]
  pluginUsage: UsageRow[]
  other: { key: string; summary: string }[]
  raw: unknown
}

export interface HistoryPrompt {
  text: string
  at: number | null
  project: string | null
  sessionId: string | null
}

export interface HistoryPage {
  prompts: HistoryPrompt[]
  total: number
  projects: { path: string; count: number }[]
}

export interface MemoryProject {
  dir: string
  path: string
  files: { name: string; relPath: string; size: number; mtimeMs: number }[]
}

export interface TokenCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  replies: number
  costUSD: number
  unpriced: number
  via: { anthropic: number; vertex: number; other: number }
}

export type ProviderId = 'subscription' | 'api-key' | 'vertex' | 'bedrock' | 'foundry' | 'gateway' | 'unknown'

export interface AccountView {
  provider: ProviderId
  providerLabel: string
  region: string | null
  hasPlanLimits: boolean
  signedIn: boolean
  plan: string | null
  role: string | null
  via30d: TokenCounts['via']
}

export interface UsagePeriod {
  prompts: number
  sessions: number
  tokens: TokenCounts
  topModel: string | null
}

export interface ToolUsage {
  name: string
  calls: number
  errors: number
  lastDay: string | null
}

export interface McpServerUsage extends ToolUsage {
  tools: number
}

export interface SkillUsage {
  name: string
  byClaude: number
  byYou: number
  lastDay: string | null
}

export interface UsageView {
  account: AccountView
  pricesChecked: string
  tools: ToolUsage[]
  mcp: McpServerUsage[]
  mcpUnused: { name: string; scope: 'user' | 'project'; project: string | null }[]
  skills: SkillUsage[]
  skillsUnused: string[]
  limits: { file: string; fetchedAt: number | null; windows: { id: 'five' | 'seven' | 'scoped'; label: string; pct: number | null; resetsAt: number | null }[] } | null
  today: UsagePeriod
  week: UsagePeriod
  month: UsagePeriod
  daily: { date: string; prompts: number; sessions: number; costUSD: number; output: Record<string, number> }[]
  models: (TokenCounts & { model: string })[]
  hours: number[]
  projects: { path: string; prompts: number }[]
  topSessions: SessionSummary[]
  tokensSince: string | null
  longTerm: { lastComputed: string | null; firstSessionDate: string | null; totalSessions: number | null; totalMessages: number | null; models: (TokenCounts & { model: string })[] } | null
  commands: Record<'today' | 'week' | 'month', CommandUsage>
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin' })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, (body as { error?: string }).error ?? res.statusText)
  return body as T
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? res.statusText)
  return data as T
}

export interface Opener {
  id: string
  label: string
  kind: 'files' | 'terminal' | 'editor'
}

/** What to open: a path in the profile, a listed plan, a known project folder, or the profile folder. */
export type OpenTarget = { scope: 'file'; value: string } | { scope: 'plan'; value: string } | { scope: 'project'; value: string } | { scope: 'root' } | { scope: 'settings' }

export interface CustomApp {
  id: string
  label: string
  kind: 'files' | 'terminal' | 'editor'
  command: string
  args: string[]
}

export interface Settings {
  version: number
  ui: {
    theme: 'system' | 'light' | 'dark'
    lastProfile: string | null
    messageOrder: 'newest' | 'oldest'
    endedWindow: 24 | 48 | 72
    showEmptyProjects: boolean
    showDeletedPlans: boolean
    usagePeriod: 'today' | 'week' | 'month'
    plansFilter: 'all' | 'plan-mode' | 'memory' | 'project'
    hideMissingFolders: boolean
  }
  general: { startPage: '/' | '/usage' | '/sessions' | '/skills' | '/plans'; openBrowser: boolean; port: number; clock: 'auto' | '12h' | '24h' }
  sessions: { projectsOpen: boolean; previewRows: number; liveRefreshSeconds: number }
  warnings: { contextNearLimit: number; planLimit: number; cleanupWarningDays: number; toolFailure: number }
  cost: { show: boolean; adjustmentPercent: number }
  openIn: { order: string[]; hidden: string[]; custom: CustomApp[]; readOnly: boolean }
  profiles: { extraFolders: string[]; hidden: string[]; names: Record<string, string> }
  privacy: { secretFilePatterns: string[]; secretTextPatterns: string[]; safeEnvNames: string[] }
  dismissed: { attention: string[]; mcpServers: string[]; skills: string[] }
  cloud: { mode: 'none' | 'folder'; folder: string; deviceName: string; autoSync: boolean; profileMap: Record<string, string> }
  _changed: Record<string, string>
}

export type SettingsSection = Exclude<keyof Settings, 'version' | '_changed'>

export type CloudKind = 'google-drive' | 'dropbox' | 'onedrive' | 'icloud'

export interface CloudFolder {
  id: string
  kind: CloudKind
  label: string
  path: string
  account?: string
  hasData: boolean // already holds AgentsDotSync data (meta.json)
}

export interface CloudFolders {
  folders: CloudFolder[]
  current: { mode: 'none' | 'folder'; folder: string; detected: boolean; hasData: boolean }
  rootName: string
}

// ---------- cloud sync ----------

export interface DeviceInfo {
  id: string
  name: string
}

export interface CloudStatus {
  folder: string
  setUp: boolean
  encrypted: boolean | null
  unlocked: boolean
  migrating: Migrating | null
  device: DeviceInfo
  createdAt: string | null
  lastSync: Record<string, string>
  conflictedCopies: string[]
  error: string | null
}

export interface Migrating {
  to: 'encrypted' | 'plain'
  by: string
  byName?: string
  startedAt: string
  phase?: 'copying' | 'following'
  done?: number
  total?: number
}

export interface EncryptionSwitchResult {
  to: 'encrypted' | 'plain'
  phase: 'copying' | 'following' | 'done'
  recoveryWords: string[] | null
  confirmIndexes?: number[]
  pending: DeviceInfo[]
  done: number
  total: number
  removedBlobs: number
}

export interface CleanupPreview {
  id: string
  folder: string
  count: number
  bytes: number
  profiles: Record<string, { count: number; bytes: number }>
  skippedProfiles: { profile: string; reason: string }[]
}

export interface RemoteLiveSession {
  device: DeviceInfo
  name: string
  sessionId: string
  size: number
  updatedAt: string
  title: string | null
  projectPath: string | null
  projectDir: string | null
}

export interface RemoteLiveList {
  setUp: boolean
  sessions: RemoteLiveSession[]
  error: string | null
}

export interface LiveRead {
  device: DeviceInfo
  live: boolean
  updatedAt: string
  nextPos: number
  reset: boolean
  projectPath: string | null
  projectDir: string | null
  items: SessionItem[]
  toolResults: { id: string; result: string; isError: boolean }[]
  thinkingBlocks: number
  info: { title: string | null; cwd: string | null; model: string | null; startedAt: number | null; lastAt: number | null }
}

export interface CloudStatusResponse {
  mode: 'none' | 'folder'
  folder: string
  deviceName: string
  detected: string[]
  status: CloudStatus | null
  minPassphrase: number
}

export interface RecoveryKeyResponse {
  recoveryWords: string[]
  confirmIndexes: number[]
}

export interface SyncChange {
  profile: string
  name: string
  size: number
  from?: DeviceInfo
  kind?: 'history' | 'appstate' | 'fork' | 'fast-forward' | 'restore'
  forkName?: string
}

export interface ConflictOption {
  source: string
  deviceName: string
  sha256: string
  size: number
  mtimeMs: number
  /** Redacted text, for small text files (≤ 200 KB, UTF-8) whose versions can be compared line by line. */
  text?: string
}

export interface SyncConflict {
  id: string
  profile: string
  name: string
  options: ConflictOption[]
  selected: string
}

export type SkipReason = 'in-use' | 'not-ended' | 'not-arrived' | 'changed-since-preview' | 'unsafe-name' | 'unresolved'

export interface SyncSkipped {
  profile: string
  name: string
  reason: SkipReason
  from?: DeviceInfo
  detail?: string
}

export interface SyncStaleInUse {
  profile: string
  name: string
  from: DeviceInfo
  lastSeen: string
}

export interface SyncPreview {
  id: string
  folder: string
  createdAt: string
  uploads: SyncChange[]
  downloads: SyncChange[]
  updates: SyncChange[]
  merges: SyncChange[]
  conflicts: SyncConflict[]
  skipped: SyncSkipped[]
  /** Sessions another device marked in use but hasn't been seen for a day or more: synced as usual. */
  staleInUse: SyncStaleInUse[]
  errors: { name: string; deviceId: string | null; error: string }[]
  conflictedCopies: string[]
  duplicateDevice: boolean
  settings: Record<string, DeviceInfo>
  /** Sync is paused (an encryption switch); every list is empty. */
  paused?: { reason: 'encryption-switch'; by: DeviceInfo; self: boolean; message: string }
}

export interface SyncApplyResult {
  profiles: { profile: string; written: string[]; backups: string[]; skipped: SyncSkipped[]; uploaded: number; conflictsLeft: string[] }[]
  settings: unknown
  backupDir: string | null
}

export interface SyncDevice {
  id: string
  name: string
  self: boolean
  updatedAt: string | null
  profiles: string[]
  files: number
  inUse: number
  forgotten?: boolean
}

export type SessionSyncState = { state: 'synced' | 'waiting' | 'in-use' | 'conflict'; device?: string }

export interface SyncSessions {
  setUp: boolean
  lastSyncAt: string | null
  sessions: Record<string, SessionSyncState>
}

export interface SettingsResponse {
  settings: Settings
  defaults: Settings
  file: string
  fileOnly: string[]
  machineOnly: string[]
  detectedFolderOnly: string[]
  openers: Opener[]
}

async function send<T>(url: string, method: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? res.statusText)
  return data as T
}

/** Trades the ?key=… from the terminal link for a cookie, then removes it from the address bar. */
export async function startSession(): Promise<void> {
  const url = new URL(window.location.href)
  const key = url.searchParams.get('key')
  if (!key) return
  await fetch(`/api/session?key=${encodeURIComponent(key)}`, { method: 'POST', credentials: 'same-origin' })
  url.searchParams.delete('key')
  window.history.replaceState(null, '', url.pathname + url.search + url.hash)
}

const q = (path: string) => encodeURIComponent(path)

export const api = {
  providers: () => get<Provider[]>('/api/providers'),
  profiles: (provider: string) => get<Profile[]>(`/api/${provider}/profiles`),
  tree: (provider: string, profile: string, path = '') => get<Entry[]>(`/api/${provider}/${profile}/tree?path=${q(path)}`),
  file: (provider: string, profile: string, path: string) => get<FileView>(`/api/${provider}/${profile}/file?path=${q(path)}`),
  sessions: (provider: string, profile: string) => get<ProjectGroup[]>(`/api/${provider}/${profile}/sessions`),
  session: (provider: string, profile: string, dir: string, id: string) =>
    get<SessionDetail>(`/api/${provider}/${profile}/sessions/${q(dir)}/${q(id)}`),
  search: (provider: string, profile: string, query: string) => get<SearchHit[]>(`/api/${provider}/${profile}/search?q=${q(query)}`),
  live: (provider: string, profile: string) => get<LiveSession[]>(`/api/${provider}/${profile}/live`),
  skills: (provider: string, profile: string) => get<Skill[]>(`/api/${provider}/${profile}/skills`),
  plans: (provider: string, profile: string) => get<Plan[]>(`/api/${provider}/${profile}/plans`),
  plan: (provider: string, profile: string, id: string) => get<FileView>(`/api/${provider}/${profile}/plans/${q(id)}`),
  config: (provider: string, profile: string) => get<ConfigView>(`/api/${provider}/${profile}/config`),
  appState: (provider: string, profile: string) => get<AppStateView>(`/api/${provider}/${profile}/appstate`),
  history: (provider: string, profile: string, o: { q?: string; project?: string; offset?: number; limit?: number }) =>
    get<HistoryPage>(
      `/api/${provider}/${profile}/history?q=${q(o.q ?? '')}&project=${q(o.project ?? '')}&offset=${o.offset ?? 0}&limit=${o.limit ?? 100}`,
    ),
  memory: (provider: string, profile: string) => get<MemoryProject[]>(`/api/${provider}/${profile}/memory`),
  openers: () => get<Opener[]>('/api/openers'),
  settings: () => get<SettingsResponse>('/api/settings'),
  updateSettings: (patch: Partial<{ [S in SettingsSection]: Partial<Settings[S]> }>) => send<SettingsResponse>('/api/settings', 'PATCH', patch),
  resetSettings: (sections: SettingsSection[]) => send<SettingsResponse>('/api/settings/reset', 'POST', { sections }),
  reloadSettings: () => send<SettingsResponse>('/api/settings/reload', 'POST', {}),
  cloudFolders: () => get<CloudFolders>('/api/cloud/folders'),
  cloudStatus: () => get<CloudStatusResponse>('/api/cloud/status'),
  cloudSetup: (body: { encrypt: boolean; passphrase?: string }) => post<{ encrypted: boolean; recoveryWords: string[] | null; confirmIndexes: number[] }>('/api/cloud/setup', body),
  cloudUnlock: (body: { passphrase?: string; recoveryWords?: string }) => post<{ ok: true }>('/api/cloud/unlock', body),
  cloudPassphrase: (newPassphrase: string) => post<{ ok: true }>('/api/cloud/passphrase', { newPassphrase }),
  cloudRecovery: () => post<RecoveryKeyResponse>('/api/cloud/recovery', {}),
  cloudDisconnect: (forgetKey: boolean) => post<{ ok: true; forgotKey: boolean }>('/api/cloud/disconnect', { forgetKey }),
  syncPreview: (profiles?: string[]) => post<SyncPreview>('/api/sync/preview', profiles ? { profiles } : {}),
  syncApply: (previewId: string, resolutions: Record<string, string>) => post<SyncApplyResult>('/api/sync/apply', { previewId, resolutions }),
  syncDevices: () => get<SyncDevice[]>('/api/sync/devices'),
  cloudEncryption: (body: { to: 'encrypted' | 'plain'; passphrase?: string; confirm?: string }) => post<EncryptionSwitchResult>('/api/cloud/encryption', body),
  cloudEncryptionFinish: (force: boolean) => post<EncryptionSwitchResult>('/api/cloud/encryption/finish', { force }),
  cloudStartOver: (confirm: string) => post<{ removed: number }>('/api/cloud/start-over', { confirm }),
  cleanupPreview: () => post<CleanupPreview>('/api/sync/cleanup/preview', {}),
  cleanup: (previewId: string) => post<{ removed: number; bytes: number }>('/api/sync/cleanup', { previewId }),
  forgetDevice: (id: string, undo: boolean) => post<{ forgotten: string[] }>(`/api/sync/devices/${q(id)}/forget`, { undo }),
  syncTails: () => post<unknown>('/api/sync/tails', {}),
  remoteLive: (profile: string) => get<RemoteLiveList>(`/api/sync/live?profile=${q(profile)}`),
  liveRead: (profile: string, session: string, device: string | undefined, since: number) =>
    get<LiveRead>(`/api/sync/live/${q(profile)}/${q(session)}?since=${since}${device ? `&device=${q(device)}` : ''}`),
  syncSessions: (profile: string) => get<SyncSessions>(`/api/sync/sessions?profile=${q(profile)}`),
  allProfiles: (provider: string) => get<Profile[]>(`/api/${provider}/profiles?all=1`),
  usage: (provider: string, profile: string) => get<UsageView>(`/api/${provider}/${profile}/usage`),
  sessionAgents: (provider: string, profile: string, dir: string, id: string) =>
    get<SessionAgents>(`/api/${provider}/${profile}/sessions/${q(dir)}/${q(id)}/agents`),
  agentConversation: (provider: string, profile: string, dir: string, id: string, agentId: string) =>
    get<AgentConversation>(`/api/${provider}/${profile}/sessions/${q(dir)}/${q(id)}/agents/${q(agentId)}`),
  agentsDashboard: (provider: string, profile: string, period: AgentsPeriod) => get<AgentsDashboard>(`/api/${provider}/${profile}/agents?period=${period}`),
  sessionCommands: (provider: string, profile: string, dir: string, id: string) =>
    get<SessionCommands>(`/api/${provider}/${profile}/sessions/${q(dir)}/${q(id)}/commands`),
  openIn: (provider: string, profile: string, app: string, target: OpenTarget) =>
    post<{ ok: true }>(`/api/${provider}/${profile}/open`, { app, ...target }),
}

// ---------- background sync (M6) ----------

export type DaemonRunOutcome = 'applied' | 'up-to-date' | 'conflicts' | 'paused' | 'locked' | 'busy' | 'duplicate-device' | 'off' | 'not-set-up' | 'error'

export interface DaemonRunCounts {
  uploads: number
  downloads: number
  updates: number
  merges: number
  conflicts: number
  skipped: number
  errors: number
}

export interface DaemonStatusFile {
  pid: number
  startedAt: string
  updatedAt: string
  stoppedAt: string | null
  state: 'idle' | 'syncing' | 'stopped'
  folder: string | null
  autoSync: boolean
  intervalMs: number
  lastRun: { at: string; durationMs: number; outcome: DaemonRunOutcome; message: string | null; counts: DaemonRunCounts; written: number } | null
  lastApplied: string | null
  needsAttention: { conflicts: number; locked: boolean; paused: string | null; errors: string[] }
  nextRun: string | null
  lastTails: string | null
}

export interface DaemonInfo {
  platform: string
  supported: boolean
  installed: boolean
  loaded: boolean | null
  running: boolean
  pid: number | null
  file: string | null
  logFile: string
  statusFile: string
  status: DaemonStatusFile | null
  /** cloud.autoSync (follows you to other devices). */
  autoSync: boolean
}

export const daemonApi = {
  status: () => get<DaemonInfo>('/api/sync/daemon'),
  install: () => post<DaemonInfo>('/api/sync/daemon/install', {}),
  uninstall: () => post<DaemonInfo>('/api/sync/daemon/uninstall', {}),
  openLog: (app: string) => post<{ ok: true }>('/api/sync/daemon/open-log', { app }),
}

// ---------- agent graph (mirrors src/core/agents-types.ts) ----------

export type AgentStatus = 'running' | 'done' | 'failed' | 'stopped'

/** Every cost in the agent routes is null when costs are hidden in settings. */
export type AgentTokens = Omit<TokenCounts, 'costUSD'> & { costUSD: number | null }

export interface AgentModelUsage {
  model: string
  tokens: AgentTokens
}

export type HintKind = 'expensive-model' | 'large-result' | 'context-limit' | 'duplicate-prompts'

export interface AgentHint {
  kind: HintKind
  message: string
  savingUSD: number | null
  agentIds: string[]
}

export interface AgentRun {
  id: string // 'main' for the conversation itself, else e.g. "a25b64d460ebf75a2" or a slug like "ai-want-you-dabb5ac7ad593875"
  parentId: string | null
  depth: number
  type: string | null
  description: string
  background: boolean
  status: AgentStatus
  startedAt: number | null
  endedAt: number | null
  durationMs: number | null
  models: AgentModelUsage[] // most used first
  totals: AgentTokens
  sentBack: number | null // ≈ tokens returned to the parent
  context: ContextInfo
  contextSeries: ContextPoint[]
  tools: number
  toolTop: { name: string; count: number }[]
  children: number
  promptPreview: string
  hints: AgentHint[]
  toolUseId?: string | null // the parent's Agent / Task tool call that started it
}

export interface SessionAgents {
  sessionId: string
  dir: string
  runs: AgentRun[] // main first, then sub-agents in start order
  running: number
  done: number
  failed: number
  stopped: number
  totalCostUSD: number | null
  subagentsCostUSD: number | null
  subagentsShare: number // 0..1 of all tokens
  byModel: AgentModelUsage[]
  hints: AgentHint[]
}

export interface AgentConversation {
  run: AgentRun
  items: SessionItem[]
}

export type AgentsPeriod = 'today' | '7d' | '30d' | 'all'

export interface AgentListEntry {
  sessionId: string
  dir: string
  sessionTitle: string
  agentId: string
  description: string
  type: string | null
  model: string | null
  costUSD: number | null
  tokens: number
  sentBack: number | null
  startedAt: number | null
}

export interface AgentsDashboard {
  period: AgentsPeriod
  runs: number
  sessions: number
  costUSD: number | null
  avgTokens: number
  avgCostUSD: number | null
  avgSentBack: number | null
  models: { model: string; runs: number; costUSD: number | null; tokens: number }[]
  types: { type: string; runs: number; avgTokens: number; avgCostUSD: number | null; models: string[] }[]
  heaviest: AgentListEntry[]
  sessionsByCost: { sessionId: string; dir: string; title: string; runs: number; subagentsCostUSD: number | null; share: number }[]
  hints: AgentHint[]
  daily: { date: string; runs: number; costUSD: number | null }[]
}

// ---------- cost by command (mirrors src/core/commands-types.ts) ----------
// The session route sends null for every cost when costs are hidden in settings; the Usage page hides them itself.

export type CommandKind = 'command' | 'loop' | 'goal-checkin' | 'agent-finished' | 'typed' | 'other'

export interface CommandGroup {
  key: string
  kind: CommandKind
  label: string
  command?: string
  args?: string
  turns: number
  uses: number
  runs?: number
  tokens: AgentTokens
  agentsCostUSD: number | null
  avgCostPerRunUSD?: number | null
  firstAt: number | null
  lastAt: number | null
  intervalMs?: number
  schedule?: string
  followUpTurns?: number
  followUpCostUSD?: number | null
}

export interface CommandHint {
  kind: 'loop-interval'
  message: string
  savingUSD: number | null
  avgCostPerRunUSD: number | null
  runs: number
  key: string
  sessionId?: string
  dir?: string
}

export interface SessionCommands {
  sessionId: string
  dir: string
  groups: CommandGroup[]
  totalCostUSD: number | null
  hints: CommandHint[]
}

export interface CommandUsageRow {
  key: string
  kind: CommandKind
  label: string
  sessions: number
  turns: number
  uses: number
  runs?: number
  tokens: TokenCounts
  agentsCostUSD: number
  followUpTurns?: number
  followUpCostUSD?: number
  avgCostPerRunUSD: number | null
  share: number
  topSessions: { sessionId: string; dir: string; title: string; costUSD: number; turns: number; runs?: number }[]
}

export interface CommandUsage {
  rows: CommandUsageRow[]
  totalCostUSD: number
  hints: CommandHint[]
}
