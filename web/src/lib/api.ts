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
  size: number
  mtimeMs: number
  category: Category
}

export type FileView = { category: Category } & (
  | { kind: 'secret'; size: number }
  | { kind: 'binary'; size: number }
  | { kind: 'json'; size: number; data: unknown }
  | { kind: 'markdown' | 'text'; size: number; text: string; truncated: boolean }
  | { kind: 'jsonl'; size: number; lines: number; types: Record<string, number>; preview: unknown[] }
)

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
}
