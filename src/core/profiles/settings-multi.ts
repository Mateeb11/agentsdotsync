// Settings across profiles: compare each profile's settings.json by key and plan one change for all / chosen profiles.
// Pure planner: returns a ChangeSet of `edit-json` actions (before/after per top-level key); nothing is written here.
// Rules (claude-profiles skill): each profile keeps its own settings.json (a symlinked one is refused); `set` deep-merges
// objects and replaces arrays; account env (provider, project, region, base URL, pinned models…) is per profile only and
// never written into a profile whose registry entry doesn't own it. Settings hot-reload, so open sessions only warn.

import { randomBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { liveSessions } from '../providers/claude/live.js'
import { profileFromDir } from '../providers/claude/profiles.js'
import { MASK, redactJson } from '../redact.js'
import { expandConfigDir, isPrimaryConfigDir } from './paths.js'
import type { ChangeSet, Registry, RegistryProfile } from './types.js'

// ---- small shared helpers (used by the other feature modules), built on paths.ts ----

export class ProfileFeatureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfileFeatureError'
  }
}

/** A stored path with a leading `~` / `$HOME` expanded exactly like the launcher does (paths.ts). */
export function expandHome(p: string, home = os.homedir()): string {
  return expandConfigDir(p, home)
}

/** The primary profile runs with CLAUDE_CONFIG_DIR unset: `~/.claude` (or an explicit `primary: true`). */
export function isPrimaryProfile(p: RegistryProfile, home = os.homedir()): boolean {
  if (p.primary === true) return true
  if (p.primary === false) return false
  return isPrimaryConfigDir(p.config_dir, home)
}

/** The profile's folder for reading/writing files (resolved; CLAUDE_CONFIG_DIR itself uses the exact string). */
export const configDirOf = (p: RegistryProfile, home = os.homedir()) => path.resolve(expandConfigDir(p.config_dir, home))

/** `.claude.json` is `~/.claude.json` for the primary and inside the folder for every other profile. */
export const claudeJsonOf = (p: RegistryProfile, home = os.homedir()) =>
  isPrimaryProfile(p, home) ? path.join(home, '.claude.json') : path.join(configDirOf(p, home), '.claude.json')

export function profileByName(registry: Registry, name: string): RegistryProfile {
  const p = registry.profiles.find((x) => x.name === name)
  if (!p) throw new ProfileFeatureError(`Unknown profile "${name}" (profiles: ${registry.profiles.map((x) => x.name).join(', ')})`)
  return p
}

/** Running (not stale) sessions per profile name, from each folder's sessions/<pid>.json (live.ts). */
export async function openSessionsByProfile(registry: Registry, home = os.homedir()): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const p of registry.profiles) {
    const live = await liveSessions(profileFromDir(configDirOf(p, home), home)).catch(() => [])
    out[p.name] = live.filter((s) => s.status !== 'stale').map((s) => s.sessionId)
  }
  return out
}

export const newPlanId = () => randomBytes(12).toString('hex')

/** RFC 6901 pointer from path segments. */
export const pointerOf = (segments: string[]) => (segments.length ? '/' + segments.map((s) => s.replace(/~/g, '~0').replace(/\//g, '~1')).join('/') : '')

/** Applies a ChangeSet. Injected; the default is the engine's apply (src/core/profiles/apply.ts) once it exists. */
export type ApplyActions = (changeSet: ChangeSet) => Promise<unknown>

export async function defaultApplyActions(changeSet: ChangeSet): Promise<unknown> {
  const spec = './apply.js' // not a literal import: the engine's module may not exist yet
  const mod = (await import(spec).catch(() => null)) as Record<string, unknown> | null
  const fn = mod && (mod.applyChangeSet ?? mod.applyActions ?? mod.apply)
  if (typeof fn !== 'function') throw new ProfileFeatureError('Applying profile changes is not available yet (profiles/apply.ts is missing).')
  return (fn as ApplyActions)(changeSet)
}

/** Applies a previewed plan through the engine (or an injected fake). Refused while anything blocks it. */
export async function applyPlan(plan: ChangeSet, applyActions: ApplyActions = defaultApplyActions): Promise<unknown> {
  if (plan.blockedBy.length) throw new ProfileFeatureError(`Blocked: ${plan.blockedBy.map((b) => `${b.profile} (${b.reason})`).join('; ')}`)
  return plan.actions.length ? applyActions(plan) : null
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

// ---- account keys ----

const ACCOUNT_KEY_NAMES = new Set([
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
])

const MORE_ACCOUNT_KEYS = ['ANTHROPIC_CUSTOM_HEADERS', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL']

/** Env keys that pick the account / provider / pinned models / credentials: per profile only. */
export function isAccountEnvKey(key: string): boolean {
  return (
    ACCOUNT_KEY_NAMES.has(key) ||
    MORE_ACCOUNT_KEYS.includes(key) ||
    key.startsWith('CLAUDE_CODE_USE_') ||
    /^CLAUDE_CODE_SKIP_.*_AUTH$/.test(key) ||
    key.startsWith('AWS_') ||
    /^VERTEX_REGION_/.test(key)
  )
}

/** Top-level settings.json keys that hold credentials or pick the login: per profile only, like account env. */
export const ACCOUNT_TOP_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod', 'forceLoginOrgUUID']

/** Top-level account keys a change would write or remove. */
function touchedTopAccountKeys(change: SettingsChange): string[] {
  if (change.op === 'set') return Object.keys(change.value).filter((k) => ACCOUNT_TOP_KEYS.includes(k))
  if (change.op === 'unset') {
    const p = pathOf(change.path)
    return p.length && ACCOUNT_TOP_KEYS.includes(p[0]!) ? [p[0]!] : []
  }
  return []
}

const hasMask = (v: unknown): boolean => (typeof v === 'string' ? v.includes(MASK) : Array.isArray(v) ? v.some(hasMask) : isPlainObject(v) ? Object.values(v).some(hasMask) : false)

// ---- reading + comparing ----

export interface ProfileSettingsFile {
  profile: string
  file: string
  exists: boolean
  /** settings.json is a symlink (shared between profiles): never written by this module. */
  symlink: boolean
  json: Record<string, unknown> | null
  error?: string
}

export const settingsFileOf = (p: RegistryProfile, home = os.homedir()) => path.join(configDirOf(p, home), 'settings.json')

export async function readProfileSettings(registry: Registry, opts: { home?: string } = {}): Promise<Record<string, ProfileSettingsFile>> {
  const home = opts.home ?? os.homedir()
  const out: Record<string, ProfileSettingsFile> = {}
  for (const p of registry.profiles) {
    const file = settingsFileOf(p, home)
    const entry: ProfileSettingsFile = { profile: p.name, file, exists: false, symlink: false, json: null }
    try {
      entry.symlink = (await lstat(file)).isSymbolicLink()
      entry.exists = true
      const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
      if (!isPlainObject(parsed)) throw new Error('not a JSON object')
      entry.json = parsed
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') entry.error = e instanceof Error ? e.message : String(e)
    }
    out[p.name] = entry
  }
  return out
}

export interface SettingsDiffRow {
  /** Dotted path, e.g. "permissions.allow" or "env.CLOUD_ML_REGION"; `section` is its top-level key. */
  key: string
  path: string[]
  section: string
  /** Masked value per profile; undefined = not set in that profile. */
  values: Record<string, unknown>
  differs: boolean
  missingIn: string[]
  /** An account key: expected to differ, editable per profile only. */
  account: boolean
}

/** Leaves of a settings object (arrays are leaves), as path → value. */
function leaves(obj: Record<string, unknown>, prefix: string[] = [], out = new Map<string, { path: string[]; value: unknown }>()) {
  for (const [k, v] of Object.entries(obj)) {
    const p = [...prefix, k]
    if (isPlainObject(v) && Object.keys(v).length) leaves(v, p, out)
    else out.set(JSON.stringify(p), { path: p, value: v })
  }
  return out
}

const stable = (v: unknown): string =>
  v === undefined ? 'undefined' : JSON.stringify(v, (_k, x: unknown) => (isPlainObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))

/** Diff table: every key set in any profile → masked value per profile. Equality uses the real values. */
export function compareSettings(byProfile: Record<string, Record<string, unknown> | null>): SettingsDiffRow[] {
  const names = Object.keys(byProfile)
  const raw = new Map<string, Map<string, { path: string[]; value: unknown }>>()
  const masked = new Map<string, unknown>()
  const keys = new Map<string, string[]>()
  for (const n of names) {
    const j = byProfile[n] ?? {}
    const r = leaves(j)
    raw.set(n, r)
    masked.set(n, redactJson(j))
    for (const [k, v] of r) keys.set(k, v.path)
  }
  const rows: SettingsDiffRow[] = []
  for (const [k, p] of keys) {
    const values: Record<string, unknown> = {}
    const seen = new Set<string>()
    const missingIn: string[] = []
    for (const n of names) {
      const r = raw.get(n)!.get(k)
      if (!r) missingIn.push(n)
      seen.add(stable(r?.value))
      values[n] = r ? valueAt(masked.get(n), p) : undefined
    }
    rows.push({ key: p.join('.'), path: p, section: p[0]!, values, differs: seen.size > 1, missingIn, account: p[0] === 'env' && p.length === 2 && isAccountEnvKey(p[1]!) })
  }
  return rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/** The value at `p`; where masking replaced a whole subtree (e.g. oauthAccount), that masked value. */
function valueAt(tree: unknown, p: string[]): unknown {
  let cur = tree
  for (const s of p) {
    if (!isPlainObject(cur)) return cur
    cur = cur[s]
  }
  return cur
}

// ---- planning a change ----

export type SettingsChange =
  | { op: 'set'; value: Record<string, unknown> } // deep merge objects, arrays replaced
  | { op: 'unset'; path: string[] | string } // "permissions.defaultMode" or ["permissions", "defaultMode"]
  | { op: 'addAllow'; rules: string[] } // permissions.allow union (order kept, no duplicates)

export function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return structuredClone(patch)
  const out: Record<string, unknown> = isPlainObject(base) ? structuredClone(base) : {}
  for (const [k, v] of Object.entries(patch)) out[k] = isPlainObject(v) ? deepMerge(out[k], v) : structuredClone(v)
  return out
}

const pathOf = (p: string[] | string) => (Array.isArray(p) ? p : p.replace(/^\./, '').split('.')).filter((s) => s !== '')

function unsetAt(obj: Record<string, unknown>, p: string[]): Record<string, unknown> {
  const out = structuredClone(obj)
  let cur: Record<string, unknown> = out
  for (const s of p.slice(0, -1)) {
    const next = cur[s]
    if (!isPlainObject(next)) return out
    cur = next
  }
  delete cur[p[p.length - 1]!]
  return out
}

function applyChange(doc: Record<string, unknown>, change: SettingsChange): Record<string, unknown> {
  if (change.op === 'set') return deepMerge(doc, change.value) as Record<string, unknown>
  if (change.op === 'unset') return unsetAt(doc, pathOf(change.path))
  const out = structuredClone(doc)
  const perms = isPlainObject(out.permissions) ? out.permissions : {}
  const allow = Array.isArray(perms.allow) ? [...perms.allow] : []
  for (const r of change.rules) if (!allow.some((x) => x === r)) allow.push(r)
  out.permissions = { ...perms, allow }
  return out
}

/** Env keys a change would write or remove. */
function touchedEnvKeys(change: SettingsChange): string[] {
  if (change.op === 'set') {
    const env = change.value.env
    if (env === undefined) return []
    if (!isPlainObject(env)) return ['env'] // replacing the whole env object
    return Object.keys(env)
  }
  if (change.op === 'unset') {
    const p = pathOf(change.path)
    if (p[0] !== 'env') return []
    return p.length === 1 ? ['env'] : [p[1]!]
  }
  return []
}

export interface PlanSettingsOptions {
  /** Profiles to change (default: all in the registry). */
  only?: string[]
  /** Current files (from readProfileSettings). */
  files: Record<string, ProfileSettingsFile>
  /** Open session ids per profile (openSessionsByProfile); only used for warnings. */
  openSessions?: Record<string, string[]>
  now?: number
}

export function validateChange(change: SettingsChange): void {
  if (change.op === 'set' && !isPlainObject(change.value)) throw new ProfileFeatureError('set needs a JSON object')
  if (change.op === 'set' && hasMask(change.value)) throw new ProfileFeatureError('That value is a hidden (masked) value; type the real value instead.')
  if (change.op === 'set' && isPlainObject(change.value.env) && 'CLAUDE_CONFIG_DIR' in change.value.env) throw new ProfileFeatureError('CLAUDE_CONFIG_DIR is the profile folder itself and is never set in settings.json.')
  if (change.op === 'unset' && pathOf(change.path).length === 0) throw new ProfileFeatureError('unset needs a key, e.g. permissions.defaultMode')
  if (change.op === 'addAllow' && (!Array.isArray(change.rules) || !change.rules.length || change.rules.some((r) => typeof r !== 'string' || !r.trim())))
    throw new ProfileFeatureError('addAllow needs one or more permission rules')
}

/** One change for several profiles → ChangeSet of edit-json actions (one per changed top-level key per profile). */
export function planSettingsChange(registry: Registry, change: SettingsChange, opts: PlanSettingsOptions): ChangeSet {
  validateChange(change)
  const targets = opts.only?.length ? opts.only.map((n) => profileByName(registry, n)) : registry.profiles
  if (!targets.length) throw new ProfileFeatureError('No profiles to change')

  const envKeys = touchedEnvKeys(change)
  const accountKeys = [...envKeys.filter((k) => k === 'env' || isAccountEnvKey(k)), ...touchedTopAccountKeys(change)]
  if (accountKeys.length && targets.length > 1)
    throw new ProfileFeatureError(
      `Refused: ${accountKeys.join(', ')} ${accountKeys.length > 1 ? 'are' : 'is'} account settings and differ per profile. Change ${accountKeys.length > 1 ? 'them' : 'it'} in one profile at a time.`,
    )
  // Never put another profile's env key into this one (skill rule: that would flip its running sessions' account).
  if (change.op === 'set')
    for (const t of targets) {
      const own = new Set(Object.keys(t.env ?? {}))
      const foreign = envKeys.filter((k) => k !== 'env' && !own.has(k) && registry.profiles.some((o) => o.name !== t.name && Object.prototype.hasOwnProperty.call(o.env ?? {}, k)))
      if (foreign.length) throw new ProfileFeatureError(`Refused: ${foreign.join(', ')} belongs to another profile's account; it would switch "${t.name}" to that account.`)
    }

  const cs: ChangeSet = { id: newPlanId(), title: titleOf(change, targets), actions: [], warnings: [], blockedBy: [], createdAt: opts.now ?? Date.now() }
  for (const t of targets) {
    const f = opts.files[t.name]
    if (!f) throw new ProfileFeatureError(`settings.json of "${t.name}" was not read`)
    if (f.symlink) {
      cs.blockedBy.push({ profile: t.name, reason: `settings.json is shared (a link); each profile needs its own file first.` })
      continue
    }
    if (f.error) {
      cs.blockedBy.push({ profile: t.name, reason: `settings.json can't be read: ${f.error}` })
      continue
    }
    const before = f.json ?? {}
    const after = applyChange(before, change)
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (stable(before[k]) === stable(after[k])) continue
      cs.actions.push({ kind: 'edit-json', path: f.file, pointer: pointerOf([k]), before: before[k], after: after[k], reason: `${t.name}: ${describe(change)}` })
    }
    const open = opts.openSessions?.[t.name]?.length ?? 0
    if (open && cs.actions.some((a) => a.kind === 'edit-json' && a.path === f.file))
      cs.warnings.push(`${t.name} has ${open} open session${open > 1 ? 's' : ''}; settings reload live, some changes need a restart.`)
  }
  return cs
}

function describe(change: SettingsChange): string {
  if (change.op === 'set') return `set ${Object.keys(change.value).join(', ')}`
  if (change.op === 'unset') return `remove ${pathOf(change.path).join('.')}`
  return `allow ${change.rules.join(', ')}`
}

const titleOf = (change: SettingsChange, targets: RegistryProfile[]) =>
  `Settings: ${describe(change)} in ${targets.length > 1 ? `${targets.length} profiles` : targets[0]!.name}`

/** Reads, plans and returns the ChangeSet; apply it with `applyActions` (engine) after the user saw the preview. */
export async function planSettingsAcrossProfiles(
  registry: Registry,
  change: SettingsChange,
  opts: { only?: string[]; home?: string; openSessions?: Record<string, string[]> } = {},
): Promise<ChangeSet> {
  const files = await readProfileSettings(registry, { home: opts.home })
  const openSessions = opts.openSessions ?? (await openSessionsByProfile(registry, opts.home))
  return planSettingsChange(registry, change, { only: opts.only, files, openSessions })
}
