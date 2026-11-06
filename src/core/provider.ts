// A provider knows how one AI coding agent (Claude Code, later Codex, Gemini…) lays out its files.
// Everything the UI shows goes through this interface, so new agents plug in without UI changes.

import type { AgentConversation, AgentsDashboard, AgentsPeriod, SessionAgents } from './agents-types.js'
import type { CommandUsage, SessionCommands } from './commands-types.js'

export type Category = 'config' | 'sessions' | 'rebuildable' | 'machine' | 'secret' | 'unknown'

export interface Profile {
  id: string // stable id used in URLs, e.g. "default" or "claude-work"
  name: string // human label
  root: string // the agent's folder, e.g. ~/.claude
  appStateFile: string | null // e.g. ~/.claude.json; null when the agent has none
  isDefault: boolean
}

export interface SessionSummary {
  id: string
  projectDir: string // folder that groups sessions (for Claude: projects/<encoded-path>)
  title: string
  titleSource: 'ai' | 'prompt' | 'none'
  startedAt: number | null // ms
  lastAt: number | null // ms
  prompts: number // what the user typed
  replies: number // assistant turns
  model: string | null
  costUSD: number | null
  gitBranch: string | null
  cwd: string | null
  size: number
  mtimeMs: number
  tokens: TokenCounts // this conversation and its sub-agents
  context: ContextInfo | null // size of the main conversation at its last reply (sub-agents have their own)
  agentCount?: number // sub-agents this session spawned (all depths)
  agentsCostUSD?: number // their estimated cost
}

export interface ContextInfo {
  tokens: number // context sent with the last reply: new + cached input
  peak: number
  window: number // the model's context window
  model: string | null
  compactions: number
}

export interface ContextPoint {
  at: number | null
  tokens: number
}

export interface Compaction {
  at: number | null
  trigger: string | null // "auto" or "manual"
  before: number | null
  after: number | null
}

export interface TokenCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  replies: number // API responses counted
  costUSD: number // estimate at Anthropic list prices (see pricing.ts)
  unpriced: number // replies from models without a known price (not in costUSD)
  via: { anthropic: number; vertex: number; other: number } // replies by who answered, from their request ids
}

export interface ToolCount {
  calls: number
  errors: number // results Claude Code marked as errors (failed command, missing file, denied permission…)
}

/** Tool calls per local day and per tool name (MCP tools are named mcp__<server>__<tool>). */
export type ToolsByDay = Record<string, Record<string, ToolCount>>

/** Tokens per local day ("2026-11-03") and per model. */
export type UsageByDay = Record<string, Record<string, TokenCounts>>

export interface ProjectGroup {
  dir: string
  path: string // real project path
  pathGuessed: boolean // true when no transcript recorded the path and it was decoded from the folder name
  sessions: SessionSummary[] // empty when Claude's cleanup already deleted every conversation
  memoryFiles: number // files in the project's memory/ folder
  lastAt: number | null // last activity: newest session, or the folder's change time for empty projects
}

export type LiveStatus = 'working' | 'idle' | 'stale'

export interface LiveSession {
  sessionId: string
  pid: number
  name: string | null
  cwd: string | null
  kind: string | null // "interactive" (terminal) or "bg" (background)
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
  thinkingBlocks: number // hidden from the view, counted only
  context: ContextPoint[] // context size at each main-conversation reply (at most a few hundred points)
  compactions: Compaction[]
  tools: ToolUsage[] // this conversation and its sub-agents, most calls first
  skills: SkillUsage[] // skills used in this conversation
}

export interface SearchHit {
  session: SessionSummary
  snippet: string
}

export interface Skill {
  name: string // from SKILL.md front matter, or the folder name
  description: string
  relPath: string // folder, relative to the profile root (e.g. "skills/mac-disk-cleanup")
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
  available: boolean // false once Claude's cleanup removed the conversation (remembered by AgentsDotSync)
}

export interface Plan {
  id: string // stable id derived from the path; content is only served for listed ids
  kind: PlanKind // plan mode (~/.claude/plans), a memory file, or a file Claude wrote into a project folder
  name: string // file name
  title: string // first heading, or the file name
  path: string // absolute path
  relPath: string | null // path inside the profile folder, when it is there
  project: string | null // the project it belongs to
  exists: boolean
  size: number
  mtimeMs: number
  sessions: PlanSession[] // conversations that wrote or edited it
}

export type SettingsSource = 'user' | 'local'

export interface ConfigView {
  files: { source: SettingsSource; relPath: string; exists: boolean; isSymlink: boolean; linkTarget: string | null }[]
  settings: { key: string; value: unknown; source: SettingsSource; overridden: boolean }[] // everything except the sections below
  permissions: { defaultMode: { value: string; source: SettingsSource } | null; rules: { kind: 'allow' | 'deny' | 'ask'; rule: string; source: SettingsSource }[] }
  hooks: { event: string; matcher: string; command: string; source: SettingsSource }[]
  env: { name: string; source: SettingsSource }[] // values are never shown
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
  signedIn: boolean // an account is recorded; its details are never sent
  projects: { path: string; trusted: boolean; allowedTools: number; mcpServers: number; exists: boolean }[]
  skillUsage: UsageRow[]
  toolUsage: UsageRow[]
  pluginUsage: UsageRow[]
  other: { key: string; summary: string }[] // the remaining keys: caches, flags, counters
  raw: unknown // whole file, redacted
}

export interface HistoryPrompt {
  text: string
  at: number | null
  project: string | null
  sessionId: string | null
}

export interface HistoryPage {
  prompts: HistoryPrompt[]
  total: number // matching prompts before paging
  projects: { path: string; count: number }[] // all projects in the history, for the filter
}

export interface MemoryProject {
  dir: string
  path: string
  files: { name: string; relPath: string; size: number; mtimeMs: number }[]
}

export interface LimitWindow {
  id: 'five' | 'seven' | 'scoped'
  label: string
  pct: number | null
  resetsAt: number | null // ms
}

export interface UsagePeriod {
  prompts: number
  sessions: number
  tokens: TokenCounts
  topModel: string | null
}

export type ProviderId = 'subscription' | 'api-key' | 'vertex' | 'bedrock' | 'foundry' | 'gateway' | 'unknown'

export interface AccountView {
  provider: ProviderId // what this profile is set up to use
  providerLabel: string // e.g. "Google Vertex AI"
  region: string | null // Vertex / Bedrock region, when set in settings
  hasPlanLimits: boolean // only Claude subscriptions have 5-hour / weekly limits
  signedIn: boolean // a Claude account is recorded
  plan: string | null // e.g. "Claude Max"
  role: string | null // e.g. "admin"
  via30d: TokenCounts['via'] // replies in the last 30 days by who answered
}

export interface ToolUsage {
  name: string
  calls: number
  errors: number
  lastDay: string | null
}

export interface McpServerUsage extends ToolUsage {
  tools: number // distinct tools of this server that were called
}

export interface SkillUsage {
  name: string
  byClaude: number // Claude used it (the Skill tool), sub-agents included
  byYou: number // you started it with /name
  lastDay: string | null
}

export interface UsageView {
  account: AccountView
  pricesChecked: string // date the list prices in pricing.ts were checked
  tools: ToolUsage[] // last 30 days, including sub-agents, most calls first (MCP tools grouped under mcp below)
  mcp: McpServerUsage[] // last 30 days, by server
  mcpUnused: { name: string; scope: 'user' | 'project'; project: string | null }[] // configured but not called in 30 days
  skills: SkillUsage[] // last 30 days, most used first
  skillsUnused: string[] // personal skills not used in 30 days
  limits: { file: string; fetchedAt: number | null; windows: LimitWindow[] } | null // null: no status line cache yet
  today: UsagePeriod
  week: UsagePeriod
  month: UsagePeriod
  daily: { date: string; prompts: number; sessions: number; costUSD: number; output: Record<string, number> }[] // last 30 days, oldest first
  models: (TokenCounts & { model: string })[] // last 30 days, most output first
  hours: number[] // prompts per hour of day (0–23), whole history
  projects: { path: string; prompts: number }[] // last 30 days, top 10
  topSessions: SessionSummary[] // last 30 days, most output tokens first
  tokensSince: string | null // oldest day with token data (conversations are kept ~30 days)
  longTerm: {
    lastComputed: string | null
    firstSessionDate: string | null
    totalSessions: number | null
    totalMessages: number | null
    models: (TokenCounts & { model: string })[]
  } | null // Claude's own /stats cache
  commands: Record<'today' | 'week' | 'month', CommandUsage> // cost by command, per period
}

export interface Provider {
  id: string
  displayName: string
  detectProfiles(): Promise<Profile[]>
  /** Category of a path relative to the profile root ("" = the root itself). */
  classify(relPath: string, isDir: boolean): Category
  /** Relative paths (or basename patterns) whose contents must never be read. */
  isSecretPath(relPath: string): boolean
  listSessions(profile: Profile): Promise<ProjectGroup[]>
  readSession(profile: Profile, projectDir: string, id: string): Promise<SessionDetail | null>
  searchSessions(profile: Profile, query: string, limit?: number): Promise<SearchHit[]>
  liveSessions(profile: Profile): Promise<LiveSession[]>
  listSkills(profile: Profile): Promise<Skill[]>
  listPlans(profile: Profile): Promise<Plan[]>
  readPlan(profile: Profile, id: string): Promise<{ plan: Plan; path: string } | null>
  readConfig(profile: Profile): Promise<ConfigView>
  readAppState(profile: Profile): Promise<AppStateView>
  readHistory(profile: Profile, opts: { q?: string; project?: string; offset?: number; limit?: number }): Promise<HistoryPage>
  listMemory(profile: Profile): Promise<MemoryProject[]>
  readUsage(profile: Profile): Promise<UsageView>
  /** Sub-agent tree of one session (agent graph); null when the session doesn't exist. Optional per provider. */
  readSessionAgents?(profile: Profile, projectDir: string, id: string): Promise<SessionAgents | null>
  /** One sub-agent's own conversation; null when the session or agent doesn't exist. */
  readAgentConversation?(profile: Profile, projectDir: string, id: string, agentId: string): Promise<AgentConversation | null>
  agentsDashboard?(profile: Profile, period: AgentsPeriod): Promise<AgentsDashboard>
  /** Cost by command of one session (slash commands, /loop runs, check-ins, typed prompts). */
  sessionCommands?(profile: Profile, projectDir: string, id: string): Promise<SessionCommands | null>
}

const providers = new Map<string, Provider>()

export function registerProvider(p: Provider) {
  providers.set(p.id, p)
}

export function getProvider(id: string): Provider | undefined {
  return providers.get(id)
}

export function listProviders(): Provider[] {
  return [...providers.values()]
}
