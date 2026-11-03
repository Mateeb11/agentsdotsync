// Cloud sync routes: set up, unlock, keys, preview / apply and devices. Thin: the work is in core/sync. Secrets
// (passphrase, recovery words, data key) are never logged or returned, except the recovery words right after they
// are created (setup, new recovery key), which the UI shows once.

import type { Context, Hono } from 'hono'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { cacheDir as defaultCacheDir } from '../core/index-cache.js'
import type { Profile } from '../core/provider.js'
import { type Settings, updateSettings } from '../core/settings.js'
import { RecoveryWordsError, WrongSecretError } from '../core/sync/crypto.js'
import { AlreadySetUpError, type EngineOptions, LockedError, NotSetUpError, PreviewExpiredError, type SyncEngine, type SyncPreview, cloudNameFor, createSyncEngine } from '../core/sync/engine.js'
import { FolderStorage } from '../core/sync/folder-storage.js'
import { detectCloudFolders } from '../core/sync/folders.js'
import { type KeyStore, KeychainUnavailableError, systemKeyStore } from '../core/sync/keychain.js'
import { KeysMissingError, changePassphrase, newRecoveryKey, pickConfirmIndexes, unlockFromDevice } from '../core/sync/keys.js'
import { SyncBusyError } from '../core/sync/lock.js'
import { readMeta } from '../core/sync/meta.js'
import { parentSessionOf, sessionIdOf } from '../core/sync/paths.js'
import { stateFile } from '../core/sync/state.js'
import type { StorageAdapter } from '../core/sync/storage.js'

export const MIN_PASSPHRASE = 10

/** Engine options for tests (memory key store, temp folders, fake device); the server uses the real ones. */
export type SyncOptions = Omit<EngineOptions, 'keyStore' | 'storageFor'> & { keyStore?: KeyStore; storageFor?: (folder: string) => StorageAdapter }

export interface CloudRouteContext {
  settings: () => Settings
  setSettings: (s: Settings) => void
  /** Claude profiles shown in the UI (hidden ones left out). */
  profiles: () => Promise<Profile[]>
  home?: string
  sync?: SyncOptions
}

class HttpError extends Error {
  constructor(
    readonly status: 400 | 409 | 423,
    message: string,
  ) {
    super(message)
  }
}

/** Engine and keychain errors → status + a message for the UI. Anything unexpected is a 500 with its message. */
function fail(c: Context, e: unknown) {
  const msg = e instanceof Error ? e.message : String(e)
  if (e instanceof HttpError) return c.json({ error: msg }, e.status)
  if (e instanceof WrongSecretError) return c.json({ error: 'That passphrase or recovery key is not right.', code: 'wrong-secret' }, 400)
  if (e instanceof RecoveryWordsError) return c.json({ error: msg, code: 'recovery-words' }, 400)
  if (e instanceof LockedError) return c.json({ error: msg, code: 'locked' }, 423)
  if (e instanceof NotSetUpError) return c.json({ error: msg, code: 'not-set-up' }, 409)
  if (e instanceof AlreadySetUpError) return c.json({ error: msg, code: 'already-set-up' }, 409)
  if (e instanceof PreviewExpiredError) return c.json({ error: msg, code: 'preview-expired' }, 409)
  if (e instanceof KeysMissingError) return c.json({ error: msg, code: 'keys-missing' }, 409)
  if (e instanceof KeychainUnavailableError) return c.json({ error: msg, code: 'keychain' }, 500)
  if (e instanceof SyncBusyError) return c.json({ error: msg, code: 'busy' }, 409)
  return c.json({ error: msg }, 500)
}

const body = async (c: Context): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null)
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}
}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

export function registerCloudRoutes(app: Hono, ctx: CloudRouteContext) {
  const keyStore = ctx.sync?.keyStore ?? systemKeyStore()
  const storageFor = ctx.sync?.storageFor ?? ((folder: string) => new FolderStorage(folder))
  const cache = () => ctx.sync?.cacheDir ?? defaultCacheDir()
  const engine: SyncEngine = createSyncEngine({ ...ctx.sync, keyStore, storageFor })
  /** The last preview, kept for session badges (waiting / in use / conflict) until the next apply. */
  let lastPreview: SyncPreview | null = null

  /** The folder in use, or a 409 when none is chosen. */
  const folder = () => {
    const { mode, folder } = ctx.settings().cloud
    if (mode !== 'folder' || !folder) throw new HttpError(409, 'Choose a cloud folder first (Settings → Cloud).')
    return folder
  }
  /** Data key for key changes; needs an encrypted folder this device has unlocked. */
  async function unlockedKey(f: string) {
    const storage = storageFor(f)
    const meta = await readMeta(storage)
    if (!meta) throw new NotSetUpError()
    if (!meta.encrypted) throw new HttpError(409, 'Sync is not encrypted, so there is no passphrase or recovery key.')
    const key = await unlockFromDevice(keyStore, meta.folderId, storage)
    if (!key) throw new LockedError()
    return { storage, key }
  }
  const checkPassphrase = (p: string | undefined) => {
    if (!p || p.length < MIN_PASSPHRASE) throw new HttpError(400, `Use a passphrase of at least ${MIN_PASSPHRASE} characters.`)
    return p
  }

  app.get('/api/cloud/status', async (c) => {
    const { mode, folder: f, deviceName } = ctx.settings().cloud
    const folders = detectCloudFolders(ctx.home).map((d) => d.path)
    const status = mode === 'folder' && f ? await engine.getStatus(f) : null
    return c.json({ mode, folder: f, deviceName, detected: folders, status, minPassphrase: MIN_PASSPHRASE })
  })

  app.post('/api/cloud/setup', async (c) => {
    try {
      const b = await body(c)
      const encrypt = b.encrypt !== false
      const passphrase = encrypt ? checkPassphrase(str(b.passphrase)) : undefined
      const r = await engine.setupCloud({ folder: folder(), encrypt, passphrase })
      return c.json({ encrypted: r.encrypted, recoveryWords: r.recoveryWords, confirmIndexes: r.recoveryWords ? pickConfirmIndexes(3, r.recoveryWords.length) : [] })
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/cloud/unlock', async (c) => {
    try {
      const b = await body(c)
      const passphrase = str(b.passphrase)?.trim() ? str(b.passphrase) : undefined
      const words = b.recoveryWords
      const recoveryWords = typeof words === 'string' ? words : Array.isArray(words) && words.every((w) => typeof w === 'string') ? (words as string[]) : undefined
      if (!passphrase && !recoveryWords) throw new HttpError(400, 'Enter the passphrase or the recovery key.')
      await engine.unlock({ folder: folder(), passphrase, recoveryWords })
      return c.json({ ok: true })
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/cloud/passphrase', async (c) => {
    try {
      const next = checkPassphrase(str((await body(c)).newPassphrase))
      const { storage, key } = await unlockedKey(folder())
      await changePassphrase(storage, key, next, ctx.sync?.scrypt)
      return c.json({ ok: true })
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/cloud/recovery', async (c) => {
    try {
      const { storage, key } = await unlockedKey(folder())
      const words = await newRecoveryKey(storage, key)
      return c.json({ recoveryWords: words, confirmIndexes: pickConfirmIndexes(3, words.length) })
    } catch (e) {
      return fail(c, e)
    }
  })

  // Stops syncing on this computer. The cloud data stays; {forgetKey:true} also removes the key from the keychain.
  app.post('/api/cloud/disconnect', async (c) => {
    try {
      const b = await body(c)
      const f = ctx.settings().cloud.folder
      let forgot = false
      if (b.forgetKey === true && f) {
        const meta = await readMeta(storageFor(f)).catch(() => null)
        if (meta) forgot = await keyStore.deleteKey(meta.folderId)
      }
      ctx.setSettings(await updateSettings({ cloud: { mode: 'none' } }))
      lastPreview = null
      return c.json({ ok: true, forgotKey: forgot })
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/sync/preview', async (c) => {
    try {
      const b = await body(c)
      const f = folder()
      const all = await ctx.profiles()
      const wanted = Array.isArray(b.profiles) ? new Set(b.profiles.filter((x): x is string => typeof x === 'string')) : null
      const profiles = wanted ? all.filter((p) => wanted.has(p.id)) : all
      if (!profiles.length) throw new HttpError(400, 'No profile to sync.')
      const preview = await engine.syncPreview({ folder: f, profiles, profileMap: ctx.settings().cloud.profileMap })
      lastPreview = preview
      return c.json(preview)
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/sync/apply', async (c) => {
    try {
      const b = await body(c)
      const id = str(b.previewId)
      if (!id) throw new HttpError(400, 'previewId is required.')
      const raw = b.resolutions && typeof b.resolutions === 'object' && !Array.isArray(b.resolutions) ? (b.resolutions as Record<string, unknown>) : {}
      const resolutions = Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'))
      const result = await engine.syncApply(id, resolutions)
      lastPreview = null
      const backups = result.profiles.flatMap((p) => p.backups)
      const marker = `${path.sep}backups${path.sep}`
      const backupDir = backups.length ? backups[0]!.slice(0, backups[0]!.indexOf(path.sep, backups[0]!.indexOf(marker) + marker.length)) : null
      return c.json({ ...result, backupDir })
    } catch (e) {
      return fail(c, e)
    }
  })

  app.get('/api/sync/devices', async (c) => {
    try {
      return c.json(await engine.listDevices({ folder: folder() }))
    } catch (e) {
      return fail(c, e)
    }
  })

  // Sync state of each session in a profile, for the session badges: from this device's last sync (synced) and the
  // last preview (waiting to upload, in use on another device, conflict). Empty when sync isn't set up.
  app.get('/api/sync/sessions', async (c) => {
    const empty = c.json({ setUp: false, lastSyncAt: null, sessions: {} })
    const { mode, folder: f } = ctx.settings().cloud
    if (mode !== 'folder' || !f) return empty
    try {
      const profile = (await ctx.profiles()).find((p) => p.id === c.req.query('profile'))
      if (!profile) return empty
      const meta = await readMeta(storageFor(f))
      if (!meta) return empty
      const cloud = cloudNameFor(profile, ctx.settings().cloud.profileMap)
      type State = { state: 'synced' | 'waiting' | 'in-use' | 'conflict'; device?: string }
      const sessions: Record<string, State> = {}
      let lastSyncAt: string | null = null
      try {
        const s = JSON.parse(await readFile(stateFile(cache(), meta.folderId, cloud), 'utf8')) as { base?: Record<string, string>; lastSyncAt?: string }
        lastSyncAt = s.lastSyncAt ?? null
        for (const name of Object.keys(s.base ?? {})) {
          const id = sessionIdOf(name)
          if (id) sessions[id] = { state: 'synced' }
        }
      } catch {
        // never synced on this device
      }
      if (lastPreview && lastPreview.folder === f) {
        const id = (name: string) => sessionIdOf(name) ?? parentSessionOf(name)
        for (const u of lastPreview.uploads.filter((x) => x.profile === cloud)) {
          const sid = id(u.name)
          if (sid && sessions[sid]?.state !== 'conflict') sessions[sid] = { state: 'waiting' }
        }
        for (const s of lastPreview.skipped.filter((x) => x.profile === cloud)) {
          const sid = id(s.name)
          if (!sid) continue
          if (s.reason === 'in-use' && s.from) sessions[sid] = { state: 'in-use', device: s.from.name }
          else if (s.reason === 'not-ended') sessions[sid] = { state: 'waiting' }
        }
        for (const x of [...lastPreview.conflicts, ...lastPreview.merges.filter((m) => m.kind === 'fork')].filter((x) => x.profile === cloud)) {
          const sid = id(x.name)
          if (sid) sessions[sid] = { state: 'conflict' }
        }
      }
      return c.json({ setUp: true, lastSyncAt, sessions })
    } catch {
      return empty
    }
  })
}
