// Switching encryption on or off for a sync folder that is already in use.
//
// Every file in the folder has one writer, so the switching device (the "migrator") can rewrite the blobs (anyone may
// write a blob: it is written once under a new id) and its own files, but not the other devices' lists. So:
//
// 1. copying   meta.migrating = { to, by, phase: 'copying' } is written first. Other devices pause their syncs.
//              The migrator rewrites every blob referenced by a device list (not forgotten ones) in the new form, under
//              its new id, and records old → new ids per profile in migration/<by>.json (sealed in the NEW form).
//              The mapping is saved every few blobs, so a re-run after an interruption skips what is done; writing a
//              blob that is already there is a no-op. Then the migrator rewrites its own lists, local sync state and
//              settings file in the new form, and sets meta.encrypted to the new form with phase 'following'.
// 2. following Other devices, on their next sync, read the mapping and rewrite their own list (+ local state and
//              settings file) with the new ids, in the new form. Ids the mapping doesn't know (uploaded while the
//              switch started) are re-encoded by that device itself. Until then, lists not yet rewritten are read
//              through the mapping, so syncing keeps working.
// 3. finish    Once every known device list (forgotten devices aside) is in the new form and names no old id, the
//              migrator deletes the old blobs (and any other old-form blob nobody references), the mapping, the key
//              files when switching off, and clears meta.migrating. `force` finishes without waiting: the lists,
//              settings and tails of devices that haven't followed (and of forgotten devices) are removed; such a
//              device uploads again from its own files on its next sync.

import { sha256 } from './chunks.js'
import { BlobError, openBlob, sealBlob } from './crypto.js'
import type { KeyStore } from './keychain.js'
import { PASSPHRASE_FILE, RECOVERY_FILE } from './keys.js'
import {
  type DeviceInfo,
  type DeviceList,
  type FileEntry,
  type Key,
  NotArrivedError,
  blobName,
  deviceListName,
  devicesPrefix,
  entryIds,
  getBlob,
  knownBlobs,
  mapEntryIds,
  openList,
  parseDeviceList,
  profilePrefix,
  putBlob,
  writeDeviceList,
} from './manifest.js'
import { type SyncMeta, writeMeta } from './meta.js'
import { settingsFileName } from './settings-sync.js'
import { loadState, saveState, stateFile } from './state.js'
import { isConflictedCopy, type StorageAdapter } from './storage.js'
import { tailsPrefix } from './tails.js'

export const MIGRATION_DIR = 'migration'
export const mappingName = (deviceId: string) => `${MIGRATION_DIR}/${deviceId}.json`
const CHECKPOINT_EVERY = 50
const CLOUD_NAME = /^[A-Za-z0-9_.-]{1,64}$/
const HEX64 = /^[0-9a-f]{64}$/

export type Form = 'encrypted' | 'plain'

export interface MigrationMapping {
  v: 1
  by: string
  to: Form
  startedAt: string
  /** profile → old blob id → new blob id */
  profiles: Record<string, Record<string, string>>
  /** Every referenced blob was rewritten and the migrator's own files are in the new form. */
  copied: boolean
}

export type MigrationStep = 'start' | 'blob' | 'profile' | 'own-lists' | 'copied' | 'finish'

export interface MigrateEnv {
  storage: StorageAdapter
  folderId: string
  device: DeviceInfo
  cacheDir: string
  now: () => number
  /** Device ids this device forgot (not waited for; their files are removed when the switch finishes). */
  forgotten: Set<string>
  /** Test hook: called at each step (throw to simulate an interruption). */
  hook?: (step: MigrationStep, info?: { profile?: string; blob?: string; done?: number }) => void | Promise<void>
}

export class MigrationInProgressError extends Error {
  constructor(readonly migrating: NonNullable<SyncMeta['migrating']>) {
    super(`Encryption is being changed on ${migrating.byName ?? migrating.by}; wait until that finishes.`)
    this.name = 'MigrationInProgressError'
  }
}

/** The form a sealed file is in, from its magic bytes. */
export function formOf(bytes: Uint8Array | null): Form | 'unknown' {
  if (!bytes || bytes.length < 4) return 'unknown'
  const m = Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString('latin1')
  return m === 'ADS1' ? 'encrypted' : m === 'ADS0' ? 'plain' : 'unknown'
}

/** Cloud profile names present in the folder. */
export async function cloudProfiles(storage: StorageAdapter): Promise<string[]> {
  return [...new Set((await storage.list('claude')).map((e) => e.name.split('/')[1]).filter((n): n is string => !!n && CLOUD_NAME.test(n)))].sort()
}

export async function readMapping(storage: StorageAdapter, by: string, key: Key): Promise<MigrationMapping | null> {
  const bytes = await storage.get(mappingName(by))
  if (!bytes) return null
  let m: Partial<MigrationMapping>
  try {
    m = JSON.parse(openBlob(bytes, key).toString('utf8'))
  } catch {
    return null // still arriving, or not readable with this key yet
  }
  if (m?.v !== 1 || m.by !== by || (m.to !== 'encrypted' && m.to !== 'plain') || !m.profiles || typeof m.profiles !== 'object') return null
  const profiles: MigrationMapping['profiles'] = {}
  for (const [p, ids] of Object.entries(m.profiles)) {
    if (!CLOUD_NAME.test(p) || !ids || typeof ids !== 'object') continue
    const clean: Record<string, string> = {}
    for (const [a, b] of Object.entries(ids)) if (HEX64.test(a) && typeof b === 'string' && HEX64.test(b)) clean[a] = b
    profiles[p] = clean
  }
  return { v: 1, by, to: m.to, startedAt: String(m.startedAt ?? ''), profiles, copied: m.copied === true }
}

export async function writeMapping(storage: StorageAdapter, m: MigrationMapping, key: Key): Promise<void> {
  await storage.replace(mappingName(m.by), sealBlob(JSON.stringify(m), key))
}

const toMap = (ids: Record<string, string> | undefined) => new Map(Object.entries(ids ?? {}))

/** Parses a list sealed in either form. */
function parseList(bytes: Uint8Array, key: Key, altKey: Key, expectedId: string): DeviceList {
  return parseDeviceList(JSON.parse(openList(bytes, key, altKey).toString('utf8')), expectedId)
}

/** Device ids with a list file in a profile (conflicted copies left out). */
async function listedDevices(storage: StorageAdapter, profile: string): Promise<string[]> {
  const out: string[] = []
  for (const f of await storage.list(devicesPrefix(profile))) {
    if (isConflictedCopy(f.name)) continue
    const m = f.name.slice(f.name.lastIndexOf('/') + 1).match(/^([a-z2-7]{10})\.json$/)
    if (m) out.push(m[1]!)
  }
  return out
}

/** Blob ids every list (but forgotten devices') refers to, opening lists with `key` or `altKey`. */
async function referencedIds(storage: StorageAdapter, profile: string, key: Key, altKey: Key, ignore: Set<string>): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const id of await listedDevices(storage, profile)) {
    if (ignore.has(id)) continue
    const bytes = await storage.get(deviceListName(profile, id))
    if (!bytes) continue
    try {
      for (const e of Object.values(parseList(bytes, key, altKey, id).files)) for (const b of entryIds(e)) ids.add(b)
    } catch {
      // not readable (yet): that device re-encodes what the mapping misses when it follows
    }
  }
  return ids
}

/**
 * Step 1: rewrite every referenced blob in the new form, then this device's own files. Resumable: the mapping saved
 * so far is reused, and each step is safe to repeat.
 */
export async function copyPhase(env: MigrateEnv, meta: SyncMeta, oldKey: Key, newKey: Key): Promise<MigrationMapping> {
  const mig = meta.migrating!
  const { storage } = env
  const mapping: MigrationMapping = (await readMapping(storage, env.device.id, newKey)) ?? { v: 1, by: env.device.id, to: mig.to, startedAt: mig.startedAt, profiles: {}, copied: false }
  await env.hook?.('start')
  const profiles = await cloudProfiles(storage)

  // what to copy (ids already mapped, or already new — our own list after an interrupted run — are skipped)
  const todo = new Map<string, string[]>()
  let total = 0
  let done = 0
  for (const p of profiles) {
    const map = (mapping.profiles[p] ??= {})
    const newIds = new Set(Object.values(map))
    const ids = [...(await referencedIds(storage, p, oldKey, newKey, env.forgotten))].filter((id) => !newIds.has(id)).sort()
    todo.set(p, ids)
    total += ids.length
    done += ids.filter((id) => map[id]).length
  }
  const checkpoint = async () => {
    await writeMapping(storage, mapping, newKey)
    meta.migrating = { ...mig, done, total }
    await writeMeta(storage, meta)
  }
  await checkpoint()

  let sinceCheckpoint = 0
  for (const p of profiles) {
    const map = mapping.profiles[p]!
    const known = await knownBlobs(storage, p)
    for (const id of todo.get(p)!) {
      if (map[id]) continue
      let content: Buffer
      try {
        content = await getBlob(storage, p, id, oldKey)
      } catch (e) {
        if (e instanceof NotArrivedError) continue // missing or damaged: nothing to copy
        throw e
      }
      map[id] = await putBlob(storage, p, content, newKey, known)
      done++
      await env.hook?.('blob', { profile: p, blob: id, done })
      if (++sinceCheckpoint >= CHECKPOINT_EVERY) {
        sinceCheckpoint = 0
        await checkpoint()
      }
    }
    await checkpoint()
    await env.hook?.('profile', { profile: p })
  }

  // our own lists, local state, tails and settings, in the new form
  for (const p of profiles) await rewriteOwn(env, p, toMap(mapping.profiles[p]), oldKey, newKey)
  await resealOwnSettings(storage, env.device.id, oldKey, newKey)
  await env.hook?.('own-lists')

  mapping.copied = true
  await writeMapping(storage, mapping, newKey)
  meta.encrypted = mig.to === 'encrypted'
  if (mig.to === 'encrypted' && mig.keyCheck) meta.keyCheck = mig.keyCheck
  else delete meta.keyCheck
  meta.migrating = { ...mig, phase: 'following', done, total }
  await writeMeta(storage, meta)
  await env.hook?.('copied')
  return mapping
}

/**
 * Rewrites this device's list for a profile with new ids in the new form (ids the mapping misses are re-encoded
 * here), maps the local sync state the same way, and drops its tail files (the next sync writes them again).
 */
export async function rewriteOwn(env: MigrateEnv, profile: string, map: Map<string, string>, oldKey: Key, newKey: Key): Promise<boolean> {
  const { storage } = env
  const self = env.device.id
  const local = new Map(map)
  const newIds = new Set(map.values())
  let known: Set<string> | null = null
  const ensureNew = async (id: string): Promise<void> => {
    if (local.has(id) || newIds.has(id)) return
    try {
      await getBlob(storage, profile, id, newKey) // already in the new form
      newIds.add(id)
      return
    } catch (e) {
      if (!(e instanceof NotArrivedError)) throw e
    }
    try {
      const content = await getBlob(storage, profile, id, oldKey)
      known ??= await knownBlobs(storage, profile)
      local.set(id, await putBlob(storage, profile, content, newKey, known))
    } catch (e) {
      if (!(e instanceof NotArrivedError)) throw e // gone: the entry stays broken, as it was
    }
  }
  const mapEntries = async (files: Record<string, FileEntry>) => {
    for (const e of Object.values(files)) for (const id of entryIds(e)) await ensureNew(id)
    const out: Record<string, FileEntry> = {}
    for (const [n, e] of Object.entries(files)) out[n] = mapEntryIds(e, local)
    return out
  }

  const target: Form = newKey ? 'encrypted' : 'plain'
  const hasOld = (files: Record<string, FileEntry>) => Object.values(files).some((e) => entryIds(e).some((id) => map.has(id)))
  const bytes = await storage.get(deviceListName(profile, self))
  const list = bytes ? parseList(bytes, oldKey, newKey, self) : null
  const file = stateFile(env.cacheDir, env.folderId, profile)
  const state = await loadState(file, self)
  const listDone = !list || (formOf(bytes) === target && !hasOld(list.files))
  if (listDone && !hasOld(state.entries)) return false

  if (list && !listDone) {
    const written = await writeDeviceList(storage, profile, { ...list, files: await mapEntries(list.files) }, newKey)
    state.lastListSha = sha256(written)
  }
  state.entries = await mapEntries(state.entries)
  await saveState(file, state)
  for (const e of await storage.list(tailsPrefix(profile))) if (e.name.startsWith(`${tailsPrefix(profile)}/${self}-`)) await storage.remove(e.name)
  return true
}

/** Re-seals this device's settings file in the new form (left alone if it can't be opened; the next sync rewrites it). */
export async function resealOwnSettings(storage: StorageAdapter, deviceId: string, oldKey: Key, newKey: Key): Promise<void> {
  const name = settingsFileName(deviceId)
  const bytes = await storage.get(name)
  if (!bytes || formOf(bytes) === (newKey ? 'encrypted' : 'plain')) return
  try {
    await storage.replace(name, sealBlob(openList(bytes, oldKey, newKey), newKey))
  } catch (e) {
    if (!(e instanceof BlobError)) throw e
  }
}

/**
 * Step 2, on a device that isn't the migrator: rewrite our own files from the mapping. Returns false when the
 * mapping hasn't arrived yet (sync stays paused).
 */
export async function followMigration(env: MigrateEnv, meta: SyncMeta, oldKey: Key, newKey: Key): Promise<boolean> {
  const mig = meta.migrating!
  const mapping = await readMapping(env.storage, mig.by, newKey)
  if (!mapping?.copied) return false
  const profiles = new Set([...(await cloudProfiles(env.storage)), ...Object.keys(mapping.profiles)])
  for (const p of profiles) await rewriteOwn(env, p, toMap(mapping.profiles[p]), oldKey, newKey)
  await resealOwnSettings(env.storage, env.device.id, oldKey, newKey)
  return true
}

/** Devices whose lists still need rewriting (not in the new form, or naming an old id). Forgotten devices aside. */
export async function pendingDevices(env: MigrateEnv, mapping: MigrationMapping, newKey: Key): Promise<DeviceInfo[]> {
  const to: Form = mapping.to
  const pending = new Map<string, DeviceInfo>()
  for (const p of await cloudProfiles(env.storage)) {
    const old = toMap(mapping.profiles[p])
    for (const id of await listedDevices(env.storage, p)) {
      if (env.forgotten.has(id) || pending.has(id)) continue
      const bytes = await env.storage.get(deviceListName(p, id))
      if (!bytes) continue
      let name = id
      try {
        if (formOf(bytes) !== to) {
          try {
            name = parseList(bytes, null, null, id).device.name
          } catch {
            // encrypted with the old key: name unknown here
          }
          pending.set(id, { id, name })
          continue
        }
        const list = parseList(bytes, newKey, null, id)
        if (Object.values(list.files).some((e) => entryIds(e).some((b) => old.has(b)))) pending.set(id, list.device)
      } catch {
        pending.set(id, { id, name })
      }
    }
  }
  return [...pending.values()]
}

export interface FinishResult {
  done: boolean
  pending: DeviceInfo[]
  removedBlobs: number
  removedDevices: string[]
}

/**
 * Step 3, on the migrator: when every list follows (or with `force`), delete the old blobs, the mapping, the key files
 * when switching off, and clear meta.migrating.
 */
export async function finishMigration(env: MigrateEnv, meta: SyncMeta, keyStore: KeyStore, newKey: Key, force = false): Promise<FinishResult> {
  const mig = meta.migrating!
  const { storage } = env
  const mapping = await readMapping(storage, mig.by, newKey)
  if (!mapping?.copied) return { done: false, pending: [], removedBlobs: 0, removedDevices: [] }
  const pending = await pendingDevices(env, mapping, newKey)
  if (pending.length && !force) return { done: false, pending, removedBlobs: 0, removedDevices: [] }
  await env.hook?.('finish')

  // devices that won't follow: their files point at blobs about to go (and may be in the old form)
  const gone = new Set([...pending.map((d) => d.id), ...env.forgotten])
  gone.delete(env.device.id)
  const removedDevices = new Set<string>()
  const profiles = await cloudProfiles(storage)
  for (const p of profiles) {
    for (const id of await listedDevices(storage, p)) {
      if (!gone.has(id)) continue
      await storage.remove(deviceListName(p, id))
      removedDevices.add(id)
    }
    for (const e of await storage.list(tailsPrefix(p))) {
      const id = e.name.slice(tailsPrefix(p).length + 1).split('-')[0]!
      if (gone.has(id)) await storage.remove(e.name)
    }
  }
  for (const id of gone) {
    if (await storage.get(settingsFileName(id))) {
      await storage.remove(settingsFileName(id))
      removedDevices.add(id)
    }
  }

  // old blobs: the mapped ones, and any other old-form blob no list refers to (history before the switch)
  const oldForm: Form = mig.to === 'encrypted' ? 'plain' : 'encrypted'
  let removedBlobs = 0
  for (const p of profiles) {
    const map = toMap(mapping.profiles[p])
    const refs = await referencedIds(storage, p, newKey, null, env.forgotten)
    const newIds = new Set(map.values())
    for (const e of await storage.list(`${profilePrefix(p)}/blobs`)) {
      const id = e.name.slice(e.name.lastIndexOf('/') + 1)
      if (refs.has(id) || newIds.has(id)) continue
      if (!map.has(id) && formOf(await storage.get(e.name)) !== oldForm) continue
      await storage.remove(blobName(p, id))
      removedBlobs++
    }
  }
  for (const e of await storage.list(MIGRATION_DIR)) await storage.remove(e.name)
  if (mig.to === 'plain') {
    await storage.remove(PASSPHRASE_FILE)
    await storage.remove(RECOVERY_FILE)
    await keyStore.deleteKey(env.folderId).catch(() => false)
  }
  delete meta.migrating
  await writeMeta(storage, meta)
  return { done: true, pending, removedBlobs, removedDevices: [...removedDevices] }
}
