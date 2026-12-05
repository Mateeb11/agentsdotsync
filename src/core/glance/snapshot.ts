// Builds the menu bar's GlanceSnapshot from the existing modules: the profile registry (or, without one, the primary
// plus launchers found by adopt detection), live sessions, the session index (usage + recent projects), settings, and
// the background sync's status file. Read-only on agent folders, rc files and the registry; the only writes are the
// session index cache the viewer already keeps in the cache folder. No secrets: env values never leave this module
// except the account type and Vertex project.

import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { LiveSession } from '../provider.js'
import { adoptCandidates } from '../profiles/adopt.js'
import { loginPresence, readRcDefinitions } from '../profiles/detect.js'
import { diagnose, gatherDoctorFacts } from '../profiles/doctor.js'
import { displayPath, expandConfigDir, isPrimaryConfigDir, pathFor, primaryDir, profilesEnv, type ProfilesEnv } from '../profiles/paths.js'
import { accountOf, readRegistry } from '../profiles/registry.js'
import type { AccountType, DetectedSetup, HealthItem, Registry } from '../profiles/types.js'
import { liveSessions as readLiveSessions } from '../providers/claude/live.js'
import { profileFromDir } from '../providers/claude/profiles.js'
import { usageEntries } from '../providers/claude/sessions.js'
import { loadSettings, type Settings } from '../settings.js'
import { readDaemonStatus, pidAlive, type DaemonStatus } from '../sync/daemon.js'
import { ROOT_NAME } from '../sync/folder-storage.js'
import { META_FILE } from '../sync/meta.js'
import { CONTROL_SOCKET, type GlanceAttention, type GlanceProfile, type GlanceProject, type GlanceSnapshot, type GlanceSync, type TerminalId } from './types.js'
import { addSums, emptySums, sumUsage, toSpan, type UsageSums } from './usage.js'

export interface GlanceOptions {
  /** Machine access (home, PATH, exec for keychain names, cache folder); tests pass a fake home. */
  env?: ProfilesEnv
  /** Settings; default: the settings file. */
  settings?: Settings
  /** Where the daemon status, sync state and control socket live (default env.cacheDir). */
  cacheDir?: string
  now?: () => number
  /** Terminal detection (the control side provides it). */
  terminals?: () => Promise<{ available: TerminalId[]; chosen: TerminalId | null }>
  /** Is the full web UI up? */
  uiStatus?: () => Promise<{ running: boolean; url: string | null }>
  /** Who serves the snapshot (daemon or standalone `ads tray`); written into glance.json. */
  host?: 'daemon' | 'tray'
  /** Sessions open in a profile folder (default: live.ts). */
  liveSessions?: (dir: string) => Promise<LiveSession[]>
}

export const MAX_RECENT_PROJECTS = 8
const PRIMARY_NAME = 'personal'

/** A profile to show, before its sessions and usage are read. */
interface ProfileSource {
  name: string
  command: string
  startCommand: string
  primary: boolean
  managed: boolean
  dir: string // absolute folder
  configDirValue: string | null // CLAUDE_CONFIG_DIR value (null = primary): the login keychain entry depends on it
  env: Record<string, string> // launcher env (account keys); never output
  account?: { type: AccountType; project?: string }
}

interface ProfileFacts {
  loginFound: boolean | null
  settingsEnv: Record<string, string>
  apiKeyHelper: boolean
  health: HealthItem[]
}

// ---- profiles ----------------------------------------------------------------------------------------------

async function readSettingsEnv(dir: string): Promise<{ env: Record<string, string>; apiKeyHelper: boolean }> {
  try {
    const s = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as { env?: Record<string, unknown>; apiKeyHelper?: unknown }
    const env = s.env && typeof s.env === 'object' ? Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, String(v)])) : {}
    return { env, apiKeyHelper: typeof s.apiKeyHelper === 'string' && !!s.apiKeyHelper }
  } catch {
    return { env: {}, apiKeyHelper: false }
  }
}

function accountFor(src: ProfileSource, settingsEnv: Record<string, string>): GlanceProfile['account'] {
  // As Claude Code sees it: the launcher's env over the folder's settings.json env.
  const a = src.account ?? accountOf({ env: { ...settingsEnv, ...src.env } })
  return a.type === 'vertex' && a.project ? { type: a.type, project: a.project } : { type: a.type }
}

function dirExists(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/** Registry profiles (managed), or the primary plus unmanaged launchers found in rc files. */
async function profileSources(e: ProfilesEnv, reg: Registry | null, rcDefs: DetectedSetup['rcDefinitions']): Promise<ProfileSource[]> {
  if (reg) {
    const out = reg.profiles
      .filter((p) => p.name && p.config_dir)
      .map((p): ProfileSource => {
        const primary = isPrimaryConfigDir(p.config_dir, e.home, e.os)
        const dir = expandConfigDir(p.config_dir, e.home, e.os)
        return { name: p.name, command: p.command || 'claude', startCommand: `ads ${p.name}`, primary, managed: true, dir, configDirValue: primary ? null : dir, env: p.env ?? {}, account: p.account?.type ? accountOf(p) : undefined }
      })
    return out.sort((a, b) => Number(b.primary) - Number(a.primary))
  }
  const primary: ProfileSource = { name: PRIMARY_NAME, command: 'claude', startCommand: 'claude', primary: true, managed: false, dir: primaryDir(e.home, e.os), configDirValue: null, env: {} }
  const out = [primary]
  const taken = new Set([PRIMARY_NAME])
  for (const c of adoptCandidates({ rcDefinitions: rcDefs }, null, e)) {
    const name = taken.has(c.profile.name) ? c.definition.name.toLowerCase() : c.profile.name
    if (taken.has(name)) continue
    taken.add(name)
    out.push({ name, command: c.definition.name, startCommand: c.definition.name, primary: false, managed: false, dir: c.configDirValue, configDirValue: c.configDirValue, env: c.profile.env })
  }
  return [primary, ...out.slice(1).sort((a, b) => a.name.localeCompare(b.name))]
}

/** Login, settings env and health per profile: from the doctor for a registry, else checked directly. */
async function profileFacts(e: ProfilesEnv, reg: Registry | null, sources: ProfileSource[], rcDefs: DetectedSetup['rcDefinitions']): Promise<{ facts: Map<string, ProfileFacts>; general: HealthItem[] }> {
  const facts = new Map<string, ProfileFacts>()
  if (reg) {
    // The doctor only reads rc definitions from `detected`; skip the folder walk and per-folder keychain checks.
    const detected: DetectedSetup = { folders: [], rcDefinitions: rcDefs, pathCommands: [], realClaude: null, os: e.os }
    const f = await gatherDoctorFacts(e, detected)
    const health = diagnose(f)
    for (const s of sources) {
      const pf = f.profiles[s.name]
      const env = Object.fromEntries(Object.entries(pf?.settingsEnv ?? {}).map(([k, v]) => [k, String(v)]))
      facts.set(s.name, { loginFound: pf?.login ?? null, settingsEnv: env, apiKeyHelper: !!pf?.apiKeyHelper, health: health.filter((h) => h.profile === s.name) })
    }
    return { facts, general: health.filter((h) => h.profile === null) }
  }
  await Promise.all(
    sources.map(async (s) => {
      const exists = dirExists(s.dir)
      const { env, apiKeyHelper } = await readSettingsEnv(s.dir)
      const loginFound = exists ? await loginPresence(s.configDirValue, e) : null
      const health: HealthItem[] = []
      if (!exists) health.push({ level: 'warn', profile: s.name, code: 'folder-missing', message: `${displayPath(s.dir, e.home)} does not exist`, fix: `Run ${s.command} once` })
      const all = { ...env, ...s.env }
      const apiKey = !!(all.ANTHROPIC_API_KEY || all.ANTHROPIC_AUTH_TOKEN || apiKeyHelper)
      if (loginFound === false && accountFor(s, env).type === 'claude-ai' && !apiKey) health.push({ level: 'warn', profile: s.name, code: 'login-missing', message: 'no login found for this folder', fix: `Run ${s.command} and /login` })
      facts.set(s.name, { loginFound, settingsEnv: env, apiKeyHelper, health })
    }),
  )
  return { facts, general: [] }
}

/** Open sessions, recent projects and usage of one profile folder. */
async function profileActivity(dir: string, now: number, live: (dir: string) => Promise<LiveSession[]>, home: string) {
  if (!dirExists(dir)) return { open: [] as LiveSession[], recent: [] as GlanceProject[], lastUsed: null as number | null, usage: { today: emptySums(), week: emptySums() } }
  const profile = profileFromDir(dir, home)
  const [open, entries] = await Promise.all([live(dir).then((l) => l.filter((s) => s.status !== 'stale')).catch(() => [] as LiveSession[]), usageEntries(profile).catch(() => [])])

  let lastUsed: number | null = null
  const byCwd = new Map<string, number>()
  for (const { summary: s } of entries) {
    const at = s.lastAt ?? s.mtimeMs
    if (lastUsed === null || at > lastUsed) lastUsed = at
    if (s.cwd && at > (byCwd.get(s.cwd) ?? -1)) byCwd.set(s.cwd, at)
  }
  for (const s of open) {
    const at = s.statusUpdatedAt ?? s.startedAt
    if (at && (lastUsed === null || at > lastUsed)) lastUsed = at
  }
  const recent: GlanceProject[] = []
  for (const [p, at] of [...byCwd].sort((a, b) => b[1] - a[1])) {
    if (recent.length >= MAX_RECENT_PROJECTS) break
    if (!dirExists(p)) continue
    recent.push({ path: p, name: path.basename(p) || p, lastUsed: at })
  }
  return { open, recent, lastUsed, usage: sumUsage(entries, now) }
}

// ---- sync --------------------------------------------------------------------------------------------------

/** Newest successful sync of this device from the engine's per-profile state files (works without the daemon). */
async function lastSyncFromState(cacheDir: string, folder: string): Promise<string | null> {
  try {
    const meta = JSON.parse(await readFile(path.join(folder, ROOT_NAME, META_FILE), 'utf8')) as { folderId?: unknown }
    if (typeof meta.folderId !== 'string') return null
    const dev = (await readFile(path.join(cacheDir, 'device-id'), 'utf8').catch(() => '')).trim()
    const prefix = `sync-${meta.folderId}-`
    let last: string | null = null
    for (const f of await readdir(cacheDir).catch(() => [] as string[])) {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) continue
      const s = JSON.parse(await readFile(path.join(cacheDir, f), 'utf8').catch(() => '{}')) as { lastSyncAt?: unknown; deviceId?: unknown }
      if (typeof s.lastSyncAt === 'string' && (!dev || s.deviceId === dev) && (!last || s.lastSyncAt > last)) last = s.lastSyncAt
    }
    return last
  } catch {
    return null
  }
}

/** Sync state from settings, the folder's meta.json (by name) and the daemon's status file. */
export async function glanceSync(settings: Settings, cacheDir: string): Promise<{ sync: GlanceSync; paused: string | null; locked: boolean }> {
  const { mode, folder } = settings.cloud
  // Set up = the folder has AgentsDotSync's meta.json. Checked by name only: opening FolderStorage would create its root.
  const configured = mode === 'folder' && !!folder && path.isAbsolute(folder) && existsSync(path.join(folder, ROOT_NAME, META_FILE))
  const status: DaemonStatus | null = await readDaemonStatus(cacheDir)
  const daemonRunning = !!status && !status.stoppedAt && pidAlive(status.pid)
  const na = status?.needsAttention
  const conflicts = na?.conflicts ?? 0
  const errors = [...(na?.errors ?? [])]
  const lastRun = status?.lastRun ?? null
  if (lastRun?.outcome === 'error' && lastRun.message && !errors.includes(lastRun.message)) errors.push(lastRun.message)
  const lastFromState = configured ? await lastSyncFromState(cacheDir, folder) : null
  const lastRunAt = [lastRun?.at ?? null, lastFromState].filter((x): x is string => !!x).sort().pop() ?? null
  let state: GlanceSync['state'] = 'idle'
  if (!configured) state = 'off'
  else if (daemonRunning && status!.state === 'syncing') state = 'syncing'
  else if (conflicts > 0 || lastRun?.outcome === 'conflicts') state = 'conflicts'
  else if (errors.length || lastRun?.outcome === 'error' || lastRun?.outcome === 'duplicate-device') state = 'error'
  // Background sync switched off (menu "Pause sync" sets cloud.autoSync = false) or paused by the daemon itself.
  else if (settings.cloud.autoSync === false || na?.paused || lastRun?.outcome === 'paused') state = 'paused'
  const sync: GlanceSync = {
    configured,
    state,
    daemonRunning,
    lastRunAt,
    lastOutcome: lastRun?.outcome ?? (lastFromState ? 'applied' : null),
    lastAppliedAt: status?.lastApplied ?? lastFromState,
    nextRunAt: daemonRunning ? (status!.nextRun ?? null) : null,
    conflicts,
    errors,
  }
  return { sync, paused: na?.paused ?? null, locked: !!na?.locked }
}

function syncAttention(sync: GlanceSync, status: { locked: boolean; paused: string | null }): GlanceAttention[] {
  if (!sync.configured) return []
  const out: GlanceAttention[] = []
  if (sync.conflicts > 0) out.push({ level: 'warn', kind: 'sync-conflicts', message: `${sync.conflicts} sync conflict${sync.conflicts === 1 ? '' : 's'} need${sync.conflicts === 1 ? 's' : ''} a decision.`, page: '/sync' })
  else if (sync.state === 'conflicts') out.push({ level: 'warn', kind: 'sync-conflicts', message: 'Sync has conflicts that need a decision.', page: '/sync' })
  if (status.paused) out.push({ level: 'warn', kind: 'sync-paused', message: status.paused, page: '/sync' })
  if (status.locked) out.push({ level: 'warn', kind: 'sync-locked', message: 'Sync is encrypted and this computer has no key yet.', page: '/sync' })
  if (sync.lastOutcome === 'duplicate-device') out.push({ level: 'error', kind: 'sync-error', message: 'Another computer is writing this device’s sync list (same device id).', page: '/sync' })
  for (const m of sync.errors) out.push({ level: 'error', kind: 'sync-error', message: m, page: '/sync' })
  return out
}

// ---- snapshot ----------------------------------------------------------------------------------------------

const ATTENTION_CODES: Record<string, string> = { 'login-missing': 'login-missing', 'shim-missing': 'command-missing', 'folder-missing': 'folder-missing' }

export async function buildGlanceSnapshot(opts: GlanceOptions = {}): Promise<GlanceSnapshot> {
  const e = opts.env ?? profilesEnv()
  const now = (opts.now ?? e.now)()
  const cacheDir = opts.cacheDir ?? e.cacheDir
  const settings = opts.settings ?? (await loadSettings())
  const live = opts.liveSessions ?? ((dir: string) => readLiveSessions(profileFromDir(dir, e.home)))

  const r = await readRegistry(e)
  const reg = r.registry
  const rcDefs = await readRcDefinitions(e)
  const sources = await profileSources(e, reg, rcDefs)
  const [{ facts, general }, activity, { sync, paused, locked }, terminals, ui] = await Promise.all([
    profileFacts(e, reg, sources, rcDefs),
    Promise.all(sources.map((s) => profileActivity(s.dir, now, live, e.home))),
    glanceSync(settings, cacheDir),
    opts.terminals ? opts.terminals().catch(() => ({ available: [], chosen: null })) : Promise.resolve({ available: [] as TerminalId[], chosen: null }),
    opts.uiStatus ? opts.uiStatus().catch(() => ({ running: false, url: null })) : Promise.resolve({ running: false, url: null }),
  ])

  const cost = settings.cost
  const total = { today: emptySums(), week: emptySums() }
  const attention: GlanceAttention[] = []
  const profiles: GlanceProfile[] = sources.map((s, i) => {
    const a = activity[i]
    const f = facts.get(s.name)!
    addSums(total.today, a.usage.today)
    addSums(total.week, a.usage.week)
    const level = f.health.some((h) => h.level === 'error') ? 'error' : f.health.length ? 'warn' : 'ok'
    for (const h of f.health) {
      if (h.level === 'error') attention.push({ level: 'error', kind: 'profile-health', message: h.message, profile: s.name, page: '/profiles' })
      else if (ATTENTION_CODES[h.code]) attention.push({ level: 'warn', kind: ATTENTION_CODES[h.code], message: h.message, profile: s.name, page: '/profiles' })
    }
    return {
      name: s.name,
      command: s.command,
      primary: s.primary,
      managed: s.managed,
      startCommand: s.startCommand,
      configDir: displayPath(s.dir, e.home),
      account: accountFor(s, f.settingsEnv),
      openSessions: a.open.length,
      openProjects: [...new Set(a.open.map((x) => (x.cwd ? pathFor(e.os).basename(x.cwd) : null)).filter((x): x is string => !!x))],
      lastUsed: a.lastUsed,
      loginFound: f.loginFound,
      health: level,
      recentProjects: a.recent,
      today: toSpan(a.usage.today, cost),
      week: toSpan(a.usage.week, cost),
    }
  })
  for (const h of general) if (h.level === 'error') attention.push({ level: 'error', kind: 'profile-health', message: h.message, page: '/profiles' })

  // Launchers that AgentsDotSync could manage (unmanaged ones without a registry are all of them).
  const adoptable = reg ? adoptCandidates({ rcDefinitions: rcDefs }, reg, e) : sources.filter((s) => !s.managed && !s.primary)
  if (adoptable.length) {
    const names = adoptable.map((c) => ('definition' in c ? c.definition.name : c.command))
    attention.push({ level: 'warn', kind: 'adopt-available', message: `${names.join(', ')} can be managed by AgentsDotSync (adsync profile adopt).`, page: '/profiles' })
  }
  attention.unshift(...syncAttention(sync, { locked, paused }))
  attention.sort((a, b) => Number(b.level === 'error') - Number(a.level === 'error'))

  return {
    version: 2,
    generatedAt: new Date(now).toISOString(),
    pid: process.pid,
    socket: path.join(cacheDir, CONTROL_SOCKET),
    device: settings.cloud.deviceName || os.hostname().split('.')[0] || 'This computer',
    profiles,
    sync,
    usage: { today: toSpan(total.today, cost), week: toSpan(total.week, cost), showCost: cost.show },
    attention,
    terminals,
    ui,
    ...(opts.host ? { host: opts.host } : {}),
  }
}
