// The local files that sync, per profile: the `config` and `sessions` categories of classify.ts (never machine,
// rebuildable or secret files), with skills followed through symlinks and stored as files, plus the synced part of
// .claude.json as a virtual file. Hashes are cached by size + mtime so unchanged files aren't read again.

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Profile } from '../provider.js'
import { classify } from '../providers/claude/classify.js'
import { liveSessions } from '../providers/claude/live.js'
import { sha256 } from './chunks.js'
import { APPSTATE_NAME, isJsonl, parentSessionOf, resolveProjectPaths, sessionIdOf, templateHome, toLogical, untemplateHome } from './paths.js'

/** A session is "in use" while live.ts lists it as open, or when its file changed within this window. */
export const QUIET_MS = 60_000

export interface LocalFile {
  name: string
  /** Path inside the profile folder (POSIX); null for the virtual .claude.json part. */
  rel: string | null
  abs: string
  size: number
  sha256: string
  mtimeMs: number
  exec: boolean
  /** Stored as chunks (.jsonl). */
  chunked: boolean
  /** Open session on this machine: listed as in use, never overwritten locally. */
  inUse: boolean
  read(): Promise<Buffer>
}

export interface HashCacheEntry {
  size: number
  mtimeMs: number
  sha256: string
}

export interface ScanOptions {
  home: string
  now?: number
  /** Session ids open on this machine (default: live.ts). */
  liveIds?: Set<string>
  /** size + mtime → hash from the last scan; updated in place. */
  hashCache?: Record<string, HashCacheEntry>
  /** Project folders whose real path the transcripts can't tell (written from another machine): name → $HOME path. */
  knownProjects?: Record<string, string>
  /** Leave MCP servers' `env` and `headers` out of the .claude.json part (plain, unencrypted sync). */
  stripMcpSecrets?: boolean
  /** Files sync itself wrote (rel → sha256): a recent mtime with that content isn't an edit, so not "in use". */
  written?: Record<string, string>
}

export interface ScanResult {
  files: Map<string, LocalFile>
  /** Real project path per project folder name (for re-encoding names). */
  projectPaths: Map<string, string>
  appState: AppStateSubset | null
}

const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const SYNCED = (c: string) => c === 'config' || c === 'sessions'

/** Session ids open on this machine according to live.ts (stale status files don't count). */
export async function liveSessionIds(profile: Profile): Promise<Set<string>> {
  return new Set((await liveSessions(profile).catch(() => [])).filter((s) => s.status !== 'stale').map((s) => s.sessionId))
}

/** .claude.json next to (default profile) or inside (other profiles) the profile folder. */
export function appStatePath(profile: Profile): string {
  if (profile.appStateFile) return profile.appStateFile
  return profile.isDefault ? path.join(path.dirname(profile.root), '.claude.json') : path.join(profile.root, '.claude.json')
}

export async function scanProfile(profile: Profile, opts: ScanOptions): Promise<ScanResult> {
  const now = opts.now ?? Date.now()
  const live = opts.liveIds ?? (await liveSessionIds(profile))
  const cache = opts.hashCache ?? {}
  const projectPaths = await resolveProjectPaths(profile.root)
  for (const [dir, p] of Object.entries(opts.knownProjects ?? {})) if (!projectPaths.has(dir)) projectPaths.set(dir, untemplateHome(p, opts.home))
  const files = new Map<string, LocalFile>()
  const seenDirs = new Set<string>()
  const seenRels = new Set<string>()

  const addFile = async (rel: string, abs: string) => {
    const st = await stat(abs).catch(() => null)
    if (!st?.isFile()) return
    seenRels.add(rel)
    let hash = cache[rel]
    if (!hash || hash.size !== st.size || hash.mtimeMs !== st.mtimeMs) {
      const bytes = await readFile(abs).catch(() => null)
      if (!bytes) return
      hash = { size: bytes.length, mtimeMs: st.mtimeMs, sha256: sha256(bytes) }
      cache[rel] = hash
    }
    const name = toLogical(rel, opts.home, projectPaths)
    const sid = sessionIdOf(name) ?? parentSessionOf(name)
    const inUse = !!sid && (live.has(sid) || (now - st.mtimeMs < QUIET_MS && opts.written?.[rel] !== hash.sha256))
    files.set(name, {
      name,
      rel,
      abs,
      size: hash.size,
      sha256: hash.sha256,
      mtimeMs: st.mtimeMs,
      exec: (st.mode & 0o100) !== 0,
      chunked: isJsonl(rel),
      inUse,
      read: () => readFile(abs),
    })
  }

  const walk = async (absDir: string, relDir: string) => {
    const real = await realpath(absDir).catch(() => null)
    if (!real || seenDirs.has(real)) return // missing, broken link, or a link cycle
    seenDirs.add(real)
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => [])
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (SKIP_NAMES.has(e.name) || e.name.startsWith('.ads-tmp-')) continue
      const rel = relDir ? `${relDir}/${e.name}` : e.name
      const abs = path.join(absDir, e.name)
      if (rel === '.claude.json') continue // only its synced part, as a virtual file
      // follow symlinks (linked skills are stored as files)
      const st = e.isSymbolicLink() ? await stat(abs).catch(() => null) : null
      const isDir = st ? st.isDirectory() : e.isDirectory()
      const isFile = st ? st.isFile() : e.isFile()
      if (isDir) {
        if (rel === 'plugins') {
          for (const f of ['installed_plugins.json', 'known_marketplaces.json']) await addFile(`plugins/${f}`, path.join(abs, f))
          continue
        }
        if (SYNCED(classify(rel, true))) await walk(abs, rel)
      } else if (isFile && SYNCED(classify(rel, false))) {
        await addFile(rel, abs)
      }
    }
  }
  await walk(profile.root, '')
  for (const rel of Object.keys(cache)) if (!seenRels.has(rel)) delete cache[rel]

  // the synced part of .claude.json
  const asFile = appStatePath(profile)
  let appState: AppStateSubset | null = null
  const raw = await readFile(asFile, 'utf8').catch(() => null)
  const st = raw !== null ? await stat(asFile).catch(() => null) : null
  if (raw !== null && st) {
    try {
      appState = appStateSubset(JSON.parse(raw), opts.home)
      if (opts.stripMcpSecrets) appState = stripMcpSecrets(appState)
    } catch {
      appState = null // being rewritten by Claude; next sync
    }
    if (appState) {
      const bytes = Buffer.from(stableStringify(appState), 'utf8')
      files.set(APPSTATE_NAME, {
        name: APPSTATE_NAME,
        rel: null,
        abs: asFile,
        size: bytes.length,
        sha256: sha256(bytes),
        mtimeMs: st.mtimeMs,
        exec: false,
        chunked: false,
        inUse: false,
        read: async () => bytes,
      })
    }
  }
  return { files, projectPaths, appState }
}

// ---------- .claude.json ----------

/** The synced part of .claude.json: MCP servers, and per project its MCP servers and allowed tools ($HOME paths). */
export interface AppStateSubset {
  mcpServers: Record<string, unknown>
  projects: Record<string, { mcpServers?: Record<string, unknown>; allowedTools?: unknown[] }>
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function appStateSubset(json: unknown, home: string): AppStateSubset {
  const out: AppStateSubset = { mcpServers: {}, projects: {} }
  if (!isObj(json)) return out
  if (isObj(json.mcpServers)) out.mcpServers = { ...json.mcpServers }
  if (isObj(json.projects)) {
    for (const [p, v] of Object.entries(json.projects)) {
      if (!isObj(v)) continue
      const entry: { mcpServers?: Record<string, unknown>; allowedTools?: unknown[] } = {}
      if (isObj(v.mcpServers) && Object.keys(v.mcpServers).length) entry.mcpServers = { ...v.mcpServers }
      if (Array.isArray(v.allowedTools) && v.allowedTools.length) entry.allowedTools = [...v.allowedTools]
      if (Object.keys(entry).length) out.projects[templateHome(p, home)] = entry
    }
  }
  return out
}

/** MCP server fields that may hold API keys: never uploaded in plain (unencrypted) mode. */
export const MCP_SECRET_FIELDS = ['env', 'headers'] as const

const stripServers = (servers: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [name, v] of Object.entries(servers)) {
    if (!isObj(v)) {
      out[name] = v
      continue
    }
    const copy = { ...v }
    for (const f of MCP_SECRET_FIELDS) delete copy[f]
    out[name] = copy
  }
  return out
}

/** The subset without MCP servers' `env` / `headers` values. */
export function stripMcpSecrets(s: AppStateSubset): AppStateSubset {
  const projects: AppStateSubset['projects'] = {}
  for (const [p, e] of Object.entries(s.projects)) projects[p] = { ...e, ...(e.mcpServers ? { mcpServers: stripServers(e.mcpServers) } : {}) }
  return { mcpServers: stripServers(s.mcpServers), projects }
}

/** A server value to write locally, keeping this machine's own `env` / `headers` (plain mode never carries them). */
export function keepLocalMcpSecrets(local: unknown, incoming: unknown): unknown {
  if (!isObj(incoming)) return incoming
  const out = { ...incoming }
  for (const f of MCP_SECRET_FIELDS) {
    delete out[f]
    if (isObj(local) && local[f] !== undefined) out[f] = local[f]
  }
  return out
}

/** Project paths of an AppStateSubset on this machine. */
export const localProjectPath = untemplateHome

/** JSON with object keys sorted, so equal content hashes the same on every device. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
