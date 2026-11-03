// Live tails of open sessions (M7).
//
// While a session is open on a device, its transcript's sealed chunks still go to blobs (written once), but the
// unfinished end is not uploaded as a new blob on every sync. Instead the device overwrites one small file:
//   claude/<profile>/tails/<deviceId>-<nameId(logical name)>
// sealed like everything else. It carries a header (logical name, the sealed chunk ids with their sizes, total size and
// hash, update time) followed by the tail bytes, so another device can show the session live from the tail file alone:
// join the chunks it hasn't seen yet + the tail, and return the new lines since a byte position.
//
// Tails are rewritten at most every TAIL_INTERVAL_MS per session (writeTails / the daemon), and on each full sync.
// When the session ends, the next sync stores the tail as a normal blob and removes the tail file.

import { CHUNK_SIZE, sha256, splitChunks } from './chunks.js'
import { nameId, openBlob, sealBlob } from './crypto.js'
import { DEVICE_ID_PATTERN } from './device.js'
import { type ChunksEntry, type DeviceInfo, type FileEntry, type Key, NotArrivedError, fetchEntry, getBlob, profilePrefix, putBlob } from './manifest.js'
import { sessionIdOf } from './paths.js'
import type { StorageAdapter } from './storage.js'

export const TAIL_INTERVAL_MS = 15_000

export const tailsPrefix = (profile: string) => `${profilePrefix(profile)}/tails`
export const tailFileName = (profile: string, deviceId: string, tailId: string) => `${tailsPrefix(profile)}/${deviceId}-${tailId}`
/** The id part of a tail file's name: the logical name hidden like a blob id. */
export const tailIdOf = (logicalName: string, key: Key) => nameId(`tail\0${logicalName}`, key)

export interface TailHeader {
  v: 1
  name: string
  device: DeviceInfo
  updatedAt: string
  /** Sealed chunk ids (blobs) before the tail, in order, and their sizes. */
  chunks: string[]
  sizes: number[]
  /** Size and SHA-256 of the whole file (chunks + tail). */
  size: number
  sha256: string
}

const HEX64 = /^[0-9a-f]{64}$/

export function encodeTail(header: TailHeader, tail: Uint8Array, key: Key): Buffer {
  const h = Buffer.from(JSON.stringify(header), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(h.length)
  return sealBlob(Buffer.concat([len, h, Buffer.from(tail)]), key)
}

export class TailError extends Error {}

/** Opens and checks a tail file. Throws TailError (or BlobError) when it isn't one. */
export function decodeTail(bytes: Uint8Array, key: Key): { header: TailHeader; tail: Buffer } {
  const raw = openBlob(bytes, key)
  if (raw.length < 4) throw new TailError('tail file too short')
  const n = raw.readUInt32BE(0)
  if (n > raw.length - 4 || n > 16 * 1024 * 1024) throw new TailError('bad tail header')
  let h: Partial<TailHeader>
  try {
    h = JSON.parse(raw.subarray(4, 4 + n).toString('utf8'))
  } catch {
    throw new TailError('bad tail header')
  }
  const tail = raw.subarray(4 + n)
  const okNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0
  if (
    h?.v !== 1 ||
    typeof h.name !== 'string' ||
    h.name.length > 2048 ||
    !h.device ||
    typeof h.device.id !== 'string' ||
    !DEVICE_ID_PATTERN.test(h.device.id) ||
    !Array.isArray(h.chunks) ||
    !Array.isArray(h.sizes) ||
    h.chunks.length !== h.sizes.length ||
    !h.chunks.every((c) => typeof c === 'string' && HEX64.test(c)) ||
    !h.sizes.every(okNum) ||
    !okNum(h.size) ||
    typeof h.sha256 !== 'string'
  ) {
    throw new TailError('not a tail file')
  }
  const sum = h.sizes.reduce((a, b) => a + b, 0)
  if (sum + tail.length !== h.size) throw new TailError('tail file does not add up')
  return {
    header: { v: 1, name: h.name, device: { id: h.device.id, name: String(h.device.name ?? h.device.id).slice(0, 60) }, updatedAt: String(h.updatedAt ?? ''), chunks: h.chunks, sizes: h.sizes, size: h.size, sha256: h.sha256 },
    tail,
  }
}

/**
 * Stores an open session's content: sealed chunks as blobs, the unfinished end in its tail file. Returns the list
 * entry (`tailFile` instead of a tail blob).
 */
export async function storeLiveFile(
  storage: StorageAdapter,
  profile: string,
  name: string,
  content: Uint8Array,
  meta: { mtimeMs: number; exec?: boolean },
  device: DeviceInfo,
  key: Key,
  known: Set<string>,
  now: number,
  chunkSize = CHUNK_SIZE,
): Promise<ChunksEntry> {
  const { sealed, tail } = splitChunks(content, chunkSize)
  const chunks: string[] = []
  for (const c of sealed) chunks.push(await putBlob(storage, profile, c, key, known))
  const hash = sha256(content)
  const tailId = tailIdOf(name, key)
  const header: TailHeader = { v: 1, name, device, updatedAt: new Date(now).toISOString(), chunks, sizes: sealed.map((c) => c.length), size: content.length, sha256: hash }
  await storage.replace(tailFileName(profile, device.id, tailId), encodeTail(header, tail, key))
  return { kind: 'chunks', chunks, tailFile: tailId, size: content.length, sha256: hash, mtimeMs: Math.round(meta.mtimeMs), ...(meta.exec ? { exec: true } : {}) }
}

/** Remembers when each open session's tail was last written, so tails are rewritten at most every `intervalMs`. */
export class TailThrottle {
  private last = new Map<string, { at: number; sha: string }>()
  constructor(
    private readonly now: () => number,
    readonly intervalMs = TAIL_INTERVAL_MS,
  ) {}

  /** True when the tail for `id` may be written now (never written, or changed and the interval has passed). */
  due(id: string, sha: string): boolean {
    const l = this.last.get(id)
    if (!l) return true
    if (l.sha === sha) return false
    return this.now() - l.at >= this.intervalMs
  }

  mark(id: string, sha: string) {
    this.last.set(id, { at: this.now(), sha })
  }

  clear() {
    this.last.clear()
  }
}

/** This device's tail files in a profile (tail id → storage name). */
export async function ownTails(storage: StorageAdapter, profile: string, deviceId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const prefix = `${tailsPrefix(profile)}/${deviceId}-`
  for (const e of await storage.list(tailsPrefix(profile))) if (e.name.startsWith(prefix)) out.set(e.name.slice(prefix.length), e.name)
  return out
}

/** Removes this device's tail files that aren't in `keep` (sessions that have ended). */
export async function removeStaleTails(storage: StorageAdapter, profile: string, deviceId: string, keep: Set<string>): Promise<string[]> {
  const removed: string[] = []
  for (const [id, name] of await ownTails(storage, profile, deviceId)) {
    if (keep.has(id)) continue
    await storage.remove(name)
    removed.push(name)
  }
  return removed
}

// ---------- reading ----------

export interface LiveSession {
  device: DeviceInfo
  name: string
  sessionId: string | null
  size: number
  updatedAt: string
}

/** Open sessions with a tail file in a profile (from every device, or one). Unreadable tail files are skipped. */
export async function listLiveTails(storage: StorageAdapter, profile: string, key: Key, deviceId?: string): Promise<(LiveSession & { file: string })[]> {
  const out: (LiveSession & { file: string })[] = []
  for (const e of await storage.list(tailsPrefix(profile))) {
    const base = e.name.slice(e.name.lastIndexOf('/') + 1)
    const m = base.match(/^([a-z2-7]{10})-([0-9a-f]{64})$/)
    if (!m || (deviceId && m[1] !== deviceId)) continue
    try {
      const bytes = await storage.get(e.name)
      if (!bytes) continue
      const { header } = decodeTail(bytes, key)
      if (header.device.id !== m[1]) continue
      out.push({ device: header.device, name: header.name, sessionId: sessionIdOf(header.name), size: header.size, updatedAt: header.updatedAt, file: e.name })
    } catch {
      // still downloading, or sealed with another key: skip
    }
  }
  return out
}

export interface LiveReadResult {
  /** Complete lines after `since` (without the line end). */
  lines: string[]
  /** Byte position to pass as `since` next time. */
  nextPos: number
  device: DeviceInfo
  updatedAt: string
  name: string
  /** The session is still open on that device (read from its tail file); false once it has ended. */
  live: boolean
  /** `since` was past the end (the file was replaced): reading started again from 0. */
  reset: boolean
}

/** Bytes of [since, end) cut at the last line end → lines + the position after them. */
function linesFrom(buf: Buffer, start: number, since: number): { lines: string[]; nextPos: number } {
  const slice = buf.subarray(since - start)
  const end = slice.lastIndexOf(0x0a)
  if (end < 0) return { lines: [], nextPos: since }
  const text = slice.subarray(0, end + 1).toString('utf8')
  return { lines: text.split('\n').slice(0, -1), nextPos: since + end + 1 }
}

/**
 * New lines of a session since byte `since`, from its tail file (fetching only the chunks after `since`). Returns null
 * when the device has no tail file for it.
 */
export async function readTail(storage: StorageAdapter, profile: string, key: Key, file: string, since: number): Promise<LiveReadResult | null> {
  const bytes = await storage.get(file)
  if (!bytes) return null
  const { header, tail } = decodeTail(bytes, key)
  let reset = false
  if (since > header.size || since < 0) {
    since = 0
    reset = true
  }
  const parts: Buffer[] = []
  let offset = 0
  let start = -1
  for (let i = 0; i < header.chunks.length; i++) {
    const end = offset + header.sizes[i]!
    if (end > since) {
      if (start < 0) start = offset
      parts.push(await getBlob(storage, profile, header.chunks[i]!, key))
    }
    offset = end
  }
  if (start < 0) start = offset
  parts.push(tail)
  const { lines, nextPos } = linesFrom(Buffer.concat(parts), start, since)
  return { lines, nextPos, device: header.device, updatedAt: header.updatedAt, name: header.name, live: true, reset }
}

/** Same as readTail for a session that is in a device list (ended, or no tail file yet). */
export async function readListed(storage: StorageAdapter, profile: string, key: Key, entry: FileEntry, device: DeviceInfo, updatedAt: string, name: string, since: number): Promise<LiveReadResult> {
  if (entry.kind === 'chunks' && entry.tailFile) throw new NotArrivedError(entry.tailFile, 'tail file is missing')
  const content = await fetchEntry(storage, profile, entry, key)
  let reset = false
  if (since > content.length || since < 0) {
    since = 0
    reset = true
  }
  return { ...linesFrom(content, 0, since), device, updatedAt, name, live: false, reset }
}
