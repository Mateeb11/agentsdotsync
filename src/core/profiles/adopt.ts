// Adopt = same behaviour, proven first. A hand-written launcher (alias/function in an rc file) becomes a registry
// profile with the EXACT config_dir string it used, all env and flags. The old-vs-new comparison shows whether
// `ads <profile>` does the same thing; only after approval are the old rc lines commented out (never deleted).

import { readFile } from 'node:fs/promises'
import { detectSetup } from './detect.js'
import { buildLaunch } from './launcher.js'
import { displayPath, expandConfigDir, isPrimaryConfigDir, normDir, type ProfilesEnv } from './paths.js'
import { planRegistry, type RcCommentRequest } from './plan.js'
import type { RcDefinition } from './rcparse.js'
import { findProfile, ignoredFolders, PROFILE_NAME_RE, readRegistry, validateCommandName, validateProfileName } from './registry.js'
import { shimPaths, SKIP_FLAG } from './shims.js'
import type { ChangeSet, DetectedSetup, Registry, RegistryProfile } from './types.js'

export interface AdoptCandidate {
  definition: RcDefinition
  profile: RegistryProfile
  /** The CLAUDE_CONFIG_DIR value the old launcher produced (shell expansion of the stored string). */
  configDirValue: string
  /** Why it can't be adopted automatically (empty = adoptable). */
  problems: string[]
}

export interface Comparison {
  equal: boolean
  differences: string[]
  /** Behaviour around the launch that differs but isn't the account (e.g. a `claude` shell wrapper). */
  notes: string[]
  old: { configDir: string; env: Record<string, string>; flags: string[] }
  new: { configDir: string | null; env: Record<string, string>; flags: string[]; clears: string[] }
}

const ADOPTABLE: RcDefinition['kind'][] = ['alias', 'function']

function nameFor(def: RcDefinition, dir: string): string {
  const fromCommand = def.name.toLowerCase().replace(/^claude-?/, '')
  if (PROFILE_NAME_RE.test(fromCommand)) return fromCommand
  const fromDir = dir.split(/[/\\]/).pop()!.toLowerCase().replace(/^\.?claude-?/, '')
  if (PROFILE_NAME_RE.test(fromDir)) return fromDir
  return def.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 32) || 'profile'
}

/** Turns one rc definition into a registry profile; `problems` says why it can't be adopted as-is. */
export function profileFromDefinition(def: RcDefinition, e: Pick<ProfilesEnv, 'home' | 'os'>, reg: Registry | null = null): AdoptCandidate {
  const problems = [...(def.problems ?? [])]
  if (!ADOPTABLE.includes(def.kind)) problems.push(`a ${def.kind} is not a launcher`)
  if (!def.configDir) problems.push('does not set CLAUDE_CONFIG_DIR (it starts the primary; plain `claude` already does that)')
  const configDir = def.configDir ?? ''
  const value = configDir ? expandConfigDir(configDir, e.home, e.os) : ''
  if (configDir && isPrimaryConfigDir(configDir, e.home, e.os)) problems.push('points CLAUDE_CONFIG_DIR at ~/.claude; the primary must run with it unset')
  if (/^claude(\.|$)/i.test(def.name)) problems.push('is named "claude"; the real claude command is never replaced')
  const name = nameFor(def, value)
  const flags = def.flags
  const profile: RegistryProfile = {
    name,
    command: def.name,
    config_dir: configDir, // exact, as written ($HOME stays $HOME)
    skip_permissions: flags.includes(SKIP_FLAG),
    env: { ...def.env },
  }
  const other = flags.filter((f) => f !== SKIP_FLAG)
  if (other.length) profile.args = other
  const nameErr = validateProfileName(name, reg)
  if (nameErr && !findProfile(reg, name)) problems.push(`profile name "${name}": ${nameErr}`)
  return { definition: def, profile, configDirValue: value, problems }
}

/** Old launcher vs `ads <profile>`: same folder string, same env, same flags? */
export function compareAdoption(c: AdoptCandidate, desired: Registry, e: Pick<ProfilesEnv, 'home' | 'os'>, rcDefs: RcDefinition[] = []): Comparison {
  const spec = buildLaunch(desired, c.profile.name, [], { HOME: e.home }, e.os, { home: e.home, resolveClaude: () => 'claude' })
  const newEnv = { ...spec.set }
  delete newEnv.CLAUDE_CONFIG_DIR
  const old = { configDir: c.configDirValue, env: c.definition.env, flags: c.definition.flags }
  const differences: string[] = []
  if (spec.configDir !== old.configDir) differences.push(`CLAUDE_CONFIG_DIR: old "${old.configDir}", new "${spec.configDir ?? '(unset)'}"`)
  for (const k of new Set([...Object.keys(old.env), ...Object.keys(newEnv)])) {
    if (old.env[k] !== newEnv[k]) differences.push(`${k}: old ${old.env[k] === undefined ? '(not set)' : `"${old.env[k]}"`}, new ${newEnv[k] === undefined ? '(not set)' : `"${newEnv[k]}"`}`)
  }
  const a = [...old.flags].sort().join(' ')
  const b = [...spec.args].sort().join(' ')
  if (a !== b) differences.push(`flags: old "${old.flags.join(' ')}", new "${spec.args.join(' ')}"`)
  const notes: string[] = []
  const clears = spec.unset
  if (clears.length) notes.push(`new also clears ${clears.join(' ')} first, so env left over from another profile can't leak in`)
  const wrapper = rcDefs.find((d) => d.name === 'claude' && (d.kind === 'function' || d.kind === 'alias'))
  if (wrapper && !/\bcommand\s+claude\b/.test(c.definition.text)) {
    notes.push(
      `the old command ran through your \`claude\` ${wrapper.kind} (${displayPath(wrapper.file, e.home)}:${wrapper.line}); the new one starts the real claude directly, so whatever that ${wrapper.kind} does first (e.g. an MCP sync script) no longer runs for this profile`,
    )
  }
  return { equal: differences.length === 0, differences, notes, old, new: { configDir: spec.configDir, env: newEnv, flags: spec.args, clears } }
}

/** Unmanaged launchers to offer: adoptable, not already in the registry, folder not ignored. */
export function adoptCandidates(detected: Pick<DetectedSetup, 'rcDefinitions'>, reg: Registry | null, e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): AdoptCandidate[] {
  const ignored = new Set(ignoredFolders(reg, e.env).map((f) => normDir(expandConfigDir(f, e.home, e.os), e.os)))
  const managedDirs = new Set((reg?.profiles ?? []).map((p) => normDir(expandConfigDir(p.config_dir, e.home, e.os), e.os)))
  const managedCmds = new Set((reg?.profiles ?? []).map((p) => p.command).filter(Boolean))
  const out: AdoptCandidate[] = []
  const seen = new Set<string>()
  for (const d of detected.rcDefinitions) {
    if (!ADOPTABLE.includes(d.kind) || !d.configDir || seen.has(d.name)) continue
    const c = profileFromDefinition(d, e, reg)
    const dir = normDir(c.configDirValue, e.os)
    if (ignored.has(dir) || isPrimaryConfigDir(d.configDir, e.home, e.os)) continue
    if (managedCmds.has(d.name) && managedDirs.has(dir)) continue
    seen.add(d.name)
    out.push(c)
  }
  return out
}

export interface AdoptPlan {
  changeSet: ChangeSet
  desired: Registry
  adopted: { candidate: AdoptCandidate; comparison: Comparison }[]
  skipped: { name: string; reason: string }[]
}

export interface AdoptOptions {
  /** Commands to adopt (default: every adoptable one). */
  names?: string[]
  /** Folders to remember as ignored (e.g. "~/.claude-personal"); stored in the registry's `ignored` list. */
  ignore?: string[]
  /** Name of the primary profile when the registry doesn't have one yet. */
  primaryName?: string
}

/** Plans adopting the chosen launchers: registry entries, command files, PATH, old rc lines commented out. */
export async function planAdopt(e: ProfilesEnv, opts: AdoptOptions = {}): Promise<AdoptPlan> {
  const cur = await readRegistry(e)
  if (cur.errors.length && cur.exists) throw new Error(`Fix the registry first: ${cur.errors.join('; ')}`)
  const base: Registry = cur.registry ? structuredClone(cur.registry) : { launcher: 'shims', shared: [], profiles: [] }
  if (opts.ignore?.length) base.ignored = [...new Set([...(Array.isArray(base.ignored) ? (base.ignored as string[]) : []), ...opts.ignore])]
  const detected = await detectSetup(e, { registry: base, quick: true })
  const all = adoptCandidates(detected, base, e)
  const skipped: AdoptPlan['skipped'] = []
  const chosen = opts.names?.length ? all.filter((c) => opts.names!.includes(c.definition.name) || opts.names!.includes(c.profile.name)) : all
  for (const n of opts.names ?? []) if (!chosen.some((c) => c.definition.name === n || c.profile.name === n)) skipped.push({ name: n, reason: 'not found among the adoptable launchers (or its folder is ignored)' })

  const desired = base
  if (!desired.profiles.some((p) => isPrimaryConfigDir(p.config_dir, e.home, e.os))) {
    // Plain `claude` stays the primary's command; the entry has no command file of its own.
    desired.profiles.unshift({ name: opts.primaryName ?? 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} })
  }
  desired.launcher = 'shims'
  const comments: RcCommentRequest[] = []
  const adopted: AdoptPlan['adopted'] = []
  const replacing = chosen.map((c) => c.definition.name)
  const existing = new Set([...detected.pathCommands.filter((p) => !p.managedByApp).map((p) => p.name), ...detected.rcDefinitions.filter((d) => d.kind === 'alias' || d.kind === 'function').map((d) => d.name)])
  for (const c of chosen) {
    if (c.problems.length) {
      skipped.push({ name: c.definition.name, reason: c.problems.join('; ') })
      continue
    }
    const cmdErr = validateCommandName(c.profile.command, { registry: desired, current: c.profile.name, existing, replacing })
    if (cmdErr) {
      skipped.push({ name: c.definition.name, reason: cmdErr })
      continue
    }
    const at = desired.profiles.findIndex((p) => p.name === c.profile.name)
    if (at >= 0) desired.profiles[at] = { ...desired.profiles[at], ...c.profile }
    else desired.profiles.push(c.profile)
    const shim = displayPath(shimPaths(c.profile.command, e)[0], e.home)
    for (const d of detected.rcDefinitions.filter((x) => x.name === c.definition.name && ADOPTABLE.includes(x.kind))) {
      const text = (await readFile(d.file, 'utf8')).split(/\r?\n/)
      const lines: number[] = []
      for (let n = d.line; n <= (d.endLine ?? d.line); n++) lines.push(n)
      comments.push({ file: d.file, lines, text: lines.map((n) => text[n - 1]), note: shim })
    }
    adopted.push({ candidate: c, comparison: compareAdoption(c, desired, e, detected.rcDefinitions) })
  }
  const title = adopted.length ? `Adopt ${adopted.map((a) => a.candidate.definition.name).join(', ')}` : 'Adopt (nothing to adopt)'
  const changeSet = await planRegistry(e, desired, { title, rcComments: comments })
  // With nothing adopted, don't create a registry just to hold the primary (unless folders were marked ignored).
  if (!adopted.length && !opts.ignore?.length) changeSet.actions = changeSet.actions.filter((a) => a.kind !== 'write-file' || a.path !== e.registryPath)
  return { changeSet, desired, adopted, skipped }
}
