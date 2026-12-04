// Three-way merge, pure: this device's file, the last synced state, and the other devices' lists → what to do.
//
// "Changed on another device" means its entry differs from what we saw in its list at our last sync (`seen`), from
// our last synced version (`base`) and from our current file; so a device that hasn't synced lately and still lists
// an old version doesn't look like a change.
//
// Rules: unchanged → nothing; one side changed → take it. Transcripts fast-forward; when both continued, both are
// kept: the version with the smaller hash keeps the session id, the other gets a new id derived from its content
// (every device computes the same, so they converge). history.jsonl: union of lines. Config files changed on both
// sides → conflict, nothing written until resolved (newest pre-selected). .claude.json: merged key by key.
// Deletes never spread. Files in use on another device are not written here.

import { createHash } from 'node:crypto'
import { compareContent, sha256 } from './chunks.js'
import type { DeviceInfo, FileEntry } from './manifest.js'
import { APPSTATE_NAME, isHistory, parentSessionOf, sessionIdOf } from './paths.js'
import type { AppStateSubset } from './scan.js'

export interface LocalVersion {
  sha256: string
  size: number
  mtimeMs: number
  inUse: boolean
}

export interface RemoteVersion {
  device: DeviceInfo
  entry: FileEntry
  /** Listed as in use (open session) by that device. */
  inUse: boolean
}

export type SkipReason = 'in-use' | 'not-ended' | 'not-arrived' | 'changed-since-preview' | 'unsafe-name' | 'unresolved'

export interface ConflictOption {
  /** 'local' or a device id. */
  source: string
  deviceName: string
  sha256: string
  size: number
  mtimeMs: number
  /** Redacted text of this version, for small text files (see conflictTexts in apply.ts). */
  text?: string
}

export type Decision =
  | { type: 'none' }
  | { type: 'upload' }
  | { type: 'take'; from: RemoteVersion; replaces: boolean }
  | { type: 'conflict'; options: ConflictOption[]; selected: string }
  | { type: 'bytes'; kind: 'session' | 'subagent' | 'history' | 'appstate'; remotes: RemoteVersion[] }
  | { type: 'skip'; reason: SkipReason; from?: RemoteVersion }

export type FileKind = 'transcript' | 'subagent' | 'history' | 'appstate' | 'file'

export function fileKind(name: string): FileKind {
  if (name === APPSTATE_NAME) return 'appstate'
  if (isHistory(name)) return 'history'
  if (sessionIdOf(name)) return 'transcript'
  if (parentSessionOf(name)) return 'subagent'
  return 'file'
}

const newest = <T extends { mtimeMs: number; sha256: string }>(list: T[]): T =>
  list.reduce((a, b) => (b.mtimeMs > a.mtimeMs || (b.mtimeMs === a.mtimeMs && b.sha256 < a.sha256) ? b : a))

const largest = (list: RemoteVersion[]): RemoteVersion =>
  list.reduce((a, b) => (b.entry.size > a.entry.size || (b.entry.size === a.entry.size && b.entry.mtimeMs > a.entry.mtimeMs) ? b : a))

/**
 * What to do with one logical name. `seen(deviceId)` is the hash that device listed for this name at our last sync.
 */
export function decide(name: string, local: LocalVersion | undefined, base: string | undefined, remotes: RemoteVersion[], seen: (deviceId: string) => string | undefined): Decision {
  const kind = fileKind(name)
  const changed = remotes.filter((r) => r.entry.sha256 !== seen(r.device.id) && r.entry.sha256 !== base && r.entry.sha256 !== local?.sha256)
  const localChanged = !!local && local.sha256 !== base
  if (!changed.length) return localChanged ? { type: 'upload' } : { type: 'none' }

  const busy = changed.find((r) => r.inUse)
  if (busy) return { type: 'skip', reason: 'in-use', from: busy }

  const write = (d: Decision): Decision => (local?.inUse && d.type === 'take' ? { type: 'skip', reason: 'not-ended', from: d.from } : d)

  if (kind === 'history') return local ? { type: 'bytes', kind: 'history', remotes: changed } : { type: 'take', from: largest(changed), replaces: false }
  if (kind === 'appstate') return local ? { type: 'bytes', kind: 'appstate', remotes: changed } : { type: 'take', from: newestRemote(changed), replaces: false }

  if (kind === 'transcript' || kind === 'subagent') {
    const primary = largest(changed)
    if (!local) return { type: 'take', from: primary, replaces: false }
    // Even when only the other side changed, check by content: a fork must not overwrite a local continuation.
    return { type: 'bytes', kind: kind === 'transcript' ? 'session' : 'subagent', remotes: [primary] }
  }

  // config and other files
  const distinct = [...new Map(changed.map((r) => [r.entry.sha256, r])).values()]
  if (!local || !localChanged) return write({ type: 'take', from: newestRemote(distinct), replaces: !!local })
  const options: ConflictOption[] = [
    { source: 'local', deviceName: 'This computer', sha256: local.sha256, size: local.size, mtimeMs: local.mtimeMs },
    ...distinct.map((r) => ({ source: r.device.id, deviceName: r.device.name, sha256: r.entry.sha256, size: r.entry.size, mtimeMs: r.entry.mtimeMs })),
  ]
  return { type: 'conflict', options, selected: newest(options).source }
}

function newestRemote(list: RemoteVersion[]): RemoteVersion {
  return list.reduce((a, b) => (b.entry.mtimeMs > a.entry.mtimeMs || (b.entry.mtimeMs === a.entry.mtimeMs && b.entry.sha256 < a.entry.sha256) ? b : a))
}

// ---------- transcripts ----------

export type SessionMerge =
  | { type: 'same' }
  | { type: 'keep-local' } // the other copy is a prefix of ours: nothing to write
  | { type: 'take-remote' } // ours is a prefix of the other copy (or unchanged): fast-forward
  | {
      type: 'fork'
      /** True when our copy keeps the session id; false when the other copy takes it (ours is renamed). */
      localKeepsId: boolean
      forkId: string
      /** The renamed copy (the version that lost the tie-break), session ids rewritten. */
      forkBytes: Buffer
    }

/** New session id for a forked copy: derived from the session id and the copy's content, the same on every device. */
export function forkSessionId(sessionId: string, contentSha: string): string {
  const h = createHash('sha256').update(`ads-fork\0${sessionId}\0${contentSha}`).digest('hex')
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Rewrites `"sessionId":"<from>"` in every line (formatting kept byte for byte elsewhere). */
export function rewriteSessionId(content: Uint8Array, from: string, to: string): Buffer {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const text = Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('utf8')
  return Buffer.from(text.replace(new RegExp(`("sessionId"\\s*:\\s*")${esc}(")`, 'g'), `$1${to}$2`), 'utf8')
}

/**
 * Both copies of a transcript: fast-forward when one is a prefix of the other, else a fork. `localChanged` false
 * means only the other side moved on: if it isn't a continuation of ours, it rewrote the file — take it.
 */
export function mergeSession(local: Buffer, remote: Buffer, sessionId: string, localChanged = true): SessionMerge {
  const rel = compareContent(local, remote)
  if (rel === 'same') return { type: 'same' }
  if (rel === 'a-prefix-of-b') return { type: 'take-remote' }
  if (rel === 'b-prefix-of-a') return { type: 'keep-local' }
  if (!localChanged) return { type: 'take-remote' }
  const ls = sha256(local)
  const rs = sha256(remote)
  const localKeepsId = ls < rs
  const loser = localKeepsId ? remote : local
  const forkId = forkSessionId(sessionId, localKeepsId ? rs : ls)
  return { type: 'fork', localKeepsId, forkId, forkBytes: rewriteSessionId(loser, sessionId, forkId) }
}

// ---------- history.jsonl ----------

function lineTime(line: string): number {
  try {
    const t = (JSON.parse(line) as { timestamp?: unknown }).timestamp
    if (typeof t === 'number') return t
    if (typeof t === 'string') {
      const ms = Date.parse(t)
      if (!Number.isNaN(ms)) return ms
    }
  } catch {
    // damaged line: sorts first
  }
  return -Infinity
}

/** Union of the lines of every version, deduplicated, sorted by timestamp (ties by text, so every device agrees). */
export function mergeHistory(versions: Uint8Array[]): Buffer {
  const lines = new Set<string>()
  for (const v of versions) {
    for (const l of Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('utf8').split('\n')) if (l.trim()) lines.add(l.replace(/\r$/, ''))
  }
  const sorted = [...lines].map((l) => ({ l, t: lineTime(l) })).sort((a, b) => a.t - b.t || (a.l < b.l ? -1 : a.l > b.l ? 1 : 0))
  return Buffer.from(sorted.map((x) => x.l + '\n').join(''), 'utf8')
}

// ---------- .claude.json ----------

type Flat = Map<string, string>

function flatten(s: AppStateSubset | null | undefined): Flat {
  const out: Flat = new Map()
  if (!s) return out
  for (const [k, v] of Object.entries(s.mcpServers ?? {})) out.set(JSON.stringify(['mcpServers', k]), JSON.stringify(v))
  for (const [p, e] of Object.entries(s.projects ?? {})) {
    for (const [k, v] of Object.entries(e.mcpServers ?? {})) out.set(JSON.stringify(['projects', p, 'mcpServers', k]), JSON.stringify(v))
    if (e.allowedTools) out.set(JSON.stringify(['projects', p, 'allowedTools']), JSON.stringify(e.allowedTools))
  }
  return out
}

function unflatten(f: Flat): AppStateSubset {
  const out: AppStateSubset = { mcpServers: {}, projects: {} }
  for (const [k, v] of f) {
    const keyPath = JSON.parse(k) as string[]
    const value = JSON.parse(v)
    if (keyPath[0] === 'mcpServers') out.mcpServers[keyPath[1]!] = value
    else {
      const p = (out.projects[keyPath[1]!] ??= {})
      if (keyPath[2] === 'mcpServers') (p.mcpServers ??= {})[keyPath[3]!] = value
      else p.allowedTools = value
    }
  }
  return out
}

/**
 * Key-by-key three-way merge of MCP servers and per-project entries. Changed on one side → that side; changed on
 * both → the newer file (by mtime, ties by value). A key removed on one side stays as the other side has it
 * (deletes never spread), unless the other side didn't change it, in which case this device keeps its removal.
 */
export function mergeAppState(base: AppStateSubset | null, local: AppStateSubset, remote: AppStateSubset, localMtime: number, remoteMtime: number): AppStateSubset {
  const B = flatten(base)
  const L = flatten(local)
  const R = flatten(remote)
  const out: Flat = new Map(L)
  for (const k of new Set([...L.keys(), ...R.keys()])) {
    const b = B.get(k)
    const l = L.get(k)
    const r = R.get(k)
    if (r === undefined || r === l || r === b) continue // nothing new on the other side (or it removed the key)
    if (l === b || l === undefined) {
      out.set(k, r) // only the other side changed it (or we removed it and they changed it: their change wins)
      continue
    }
    // both changed
    if (remoteMtime > localMtime || (remoteMtime === localMtime && r < l)) out.set(k, r)
  }
  return unflatten(out)
}

/** Keys whose value differs between two subsets (what writing `next` into .claude.json would change). */
export function appStateChanges(current: AppStateSubset, next: AppStateSubset): { path: string[]; value: unknown }[] {
  const C = flatten(current)
  const out: { path: string[]; value: unknown }[] = []
  for (const [k, v] of flatten(next)) if (C.get(k) !== v) out.push({ path: JSON.parse(k), value: JSON.parse(v) })
  return out
}
