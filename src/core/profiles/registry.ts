// ~/.claude-profiles.json: the claude-profiles skill's registry, read and written by the app.
// Unknown keys (top level and per profile) are kept on write. Stored strings (config_dir!) are never rewritten.

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expandConfigDir, isPrimaryConfigDir, normDir, pathFor, type ProfilesEnv } from './paths.js'
import type { AccountType, Registry, RegistryProfile, ShareItem } from './types.js'

export const SHARE_ITEMS: ShareItem[] = ['skills', 'agents', 'commands', 'CLAUDE.md', 'settings.local.json', 'statusline-command.sh']

/** Env keys that switch the account/provider or pin models; the only ones synced between devices without asking. */
export const KNOWN_ENV_KEYS = [
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_BEDROCK',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'AWS_REGION',
  'AWS_PROFILE',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
]

/** Env keys the profile questions (wizard / `adsync profile edit`) set from their answers; other env is kept on edit. */
export const WIZARD_ENV_KEYS = [
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_BEDROCK',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'AWS_REGION',
  'AWS_PROFILE',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
]

export class RegistryError extends Error {}

export interface ReadRegistryResult {
  path: string
  exists: boolean
  registry: Registry | null
  /** Raw file text (for byte-exact comparisons and backups). */
  text: string | null
  errors: string[]
}

export async function readRegistry(e: Pick<ProfilesEnv, 'registryPath' | 'home' | 'os'>): Promise<ReadRegistryResult> {
  let text: string
  try {
    text = await readFile(e.registryPath, 'utf8')
  } catch {
    return { path: e.registryPath, exists: false, registry: null, text: null, errors: [] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { path: e.registryPath, exists: true, registry: null, text, errors: [`${e.registryPath} is not valid JSON`] }
  }
  const { registry, errors } = validateRegistry(raw, e.home, e.os)
  return { path: e.registryPath, exists: true, registry, text, errors }
}

/** Normalises what can be normalised (missing env → {}, missing skip_permissions → false) and lists real problems. */
export function validateRegistry(raw: unknown, home: string, o: ProfilesEnv['os']): { registry: Registry | null; errors: string[] } {
  const errors: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { registry: null, errors: ['registry must be a JSON object'] }
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.profiles)) return { registry: null, errors: ['registry needs a "profiles" array'] }
  const profiles: RegistryProfile[] = []
  for (const [i, p] of (r.profiles as unknown[]).entries()) {
    if (!p || typeof p !== 'object') {
      errors.push(`profiles[${i}] is not an object`)
      continue
    }
    const q = p as Record<string, unknown>
    if (typeof q.name !== 'string' || !q.name) errors.push(`profiles[${i}] has no name`)
    else if (!PROFILE_NAME_RE.test(q.name)) errors.push(`profiles[${i}]: name "${q.name}" may only use lowercase letters, digits and "-"`)
    if (typeof q.config_dir !== 'string' || !q.config_dir) errors.push(`profiles[${i}] has no config_dir`)
    else {
      const bad = configDirProblem(q.config_dir, home, o)
      if (bad) errors.push(`profiles[${i}]: ${bad}`)
    }
    if (typeof q.command === 'string' && q.command && (!COMMAND_NAME_RE.test(q.command) || RESERVED_COMMANDS.includes(q.command.replace(WIN_EXT, '').toLowerCase())))
      errors.push(`profiles[${i}]: command "${q.command}" is not allowed`)
    const env: Record<string, string> = {}
    if (q.env && typeof q.env === 'object')
      for (const [k, v] of Object.entries(q.env)) {
        const bad = envKeyProblem(k)
        if (bad) errors.push(`profiles[${i}]: ${bad}`)
        else env[k] = String(v)
      }
    profiles.push({
      ...q,
      name: String(q.name ?? ''),
      command: typeof q.command === 'string' ? q.command : '',
      config_dir: String(q.config_dir ?? ''),
      skip_permissions: q.skip_permissions === true,
      env,
    })
  }
  const dup = (xs: string[]) => [...new Set(xs.filter((x, i) => x && xs.indexOf(x) !== i))]
  for (const n of dup(profiles.map((p) => p.name))) errors.push(`duplicate profile name: ${n}`)
  for (const c of dup(profiles.map((p) => p.command))) errors.push(`duplicate command: ${c}`)
  const dirs = profiles.filter((p) => p.config_dir).map((p) => normDir(expandConfigDir(p.config_dir, home, o), o))
  for (const d of dup(dirs)) errors.push(`two profiles use the same folder: ${d}`)
  const primaries = profiles.filter((p) => p.config_dir && isPrimaryConfigDir(p.config_dir, home, o)).length
  if (primaries > 1) errors.push(`only one profile can use ~/.claude (found ${primaries})`)
  const shared = Array.isArray(r.shared) ? (r.shared as unknown[]).filter((s): s is ShareItem => SHARE_ITEMS.includes(s as ShareItem)) : undefined
  if (Array.isArray(r.shared) && shared!.length !== r.shared.length) errors.push('"shared" has items that cannot be shared (settings.json, .claude.json, … never are)')
  const registry: Registry = { ...r, profiles }
  if (shared) registry.shared = shared
  return { registry, errors }
}

/** Stable JSON text for the registry (2-space, trailing newline). Unknown keys stay where they were. */
export function serializeRegistry(reg: Registry): string {
  return JSON.stringify(reg, null, 2) + '\n'
}

/** Atomic write, 0600. Callers that need backups/undo go through apply.ts instead. */
export async function writeRegistry(reg: Registry, e: Pick<ProfilesEnv, 'registryPath'>): Promise<void> {
  await atomicWrite(e.registryPath, serializeRegistry({ ...reg, launcher: reg.launcher ?? 'shims' }), 0o600)
}

export async function atomicWrite(file: string, content: string, mode = 0o644): Promise<void> {
  // A symlinked file (dotfiles manager): replace the real file next to itself and keep the link.
  const { lstat, readlink, realpath } = await import('node:fs/promises')
  let real = await realpath(file).catch(() => null)
  if (!real && (await lstat(file).catch(() => null))?.isSymbolicLink()) real = path.resolve(path.dirname(file), await readlink(file))
  file = real ?? file
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.ads-${process.pid}-${Date.now()}.tmp`
  await writeFile(tmp, content, { mode })
  await chmod(tmp, mode).catch(() => {})
  await rename(tmp, file)
}

/** Env keys a profile may never set: they would break the launcher, the shell or rule 1 (config_dir is its own field). */
export const DENIED_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SHELL', 'COMSPEC', 'PATHEXT']
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export function envKeyProblem(k: string): string | null {
  if (!ENV_KEY_RE.test(k)) return `env key "${k}" is not a valid variable name`
  if (DENIED_ENV_KEYS.includes(k.toUpperCase())) return k.toUpperCase() === 'CLAUDE_CONFIG_DIR' ? 'CLAUDE_CONFIG_DIR is set from config_dir, not env' : `env key "${k}" cannot be set by a profile`
  return null
}

/** A config_dir must be absolute or start at home (~, $HOME, ${HOME}; %USERPROFILE% on Windows); no other variables. */
export function configDirProblem(stored: string, home: string, o: ProfilesEnv['os']): string | null {
  if (/[\r\n\0]/.test(stored)) return `config_dir has a line break`
  const expanded = expandConfigDir(stored, home, o)
  if (/[$%`]/.test(expanded) || expanded.startsWith('~')) return `config_dir "${stored}" uses a variable that can't be expanded (use ~/… or a full path)`
  if (!pathFor(o).isAbsolute(expanded)) return `config_dir "${stored}" must be a full path or start with ~/`
  return null
}

/**
 * Can a NEW profile use this folder? Must pass configDirProblem, and must not be home itself, a filesystem root,
 * inside the primary (~/.claude), or inside / around another profile's folder.
 */
export function folderProblem(stored: string, reg: Registry | null, home: string, o: ProfilesEnv['os']): string | null {
  const basic = configDirProblem(stored, home, o)
  if (basic) return basic
  const pp = pathFor(o)
  const want = normDir(expandConfigDir(stored, home, o), o)
  const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(pp.sep) ? parent : parent + pp.sep)
  if (want === normDir(home, o) || want === normDir(pp.parse(want).root, o)) return 'Pick a folder of its own (not your home folder or a drive root).'
  const primary = normDir(pp.join(home, '.claude'), o)
  if (inside(want, primary)) return 'That folder is inside ~/.claude (the primary). Pick a folder of its own.'
  if (inside(primary, want)) return 'That folder contains ~/.claude (the primary). Pick a folder of its own.'
  for (const p of reg?.profiles ?? []) {
    if (!p.config_dir) continue
    const other = normDir(expandConfigDir(p.config_dir, home, o), o)
    if (other === want) return `Profile "${p.name}" already uses this folder.`
    if (inside(want, other) || inside(other, want)) return `That folder overlaps profile "${p.name}" (${p.config_dir}).`
  }
  return null
}

export function primaryProfile(reg: Registry | null, home: string, o: ProfilesEnv['os']): RegistryProfile | null {
  return reg?.profiles.find((p) => isPrimaryConfigDir(p.config_dir, home, o)) ?? null
}

export function findProfile(reg: Registry | null, nameOrCommand: string): RegistryProfile | null {
  return reg?.profiles.find((p) => p.name === nameOrCommand) ?? reg?.profiles.find((p) => p.command && p.command === nameOrCommand) ?? null
}

/** Every env key used by any profile: the keys the launcher clears before setting one profile's own. */
export function allEnvKeys(reg: Registry | null): string[] {
  return [...new Set((reg?.profiles ?? []).flatMap((p) => Object.keys(p.env ?? {})))].sort()
}

/** Folders never offered for adoption (registry field `ignored`, plus ADS_PROFILES_IGNORE for tests/CLI). */
export function ignoredFolders(reg: Registry | null, env: Record<string, string | undefined> = {}): string[] {
  const fromReg = Array.isArray(reg?.ignored) ? (reg!.ignored as unknown[]).filter((x): x is string => typeof x === 'string') : []
  const fromEnv = (env.ADS_PROFILES_IGNORE ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return [...new Set([...fromReg, ...fromEnv])]
}

export function accountOf(p: Pick<RegistryProfile, 'env' | 'account'>): { type: AccountType; project?: string; region?: string; awsProfile?: string } {
  if (p.account?.type) return p.account
  const env = p.env ?? {}
  if (env.CLAUDE_CODE_USE_VERTEX && env.CLAUDE_CODE_USE_VERTEX !== '0') return { type: 'vertex', project: env.ANTHROPIC_VERTEX_PROJECT_ID, region: env.CLOUD_ML_REGION }
  if (env.CLAUDE_CODE_USE_BEDROCK && env.CLAUDE_CODE_USE_BEDROCK !== '0') return { type: 'bedrock', region: env.AWS_REGION, awsProfile: env.AWS_PROFILE }
  return { type: 'claude-ai' }
}

export function modelsOf(p: Pick<RegistryProfile, 'env'>): { opus?: string; sonnet?: string; haiku?: string } {
  const e = p.env ?? {}
  const out: { opus?: string; sonnet?: string; haiku?: string } = {}
  if (e.ANTHROPIC_DEFAULT_OPUS_MODEL) out.opus = e.ANTHROPIC_DEFAULT_OPUS_MODEL
  if (e.ANTHROPIC_DEFAULT_SONNET_MODEL) out.sonnet = e.ANTHROPIC_DEFAULT_SONNET_MODEL
  if (e.ANTHROPIC_DEFAULT_HAIKU_MODEL) out.haiku = e.ANTHROPIC_DEFAULT_HAIKU_MODEL
  return out
}

// ---- names -------------------------------------------------------------------------------------------------

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const COMMAND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/
/** Never usable as a command name: the real `claude` and this app's own commands. */
export const RESERVED_COMMANDS = ['claude', 'ads', 'adsync', 'agentsdotsync']
const WIN_EXT = /\.(cmd|ps1|exe|bat|com)$/i

/** `ads <name>` subcommands; a profile can't use these names. */
export const RESERVED_PROFILE_NAMES = ['status', 'tray']

export function validateProfileName(name: string, reg: Registry | null, current?: string): string | null {
  if (!PROFILE_NAME_RE.test(name)) return 'Use 1–32 lowercase letters, digits or "-", starting with a letter or digit.'
  if (RESERVED_PROFILE_NAMES.includes(name)) return `"${name}" is an ads command (ads ${name}); pick another name.`
  if (reg?.profiles.some((p) => p.name === name && p.name !== current)) return `A profile named "${name}" already exists.`
  return null
}

export interface CommandClashContext {
  registry: Registry | null
  /** The profile being edited (its own command is not a clash). */
  current?: string
  /** Names of existing commands/aliases/functions NOT made by the app (PATH files, rc aliases, …). */
  existing: Iterable<string>
  /** Definitions being replaced on purpose (adopting `alias claude-work=…` → shim `claude-work`). */
  replacing?: Iterable<string>
}

export function validateCommandName(command: string, ctx: CommandClashContext): string | null {
  const base = command.replace(WIN_EXT, '')
  if (RESERVED_COMMANDS.includes(base.toLowerCase())) {
    return base.toLowerCase() === 'claude'
      ? 'The real "claude" command is never replaced. Pick another name, e.g. claude-<profile>.'
      : `"${base}" is AgentsDotSync's own command.`
  }
  if (WIN_EXT.test(command)) return 'Leave out the file extension; the app adds it where needed.'
  if (!COMMAND_NAME_RE.test(command)) return 'Use letters, digits, ".", "_" or "-" (start with a letter, at most 64).'
  if (ctx.registry?.profiles.some((p) => p.command === command && p.name !== ctx.current)) return `Another profile already uses "${command}".`
  const replacing = new Set(ctx.replacing ?? [])
  for (const n of ctx.existing) if (n === command && !replacing.has(n)) return `"${command}" already exists on this computer (a command, alias or function).`
  return null
}

export const suggestCommand = (name: string) => `claude-${name}`
export const suggestFolder = (name: string) => `~/.claude-${name}`
