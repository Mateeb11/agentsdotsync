// Preview and apply, per profile.
//
// preview(): scan local files, read every device's list, decide per name (merge.ts), fetch what the decision needs
// (transcripts both sides continued, history, .claude.json) → uploads, downloads, updates, merges, conflicts, skipped.
//
// apply(): for each planned write, check the local file is still what the preview saw, back it up to
// <cacheDir>/backups/<time>/<profile>/<path>, write via temp + rename (never deleting anything); .claude.json only
// gets the merged keys. Then rescan, upload what's new, replace this device's list, save the local state.

import { randomBytes } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Profile } from '../provider.js'
import { isSecretPath } from '../providers/claude/classify.js'
import { redactJson, redactText } from '../redact.js'
import { CHUNK_SIZE, sha256 } from './chunks.js'
import {
  type DeviceInfo,
  type DeviceLists,
  type FileEntry,
  type Key,
  entryBlobIds,
  entryIds,
  fetchEntry,
  knownBlobs,
  NotArrivedError,
  readDeviceLists,
  storeFile,
  writeDeviceList,
} from './manifest.js'
import { type ConflictOption, type RemoteVersion, type SkipReason, appStateChanges, decide, fileKind, mergeAppState, mergeHistory, mergeSession } from './merge.js'
import { APPSTATE_NAME, fromLogical, sessionIdOf, templateHome, untemplateHome, withSessionId } from './paths.js'
import { type AppStateSubset, type LocalFile, type ScanResult, appStatePath, appStateSubset, keepLocalMcpSecrets, scanProfile, stableStringify, stripMcpSecrets } from './scan.js'
import { type SyncState, loadState, saveState, stateFile } from './state.js'
import type { StorageAdapter } from './storage.js'
import { blobId } from './crypto.js'
import { type TailThrottle, decodeTail, ownTails, removeStaleTails, storeLiveFile, tailFileName, tailsPrefix } from './tails.js'

/**
 * Another device's "in use" marks expire when neither its list nor the session's tail file has changed for this long
 * (the device was switched off, lost or wiped with a session open): those sessions then sync normally.
 */
export const IN_USE_STALE_MS = 24 * 60 * 60_000

export interface ProfileContext {
  storage: StorageAdapter
  key: Key
  folderId: string
  /** Name of the profile in the cloud folder (claude/<cloud>/…). */
  cloud: string
  profile: Profile
  home: string
  cacheDir: string
  device: DeviceInfo
  now: () => number
  chunkSize?: number
  /** Session ids open on this machine (default: live.ts). */
  liveIds?: (profile: Profile) => Promise<Set<string>>
  /** Open sessions keep their unfinished end in tails/ instead of a blob (M7); throttles tail writes. */
  tails?: TailThrottle
  /** Device ids this device forgot: their lists are ignored. */
  ignoreDevices?: Set<string>
  /** During an encryption switch: key for lists not rewritten yet, and old → new blob ids. */
  altKey?: Key
  mapIds?: Map<string, string>
}

/** One file to write locally. Exactly one of bytes / entry. */
interface PlannedWrite {
  rel: string
  bytes?: Buffer
  entry?: FileEntry
  /** Hash the local file must still have (null: must not exist). */
  expect: string | null
}

export interface ChangeItem {
  profile: string
  name: string
  size: number
  from?: DeviceInfo
  kind?: 'history' | 'appstate' | 'fork' | 'fast-forward' | 'restore'
  /** Fork: the name the other copy is saved under. */
  forkName?: string
}

export interface ConflictItem {
  id: string
  profile: string
  name: string
  options: ConflictOption[]
  selected: string
}

/** A session another device lists as in use, but that device hasn't been seen for IN_USE_STALE_MS: synced anyway. */
export interface StaleInUseItem {
  profile: string
  name: string
  from: DeviceInfo
  /** Last sign of life from that device for this session (its list or the session's tail file). */
  lastSeen: string
}

export interface SkippedItem {
  profile: string
  name: string
  reason: SkipReason
  from?: DeviceInfo
  detail?: string
}

interface PlannedAction {
  item: ChangeItem
  op: 'download' | 'update' | 'merge'
  writes: PlannedWrite[]
  /** .claude.json: merged subset to write key by key, and the subset the preview saw. */
  appState?: { next: AppStateSubset; expectSha: string }
}

interface PlannedConflict extends ConflictItem {
  remotes: Map<string, RemoteVersion>
  rel: string
  localSha: string
}

export interface ProfilePlan {
  ctx: ProfileContext
  scan: ScanResult
  state: SyncState
  lists: DeviceLists
  actions: PlannedAction[]
  conflicts: PlannedConflict[]
  skipped: SkippedItem[]
  uploads: ChangeItem[]
  /** Stale "in use" marks ignored this time (only names something happens to). */
  staleInUse: StaleInUseItem[]
  /** Names left as they are this time (skipped, unresolved): base and seen not advanced. */
  held: Set<string>
  /** Another machine wrote this device's list since our last sync (cloned disk / copied cache). */
  duplicateDevice: boolean
  /** Blob cache for this preview. */
  cache: Map<string, Buffer>
}

/** `${deviceId}\0${name}` → when that device last showed this in-use session, for marks older than IN_USE_STALE_MS. */
async function staleInUseMarks(storage: StorageAdapter, profile: string, lists: DeviceLists, now: number): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const listAt = (at: string) => {
    const t = Date.parse(at)
    return Number.isFinite(t) ? t : 0
  }
  const old = lists.lists.filter((l) => l.inUse.length && now - listAt(l.updatedAt) > IN_USE_STALE_MS)
  if (!old.length) return out
  // tail files are overwritten while a session is open, without rewriting the list (M7)
  const tailAt = new Map((await storage.list(tailsPrefix(profile)).catch(() => [])).map((e) => [e.name.slice(e.name.lastIndexOf('/') + 1), e.mtimeMs]))
  for (const l of old) {
    for (const name of l.inUse) {
      const entry = l.files[name]
      const tail = entry?.kind === 'chunks' && entry.tailFile ? (tailAt.get(`${l.device.id}-${entry.tailFile}`) ?? 0) : 0
      const seen = Math.max(listAt(l.updatedAt), tail)
      if (now - seen > IN_USE_STALE_MS) out.set(`${l.device.id}\0${name}`, seen)
    }
  }
  return out
}

/**
 * A stale in-use session's unfinished end is in its tail file, not a blob: read it and give the entry an ordinary
 * tail blob id, with the tail's bytes put in `cache` (where fetchEntry looks first). Left as is when it can't be read.
 */
async function resolveStaleTails(ctx: ProfileContext, lists: DeviceLists, stale: Map<string, number>, cache: Map<string, Buffer>): Promise<void> {
  for (const l of lists.lists) {
    for (const name of l.inUse) {
      const entry = l.files[name]
      if (entry?.kind !== 'chunks' || !entry.tailFile || !stale.has(`${l.device.id}\0${name}`)) continue
      try {
        const bytes = await ctx.storage.get(tailFileName(ctx.cloud, l.device.id, entry.tailFile))
        if (!bytes) continue
        const { header, tail } = decodeTail(bytes, ctx.key)
        if (header.name !== name || header.device.id !== l.device.id) continue
        const tailId = tail.length ? blobId(tail, ctx.key) : undefined
        if (tailId) cache.set(tailId, tail)
        const at = Date.parse(header.updatedAt)
        l.files[name] = { kind: 'chunks', chunks: header.chunks, ...(tailId ? { tail: tailId } : {}), size: header.size, sha256: header.sha256, mtimeMs: Math.max(entry.mtimeMs, Number.isFinite(at) ? at : 0), ...(entry.exec ? { exec: true } : {}) }
      } catch {
        // damaged or still downloading: stays not arrived
      }
    }
  }
}

/** Conflicting versions up to this size carry their (redacted) text, so the Sync page can show a line diff. */
export const CONFLICT_TEXT_LIMIT = 200 * 1024

/** Text to show for one version of a file: null for secret files, large or binary content. Redacted like the viewer. */
export function conflictText(rel: string, bytes: Uint8Array): string | null {
  if (bytes.length > CONFLICT_TEXT_LIMIT || isSecretPath(rel)) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  if (text.includes('\0')) return null
  if (rel.endsWith('.json')) {
    try {
      return JSON.stringify(redactJson(JSON.parse(text)), null, 2) + '\n'
    } catch {
      // not valid JSON: shown as text, like the viewer does
    }
  }
  return redactText(text)
}

/** Adds `text` to every option of a conflict, or to none (any version too large, binary or not arrived). */
async function addConflictTexts(ctx: ProfileContext, rel: string, local: LocalFile, options: ConflictOption[], remotes: RemoteVersion[], cache: Map<string, Buffer>): Promise<void> {
  if (isSecretPath(rel) || options.some((o) => o.size > CONFLICT_TEXT_LIMIT)) return
  const texts: string[] = []
  for (const o of options) {
    const r = o.source === 'local' ? null : remotes.find((x) => x.device.id === o.source)
    const bytes = o.source === 'local' ? await local.read().catch(() => null) : r ? await fetchEntry(ctx.storage, ctx.cloud, r.entry, ctx.key, cache).catch(() => null) : null
    const text = bytes && conflictText(rel, bytes)
    if (text == null) return
    texts.push(text)
  }
  options.forEach((o, i) => (o.text = texts[i]))
}

const remoteVersions = (lists: DeviceLists, stale: Map<string, number>): Map<string, RemoteVersion[]> => {
  const out = new Map<string, RemoteVersion[]>()
  for (const l of lists.lists) {
    const inUse = new Set(l.inUse)
    for (const [name, entry] of Object.entries(l.files)) {
      const arr = out.get(name) ?? []
      arr.push({ device: l.device, entry, inUse: inUse.has(name) && !stale.has(`${l.device.id}\0${name}`) })
      out.set(name, arr)
    }
  }
  return out
}

async function liveIdsFor(ctx: ProfileContext): Promise<Set<string> | undefined> {
  return ctx.liveIds ? ctx.liveIds(ctx.profile) : undefined
}

async function scanFor(ctx: ProfileContext, state: SyncState): Promise<ScanResult> {
  return scanProfile(ctx.profile, { home: ctx.home, now: ctx.now(), liveIds: await liveIdsFor(ctx), hashCache: state.hashCache, knownProjects: state.projectDirs, stripMcpSecrets: ctx.key === null, written: state.written })
}

export async function previewProfile(ctx: ProfileContext): Promise<ProfilePlan> {
  const file = stateFile(ctx.cacheDir, ctx.folderId, ctx.cloud)
  const state = await loadState(file, ctx.device.id)
  const scan = await scanFor(ctx, state)
  const lists = await readDeviceLists(ctx.storage, ctx.cloud, ctx.key, ctx.device.id, { ignore: ctx.ignoreDevices, altKey: ctx.altKey, mapIds: ctx.mapIds })
  const stale = await staleInUseMarks(ctx.storage, ctx.cloud, lists, ctx.now())
  const cache = new Map<string, Buffer>()
  if (stale.size) await resolveStaleTails(ctx, lists, stale, cache)
  const remotes = remoteVersions(lists, stale)
  const plan: ProfilePlan = {
    ctx,
    scan,
    state,
    lists,
    actions: [],
    conflicts: [],
    skipped: [],
    uploads: [],
    staleInUse: [],
    held: new Set(),
    duplicateDevice: !!(lists.own && state.lastListSha && sha256(lists.own) !== state.lastListSha),
    cache,
  }
  const P = ctx.cloud
  const claimed = new Set<string>() // rels a planned write already targets
  const skip = (name: string, reason: SkipReason, from?: RemoteVersion, detail?: string) => {
    plan.skipped.push({ profile: P, name, reason, ...(from ? { from: from.device } : {}), ...(detail ? { detail } : {}) })
    plan.held.add(name)
  }

  // transcripts first, so fork copies claim their names before those names are looked at on their own
  const names = [...new Set([...scan.files.keys(), ...remotes.keys()])].sort((a, b) => Number(!sessionIdOf(a)) - Number(!sessionIdOf(b)) || (a < b ? -1 : 1))
  for (const name of names) {
    const local = scan.files.get(name)
    const rs = remotes.get(name) ?? []
    const isApp = name === APPSTATE_NAME
    const rel = isApp ? '.claude.json' : (local?.rel ?? fromLogical(name, ctx.home))
    if (!rel) {
      if (rs.length) skip(name, 'unsafe-name', rs[0])
      continue
    }
    const seen = (id: string) => state.seen[id]?.[name]
    const d = decide(name, local, state.base[name], rs, seen)
    if (d.type === 'none' || d.type === 'upload') continue
    if (d.type === 'skip') {
      skip(name, d.reason, d.from)
      continue
    }
    if (claimed.has(rel)) continue // a fork copy we're already writing here
    if (d.type === 'conflict') {
      await addConflictTexts(ctx, rel, local!, d.options, rs, plan.cache)
      plan.conflicts.push({
        id: `${P}:${name}`,
        profile: P,
        name,
        options: d.options,
        selected: d.selected,
        remotes: new Map(rs.map((r) => [r.device.id, r])),
        rel,
        localSha: local!.sha256,
      })
      continue
    }
    if (d.type === 'take') {
      const kind = fileKind(name)
      const item: ChangeItem = { profile: P, name, size: d.from.entry.size, from: d.from.device, ...(local && kind === 'transcript' ? { kind: 'fast-forward' as const } : !local && state.base[name] ? { kind: 'restore' as const } : {}) }
      if (isApp) {
        // no .claude.json subset here yet: add the other device's keys
        const next = parseRemoteAppState(await fetchEntry(ctx.storage, P, d.from.entry, ctx.key, plan.cache).catch(() => null), ctx.home, ctx.key === null)
        if (!next) skip(name, 'not-arrived', d.from)
        else plan.actions.push({ op: 'merge', item: { ...item, kind: 'appstate' }, writes: [], appState: { next, expectSha: '' } })
        continue
      }
      plan.actions.push({ op: local ? 'update' : 'download', item, writes: [{ rel, entry: d.from.entry, expect: local?.sha256 ?? null }] })
      claimed.add(rel)
      continue
    }
    // d.type === 'bytes': needs content
    let remoteBytes: { r: RemoteVersion; bytes: Buffer }[]
    try {
      remoteBytes = []
      for (const r of d.remotes) remoteBytes.push({ r, bytes: await fetchEntry(ctx.storage, P, r.entry, ctx.key, plan.cache) })
    } catch (e) {
      skip(name, 'not-arrived', d.remotes[0], e instanceof Error ? e.message : undefined)
      continue
    }
    const localBytes = await local!.read().catch(() => null)
    if (!localBytes || sha256(localBytes) !== local!.sha256) {
      skip(name, 'changed-since-preview', d.remotes[0])
      continue
    }
    const first = remoteBytes[0]!

    if (d.kind === 'history') {
      const merged = mergeHistory([localBytes, ...remoteBytes.map((x) => x.bytes)])
      if (sha256(merged) === local!.sha256) continue
      plan.actions.push({ op: 'merge', item: { profile: P, name, size: merged.length, from: first.r.device, kind: 'history' }, writes: [{ rel, bytes: merged, expect: local!.sha256 }] })
      claimed.add(rel)
      continue
    }

    if (d.kind === 'appstate') {
      let acc = JSON.parse(localBytes.toString('utf8')) as AppStateSubset
      for (const { r, bytes } of remoteBytes) {
        const remote = parseRemoteAppState(bytes, ctx.home, ctx.key === null)
        if (remote) acc = mergeAppState(state.appStateBase, acc, remote, local!.mtimeMs, r.entry.mtimeMs)
      }
      const next = Buffer.from(stableStringify(acc), 'utf8')
      if (sha256(next) === local!.sha256) continue
      plan.actions.push({ op: 'merge', item: { profile: P, name, size: next.length, from: first.r.device, kind: 'appstate' }, writes: [], appState: { next: acc, expectSha: local!.sha256 } })
      continue
    }

    // transcripts and sub-agent transcripts
    const localChanged = local!.sha256 !== state.base[name]
    const sid = sessionIdOf(name)
    const m = mergeSession(localBytes, first.bytes, sid ?? '', localChanged)
    if (m.type === 'same' || m.type === 'keep-local') continue
    if (m.type === 'take-remote') {
      if (local!.inUse) {
        skip(name, 'not-ended', first.r)
        continue
      }
      plan.actions.push({ op: 'update', item: { profile: P, name, size: first.r.entry.size, from: first.r.device, kind: 'fast-forward' }, writes: [{ rel, entry: first.r.entry, expect: local!.sha256 }] })
      claimed.add(rel)
      continue
    }
    if (d.kind === 'subagent' || !sid) {
      // a sub-agent continued on two devices (very rare): let the user pick
      const options: ConflictOption[] = [
        { source: 'local', deviceName: 'This computer', sha256: local!.sha256, size: local!.size, mtimeMs: local!.mtimeMs },
        { source: first.r.device.id, deviceName: first.r.device.name, sha256: first.r.entry.sha256, size: first.r.entry.size, mtimeMs: first.r.entry.mtimeMs },
      ]
      const selected = options[1]!.mtimeMs > options[0]!.mtimeMs ? options[1]!.source : 'local'
      plan.conflicts.push({ id: `${P}:${name}`, profile: P, name, options, selected, remotes: new Map([[first.r.device.id, first.r]]), rel, localSha: local!.sha256 })
      continue
    }
    // fork: keep both
    const forkName = withSessionId(name, m.forkId)
    const forkRel = fromLogical(forkName, ctx.home)
    if (!forkRel) {
      skip(name, 'unsafe-name', first.r)
      continue
    }
    if (!m.localKeepsId && local!.inUse) {
      skip(name, 'not-ended', first.r) // our open copy would have to be renamed: wait until it has ended
      continue
    }
    const forkExpect = scan.files.get(forkName)?.sha256 ?? null
    const writes: PlannedWrite[] = []
    if (forkExpect !== sha256(m.forkBytes)) writes.push({ rel: forkRel, bytes: m.forkBytes, expect: forkExpect })
    if (!m.localKeepsId) writes.push({ rel, entry: first.r.entry, expect: local!.sha256 })
    plan.actions.push({ op: 'merge', item: { profile: P, name, size: writes.reduce((n, w) => n + (w.bytes?.length ?? w.entry!.size), 0), from: first.r.device, kind: 'fork', forkName }, writes })
    claimed.add(rel)
    claimed.add(forkRel)
  }

  // uploads: local files whose content isn't in the folder yet
  const known = await knownBlobs(ctx.storage, P)
  for (const f of scan.files.values()) {
    const prev = state.entries[f.name]
    const ids = prev && prev.sha256 === f.sha256 ? entryIds(prev) : null
    if (ids && ids.every((id) => known.has(id))) continue
    if (!ids) {
      const bytes = await f.read().catch(() => null)
      if (!bytes) continue
      if (entryBlobIds(bytes, ctx.key, f.chunked, ctx.chunkSize ?? CHUNK_SIZE).every((id) => known.has(id))) continue
    }
    plan.uploads.push({ profile: P, name: f.name, size: f.size })
  }

  if (stale.size) {
    const touched = new Set([...plan.actions.map((a) => a.item.name), ...plan.conflicts.map((c) => c.name), ...plan.skipped.map((s) => s.name)])
    for (const l of lists.lists) {
      for (const name of l.inUse) {
        const seen = stale.get(`${l.device.id}\0${name}`)
        if (seen !== undefined && touched.has(name)) plan.staleInUse.push({ profile: P, name, from: l.device, lastSeen: new Date(seen).toISOString() })
      }
    }
  }
  return plan
}


function parseRemoteAppState(bytes: Buffer | null, home: string, plain: boolean): AppStateSubset | null {
  if (!bytes) return null
  try {
    const s = appStateSubset(JSON.parse(bytes.toString('utf8')), home)
    return plain ? stripMcpSecrets(s) : s
  } catch {
    return null
  }
}

// ---------- apply ----------

export interface ApplyResult {
  profile: string
  written: string[]
  backups: string[]
  skipped: SkippedItem[]
  uploaded: number
  conflictsLeft: string[]
}

/** Writes a file via a temp file in the same folder + rename; keeps the existing file's mode. */
export async function writeAtomic(file: string, bytes: Uint8Array, exec = false): Promise<void> {
  const target = await realpath(file).catch(() => file) // write through a linked file, not over the link
  await mkdir(path.dirname(target), { recursive: true })
  const mode = (await stat(target).catch(() => null))?.mode
  const tmp = path.join(path.dirname(target), `.ads-tmp-${randomBytes(6).toString('hex')}`)
  try {
    await writeFile(tmp, bytes, { mode: 0o600 })
    await chmod(tmp, mode !== undefined ? mode & 0o7777 : exec ? 0o755 : 0o644)
    await rename(tmp, target)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

const backupStamp = (now: number) => new Date(now).toISOString().replace(/:/g, '-')

async function backup(file: string, dest: string): Promise<boolean> {
  const st = await stat(file).catch(() => null)
  if (!st?.isFile()) return false
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
  await copyFile(file, dest)
  return true
}

async function localSha(file: string): Promise<string | null> {
  const b = await readFile(file).catch(() => null)
  return b ? sha256(b) : null
}

/**
 * The key in .claude.json `projects` for a $HOME project path. The local path, unless the file already has a key
 * for the same folder spelled differently (on Windows Claude Code may write `C:/Users/…` where the local path is
 * `C:\Users\…`): then that key, so the entry is updated instead of duplicated.
 */
function projectKey(obj: Record<string, unknown>, templated: string, home: string): string {
  const local = untemplateHome(templated, home)
  const projects = obj.projects
  if (!projects || typeof projects !== 'object' || Array.isArray(projects) || local in projects) return local
  return Object.keys(projects).find((k) => templateHome(k, home) === templated) ?? local
}

function getPath(obj: Record<string, unknown>, keyPath: string[], home: string): unknown {
  const parts = keyPath[0] === 'projects' ? ['projects', projectKey(obj, keyPath[1]!, home), ...keyPath.slice(2)] : keyPath
  let cur: unknown = obj
  for (const k of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[k]
  }
  return cur
}

function setPath(obj: Record<string, unknown>, keyPath: string[], value: unknown, home: string) {
  // ['mcpServers', name] | ['projects', $HOME path, 'mcpServers', name] | ['projects', $HOME path, 'allowedTools']
  let cur = obj
  const parts = keyPath[0] === 'projects' ? ['projects', projectKey(obj, keyPath[1]!, home), ...keyPath.slice(2)] : keyPath
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]!
    const next = cur[k]
    if (!next || typeof next !== 'object' || Array.isArray(next)) cur[k] = {}
    cur = cur[k] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]!] = value
}

export async function applyProfile(plan: ProfilePlan, resolutions: Record<string, string> = {}): Promise<ApplyResult> {
  const { ctx, state } = plan
  const P = ctx.cloud
  const root = ctx.profile.root
  const stamp = backupStamp(ctx.now())
  const backupRoot = path.join(ctx.cacheDir, 'backups', stamp, P)
  const result: ApplyResult = { profile: P, written: [], backups: [], skipped: [...plan.skipped], uploaded: 0, conflictsLeft: [] }
  const held = new Set(plan.held)
  const hold = (name: string, reason: SkipReason, from?: DeviceInfo, detail?: string) => {
    held.add(name)
    result.skipped.push({ profile: P, name, reason, ...(from ? { from } : {}), ...(detail ? { detail } : {}) })
  }

  const doWrites = async (name: string, writes: PlannedWrite[], from?: DeviceInfo): Promise<boolean> => {
    // fetch everything first, so a missing chunk leaves nothing half done
    const ready: { rel: string; bytes: Buffer; exec: boolean; expect: string | null }[] = []
    for (const w of writes) {
      try {
        const bytes = w.bytes ?? (await fetchEntry(ctx.storage, P, w.entry!, ctx.key, plan.cache))
        ready.push({ rel: w.rel, bytes, exec: !!w.entry?.exec, expect: w.expect })
      } catch (e) {
        if (!(e instanceof NotArrivedError)) throw e
        hold(name, 'not-arrived', from, e.message)
        return false
      }
    }
    for (const w of ready) {
      if ((await localSha(path.join(root, w.rel))) !== w.expect) {
        hold(name, 'changed-since-preview', from)
        return false
      }
    }
    for (const w of ready) {
      const abs = path.join(root, w.rel)
      if (await backup(abs, path.join(backupRoot, w.rel))) result.backups.push(path.join(backupRoot, w.rel))
      await writeAtomic(abs, w.bytes, w.exec)
      result.written.push(w.rel)
      ;(state.written ??= {})[w.rel] = sha256(w.bytes)
      const m = w.rel.match(/^projects\/([^/]+)\//)
      if (m && !plan.scan.projectPaths.has(m[1]!)) {
        // remember which project a folder we created belongs to (its transcripts name another machine's path)
        const real = projectPathOfWrite(name, ctx.home)
        if (real) state.projectDirs[m[1]!] = real
      }
    }
    return true
  }

  for (const a of plan.actions) {
    if (a.appState) {
      const file = appStatePath(ctx.profile)
      const raw = await readFile(file, 'utf8').catch(() => null)
      let obj: Record<string, unknown> = {}
      if (raw !== null) {
        try {
          obj = JSON.parse(raw)
        } catch {
          hold(a.item.name, 'changed-since-preview', a.item.from)
          continue
        }
      }
      const plain = ctx.key === null
      const current = plain ? stripMcpSecrets(appStateSubset(obj, ctx.home)) : appStateSubset(obj, ctx.home)
      if (a.appState.expectSha && sha256(stableStringify(current)) !== a.appState.expectSha) {
        hold(a.item.name, 'changed-since-preview', a.item.from)
        continue
      }
      const changes = appStateChanges(current, a.appState.next)
      if (!changes.length) continue
      for (const c of changes) {
        // plain mode carries no env / headers: a server written here keeps this machine's own
        const isServer = (c.path[0] === 'mcpServers' && c.path.length === 2) || (c.path[2] === 'mcpServers' && c.path.length === 4)
        setPath(obj, c.path, plain && isServer ? keepLocalMcpSecrets(getPath(obj, c.path, ctx.home), c.value) : c.value, ctx.home)
      }
      if (await backup(file, path.join(backupRoot, '.claude.json'))) result.backups.push(path.join(backupRoot, '.claude.json'))
      await writeAtomic(file, Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8'))
      result.written.push('.claude.json')
      continue
    }
    await doWrites(a.item.name, a.writes, a.item.from)
  }

  for (const c of plan.conflicts) {
    const choice = resolutions[c.id]
    if (!choice) {
      held.add(c.name)
      result.conflictsLeft.push(c.id)
      continue
    }
    if (choice === 'local') continue // ours wins: uploaded below
    const r = c.remotes.get(choice)
    if (!r) {
      held.add(c.name)
      result.conflictsLeft.push(c.id)
      continue
    }
    await doWrites(c.name, [{ rel: c.rel, entry: r.entry, expect: c.localSha }], r.device)
  }

  // upload: rescan, store new content, replace this device's list
  const scan = await scanFor(ctx, state)
  const known = await knownBlobs(ctx.storage, P)
  const files: Record<string, FileEntry> = {}
  const inUse: string[] = []
  const liveTails = new Set<string>()
  const haveTails = ctx.tails ? await ownTails(ctx.storage, P, ctx.device.id) : new Map<string, string>()
  for (const f of scan.files.values()) {
    let entry = state.entries[f.name]
    const live = !!ctx.tails && f.inUse && f.chunked
    const isLive = entry?.kind === 'chunks' && !!entry.tailFile && haveTails.has(entry.tailFile)
    if (!entry || entry.sha256 !== f.sha256 || !entryIds(entry).every((id) => known.has(id)) || live !== isLive) {
      const bytes = await f.read().catch(() => null)
      if (!bytes || sha256(bytes) !== f.sha256) continue // changed while syncing: next time
      const before = known.size
      if (live) {
        entry = await storeLiveFile(ctx.storage, P, f.name, bytes, { mtimeMs: f.mtimeMs, exec: f.exec }, ctx.device, ctx.key, known, ctx.now(), ctx.chunkSize ?? CHUNK_SIZE)
        ctx.tails!.mark(`${ctx.folderId}:${P}:${f.name}`, f.sha256)
      } else {
        entry = await storeFile(ctx.storage, P, bytes, { mtimeMs: f.mtimeMs, exec: f.exec, chunked: f.chunked }, ctx.key, known, ctx.chunkSize ?? CHUNK_SIZE)
      }
      if (known.size > before) result.uploaded++
    }
    if (entry.kind === 'chunks' && entry.tailFile) liveTails.add(entry.tailFile)
    files[f.name] = { ...entry, mtimeMs: Math.round(f.mtimeMs) }
    if (f.inUse) inUse.push(f.name)
  }
  const listBytes = await writeDeviceList(ctx.storage, P, { v: 1, device: ctx.device, updatedAt: new Date(ctx.now()).toISOString(), files, inUse }, ctx.key)
  // sessions that ended are stored as blobs now: their tail files go
  await removeStaleTails(ctx.storage, P, ctx.device.id, liveTails)

  // local state: advance base and seen for everything not held back
  for (const [name, f] of scan.files) if (!held.has(name)) state.base[name] = f.sha256
  for (const l of plan.lists.lists) {
    const seen = (state.seen[l.device.id] ??= {})
    for (const [name, e] of Object.entries(l.files)) if (!held.has(name)) seen[name] = e.sha256
  }
  state.entries = files
  if (scan.appState && !held.has(APPSTATE_NAME)) state.appStateBase = scan.appState
  state.lastListSha = sha256(listBytes)
  state.lastSyncAt = new Date(ctx.now()).toISOString()
  await saveState(stateFile(ctx.cacheDir, ctx.folderId, P), state)
  return result
}

/** The $HOME project path a logical project name refers to. */
function projectPathOfWrite(name: string, home: string): string | null {
  const m = name.match(/^project:(.+?)\/\//)
  return m ? templateHome(untemplateHome(m[1]!, home), home) : null
}

export type { LocalFile }
