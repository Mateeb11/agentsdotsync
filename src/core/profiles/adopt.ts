// Adopt = same behaviour, proven first. A hand-written launcher (alias/function in an rc file) becomes a registry
// profile with the EXACT config_dir string it used, all env and flags. The old-vs-new comparison shows whether
// `ads <profile>` does the same thing; only after approval are the old rc lines commented out (never deleted).

import { readFile } from 'node:fs/promises'
import { analyzeWrapper, describeStep, sameSteps } from './before-start.js'
import { detectSetup } from './detect.js'
import { buildLaunch } from './launcher.js'
import { displayPath, expandConfigDir, isPrimaryConfigDir, normDir, type ProfilesEnv } from './paths.js'
import { planRegistry, type RcCommentRequest } from './plan.js'
import { NOT_A_LAUNCHER, type RcDefinition } from './rcparse.js'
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
  /** Adoptable, but worth knowing (e.g. the command is defined more than once). */
  warnings: string[]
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
  // "~/x" in quotes stays a literal ~ in the shell: the old launcher really used that (relative) string.
  const literalTilde = problems.some((p) => p.startsWith('CLAUDE_CONFIG_DIR:') && /quoted ~/.test(p))
  const value = configDir ? (literalTilde ? configDir : expandConfigDir(configDir, e.home, e.os)) : ''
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
  return { definition: def, profile, configDirValue: value, problems, warnings: [] }
}

/** Old launcher vs `ads <profile>`: same folder string, same env, same flags? */
export function compareAdoption(c: AdoptCandidate, desired: Registry, e: Pick<ProfilesEnv, 'home' | 'os'>, rcDefs: RcDefinition[] = []): Comparison {
  const wrapper = findWrapper(rcDefs)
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
  // Pre-launch steps: what the old command ran first (through a `claude()` wrapper) vs. the new before_start list.
  const through = wrapper && goesThroughWrapper(c.definition) ? analyzeWrapper(wrapper, e.home) : null
  const oldSteps = through?.steps ?? []
  const newSteps = spec.beforeStart ?? []
  if (!sameSteps(oldSteps, newSteps)) {
    differences.push(`pre-launch steps: old ${oldSteps.map(describeStep).join(', ') || '(none)'}, new ${newSteps.map(describeStep).join(', ') || '(none)'}`)
  } else {
    for (const s of oldSteps) notes.push(`pre-launch step kept ✓: ${describeStep(s)}${s.from ? `, from ${s.from}` : ''}`)
  }
  for (const p of through?.problems ?? []) differences.push(`claude() wrapper: ${p}`)
  if (wrapper && through) notes.push(`your \`claude\` ${wrapper.kind} (${displayPath(wrapper.file, e.home)}:${wrapper.line}) stays as is; plain claude keeps using it`)
  return { equal: differences.length === 0, differences, notes, old, new: { configDir: spec.configDir, env: newEnv, flags: spec.args, clears } }
}

/** A shell-level `claude` function/alias (not the skill's block) that wraps the real command. */
export function findWrapper(rcDefs: RcDefinition[]): RcDefinition | null {
  return rcDefs.find((d) => d.name === 'claude' && (d.kind === 'function' || d.kind === 'alias')) ?? null
}

/** An alias/function that calls plain `claude` goes through the wrapper; `command claude` / a path skips it. */
export function goesThroughWrapper(def: RcDefinition): boolean {
  return !/\bcommand\s+claude\b/.test(def.text) && !/[/\\]claude(\.exe|\.cmd)?\b/.test(def.text)
}

/** Launchers that start the primary (no CLAUDE_CONFIG_DIR, e.g. `alias claude-me="claude --dangerously-skip-permissions"`): left untouched. */
export function keptAsIs(detected: Pick<DetectedSetup, 'rcDefinitions'>): { name: string; file: string; line: number; reason: string }[] {
  return detected.rcDefinitions
    .filter((d) => (d.kind === 'alias' || d.kind === 'function') && (!d.configDir || d.problems?.includes(NOT_A_LAUNCHER)))
    .map((d) => ({
      name: d.name,
      file: d.file,
      line: d.line,
      reason:
        d.name === 'claude'
          ? 'your claude wrapper; plain claude keeps using it'
          : d.problems?.includes(NOT_A_LAUNCHER)
            ? 'sets CLAUDE_CONFIG_DIR but does not start claude (a helper); left as is'
            : 'starts the primary account (plain claude settings); works as before',
    }))
}

/** Startup files in the order a shell reads them; a later definition of the same name wins. */
const LOAD_ORDER = ['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.profile', '.bash_profile', '.bashrc', 'config.fish']
const loadRank = (file: string) => {
  const i = LOAD_ORDER.indexOf(file.split(/[/\\]/).pop() ?? '')
  return i < 0 ? LOAD_ORDER.length : i
}

/** The definition of each alias/function name the shell ends up using: the last one, in load order. */
function effectiveDefinitions(defs: RcDefinition[]): { def: RcDefinition; others: RcDefinition[] }[] {
  const byName = new Map<string, RcDefinition[]>()
  for (const d of defs) if (ADOPTABLE.includes(d.kind)) byName.set(d.name, [...(byName.get(d.name) ?? []), d])
  return [...byName.values()].map((list) => {
    const sorted = [...list].sort((a, b) => loadRank(a.file) - loadRank(b.file) || a.line - b.line)
    return { def: sorted[sorted.length - 1], others: sorted.slice(0, -1) }
  })
}

/** Unmanaged launchers to offer: adoptable, not already in the registry, folder not ignored. */
export function adoptCandidates(detected: Pick<DetectedSetup, 'rcDefinitions'>, reg: Registry | null, e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): AdoptCandidate[] {
  const ignored = new Set(ignoredFolders(reg, e.env).map((f) => normDir(expandConfigDir(f, e.home, e.os), e.os)))
  const managedDirs = new Set((reg?.profiles ?? []).map((p) => normDir(expandConfigDir(p.config_dir, e.home, e.os), e.os)))
  const managedCmds = new Set((reg?.profiles ?? []).map((p) => p.command).filter(Boolean))
  const out: AdoptCandidate[] = []
  const behaviour = (d: RcDefinition) => JSON.stringify([d.configDir, d.env, d.flags])
  for (const { def: d, others } of effectiveDefinitions(detected.rcDefinitions)) {
    if (!d.configDir || d.problems?.includes(NOT_A_LAUNCHER)) continue
    const c = profileFromDefinition(d, e, reg)
    const dir = normDir(c.configDirValue, e.os)
    if (ignored.has(dir) || isPrimaryConfigDir(d.configDir, e.home, e.os)) continue
    if (managedCmds.has(d.name) && managedDirs.has(dir)) continue
    const differ = others.filter((o) => behaviour(o) !== behaviour(d))
    if (differ.length) c.warnings.push(`${d.name} is defined ${others.length + 1} times and they differ (${differ.map((o) => `${o.file}:${o.line}`).join(', ')}); the last one, ${d.file}:${d.line}, is what your shell uses and is the one adopted`)
    out.push(c)
  }
  return out
}

export interface AdoptPlan {
  changeSet: ChangeSet
  desired: Registry
  adopted: { candidate: AdoptCandidate; comparison: Comparison }[]
  skipped: { name: string; reason: string }[]
  /** Launchers left exactly as they are (primary aliases, the claude() wrapper). */
  keptAsIs: { name: string; file: string; line: number; reason: string }[]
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
  const adoptedCands: AdoptCandidate[] = []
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
    adoptedCands.push(c)
  }

  // Carry the claude() wrapper's pre-launch steps over, so the adopted commands still run them.
  const wrapper = findWrapper(detected.rcDefinitions)
  if (wrapper && desired.before_start === undefined) {
    const steps = analyzeWrapper(wrapper, e.home).steps
    if (steps.length && adoptedCands.some((c) => goesThroughWrapper(c.definition))) desired.before_start = steps
  }
  for (const c of adoptedCands) {
    const p = desired.profiles.find((x) => x.name === c.profile.name)!
    // A launcher that bypassed the wrapper keeps bypassing it.
    if (desired.before_start?.length && !(wrapper && goesThroughWrapper(c.definition)) && p.before_start === undefined) p.before_start = []
    adopted.push({ candidate: c, comparison: compareAdoption(c, desired, e, detected.rcDefinitions) })
  }
  const title = adopted.length ? `Adopt ${adopted.map((a) => a.candidate.definition.name).join(', ')}` : 'Adopt (nothing to adopt)'
  const changeSet = await planRegistry(e, desired, { title, rcComments: comments })
  for (const a of adopted) changeSet.warnings.push(...a.candidate.warnings)
  // With nothing adopted, don't create a registry just to hold the primary (unless folders were marked ignored).
  if (!adopted.length && !opts.ignore?.length) changeSet.actions = changeSet.actions.filter((a) => a.kind !== 'write-file' || a.path !== e.registryPath)
  return { changeSet, desired, adopted, skipped, keptAsIs: keptAsIs(detected) }
}
