// The sync engine's small API, called by the server and (later) the daemon. Everything machine-specific is
// injectable (home, cache folder, storage, keychain, clock, device, settings) so tests run on temporary folders.

import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cacheDir as defaultCacheDir } from '../index-cache.js'
import type { Profile } from '../provider.js'
import { loadSettings, updateSettings } from '../settings.js'
import { type ApplyResult, type ChangeItem, type ConflictItem, type ProfilePlan, type SkippedItem, applyProfile, previewProfile } from './apply.js'
import type { ScryptOptions } from './crypto.js'
import { deviceInfo } from './device.js'
import { FolderStorage } from './folder-storage.js'
import { type KeyStore, systemKeyStore } from './keychain.js'
import { setupEncryption, unlockFromDevice, unlockWithPassphrase, unlockWithRecovery } from './keys.js'
import { acquireLock } from './lock.js'
import { type DeviceInfo, type Key, type ListReadError, readDeviceLists } from './manifest.js'
import { type SyncMeta, newFolderId, readMeta, writeMeta } from './meta.js'
import { type SettingsIO, type SettingsSyncResult, mergeSettingsValues, readOtherSettings, syncSettings } from './settings-sync.js'
import { stateFile } from './state.js'
import type { StorageAdapter } from './storage.js'

export interface EngineOptions {
  home?: string
  cacheDir?: string
  /** Storage for a cloud folder (default: FolderStorage on <folder>/AgentsDotSync). */
  storageFor?: (folder: string) => StorageAdapter
  keyStore?: KeyStore
  now?: () => number
  device?: DeviceInfo | (() => Promise<DeviceInfo>)
  chunkSize?: number
  /** Passphrase hashing cost (tests use a small N). */
  scrypt?: ScryptOptions
  /** Session ids open on this machine (default: live.ts). */
  liveIds?: (profile: Profile) => Promise<Set<string>>
  /** AgentsDotSync settings to sync (default: the settings file); null to leave settings alone. */
  settings?: SettingsIO | null
}

export class NotSetUpError extends Error {
  constructor() {
    super('This folder has not been set up for sync yet.')
    this.name = 'NotSetUpError'
  }
}
export class AlreadySetUpError extends Error {
  constructor() {
    super('This folder is already set up for sync. Unlock it instead, or start over.')
    this.name = 'AlreadySetUpError'
  }
}
export class LockedError extends Error {
  constructor() {
    super('Sync is encrypted and this computer has no key yet. Enter the passphrase or recovery key.')
    this.name = 'LockedError'
  }
}
export class PreviewExpiredError extends Error {
  constructor() {
    super('That preview is no longer valid. Preview again.')
    this.name = 'PreviewExpiredError'
  }
}

export interface CloudStatus {
  folder: string
  setUp: boolean
  encrypted: boolean | null
  unlocked: boolean
  migrating: SyncMeta['migrating'] | null
  device: DeviceInfo
  createdAt: string | null
  /** Last sync per cloud profile on this device. */
  lastSync: Record<string, string>
  conflictedCopies: string[]
  error: string | null
}

export interface SyncPreview {
  id: string
  folder: string
  createdAt: string
  uploads: ChangeItem[]
  downloads: ChangeItem[]
  updates: ChangeItem[]
  merges: ChangeItem[]
  conflicts: ConflictItem[]
  skipped: SkippedItem[]
  /** Device lists that couldn't be read (retried next time). */
  errors: ListReadError[]
  conflictedCopies: string[]
  /** Another machine is writing this device's list (same device id, e.g. a cloned disk). */
  duplicateDevice: boolean
  /** Settings that would be taken from other devices ("section.key" → device). */
  settings: Record<string, DeviceInfo>
}

export interface SyncApplyResult {
  profiles: ApplyResult[]
  settings: SettingsSyncResult | null
}

export interface DeviceSummary {
  id: string
  name: string
  self: boolean
  updatedAt: string | null
  profiles: string[]
  files: number
  inUse: number
}

export interface SyncEngine {
  getStatus(folder: string): Promise<CloudStatus>
  setupCloud(args: { folder: string; encrypt: boolean; passphrase?: string; keyStore?: KeyStore }): Promise<{ folderId: string; encrypted: boolean; recoveryWords: string[] | null }>
  unlock(args: { folder: string; passphrase?: string; recoveryWords?: string | string[]; keyStore?: KeyStore }): Promise<{ folderId: string }>
  syncPreview(args: { folder: string; profiles: Profile[]; profileMap?: Record<string, string>; keyStore?: KeyStore }): Promise<SyncPreview>
  syncApply(preview: string | SyncPreview, resolutions?: Record<string, string>): Promise<SyncApplyResult>
  listDevices(args: { folder: string; profiles?: string[]; keyStore?: KeyStore }): Promise<DeviceSummary[]>
}

const PREVIEW_TTL_MS = 15 * 60_000
const CLOUD_NAME = /^[A-Za-z0-9_.-]{1,64}$/

/** Cloud profile name for a local profile: the profileMap entry pointing at it (cloud → local), else its id. */
export function cloudNameFor(profile: Profile, profileMap: Record<string, string> = {}): string {
  const mapped = Object.entries(profileMap).find(([cloud, local]) => local === profile.id && CLOUD_NAME.test(cloud))
  return mapped ? mapped[0] : profile.id
}

export function createSyncEngine(opts: EngineOptions = {}): SyncEngine {
  const home = opts.home ?? os.homedir()
  const cache = () => opts.cacheDir ?? defaultCacheDir()
  const now = opts.now ?? Date.now
  const storageFor = opts.storageFor ?? ((folder: string) => new FolderStorage(folder))
  let defaultKeyStore: KeyStore | null = opts.keyStore ?? null
  const keyStoreOf = (ks?: KeyStore) => ks ?? (defaultKeyStore ??= systemKeyStore())
  const device = async (): Promise<DeviceInfo> => (typeof opts.device === 'function' ? opts.device() : (opts.device ?? deviceInfo()))
  const settingsIO: SettingsIO | null = opts.settings === undefined ? { load: loadSettings, update: (p) => updateSettings(p) } : opts.settings
  const previews = new Map<string, { at: number; preview: SyncPreview; plans: ProfilePlan[]; storage: StorageAdapter; key: Key }>()

  async function open(folder: string, ks?: KeyStore): Promise<{ storage: StorageAdapter; meta: SyncMeta; key: Key }> {
    const storage = storageFor(folder)
    const meta = await readMeta(storage)
    if (!meta) throw new NotSetUpError()
    if (!meta.encrypted) return { storage, meta, key: null }
    const key = await unlockFromDevice(keyStoreOf(ks), meta.folderId, storage)
    if (!key) throw new LockedError()
    return { storage, meta, key }
  }

  return {
    async getStatus(folder) {
      const dev = await device()
      const status: CloudStatus = { folder, setUp: false, encrypted: null, unlocked: false, migrating: null, device: dev, createdAt: null, lastSync: {}, conflictedCopies: [], error: null }
      try {
        const storage = storageFor(folder)
        const meta = await readMeta(storage)
        if (!meta) return status
        status.setUp = true
        status.encrypted = meta.encrypted
        status.migrating = meta.migrating ?? null
        status.createdAt = meta.createdAt
        status.unlocked = !meta.encrypted || !!(await unlockFromDevice(keyStoreOf(), meta.folderId, storage).catch(() => null))
        status.conflictedCopies = (await storage.conflictedCopies?.()) ?? []
        const prefix = `sync-${meta.folderId}-`
        for (const f of await readdir(cache()).catch(() => [] as string[])) {
          if (!f.startsWith(prefix) || !f.endsWith('.json')) continue
          try {
            const s = JSON.parse(await readFile(path.join(cache(), f), 'utf8')) as { lastSyncAt?: string; deviceId?: string }
            if (s.lastSyncAt && s.deviceId === dev.id) status.lastSync[f.slice(prefix.length, -5)] = s.lastSyncAt
          } catch {
            // unreadable state: never synced as far as status goes
          }
        }
      } catch (e) {
        status.error = e instanceof Error ? e.message : String(e)
      }
      return status
    },

    async setupCloud({ folder, encrypt, passphrase, keyStore }) {
      const storage = storageFor(folder)
      if (await readMeta(storage).catch(() => true)) throw new AlreadySetUpError()
      const dev = await device()
      const folderId = newFolderId()
      let recoveryWords: string[] | null = null
      let keyCheck: string | undefined
      if (encrypt) {
        if (!passphrase) throw new Error('A passphrase is required for encrypted sync.')
        const r = await setupEncryption(storage, passphrase, keyStoreOf(keyStore), folderId, opts.scrypt)
        recoveryWords = r.recoveryWords
        keyCheck = r.keyCheck
      }
      await writeMeta(storage, { format: 1, folderId, encrypted: encrypt, ...(keyCheck ? { keyCheck } : {}), createdAt: new Date(now()).toISOString(), createdBy: dev.id })
      return { folderId, encrypted: encrypt, recoveryWords }
    },

    async unlock({ folder, passphrase, recoveryWords, keyStore }) {
      const storage = storageFor(folder)
      const meta = await readMeta(storage)
      if (!meta) throw new NotSetUpError()
      if (!meta.encrypted) return { folderId: meta.folderId }
      const ks = keyStoreOf(keyStore)
      if (passphrase) await unlockWithPassphrase(storage, passphrase, ks, meta.folderId)
      else if (recoveryWords) await unlockWithRecovery(storage, recoveryWords, ks, meta.folderId)
      else throw new Error('Enter the passphrase or the recovery key.')
      return { folderId: meta.folderId }
    },

    async syncPreview({ folder, profiles, profileMap, keyStore }) {
      const { storage, meta, key } = await open(folder, keyStore)
      if (meta.migrating) throw new Error('The sync folder is switching encryption; sync resumes when that finishes.')
      const dev = await device()
      const plans: ProfilePlan[] = []
      for (const profile of profiles) {
        const cloud = cloudNameFor(profile, profileMap)
        if (!CLOUD_NAME.test(cloud)) continue
        plans.push(
          await previewProfile({ storage, key, folderId: meta.folderId, cloud, profile, home, cacheDir: cache(), device: dev, now, chunkSize: opts.chunkSize, liveIds: opts.liveIds }),
        )
      }
      const preview: SyncPreview = {
        id: randomBytes(12).toString('hex'),
        folder,
        createdAt: new Date(now()).toISOString(),
        uploads: plans.flatMap((p) => p.uploads),
        downloads: plans.flatMap((p) => p.actions.filter((a) => a.op === 'download').map((a) => a.item)),
        updates: plans.flatMap((p) => p.actions.filter((a) => a.op === 'update').map((a) => a.item)),
        merges: plans.flatMap((p) => p.actions.filter((a) => a.op === 'merge').map((a) => a.item)),
        conflicts: plans.flatMap((p) => p.conflicts.map(({ id, profile, name, options, selected }) => ({ id, profile, name, options, selected }))),
        skipped: plans.flatMap((p) => p.skipped),
        errors: plans.flatMap((p) => p.lists.errors),
        conflictedCopies: [...new Set([...plans.flatMap((p) => p.lists.conflictedCopies), ...((await storage.conflictedCopies?.()) ?? [])])],
        duplicateDevice: plans.some((p) => p.duplicateDevice),
        settings: {},
      }
      if (settingsIO) {
        const others = await readOtherSettings(storage, key, dev.id).catch(() => ({ files: [], errors: [] }))
        preview.settings = mergeSettingsValues(await settingsIO.load(), others.files).from
      }
      for (const [id, p] of previews) if (now() - p.at > PREVIEW_TTL_MS) previews.delete(id)
      previews.set(preview.id, { at: now(), preview, plans, storage, key })
      return preview
    },

    async syncApply(previewOrId, resolutions = {}) {
      const id = typeof previewOrId === 'string' ? previewOrId : previewOrId.id
      const p = previews.get(id)
      if (!p || now() - p.at > PREVIEW_TTL_MS) throw new PreviewExpiredError()
      previews.delete(id)
      const release = await acquireLock(cache(), 'sync.lock', now)
      try {
        const results: ApplyResult[] = []
        for (const plan of p.plans) results.push(await applyProfile(plan, resolutions))
        const settings = settingsIO ? await syncSettings(p.storage, p.key, await device(), settingsIO, now()) : null
        return { profiles: results, settings }
      } finally {
        await release()
      }
    },

    async listDevices({ folder, profiles, keyStore }) {
      const { storage, key } = await open(folder, keyStore)
      const dev = await device()
      const clouds =
        profiles ??
        [...new Set((await storage.list('claude')).map((e) => e.name.split('/')[1]).filter((n): n is string => !!n && CLOUD_NAME.test(n)))]
      const out = new Map<string, DeviceSummary>()
      const summary = (d: DeviceInfo): DeviceSummary => {
        let s = out.get(d.id)
        if (!s) out.set(d.id, (s = { id: d.id, name: d.name, self: d.id === dev.id, updatedAt: null, profiles: [], files: 0, inUse: 0 }))
        return s
      }
      for (const cloud of clouds) {
        const lists = await readDeviceLists(storage, cloud, key, dev.id)
        for (const l of lists.lists) {
          const s = summary(l.device)
          s.profiles.push(cloud)
          s.files += Object.keys(l.files).length
          s.inUse += l.inUse.length
          if (!s.updatedAt || l.updatedAt > s.updatedAt) s.updatedAt = l.updatedAt
        }
        if (lists.own) {
          const s = summary(dev)
          s.profiles.push(cloud)
        }
      }
      for (const f of (await readOtherSettings(storage, key, dev.id).catch(() => ({ files: [] }))).files) summary(f.device)
      return [...out.values()].sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name))
    },
  }
}

export { stateFile }
