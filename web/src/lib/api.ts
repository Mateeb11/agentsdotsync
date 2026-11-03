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

export interface Plan {
  name: string
  title: string
  relPath: string
  size: number
  mtimeMs: number
  sessions: SessionSummary[]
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
}
