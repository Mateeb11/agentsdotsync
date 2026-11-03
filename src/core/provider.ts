// A provider knows how one AI coding agent (Claude Code, later Codex, Gemini…) lays out its files.
// Everything the UI shows goes through this interface, so new agents plug in without UI changes.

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
}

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

export interface Plan {
  name: string // file name without .md
  title: string // first heading, or the name
  relPath: string // e.g. "plans/robust-pondering-wilkes.md"
  size: number
  mtimeMs: number
  sessions: SessionSummary[] // conversations that wrote this plan (empty once they are cleaned up)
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
