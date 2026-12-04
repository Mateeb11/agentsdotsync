// The sync engine's small API, called by the server and (later) the daemon. Everything machine-specific is
// injectable (home, cache folder, storage, keychain, clock, device, settings) so tests run on temporary folders.

import { randomBytes } from 'node:crypto'
import { readdir, readFile, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cacheDir as defaultCacheDir } from '../index-cache.js'
import type { Profile } from '../provider.js'
import { loadSettings, updateSettings } from '../settings.js'
import { type ApplyResult, type ChangeItem, type ConflictItem, type ProfilePlan, type SkippedItem, type StaleInUseItem, applyProfile, previewProfile } from './apply.js'
import { CLEANUP_GRACE_MS, findUnreferenced, removeUnreferenced } from './cleanup.js'
import type { ScryptOptions } from './crypto.js'
import { DEVICE_ID_PATTERN, deviceInfo } from './device.js'
import { FolderStorage } from './folder-storage.js'
import { type KeyStore, systemKeyStore } from './keychain.js'
import { changePassphrase as rewrapPassphrase, newRecoveryKey as rewrapRecovery, setupEncryption, unlockFromDevice, unlockWithPassphrase, unlockWithRecovery } from './keys.js'
import { acquireLock } from './lock.js'
import { type DeviceInfo, type Key, type ListReadError, deviceListName, knownBlobs, openList, parseDeviceList, readDeviceLists } from './manifest.js'
import { type SyncMeta, META_FILE, newFolderId, readMeta, writeMeta } from './meta.js'
import { type MigrateEnv, MigrationInProgressError, cloudProfiles, copyPhase, finishMigration, followMigration, readMapping } from './migrate.js'
import { sessionIdOf } from './paths.js'
import { scanProfile } from './scan.js'
import { type ProfilesSyncIO, type ProfilesSyncResult, registryFileIO, syncProfileDefinitions } from '../profiles/sync-profiles.js'
import { type SettingsIO, type SettingsSyncResult, mergeSettingsValues, readOtherSettings, syncSettings } from './settings-sync.js'
import { folderStateFile, loadFolderState, loadState, saveFolderState, stateFile } from './state.js'
import type { StorageAdapter } from './storage.js'
import { type LiveReadResult, type LiveSession, TailThrottle, listLiveTails, readListed, readTail, storeLiveFile, tailFileName, tailIdOf } from './tails.js'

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
  /** Profile definitions to upload / read (default: ~/.claude-profiles.json under `home`); null to leave them alone. */
  profiles?: ProfilesSyncIO | null
  /** Blobs younger than this are never cleaned up (default 1 hour; tests use 0). */
  cleanupGraceMs?: number
  /** Minimum time between two writes of one open session's tail (default 15 s). */
  tailIntervalMs?: number
  /** Open sessions' unfinished ends go to tails/ (M7; default on). */
  liveTails?: boolean
  /** Test hooks. */
  hooks?: { migrate?: MigrateEnv['hook'] }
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

export class ConfirmationError extends Error {
  constructor(readonly expected: string) {
    super(`Type ${expected} to confirm.`)
    this.name = 'ConfirmationError'
  }
}
export class NotEncryptedError extends Error {
  constructor() {
    super('Sync in this folder is not encrypted.')
    this.name = 'NotEncryptedError'
  }
}
export { MigrationInProgressError }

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
  /** Sessions another device marked in use but hasn't been seen for a day or more: synced normally. */
  staleInUse: StaleInUseItem[]
  /** Device lists that couldn't be read (retried next time). */
  errors: ListReadError[]
  conflictedCopies: string[]
  /** Another machine is writing this device's list (same device id, e.g. a cloned disk). */
  duplicateDevice: boolean
  /** Settings that would be taken from other devices ("section.key" → device). */
  settings: Record<string, DeviceInfo>
  /** Set when sync is paused (an encryption switch); everything else is empty and applying does nothing. */
  paused?: { reason: 'encryption-switch'; by: DeviceInfo; self: boolean; message: string }
}

export interface SyncApplyResult {
  profiles: ApplyResult[]
  settings: SettingsSyncResult | null
  /** Profile definitions uploaded / found on other devices (Phase 3); absent when profiles are left alone. */
  profileDefinitions?: ProfilesSyncResult
}

export interface DeviceSummary {
  id: string
  name: string
  self: boolean
  updatedAt: string | null
  profiles: string[]
  files: number
  inUse: number
  /** This device forgot it: its list is ignored for merges and clean up. */
  forgotten?: boolean
}

export interface EncryptionSwitchResult {
  to: 'encrypted' | 'plain'
  /** copying / following: still in progress (following: waiting for `pending` devices to sync); done: finished. */
  phase: 'copying' | 'following' | 'done'
  /** New recovery words when encryption was just turned on (show once). */
  recoveryWords: string[] | null
  pending: DeviceInfo[]
  done: number
  total: number
  removedBlobs: number
}

export interface CleanupPreview {
  id: string
  folder: string
  count: number
  bytes: number
  profiles: Record<string, { count: number; bytes: number }>
  skippedProfiles: { profile: string; reason: string }[]
}

export interface WriteTailsResult {
  written: { profile: string; name: string }[]
  /** Open sessions not written this time (unchanged, or written less than the interval ago). */
  skipped: number
  paused: boolean
}

export interface SyncEngine {
  getStatus(folder: string): Promise<CloudStatus>
  setupCloud(args: { folder: string; encrypt: boolean; passphrase?: string; keyStore?: KeyStore }): Promise<{ folderId: string; encrypted: boolean; recoveryWords: string[] | null }>
  unlock(args: { folder: string; passphrase?: string; recoveryWords?: string | string[]; keyStore?: KeyStore }): Promise<{ folderId: string }>
  syncPreview(args: { folder: string; profiles: Profile[]; profileMap?: Record<string, string>; keyStore?: KeyStore }): Promise<SyncPreview>
  syncApply(preview: string | SyncPreview, resolutions?: Record<string, string>): Promise<SyncApplyResult>
  listDevices(args: { folder: string; profiles?: string[]; keyStore?: KeyStore }): Promise<DeviceSummary[]>

  /** Re-wraps the data key with a new passphrase (this device must be unlocked). Blobs stay as they are. */
  changePassphrase(args: { folder: string; newPassphrase: string; keyStore?: KeyStore }): Promise<void>
  /** Replaces the recovery key; returns the new 24 words (show once). The old words stop working. */
  newRecoveryKey(args: { folder: string; keyStore?: KeyStore }): Promise<string[]>
  /**
   * Turns encryption on (new passphrase) or off (unlocked or passphrase, and confirm === 'DECRYPT'). Re-running
   * continues an interrupted switch. Returns 'following' while other devices still have to rewrite their lists.
   */
  switchEncryption(args: { folder: string; to: 'encrypted' | 'plain'; passphrase?: string; confirm?: string; keyStore?: KeyStore }): Promise<EncryptionSwitchResult>
  /** Finishes a switch this device started; `force` stops waiting for devices that haven't synced (their lists go). */
  finishEncryptionSwitch(args: { folder: string; force?: boolean; keyStore?: KeyStore }): Promise<EncryptionSwitchResult>
  /** Removes everything in the sync folder, this device's sync state and saved key. Local files are not touched. */
  startOver(args: { folder: string; confirm: string; keyStore?: KeyStore }): Promise<{ removed: number }>
  cleanupPreview(args: { folder: string; keyStore?: KeyStore }): Promise<CleanupPreview>
  cleanup(args: { folder: string; previewId: string; keyStore?: KeyStore }): Promise<{ removed: number; bytes: number }>
  /** Ignore another device's list from now on (or again listen to it with `undo`). Only this device's choice. */
  forgetDevice(args: { folder: string; deviceId: string; undo?: boolean; name?: string }): Promise<{ forgotten: string[] }>
  /** Open sessions other devices (or this one) show live through tail files. */
  liveSessions(args: { folder: string; profile: string; fromDevice?: string; keyStore?: KeyStore }): Promise<LiveSession[]>
  /** New lines of a session since byte `since` (0 = from the start), from its tail file or, once ended, its list entry. */
  liveRead(args: { folder: string; profile: string; logicalName?: string; sessionId?: string; fromDevice?: string; since?: number; keyStore?: KeyStore }): Promise<LiveReadResult>
  /** Calls onChange when something in the sync folder may have changed (tails included). Returns a stop function. */
  liveWatch(args: { folder: string }, onChange: () => void): () => void
  /** Rewrites the tails of this device's open sessions (at most every 15 s each) without a full sync. */
  writeTails(args: { folder: string; profiles: Profile[]; profileMap?: Record<string, string>; keyStore?: KeyStore }): Promise<WriteTailsResult>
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
  const profilesIO = (): ProfilesSyncIO | null => (opts.profiles === undefined ? registryFileIO(home, cache()) : opts.profiles)
  const previews = new Map<string, { at: number; preview: SyncPreview; plans: ProfilePlan[]; storage: StorageAdapter; key: Key; paused?: boolean }>()
  const cleanups = new Map<string, { at: number; folder: string; candidates: Map<string, { name: string; size: number }[]> }>()
  const throttle = new TailThrottle(now, opts.tailIntervalMs)
  const tails = opts.liveTails === false ? undefined : throttle
  const forgottenOf = async (folderId: string, deviceId: string) => new Set(Object.keys((await loadFolderState(cache(), folderId, deviceId)).forgotten))
  const migrateEnv = async (storage: StorageAdapter, folderId: string, dev: DeviceInfo): Promise<MigrateEnv> => ({
    storage,
    folderId,
    device: dev,
    cacheDir: cache(),
    now,
    forgotten: await forgottenOf(folderId, dev.id),
    hook: opts.hooks?.migrate,
  })

  /** The data key: from the keychain, else unwrapped with the passphrase. Throws LockedError. */
  async function resolveKey(storage: StorageAdapter, folderId: string, ks: KeyStore, passphrase?: string): Promise<Buffer> {
    const k = await unlockFromDevice(ks, folderId, storage)
    if (k) return k
    if (passphrase) return unlockWithPassphrase(storage, passphrase, ks, folderId)
    throw new LockedError()
  }

  function pausedPreview(folder: string, meta: SyncMeta, dev: DeviceInfo): SyncPreview {
    const mig = meta.migrating!
    const self = mig.by === dev.id
    const by = { id: mig.by, name: self ? dev.name : (mig.byName ?? mig.by) }
    const message = self
      ? 'Encryption is being changed on this computer. Continue the switch to finish it.'
      : `Paused: encryption is being changed on ${by.name}. Sync resumes when that finishes.`
    const preview: SyncPreview = {
      id: randomBytes(12).toString('hex'),
      folder,
      createdAt: new Date(now()).toISOString(),
      uploads: [],
      downloads: [],
      updates: [],
      merges: [],
      conflicts: [],
      skipped: [],
      staleInUse: [],
      errors: [],
      conflictedCopies: [],
      duplicateDevice: false,
      settings: {},
      paused: { reason: 'encryption-switch', by, self, message },
    }
    previews.set(preview.id, { at: now(), preview, plans: [], storage: storageFor(folder), key: null, paused: true })
    return preview
  }

  function switchResult(meta: SyncMeta, to: 'encrypted' | 'plain', recoveryWords: string[] | null, fin: { done: boolean; pending: DeviceInfo[]; removedBlobs: number } | null): EncryptionSwitchResult {
    const m = meta.migrating
    return {
      to,
      phase: fin?.done || !m ? 'done' : (m.phase ?? 'copying'),
      recoveryWords,
      pending: fin?.pending ?? [],
      done: m?.done ?? 0,
      total: m?.total ?? 0,
      removedBlobs: fin?.removedBlobs ?? 0,
    }
  }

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
      // during an encryption switch the key files are there in both directions (the old key reads lists not yet rewritten)
      if (!meta.encrypted && !meta.migrating) return { folderId: meta.folderId }
      const ks = keyStoreOf(keyStore)
      if (passphrase) await unlockWithPassphrase(storage, passphrase, ks, meta.folderId)
      else if (recoveryWords) await unlockWithRecovery(storage, recoveryWords, ks, meta.folderId)
      else throw new Error('Enter the passphrase or the recovery key.')
      return { folderId: meta.folderId }
    },

    async syncPreview({ folder, profiles, profileMap, keyStore }) {
      const meta0 = await readMeta(storageFor(folder))
      if (!meta0) throw new NotSetUpError()
      const dev0 = await device()
      if (meta0.migrating && meta0.migrating.phase !== 'following') return pausedPreview(folder, meta0, dev0)
      const { storage, meta, key } = await open(folder, keyStore)
      // an encryption switch whose copy is done: follow it (other devices) or finish it when everyone has (migrator)
      const mapIdsFor = new Map<string, Map<string, string>>()
      let altKey: Key | undefined
      if (meta.migrating) {
        const mig = meta.migrating
        const env = await migrateEnv(storage, meta.folderId, dev0)
        const ks = keyStoreOf(keyStore)
        const oldKey: Key = mig.to === 'plain' ? await unlockFromDevice(ks, meta.folderId) : null
        if (mig.by === dev0.id) {
          await finishMigration(env, meta, ks, key)
        } else if (!(await followMigration(env, meta, oldKey, key))) {
          return pausedPreview(folder, meta, dev0)
        }
        if (meta.migrating) {
          const mapping = await readMapping(storage, mig.by, key)
          for (const [p, ids] of Object.entries(mapping?.profiles ?? {})) mapIdsFor.set(p, new Map(Object.entries(ids)))
          if (mig.to === 'plain' && oldKey) altKey = oldKey
        }
      }
      const ignoreDevices = await forgottenOf(meta.folderId, dev0.id)
      const dev = await device()
      const plans: ProfilePlan[] = []
      for (const profile of profiles) {
        const cloud = cloudNameFor(profile, profileMap)
        if (!CLOUD_NAME.test(cloud)) continue
        plans.push(
          await previewProfile({
            storage,
            key,
            folderId: meta.folderId,
            cloud,
            profile,
            home,
            cacheDir: cache(),
            device: dev,
            now,
            chunkSize: opts.chunkSize,
            liveIds: opts.liveIds,
            tails,
            ignoreDevices,
            ...(altKey !== undefined ? { altKey } : {}),
            ...(mapIdsFor.get(cloud)?.size ? { mapIds: mapIdsFor.get(cloud) } : {}),
          }),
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
        staleInUse: plans.flatMap((p) => p.staleInUse),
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
      if (p.paused) return { profiles: [], settings: null }
      const meta = await readMeta(p.storage)
      if (meta?.migrating && meta.migrating.phase !== 'following') throw new MigrationInProgressError(meta.migrating)
      if (!meta || meta.encrypted !== (p.key !== null)) throw new PreviewExpiredError()
      const release = await acquireLock(cache(), 'sync.lock', now)
      try {
        const results: ApplyResult[] = []
        for (const plan of p.plans) results.push(await applyProfile(plan, resolutions))
        const settings = settingsIO ? await syncSettings(p.storage, p.key, await device(), settingsIO, now()) : null
        const pio = profilesIO()
        // profile definitions never block file sync: a failure is reported, not thrown
        const profiles = pio
          ? await syncProfileDefinitions(p.storage, p.key, await device(), pio, now()).catch((e: unknown) => ({ uploaded: false, fromOtherDevices: [], devices: 0, errors: [{ name: 'profiles', error: e instanceof Error ? e.message : String(e) }] }))
          : null
        return { profiles: results, settings, ...(profiles ? { profileDefinitions: profiles } : {}) }
      } finally {
        await release()
      }
    },

    async listDevices({ folder, profiles, keyStore }) {
      const { storage, meta, key } = await open(folder, keyStore)
      const dev = await device()
      const forgotten = await forgottenOf(meta.folderId, dev.id)
      const clouds =
        profiles ??
        [...new Set((await storage.list('claude')).map((e) => e.name.split('/')[1]).filter((n): n is string => !!n && CLOUD_NAME.test(n)))]
      const out = new Map<string, DeviceSummary>()
      const summary = (d: DeviceInfo): DeviceSummary => {
        let s = out.get(d.id)
        if (!s) out.set(d.id, (s = { id: d.id, name: d.name, self: d.id === dev.id, updatedAt: null, profiles: [], files: 0, inUse: 0, ...(forgotten.has(d.id) ? { forgotten: true } : {}) }))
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
          try {
            const own = parseDeviceList(JSON.parse(openList(lists.own, key).toString('utf8')), dev.id)
            s.files += Object.keys(own.files).length
            s.inUse += own.inUse.length
            if (own.updatedAt && (!s.updatedAt || own.updatedAt > s.updatedAt)) s.updatedAt = own.updatedAt
          } catch {
            // our list can't be read here (yet): just the profile
          }
        }
      }
      for (const f of (await readOtherSettings(storage, key, dev.id).catch(() => ({ files: [] }))).files) summary(f.device)
      // forgotten devices stay listed (so they can be un-forgotten) even once their files are gone from the folder
      for (const [id, f] of Object.entries((await loadFolderState(cache(), meta.folderId, dev.id)).forgotten)) if (!out.has(id)) summary({ id, name: f.name })
      return [...out.values()].sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name))
    },

    async changePassphrase({ folder, newPassphrase, keyStore }) {
      if (!newPassphrase) throw new Error('Enter a new passphrase.')
      const { storage, meta, key } = await open(folder, keyStore)
      if (!meta.encrypted || !key) throw new NotEncryptedError()
      if (meta.migrating) throw new MigrationInProgressError(meta.migrating)
      await rewrapPassphrase(storage, key, newPassphrase, opts.scrypt)
    },

    async newRecoveryKey({ folder, keyStore }) {
      const { storage, meta, key } = await open(folder, keyStore)
      if (!meta.encrypted || !key) throw new NotEncryptedError()
      if (meta.migrating) throw new MigrationInProgressError(meta.migrating)
      return rewrapRecovery(storage, key)
    },

    async switchEncryption({ folder, to, passphrase, confirm, keyStore }) {
      if (to !== 'encrypted' && to !== 'plain') throw new Error('Choose encrypted or plain.')
      const release = await acquireLock(cache(), 'sync.lock', now)
      try {
        const storage = storageFor(folder)
        const meta = await readMeta(storage)
        if (!meta) throw new NotSetUpError()
        const dev = await device()
        const ks = keyStoreOf(keyStore)
        let recoveryWords: string[] | null = null
        if (meta.migrating) {
          if (meta.migrating.by !== dev.id) throw new MigrationInProgressError(meta.migrating)
          if (meta.migrating.to !== to) throw new Error(`Encryption is already being turned ${meta.migrating.to === 'encrypted' ? 'on' : 'off'}; finish that first.`)
        } else {
          if (meta.encrypted === (to === 'encrypted')) throw new Error(to === 'encrypted' ? 'Sync is already encrypted.' : 'Sync is already not encrypted.')
          let keyCheck: string | undefined
          if (to === 'plain') {
            if (confirm !== 'DECRYPT') throw new ConfirmationError('DECRYPT')
            await resolveKey(storage, meta.folderId, ks, passphrase)
          } else {
            if (!passphrase) throw new Error('A passphrase is required to turn encryption on.')
            const r = await setupEncryption(storage, passphrase, ks, meta.folderId, opts.scrypt)
            recoveryWords = r.recoveryWords
            keyCheck = r.keyCheck
          }
          meta.migrating = { to, by: dev.id, byName: dev.name, startedAt: new Date(now()).toISOString(), phase: 'copying', ...(keyCheck ? { keyCheck } : {}), done: 0, total: 0 }
          await writeMeta(storage, meta)
        }
        const key = await resolveKey(storage, meta.folderId, ks, passphrase)
        // resuming a switch to encrypted that never got to return its recovery words: make new ones
        if (to === 'encrypted' && !recoveryWords && meta.migrating!.phase !== 'following') recoveryWords = await rewrapRecovery(storage, key)
        const oldKey: Key = to === 'plain' ? key : null
        const newKey: Key = to === 'encrypted' ? key : null
        const env = await migrateEnv(storage, meta.folderId, dev)
        if (meta.migrating!.phase !== 'following') await copyPhase(env, meta, oldKey, newKey)
        const fin = await finishMigration(env, meta, ks, newKey)
        previews.clear()
        return switchResult(meta, to, recoveryWords, fin)
      } finally {
        await release()
      }
    },

    async finishEncryptionSwitch({ folder, force, keyStore }) {
      const release = await acquireLock(cache(), 'sync.lock', now)
      try {
        const storage = storageFor(folder)
        const meta = await readMeta(storage)
        if (!meta) throw new NotSetUpError()
        const dev = await device()
        const mig = meta.migrating
        if (!mig) return switchResult(meta, meta.encrypted ? 'encrypted' : 'plain', null, null)
        if (mig.by !== dev.id) throw new MigrationInProgressError(mig)
        if (mig.phase !== 'following') throw new Error('The switch has not finished copying yet; continue it first.')
        const ks = keyStoreOf(keyStore)
        const newKey: Key = mig.to === 'encrypted' ? await resolveKey(storage, meta.folderId, ks) : null
        const fin = await finishMigration(await migrateEnv(storage, meta.folderId, dev), meta, ks, newKey, !!force)
        return switchResult(meta, mig.to, null, fin)
      } finally {
        await release()
      }
    },

    async startOver({ folder, confirm, keyStore }) {
      if (confirm !== 'START OVER') throw new ConfirmationError('START OVER')
      const release = await acquireLock(cache(), 'sync.lock', now)
      try {
        const storage = storageFor(folder)
        const meta = await readMeta(storage).catch(() => null)
        // meta.json first: other devices then see a folder that isn't set up rather than a half-empty one
        await storage.remove(META_FILE)
        let removed = 1
        const names = [...(await storage.list('')).map((e) => e.name), ...((await storage.conflictedCopies?.()) ?? [])]
        for (const name of names) {
          await storage.remove(name)
          removed++
        }
        if (meta) {
          const prefix = `sync-${meta.folderId}-`
          for (const f of await readdir(cache()).catch(() => [] as string[])) {
            if (f.startsWith(prefix) && f.endsWith('.json')) await unlink(path.join(cache(), f)).catch(() => {})
          }
          await unlink(folderStateFile(cache(), meta.folderId)).catch(() => {})
          await keyStoreOf(keyStore)
            .deleteKey(meta.folderId)
            .catch(() => false)
        }
        previews.clear()
        cleanups.clear()
        throttle.clear()
        return { removed }
      } finally {
        await release()
      }
    },

    async cleanupPreview({ folder, keyStore }) {
      const { storage, meta, key } = await open(folder, keyStore)
      if (meta.migrating) throw new MigrationInProgressError(meta.migrating)
      const dev = await device()
      const found = await findUnreferenced(
        { storage, key, folderId: meta.folderId, deviceId: dev.id, cacheDir: cache(), forgotten: await forgottenOf(meta.folderId, dev.id), now: now(), graceMs: opts.cleanupGraceMs ?? CLEANUP_GRACE_MS },
        await cloudProfiles(storage),
      )
      const id = randomBytes(12).toString('hex')
      for (const [cid, c] of cleanups) if (now() - c.at > PREVIEW_TTL_MS) cleanups.delete(cid)
      cleanups.set(id, { at: now(), folder, candidates: found.byProfile })
      const profiles: CleanupPreview['profiles'] = {}
      for (const [p, items] of found.byProfile) profiles[p] = { count: items.length, bytes: items.reduce((n, i) => n + i.size, 0) }
      return { id, folder, count: found.count, bytes: found.bytes, profiles, skippedProfiles: found.skippedProfiles }
    },

    async cleanup({ folder, previewId, keyStore }) {
      const c = cleanups.get(previewId)
      if (!c || c.folder !== folder || now() - c.at > PREVIEW_TTL_MS) throw new PreviewExpiredError()
      cleanups.delete(previewId)
      const release = await acquireLock(cache(), 'sync.lock', now)
      try {
        const { storage, meta, key } = await open(folder, keyStore)
        if (meta.migrating) throw new MigrationInProgressError(meta.migrating)
        const dev = await device()
        return await removeUnreferenced(
          { storage, key, folderId: meta.folderId, deviceId: dev.id, cacheDir: cache(), forgotten: await forgottenOf(meta.folderId, dev.id), now: now(), graceMs: opts.cleanupGraceMs ?? CLEANUP_GRACE_MS },
          c.candidates,
        )
      } finally {
        await release()
      }
    },

    async forgetDevice({ folder, deviceId, undo, name }) {
      if (!DEVICE_ID_PATTERN.test(deviceId)) throw new Error('Not a device id.')
      const storage = storageFor(folder)
      const meta = await readMeta(storage)
      if (!meta) throw new NotSetUpError()
      const dev = await device()
      if (deviceId === dev.id) throw new Error('This computer can\'t forget itself.')
      const st = await loadFolderState(cache(), meta.folderId, dev.id)
      if (undo) delete st.forgotten[deviceId]
      else st.forgotten[deviceId] = { name: name?.trim().slice(0, 100) || (st.forgotten[deviceId]?.name ?? deviceId), at: new Date(now()).toISOString() }
      await saveFolderState(cache(), meta.folderId, st)
      previews.clear()
      cleanups.clear()
      return { forgotten: Object.keys(st.forgotten).sort() }
    },

    async liveSessions({ folder, profile, fromDevice, keyStore }) {
      if (!CLOUD_NAME.test(profile)) throw new Error('Not a cloud profile name.')
      const { storage, key } = await open(folder, keyStore)
      return (await listLiveTails(storage, profile, key, fromDevice)).map(({ file: _file, ...s }) => s)
    },

    async liveRead({ folder, profile, logicalName, sessionId, fromDevice, since = 0, keyStore }) {
      if (!CLOUD_NAME.test(profile)) throw new Error('Not a cloud profile name.')
      if (!logicalName && !sessionId) throw new Error('Name a session.')
      if (fromDevice !== undefined && !DEVICE_ID_PATTERN.test(fromDevice)) throw new Error('Not a device id.')
      const { storage, key } = await open(folder, keyStore)
      const pos = Number.isFinite(since) && since > 0 ? Math.floor(since) : 0
      const matches = (name: string) => (logicalName ? name === logicalName : sessionIdOf(name) === sessionId)
      // open session: its tail file
      let file: string | null = null
      if (logicalName && fromDevice) file = tailFileName(profile, fromDevice, tailIdOf(logicalName, key))
      else {
        const found = (await listLiveTails(storage, profile, key, fromDevice)).filter((t) => matches(t.name)).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        file = found[0]?.file ?? null
      }
      if (file) {
        const r = await readTail(storage, profile, key, file, pos).catch(() => null)
        if (r) return r
      }
      // ended (or not written as a tail yet): the device's list
      const ids = fromDevice ? [fromDevice] : (await storage.list(`claude/${profile}/devices`)).map((e) => e.name.match(/([a-z2-7]{10})\.json$/)?.[1]).filter((x): x is string => !!x)
      for (const id of ids) {
        const bytes = await storage.get(deviceListName(profile, id))
        if (!bytes) continue
        let list
        try {
          list = parseDeviceList(JSON.parse(openList(bytes, key).toString('utf8')), id)
        } catch {
          continue
        }
        const name = Object.keys(list.files).find(matches)
        if (!name) continue
        return readListed(storage, profile, key, list.files[name]!, list.device, list.updatedAt, name, pos)
      }
      throw new Error('That session is not in the sync folder.')
    },

    liveWatch({ folder }, onChange) {
      return storageFor(folder).watch(onChange)
    },

    async writeTails({ folder, profiles, profileMap, keyStore }) {
      const out: WriteTailsResult = { written: [], skipped: 0, paused: false }
      const { storage, meta, key } = await open(folder, keyStore)
      if (meta.migrating && meta.migrating.phase !== 'following') return { ...out, paused: true }
      const dev = await device()
      for (const profile of profiles) {
        const cloud = cloudNameFor(profile, profileMap)
        if (!CLOUD_NAME.test(cloud)) continue
        const state = await loadState(stateFile(cache(), meta.folderId, cloud), dev.id)
        const scan = await scanProfile(profile, {
          home,
          now: now(),
          liveIds: opts.liveIds ? await opts.liveIds(profile) : undefined,
          hashCache: { ...state.hashCache },
          knownProjects: state.projectDirs,
        })
        let known: Set<string> | null = null
        for (const f of scan.files.values()) {
          if (!f.inUse || !f.chunked) continue
          const tid = `${meta.folderId}:${cloud}:${f.name}`
          if (!throttle.due(tid, f.sha256)) {
            out.skipped++
            continue
          }
          const bytes = await f.read().catch(() => null)
          if (!bytes) continue
          known ??= await knownBlobs(storage, cloud)
          await storeLiveFile(storage, cloud, f.name, bytes, { mtimeMs: f.mtimeMs, exec: f.exec }, dev, key, known, now(), opts.chunkSize)
          throttle.mark(tid, f.sha256)
          out.written.push({ profile: cloud, name: f.name })
        }
      }
      return out
    },
  }
}

export { stateFile }
