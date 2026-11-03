// Device lists and blobs in the sync folder, per cloud profile:
//   claude/<profile>/devices/<deviceId>.json   this device's list (sealed with the data key, or plain), replaced
//   claude/<profile>/blobs/<blobId>            file contents and transcript chunks, written once
//
// Lists from other devices are untrusted input: every field is checked, and a list that doesn't open or parse is
// reported and retried on the next sync (the sync app may still be downloading it).

import { BlobError, blobId, openBlob, sealBlob } from './crypto.js'
import { CHUNK_SIZE, joinChunks, sha256, splitChunks } from './chunks.js'
import { DEVICE_ID_PATTERN } from './device.js'
import { isConflictedCopy, WriteOnceError, type StorageAdapter } from './storage.js'

export type Key = Uint8Array | null

interface EntryBase {
  size: number
  sha256: string
  mtimeMs: number
  /** Executable file (scripts). */
  exec?: boolean
}
export interface BlobEntry extends EntryBase {
  kind: 'blob'
  blob: string
}
export interface ChunksEntry extends EntryBase {
  kind: 'chunks'
  /** Sealed chunks, in order. */
  chunks: string[]
  /** The unfinished end, stored as a blob. (M7: an open session's tail lives in tails/ instead.) */
  tail?: string
}
export type FileEntry = BlobEntry | ChunksEntry

export interface DeviceInfo {
  id: string
  name: string
}

export interface DeviceList {
  v: 1
  device: DeviceInfo
  updatedAt: string
  files: Record<string, FileEntry>
  /** Sessions open on that device: other devices don't write them locally. */
  inUse: string[]
  deleted?: string[]
}

export const profilePrefix = (profile: string) => `claude/${profile}`
export const blobName = (profile: string, id: string) => `${profilePrefix(profile)}/blobs/${id}`
export const devicesPrefix = (profile: string) => `${profilePrefix(profile)}/devices`
export const deviceListName = (profile: string, deviceId: string) => `${devicesPrefix(profile)}/${deviceId}.json`

const HEX64 = /^[0-9a-f]{64}$/
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

function validEntry(v: unknown): FileEntry | null {
  if (!isObj(v) || !isNum(v.size) || typeof v.sha256 !== 'string' || !HEX64.test(v.sha256) || !isNum(v.mtimeMs)) return null
  const base = { size: v.size, sha256: v.sha256, mtimeMs: v.mtimeMs, ...(v.exec === true ? { exec: true } : {}) }
  if (v.kind === 'blob' && typeof v.blob === 'string' && HEX64.test(v.blob)) return { kind: 'blob', blob: v.blob, ...base }
  if (v.kind === 'chunks' && Array.isArray(v.chunks) && v.chunks.length <= 100_000 && v.chunks.every((c) => typeof c === 'string' && HEX64.test(c))) {
    if (v.tail !== undefined && (typeof v.tail !== 'string' || !HEX64.test(v.tail))) return null
    return { kind: 'chunks', chunks: v.chunks as string[], ...(v.tail ? { tail: v.tail as string } : {}), ...base }
  }
  return null
}

export class ListError extends Error {}

/** Parses and checks a device list. Invalid entries are dropped; a list that isn't a list throws ListError. */
export function parseDeviceList(json: unknown, expectedId?: string): DeviceList {
  if (!isObj(json) || json.v !== 1 || !isObj(json.device) || !isObj(json.files)) throw new ListError('not a device list')
  const id = json.device.id
  if (typeof id !== 'string' || !DEVICE_ID_PATTERN.test(id)) throw new ListError('bad device id')
  if (expectedId && id !== expectedId) throw new ListError(`list names device ${id}, file is ${expectedId}`)
  const name = typeof json.device.name === 'string' ? json.device.name.slice(0, 60) : id
  const files: Record<string, FileEntry> = Object.create(null)
  for (const [k, v] of Object.entries(json.files)) {
    if (k.length > 2048) continue
    const e = validEntry(v)
    if (e) files[k] = e
  }
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length <= 2048) : [])
  return {
    v: 1,
    device: { id, name },
    updatedAt: typeof json.updatedAt === 'string' ? json.updatedAt : '',
    files,
    inUse: names(json.inUse),
    ...(Array.isArray(json.deleted) ? { deleted: names(json.deleted) } : {}),
  }
}

export function sealDeviceList(list: DeviceList, key: Key): Buffer {
  return sealBlob(JSON.stringify(list), key)
}

export async function writeDeviceList(storage: StorageAdapter, profile: string, list: DeviceList, key: Key): Promise<Buffer> {
  const bytes = sealDeviceList(list, key)
  await storage.replace(deviceListName(profile, list.device.id), bytes)
  return bytes
}

export interface ListReadError {
  name: string
  deviceId: string | null
  error: string
}

export interface DeviceLists {
  lists: DeviceList[]
  errors: ListReadError[]
  /** Sync-app conflicted copies seen among the lists (never read). */
  conflictedCopies: string[]
  /** Bytes of this device's own list as found in the folder (to detect another machine using the same id). */
  own: Uint8Array | null
}

/** Every device's list for a profile (this device's own list is returned as `own`, not in `lists`). */
export async function readDeviceLists(storage: StorageAdapter, profile: string, key: Key, selfId: string): Promise<DeviceLists> {
  const out: DeviceLists = { lists: [], errors: [], conflictedCopies: [], own: null }
  for (const f of await storage.list(devicesPrefix(profile))) {
    const base = f.name.slice(f.name.lastIndexOf('/') + 1)
    if (isConflictedCopy(f.name)) {
      out.conflictedCopies.push(f.name)
      continue
    }
    const m = base.match(/^([a-z2-7]{10})\.json$/)
    if (!m) continue
    const id = m[1]!
    try {
      const bytes = await storage.get(f.name)
      if (!bytes) continue
      if (id === selfId) {
        out.own = bytes
        continue
      }
      out.lists.push(parseDeviceList(JSON.parse(openBlob(bytes, key).toString('utf8')), id))
    } catch (e) {
      const msg = e instanceof BlobError && e.code === 'needs-key' ? 'encrypted; unlock first' : e instanceof Error ? e.message : String(e)
      out.errors.push({ name: f.name, deviceId: id, error: msg })
    }
  }
  return out
}

// ---------- blobs ----------

export class NotArrivedError extends Error {
  constructor(readonly blob: string, reason: string) {
    super(`Blob ${blob.slice(0, 12)}… ${reason}`)
    this.name = 'NotArrivedError'
  }
}

/** Seals and stores content under its id unless `known` says it's there. Returns the id. */
export async function putBlob(storage: StorageAdapter, profile: string, content: Uint8Array, key: Key, known?: Set<string>): Promise<string> {
  const id = blobId(content, key)
  if (known?.has(id)) return id
  try {
    await storage.put(blobName(profile, id), sealBlob(content, key))
  } catch (e) {
    // Same id = same content; a copy sealed with another nonce is just as good.
    if (!(e instanceof WriteOnceError)) throw e
  }
  known?.add(id)
  return id
}

/** Reads, opens and checks a blob (content must hash to its id). Throws NotArrivedError when missing or damaged. */
export async function getBlob(storage: StorageAdapter, profile: string, id: string, key: Key): Promise<Buffer> {
  const bytes = await storage.get(blobName(profile, id))
  if (!bytes) throw new NotArrivedError(id, 'has not arrived yet')
  let content: Buffer
  try {
    content = openBlob(bytes, key)
  } catch (e) {
    throw new NotArrivedError(id, e instanceof Error ? e.message : 'could not be opened')
  }
  if (blobId(content, key) !== id) throw new NotArrivedError(id, 'does not match its name')
  return content
}

/** Ids of blobs already stored for a profile. */
export async function knownBlobs(storage: StorageAdapter, profile: string): Promise<Set<string>> {
  const prefix = `${profilePrefix(profile)}/blobs/`
  return new Set((await storage.list(`${profilePrefix(profile)}/blobs`)).map((e) => e.name.slice(prefix.length)).filter((n) => HEX64.test(n)))
}

/** Stores a file's content and returns its list entry: chunks for .jsonl files, one blob otherwise. */
export async function storeFile(
  storage: StorageAdapter,
  profile: string,
  content: Uint8Array,
  meta: { mtimeMs: number; exec?: boolean; chunked: boolean },
  key: Key,
  known: Set<string>,
  chunkSize = CHUNK_SIZE,
): Promise<FileEntry> {
  const base = { size: content.length, sha256: sha256(content), mtimeMs: Math.round(meta.mtimeMs), ...(meta.exec ? { exec: true } : {}) }
  if (!meta.chunked) return { kind: 'blob', blob: await putBlob(storage, profile, content, key, known), ...base }
  const { sealed, tail } = splitChunks(content, chunkSize)
  const chunks: string[] = []
  for (const c of sealed) chunks.push(await putBlob(storage, profile, c, key, known))
  const tailId = tail.length ? await putBlob(storage, profile, tail, key, known) : undefined
  return { kind: 'chunks', chunks, ...(tailId ? { tail: tailId } : {}), ...base }
}

/** Entry for content without storing anything (to tell which blobs an upload would add). */
export function entryBlobIds(content: Uint8Array, key: Key, chunked: boolean, chunkSize = CHUNK_SIZE): string[] {
  if (!chunked) return [blobId(content, key)]
  const { sealed, tail } = splitChunks(content, chunkSize)
  return [...sealed.map((c) => blobId(c, key)), ...(tail.length ? [blobId(tail, key)] : [])]
}

/** Downloads a file's content (only chunks not in `cache`), joins and checks size + hash. */
export async function fetchEntry(storage: StorageAdapter, profile: string, entry: FileEntry, key: Key, cache?: Map<string, Buffer>): Promise<Buffer> {
  const ids = entry.kind === 'blob' ? [entry.blob] : [...entry.chunks, ...(entry.tail ? [entry.tail] : [])]
  const parts: Buffer[] = []
  for (const id of ids) {
    let b = cache?.get(id)
    if (!b) {
      b = await getBlob(storage, profile, id, key)
      cache?.set(id, b)
    }
    parts.push(b)
  }
  try {
    return joinChunks(parts, entry.size, entry.sha256)
  } catch (e) {
    throw new NotArrivedError(ids[0] ?? '', e instanceof Error ? e.message : 'does not join')
  }
}

export const contentSha = sha256
