// Profile definitions follow you (Phase 2 cloud sync) and are backed up.
// Upload: this device's registry profiles as agentsdotsync/profiles-<deviceId>.json, sealed like the settings file.
// Only definitions travel: name, command, folder as "~/…", skip permissions, account, and env limited to known
// provider/model keys. Never: rc_file, ignored folders, shim paths, logins, secrets, unknown env.
// Download: other devices' profiles become suggestions ("Create here"); nothing is ever applied automatically, a local
// profile with the same name is never replaced, and env outside the allow-list needs confirmation on this device.
// Without cloud sync: a local registry backup in <cacheDir>/backups/profiles-registry/ (last 20) and exportProfiles().

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cacheDir as defaultCacheDir } from '../index-cache.js'
import { openBlob, sealBlob } from '../sync/crypto.js'
import { DEVICE_ID_PATTERN } from '../sync/device.js'
import type { DeviceInfo, Key } from '../sync/manifest.js'
import { SETTINGS_DIR } from '../sync/settings-sync.js'
import type { StorageAdapter } from '../sync/storage.js'
import { isPlainObject, isPrimaryProfile } from './settings-multi.js'
import { envKeyProblem } from './registry.js'
import type { AccountType, Registry, RegistryProfile, ShareItem } from './types.js'

export const profilesFileName = (deviceId: string) => `${SETTINGS_DIR}/profiles-${deviceId}.json`
const PROFILES_FILE = /^agentsdotsync\/profiles-([a-z2-7]{10})\.json$/

/** The only env keys that travel with a profile definition. */
export const SYNCED_ENV_KEYS = [
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_BEDROCK',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'AWS_REGION',
  'AWS_PROFILE',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
] as const
const SYNCED_ENV = new Set<string>(SYNCED_ENV_KEYS)

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const COMMAND = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SHARE_ITEMS: ShareItem[] = ['skills', 'agents', 'commands', 'CLAUDE.md', 'settings.local.json', 'statusline-command.sh']
const ACCOUNT_TYPES: AccountType[] = ['claude-ai', 'api-key', 'vertex', 'bedrock']

/** A profile definition as it travels between devices. */
export interface SyncedProfile {
  name: string
  command: string
  /** "~/…" (relative to the home folder) or null when the folder is outside the home folder. */
  config_dir: string | null
  primary: boolean
  skip_permissions: boolean
  env: Record<string, string>
  account?: { type: AccountType; project?: string; region?: string; awsProfile?: string }
}

export interface ProfilesFile {
  v: 1
  device: DeviceInfo
  updatedAt: string
  shared: ShareItem[]
  sync_mcp: boolean
  profiles: SyncedProfile[]
}

/** "~/…" form of a folder, or null outside the home folder. Separators become "/". */
export function homeRelative(dir: string, home = os.homedir()): string | null {
  if (dir === '~') return '~'
  if (/^~[\\/]/.test(dir)) return '~/' + dir.slice(2).replace(/\\/g, '/')
  if (dir.startsWith('$HOME/')) return '~/' + dir.slice(6)
  const rel = path.relative(home, path.resolve(dir))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return rel === '' ? '~' : null
  return '~/' + rel.split(path.sep).join('/')
}

function cleanAccount(a: unknown): SyncedProfile['account'] | undefined {
  if (!isPlainObject(a) || !ACCOUNT_TYPES.includes(a.type as AccountType)) return undefined
  const out: NonNullable<SyncedProfile['account']> = { type: a.type as AccountType }
  for (const k of ['project', 'region', 'awsProfile'] as const) if (typeof a[k] === 'string' && a[k]) out[k] = (a[k] as string).slice(0, 200)
  return out
}

/** Strips one local profile to what may travel. */
export function syncedProfileOf(p: RegistryProfile, home = os.homedir()): SyncedProfile {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(p.env ?? {})) if (SYNCED_ENV.has(k) && typeof v === 'string') env[k] = v
  const account = cleanAccount(p.account)
  return {
    name: p.name,
    command: p.command,
    config_dir: homeRelative(p.config_dir, home),
    primary: isPrimaryProfile(p, home),
    skip_permissions: p.skip_permissions === true,
    env,
    ...(account ? { account } : {}),
  }
}

export function profilesSnapshot(registry: Registry, device: DeviceInfo, opts: { home?: string; now?: number } = {}): ProfilesFile {
  return {
    v: 1,
    device,
    updatedAt: new Date(opts.now ?? Date.now()).toISOString(),
    shared: (registry.shared ?? []).filter((s) => SHARE_ITEMS.includes(s)),
    sync_mcp: registry.sync_mcp === true,
    profiles: registry.profiles.map((p) => syncedProfileOf(p, opts.home)),
  }
}

export async function uploadProfiles(storage: StorageAdapter, key: Key, registry: Registry, device: DeviceInfo, opts: { home?: string; now?: number } = {}): Promise<ProfilesFile> {
  const snap = profilesSnapshot(registry, device, opts)
  await storage.replace(profilesFileName(device.id), sealBlob(JSON.stringify(snap), key))
  return snap
}

/** A downloaded profile after validation; `extraEnv` are keys outside the allow-list (never applied without a yes). */
export interface RemoteProfile extends SyncedProfile {
  extraEnv: Record<string, string>
}

/** Env that changes how programs load code: never taken from another device. */
const REMOTE_DENIED_ENV = /^(NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|PYTHONPATH|PYTHONSTARTUP|BASH_ENV|ENV|ZDOTDIR|PROMPT_COMMAND)$/i

function parseRemoteProfile(x: unknown): RemoteProfile | null {
  if (!isPlainObject(x)) return null
  if (typeof x.name !== 'string' || !NAME.test(x.name)) return null
  if (typeof x.command !== 'string' || !COMMAND.test(x.command) || /^claude(\.(cmd|ps1|exe))?$/i.test(x.command)) return null
  let configDir: string | null = null
  // Only ~/<folder>[/…]: never home itself, never inside ~/.claude (except the primary, exactly ~/.claude).
  if (
    typeof x.config_dir === 'string' &&
    /^~(\/[^/\0\r\n]+)+$/.test(x.config_dir) &&
    !x.config_dir.split('/').some((s) => s === '..' || s === '.') &&
    (x.config_dir === '~/.claude' || !x.config_dir.startsWith('~/.claude/'))
  )
    configDir = x.config_dir
  const env: Record<string, string> = {}
  const extraEnv: Record<string, string> = {}
  if (isPlainObject(x.env))
    for (const [k, v] of Object.entries(x.env)) {
      if (typeof v !== 'string' || envKeyProblem(k) || REMOTE_DENIED_ENV.test(k)) continue // never offered, even with a confirm
      if (SYNCED_ENV.has(k)) env[k] = v.slice(0, 500)
      else extraEnv[k] = v.slice(0, 500)
    }
  const account = cleanAccount(x.account)
  return { name: x.name, command: x.command, config_dir: configDir, primary: x.primary === true, skip_permissions: x.skip_permissions === true, env, extraEnv, ...(account ? { account } : {}) }
}

export interface RemoteProfilesFile {
  device: DeviceInfo
  updatedAt: string
  profiles: RemoteProfile[]
}

export async function readProfilesFiles(storage: StorageAdapter, key: Key): Promise<{ files: RemoteProfilesFile[]; errors: { name: string; error: string }[] }> {
  const files: RemoteProfilesFile[] = []
  const errors: { name: string; error: string }[] = []
  for (const e of await storage.list(SETTINGS_DIR)) {
    const m = e.name.match(PROFILES_FILE)
    if (!m || !DEVICE_ID_PATTERN.test(m[1]!)) continue
    try {
      const bytes = await storage.get(e.name)
      if (!bytes) continue
      const j = JSON.parse(openBlob(bytes, key).toString('utf8')) as Partial<ProfilesFile>
      if (j.v !== 1 || !Array.isArray(j.profiles)) throw new Error('not a profiles file')
      const name = typeof j.device?.name === 'string' ? j.device.name.slice(0, 60) : m[1]!
      files.push({ device: { id: m[1]!, name }, updatedAt: String(j.updatedAt ?? ''), profiles: j.profiles.map(parseRemoteProfile).filter((p): p is RemoteProfile => !!p) })
    } catch (err) {
      errors.push({ name: e.name, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { files, errors }
}

export interface FromOtherDevice {
  device: string // device name
  deviceId: string
  updatedAt: string
  profile: RemoteProfile
  existsHere: boolean
  /** Fields that differ from the local profile of the same name (empty when it doesn't exist here or is the same). */
  differences: string[]
  /** Env keys outside the allow-list: shown, never applied unless confirmed on this device. */
  needsConfirmation: string[]
}

/** Other devices' profiles compared with the local registry. Suggestions only. */
export function fromOtherDevices(files: RemoteProfilesFile[], local: Registry | null, selfId: string, home = os.homedir()): FromOtherDevice[] {
  const out: FromOtherDevice[] = []
  for (const f of files) {
    if (f.device.id === selfId) continue
    for (const rp of f.profiles) {
      const here = local?.profiles.find((p) => p.name === rp.name)
      const differences: string[] = []
      if (here) {
        const mine = syncedProfileOf(here, home)
        if (mine.command !== rp.command) differences.push('command')
        if (mine.config_dir !== rp.config_dir) differences.push('config_dir')
        if (mine.skip_permissions !== rp.skip_permissions) differences.push('skip_permissions')
        for (const k of [...new Set([...Object.keys(mine.env), ...Object.keys(rp.env)])].sort()) if (mine.env[k] !== rp.env[k]) differences.push(`env.${k}`)
        if (JSON.stringify(mine.account ?? null) !== JSON.stringify(rp.account ?? null) && rp.account) differences.push('account')
      }
      out.push({ device: f.device.name, deviceId: f.device.id, updatedAt: f.updatedAt, profile: rp, existsHere: !!here, differences, needsConfirmation: Object.keys(rp.extraEnv).sort() })
    }
  }
  return out
}

/**
 * A registry entry to hand to the planner for "Create here". Refuses a name that exists locally (never replaced).
 * Env outside the allow-list is added only for keys listed in `confirmEnv`.
 */
export function createHereEntry(item: FromOtherDevice, local: Registry | null, opts: { confirmEnv?: string[] } = {}): RegistryProfile {
  if (local?.profiles.some((p) => p.name === item.profile.name)) throw new Error(`A profile named "${item.profile.name}" already exists here; it is never replaced.`)
  const rp = item.profile
  const env: Record<string, string> = { ...rp.env }
  for (const k of opts.confirmEnv ?? []) if (Object.prototype.hasOwnProperty.call(rp.extraEnv, k)) env[k] = rp.extraEnv[k]!
  let configDir = `~/.claude-${rp.name}` // the suggestion when the other device's folder can't be used here
  const hasPrimary = local?.profiles.some((p) => p.primary === true || p.config_dir === '~/.claude') ?? false
  if (rp.primary && !hasPrimary) configDir = '~/.claude' // never a second primary
  else if (rp.config_dir && rp.config_dir !== '~/.claude') configDir = rp.config_dir
  return { name: rp.name, command: rp.command, config_dir: configDir, skip_permissions: rp.skip_permissions, env, ...(rp.account ? { account: rp.account } : {}) }
}

// ---- local backup + export ----

export const registryBackupDir = (cacheDir = defaultCacheDir()) => path.join(cacheDir, 'backups', 'profiles-registry')
const BACKUP_NAME = /^\d{8}T\d{9}Z(-\d+)?\.json$/
const stamp = (t: number) => new Date(t).toISOString().replace(/[-:.]/g, '')

/** Copies the registry to <cacheDir>/backups/profiles-registry/<time>.json (skipped when unchanged), keeps the last `keep`. */
export async function backupRegistry(registryText: string, opts: { cacheDir?: string; now?: number; keep?: number } = {}): Promise<{ file: string | null; removed: string[] }> {
  const dir = registryBackupDir(opts.cacheDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const existing = (await readdir(dir)).filter((n) => BACKUP_NAME.test(n)).sort()
  const last = existing[existing.length - 1]
  let file: string | null = null
  if (!last || (await readFile(path.join(dir, last), 'utf8').catch(() => null)) !== registryText) {
    let name = `${stamp(opts.now ?? Date.now())}.json`
    for (let i = 1; existing.includes(name); i++) name = `${stamp(opts.now ?? Date.now())}-${i}.json`
    file = path.join(dir, name)
    await writeFile(file, registryText, { mode: 0o600 })
    existing.push(name)
    existing.sort()
  }
  const keep = opts.keep ?? 20
  const removed = existing.slice(0, Math.max(0, existing.length - keep))
  for (const n of removed) await rm(path.join(dir, n), { force: true })
  return { file, removed }
}

export async function listRegistryBackups(cacheDir = defaultCacheDir()): Promise<{ file: string; at: string }[]> {
  const names = (await readdir(registryBackupDir(cacheDir)).catch(() => [] as string[])).filter((n) => BACKUP_NAME.test(n)).sort().reverse()
  return names.map((n) => {
    const m = n.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z/)!
    return { file: path.join(registryBackupDir(cacheDir), n), at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z` }
  })
}

/** "Export profiles": the same stripped definitions that sync uploads (no secrets, no machine paths), as JSON. */
export function exportProfiles(registry: Registry, opts: { home?: string; now?: number } = {}): string {
  const { shared, sync_mcp, profiles } = profilesSnapshot(registry, { id: 'export', name: 'export' }, opts)
  return JSON.stringify({ agentsdotsync: 'profiles', v: 1, exportedAt: new Date(opts.now ?? Date.now()).toISOString(), shared, sync_mcp, profiles }, null, 2) + '\n'
}

// ---- the sync hook + status ----

/** What the sync engine needs: the local registry (null = none, nothing uploaded) and where to keep status. */
export interface ProfilesSyncIO {
  load(): Promise<{ registry: Registry; text: string } | null>
  home?: string
  cacheDir?: string
}

export interface ProfilesSyncResult {
  uploaded: boolean
  fromOtherDevices: FromOtherDevice[]
  devices: number
  errors: { name: string; error: string }[]
}

export const profilesStatusFile = (cacheDir = defaultCacheDir()) => path.join(cacheDir, 'profiles-sync.json')

interface StatusCache {
  lastUploadAt: string | null
  devices: number
  fromOtherDevices: FromOtherDevice[]
}

/** Called by the sync engine after the files are synced: uploads ours, reads the others (suggestions only). */
export async function syncProfileDefinitions(storage: StorageAdapter, key: Key, device: DeviceInfo, io: ProfilesSyncIO, now = Date.now()): Promise<ProfilesSyncResult> {
  const local = await io.load()
  const { files, errors } = await readProfilesFiles(storage, key)
  let uploaded = false
  if (local) {
    await backupRegistry(local.text, { cacheDir: io.cacheDir, now })
    await uploadProfiles(storage, key, local.registry, device, { home: io.home, now })
    uploaded = true
  }
  const devices = new Set(files.map((f) => f.device.id))
  if (uploaded) devices.add(device.id)
  const others = fromOtherDevices(files, local?.registry ?? null, device.id, io.home)
  const prev = await readProfilesStatus(io.cacheDir)
  const status: StatusCache = { lastUploadAt: uploaded ? new Date(now).toISOString() : prev.lastUploadAt, devices: devices.size, fromOtherDevices: others }
  const file = profilesStatusFile(io.cacheDir)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(status), { mode: 0o600 })
  return { uploaded, fromOtherDevices: others, devices: devices.size, errors }
}

export async function readProfilesStatus(cacheDir?: string): Promise<StatusCache> {
  try {
    const j = JSON.parse(await readFile(profilesStatusFile(cacheDir), 'utf8')) as Partial<StatusCache>
    return { lastUploadAt: typeof j.lastUploadAt === 'string' ? j.lastUploadAt : null, devices: typeof j.devices === 'number' ? j.devices : 0, fromOtherDevices: Array.isArray(j.fromOtherDevices) ? j.fromOtherDevices : [] }
  } catch {
    return { lastUploadAt: null, devices: 0, fromOtherDevices: [] }
  }
}

/** ProfileView.backup: follows you (uploaded with cloud sync) or a local backup time; null when neither exists. */
export async function profilesBackupStatus(cacheDir?: string): Promise<{ followsYou: boolean; lastBackupAt: string | null; devices: number } | null> {
  const s = await readProfilesStatus(cacheDir)
  if (s.lastUploadAt) return { followsYou: true, lastBackupAt: s.lastUploadAt, devices: s.devices }
  const local = (await listRegistryBackups(cacheDir))[0]
  return local ? { followsYou: false, lastBackupAt: local.at, devices: 0 } : null
}

/** Default IO: ~/.claude-profiles.json under `home` (read only). */
export function registryFileIO(home = os.homedir(), cacheDir?: string): ProfilesSyncIO {
  return {
    home,
    cacheDir,
    async load() {
      let text: string
      try {
        text = await readFile(process.env.CLAUDE_PROFILES_FILE ?? path.join(home, '.claude-profiles.json'), 'utf8')
      } catch {
        return null
      }
      let j: unknown
      try {
        j = JSON.parse(text)
      } catch {
        return null // a broken registry is the doctor's business; sync just skips it
      }
      if (!isPlainObject(j) || !Array.isArray(j.profiles)) return null
      return { registry: j as unknown as Registry, text }
    },
  }
}
