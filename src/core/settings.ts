// AgentsDotSync's own settings: ~/.config/agentsdotsync/settings.json. The UI remembers choices here and users set
// preferences. Missing or invalid values fall back to the defaults; unknown keys are kept so different versions of
// the tool can share the file. This is the only file AgentsDotSync writes besides its cache.
//
// Settings that widen what the tool can do (run a custom command, read another folder, show a masked value) can only
// be changed by editing the file, never through the API, so a stolen page key can't turn them on.

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { configDir } from './index-cache.js'

export const SETTINGS_VERSION = 1

export interface CustomApp {
  id: string
  label: string
  kind: 'files' | 'terminal' | 'editor'
  command: string
  args: string[] // "{path}" and "{dir}" are replaced with the target and its folder
}

export interface Settings {
  version: number
  ui: {
    theme: 'system' | 'light' | 'dark'
    lastProfile: string | null
    messageOrder: 'newest' | 'oldest'
    endedWindow: 24 | 48 | 72
    showEmptyProjects: boolean
    showDeletedPlans: boolean
    usagePeriod: 'today' | 'week' | 'month'
    plansFilter: 'all' | 'plan-mode' | 'memory' | 'project'
    hideMissingFolders: boolean
  }
  general: {
    startPage: '/' | '/usage' | '/sessions' | '/skills' | '/plans'
    openBrowser: boolean
    port: number
    clock: 'auto' | '12h' | '24h'
  }
  sessions: {
    projectsOpen: boolean
    previewRows: number
    liveRefreshSeconds: number
  }
  warnings: {
    contextNearLimit: number // percent
    planLimit: number // percent
    cleanupWarningDays: number
    toolFailure: number // percent
  }
  cost: {
    show: boolean
    adjustmentPercent: number // e.g. +10 for regional Vertex, -15 for a discount
  }
  openIn: {
    order: string[] // preferred app ids first
    hidden: string[]
    custom: CustomApp[] // file only
    readOnly: boolean // turns Open in off entirely
  }
  profiles: {
    extraFolders: string[] // file only
    hidden: string[]
    names: Record<string, string>
  }
  privacy: {
    secretFilePatterns: string[] // regular expressions on paths inside the profile, added to the built-in ones
    secretTextPatterns: string[] // regular expressions masked in any text, added to the built-in ones
    safeEnvNames: string[] // file only: env names whose values may be shown
  }
  dismissed: {
    attention: string[]
    mcpServers: string[]
    skills: string[]
  }
}

export const DEFAULTS: Settings = {
  version: SETTINGS_VERSION,
  ui: {
    theme: 'system',
    lastProfile: null,
    messageOrder: 'newest',
    endedWindow: 24,
    showEmptyProjects: false,
    showDeletedPlans: false,
    usagePeriod: 'today',
    plansFilter: 'all',
    hideMissingFolders: false,
  },
  general: { startPage: '/', openBrowser: true, port: 4417, clock: 'auto' },
  sessions: { projectsOpen: false, previewRows: 5, liveRefreshSeconds: 3 },
  warnings: { contextNearLimit: 80, planLimit: 80, cleanupWarningDays: 5, toolFailure: 5 },
  cost: { show: true, adjustmentPercent: 0 },
  openIn: { order: [], hidden: [], custom: [], readOnly: false },
  profiles: { extraFolders: [], hidden: [], names: {} },
  privacy: { secretFilePatterns: [], secretTextPatterns: [], safeEnvNames: [] },
  dismissed: { attention: [], mcpServers: [], skills: [] },
}

type Section = Exclude<keyof Settings, 'version'>
type Path = `${Section}.${string}`

/** Settings that only apply to this machine; everything else follows the user to other devices (Phase 2). */
export const MACHINE_ONLY: Path[] = ['ui.lastProfile', 'general.openBrowser', 'general.port', 'openIn.order', 'openIn.hidden', 'openIn.custom', 'profiles.extraFolders']

/** Settings that widen access: editable in the file only, never through the API. */
export const FILE_ONLY: Path[] = ['openIn.custom', 'profiles.extraFolders', 'privacy.safeEnvNames']

// ---------- validation ----------

const oneOf =
  <T>(...allowed: T[]) =>
  (v: unknown): v is T =>
    allowed.includes(v as T)
const int = (min: number, max: number) => (v: unknown): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
const bool = (v: unknown): v is boolean => typeof v === 'boolean'
const strings = (max = 200) => (v: unknown): v is string[] => Array.isArray(v) && v.length <= max && v.every((s) => typeof s === 'string' && s.length <= 500)
const validRegexes = (v: unknown): v is string[] => {
  if (!strings(100)(v)) return false
  try {
    for (const s of v) new RegExp(s)
    return true
  } catch {
    return false
  }
}
const customApps = (v: unknown): v is CustomApp[] =>
  Array.isArray(v) &&
  v.length <= 20 &&
  v.every(
    (a) =>
      a &&
      typeof a.id === 'string' &&
      /^[\w-]{1,40}$/.test(a.id) &&
      typeof a.label === 'string' &&
      ['files', 'terminal', 'editor'].includes(a.kind) &&
      typeof a.command === 'string' &&
      a.command.length > 0 &&
      strings(20)(a.args),
  )
const names = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((s) => typeof s === 'string' && s.length <= 60)

const RULES: { [S in Section]: { [K in keyof Settings[S]]: (v: unknown) => boolean } } = {
  ui: {
    theme: oneOf('system', 'light', 'dark'),
    lastProfile: (v) => v === null || (typeof v === 'string' && v.length <= 100),
    messageOrder: oneOf('newest', 'oldest'),
    endedWindow: oneOf(24, 48, 72),
    showEmptyProjects: bool,
    showDeletedPlans: bool,
    usagePeriod: oneOf('today', 'week', 'month'),
    plansFilter: oneOf('all', 'plan-mode', 'memory', 'project'),
    hideMissingFolders: bool,
  },
  general: { startPage: oneOf('/', '/usage', '/sessions', '/skills', '/plans'), openBrowser: bool, port: int(1024, 65535), clock: oneOf('auto', '12h', '24h') },
  sessions: { projectsOpen: bool, previewRows: int(1, 50), liveRefreshSeconds: int(1, 60) },
  warnings: { contextNearLimit: int(10, 100), planLimit: int(10, 100), cleanupWarningDays: int(0, 30), toolFailure: int(1, 100) },
  cost: { show: bool, adjustmentPercent: int(-90, 200) },
  openIn: { order: strings(50), hidden: strings(50), custom: customApps, readOnly: bool },
  profiles: { extraFolders: strings(20), hidden: strings(50), names },
  privacy: { secretFilePatterns: validRegexes, secretTextPatterns: validRegexes, safeEnvNames: strings(100) },
  dismissed: { attention: strings(500), mcpServers: strings(200), skills: strings(200) },
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Defaults overlaid with every valid value from `raw`; invalid values are dropped, unknown keys kept. */
export function sanitize(raw: unknown): Settings {
  const src = isObject(raw) ? raw : {}
  const out: Record<string, unknown> = { ...src, version: SETTINGS_VERSION }
  for (const section of Object.keys(RULES) as Section[]) {
    const given = isObject(src[section]) ? (src[section] as Record<string, unknown>) : {}
    const merged: Record<string, unknown> = { ...given }
    const rules = RULES[section] as Record<string, (v: unknown) => boolean>
    const defaults = DEFAULTS[section] as Record<string, unknown>
    for (const key of Object.keys(rules)) merged[key] = key in given && rules[key](given[key]) ? given[key] : structuredClone(defaults[key])
    out[section] = merged
  }
  return out as unknown as Settings
}

// ---------- file ----------

export const settingsFile = () => path.join(configDir(), 'settings.json')

let cached: { file: string; settings: Settings } | null = null

export async function loadSettings(): Promise<Settings> {
  const file = settingsFile()
  if (cached?.file === file) return cached.settings
  let raw: unknown = null
  try {
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    // missing or unreadable: defaults
  }
  const settings = sanitize(raw)
  cached = { file, settings }
  return settings
}

/** Drops the in-memory copy, e.g. after the file was edited by hand. */
export function forgetSettings() {
  cached = null
}

export class SettingsError extends Error {}

/**
 * Applies a partial update ({ section: { key: value } }) from the UI. Unknown sections or keys, invalid values and
 * file-only settings are refused as a whole; nothing is written unless everything in the patch is valid.
 */
export async function updateSettings(patch: unknown): Promise<Settings> {
  if (!isObject(patch)) throw new SettingsError('Expected an object')
  const current = await loadSettings()
  const next = structuredClone(current) as unknown as Record<string, Record<string, unknown>>
  for (const [section, values] of Object.entries(patch)) {
    const rules = (RULES as Record<string, Record<string, (v: unknown) => boolean>>)[section]
    if (!rules || !isObject(values)) throw new SettingsError(`Unknown setting section: ${section}`)
    for (const [key, value] of Object.entries(values)) {
      const name = `${section}.${key}` as Path
      if (!rules[key]) throw new SettingsError(`Unknown setting: ${name}`)
      if (FILE_ONLY.includes(name)) throw new SettingsError(`${name} can only be changed in ${settingsFile()}`)
      if (!rules[key](value)) throw new SettingsError(`Invalid value for ${name}`)
      next[section][key] = value
    }
  }
  const settings = next as unknown as Settings
  await writeSettings(settings)
  return settings
}

/** Resets the given sections to their defaults (file-only settings are kept). */
export async function resetSettings(sections: string[]): Promise<Settings> {
  const current = await loadSettings()
  const next = structuredClone(current) as unknown as Record<string, Record<string, unknown>>
  for (const section of sections) {
    if (!(section in RULES)) throw new SettingsError(`Unknown setting section: ${section}`)
    const defaults = structuredClone(DEFAULTS[section as Section]) as Record<string, unknown>
    for (const key of Object.keys(defaults)) if (!FILE_ONLY.includes(`${section}.${key}` as Path)) next[section][key] = defaults[key]
  }
  const settings = next as unknown as Settings
  await writeSettings(settings)
  return settings
}

async function writeSettings(settings: Settings) {
  const file = settingsFile()
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, file)
  cached = { file, settings }
}
