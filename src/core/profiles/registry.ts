// ~/.claude-profiles.json: the claude-profiles skill's registry, read and written by the app.
// Unknown keys (top level and per profile) are kept on write. Stored strings (config_dir!) are never rewritten.

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isPrimaryConfigDir, type ProfilesEnv } from './paths.js'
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
    if (typeof q.config_dir !== 'string' || !q.config_dir) errors.push(`profiles[${i}] has no config_dir`)
    const env: Record<string, string> = {}
    if (q.env && typeof q.env === 'object') for (const [k, v] of Object.entries(q.env)) env[k] = String(v)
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
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.ads-${process.pid}-${Date.now()}.tmp`
  await writeFile(tmp, content, { mode })
  await chmod(tmp, mode).catch(() => {})
  await rename(tmp, file)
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

export function validateProfileName(name: string, reg: Registry | null, current?: string): string | null {
  if (!PROFILE_NAME_RE.test(name)) return 'Use 1–32 lowercase letters, digits or "-", starting with a letter or digit.'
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
