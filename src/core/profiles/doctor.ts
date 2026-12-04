// Health of the profile setup. `diagnose` is pure over gathered facts; `doctor` gathers them (read-only).

import { existsSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { detectSetup, isAppShim, loginPresence, whichAll } from './detect.js'
import { linkStatus, loadCopies, type LinkStatus } from './links.js'
import { defaultRcFile, displayPath, expandConfigDir, isPrimaryConfigDir, pathFor, primaryDir, shimDir, type ProfilesEnv } from './paths.js'
import { ACCOUNT_ENV_KEYS, pathIsSetUp } from './plan.js'
import type { RcDefinition } from './rcparse.js'
import { accountOf, allEnvKeys, readRegistry } from './registry.js'
import { shimPaths } from './shims.js'
import type { DetectedSetup, HealthItem, Registry } from './types.js'

export interface DoctorFacts {
  registry: Registry | null
  registryErrors: string[]
  detected: DetectedSetup
  home: string
  os: ProfilesEnv['os']
  shimDir: string
  shimDirOnPath: boolean
  /** profile name → facts about its folder */
  profiles: Record<string, { dirExists: boolean; settingsIsLink: boolean; settingsEnv: Record<string, unknown> | null; apiKeyHelper?: boolean; login: boolean | null; shims: { path: string; exists: boolean; managed: boolean }[]; links: { item: string; status: LinkStatus }[] }>
  /** Every `claude` on PATH, in order, with whether the app made it. */
  claudeOnPath: { path: string; appMade: boolean }[]
  /** For each registry command: every file with that name on PATH, in order. */
  commandOnPath: Record<string, { path: string; appMade: boolean }[]>
}

const item = (level: HealthItem['level'], profile: string | null, code: string, message: string, fix?: string): HealthItem => ({ level, profile, code, message, ...(fix ? { fix } : {}) })

export function diagnose(f: DoctorFacts): HealthItem[] {
  const out: HealthItem[] = []
  const reg = f.registry
  for (const e of f.registryErrors) out.push(item('error', null, 'registry-invalid', e, 'Fix ~/.claude-profiles.json'))

  // claude-shadowed: a `claude` the app made, or one in the app's folder before the real one. Should never happen.
  const firstReal = f.claudeOnPath.findIndex((c) => !c.appMade)
  for (const [i, c] of f.claudeOnPath.entries()) {
    if (c.appMade) out.push(item('error', null, 'claude-shadowed', `${c.path} is a file named claude made by AgentsDotSync${firstReal < 0 || i < firstReal ? ', found before the real claude on PATH' : ''}`, `Delete ${c.path}`))
  }
  if (!reg) return out

  const keys = allEnvKeys(reg)
  const cmdCount = new Map<string, number>()
  for (const p of reg.profiles) if (p.command) cmdCount.set(p.command, (cmdCount.get(p.command) ?? 0) + 1)

  for (const p of reg.profiles) {
    const pf = f.profiles[p.name]
    const primary = isPrimaryConfigDir(p.config_dir, f.home, f.os)
    if (!pf) continue
    if (!pf.dirExists) out.push(item('warn', p.name, 'folder-missing', `${p.config_dir} does not exist`, p.command ? `Run ${p.command} once` : undefined))
    if (pf.settingsIsLink) out.push(item('error', p.name, 'shared-settings', 'settings.json is a link; each profile needs its own (it holds the account env)', 'Replace the link with a copy'))
    if (pf.settingsEnv) {
      // Only keys that pick the account; a model pin in settings.json is a preference, not the wrong account.
      const foreign = keys.filter((k) => ACCOUNT_ENV_KEYS.includes(k) && !(k in p.env) && k in pf.settingsEnv!)
      if (foreign.length) out.push(item(primary ? 'error' : 'warn', p.name, 'env-in-primary', `settings.json has another profile's account env: ${foreign.join(', ')} — this profile may run on the wrong account`, `Remove ${foreign.join(', ')} from ${p.name}'s settings.json`))
    }
    // The account as Claude Code sees it: the profile's env over its settings.json env; an API key needs no login.
    const env = { ...Object.fromEntries(Object.entries(pf.settingsEnv ?? {}).map(([k, v]) => [k, String(v)])), ...p.env }
    const t = accountOf({ ...p, env }).type
    const apiKey = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || pf.apiKeyHelper)
    if (pf.login === false && pf.dirExists && t === 'claude-ai' && !apiKey) out.push(item('warn', p.name, 'login-missing', 'no login found for this folder', `Run ${p.command || 'claude'} and /login`))
    if ((cmdCount.get(p.command) ?? 0) > 1) out.push(item('error', p.name, 'duplicate-command', `"${p.command}" is used by more than one profile`))

    if (p.command && reg.launcher !== 'rc') {
      const missing = pf.shims.filter((s) => !s.exists)
      if (missing.length) out.push(item('warn', p.name, 'shim-missing', `command file ${missing.map((s) => displayPath(s.path, f.home)).join(', ')} is missing`, 'Apply the profile again (adsync profile check)'))
      const foreign = pf.shims.filter((s) => s.exists && !s.managed)
      if (foreign.length) out.push(item('warn', p.name, 'duplicate-command', `${foreign.map((s) => displayPath(s.path, f.home)).join(', ')} exists but was not made by AgentsDotSync`))
      const onPathFiles = f.commandOnPath[p.command] ?? []
      const first = onPathFiles[0]
      if (first && !first.appMade && pf.shims.some((s) => s.exists && s.managed)) out.push(item('warn', p.name, 'duplicate-command', `${first.path} comes before the app's ${p.command} on PATH, so it wins`))
      for (const d of f.detected.rcDefinitions) {
        if (d.name !== p.command) continue
        if (d.kind === 'alias' || d.kind === 'function') out.push(item('warn', p.name, 'alias-shadows-shim', `${displayPath(d.file, f.home)}:${d.line} defines ${d.kind} ${d.name}, which wins over the command file in new shells`, 'Adopt it (adsync profile adopt) to comment it out'))
        if (d.kind === 'skill-block') out.push(item('warn', p.name, 'skill-block-conflict', `the claude-profiles skill's block in ${displayPath(d.file, f.home)} also defines ${d.name}; in zsh/bash its function wins over the app's command file`, "Keep one: re-run the skill's apply.sh, or remove the skill's block"))
      }
    }
    for (const l of pf.links) {
      if (l.status === 'broken' || l.status === 'wrong-link') out.push(item('error', p.name, 'broken-link', `${l.item} is ${l.status === 'broken' ? 'a broken link' : 'linked to the wrong place'}`))
      else if (l.status === 'missing' || l.status === 'own-copy') out.push(item('warn', p.name, 'broken-link', `${l.item} is meant to be shared but ${l.status === 'missing' ? 'is missing' : 'is a separate copy'}`, 'Apply the profile again'))
    }
  }
  const needShims = reg.launcher !== 'rc' && reg.profiles.some((p) => p.command)
  if (needShims && !f.shimDirOnPath) out.push(item('warn', null, 'not-on-path', `${displayPath(f.shimDir, f.home)} is not on PATH, so commands like ${reg.profiles.find((p) => p.command)?.command} aren't found`, 'Add it to PATH (the app offers this)'))
  for (const d of f.detected.rcDefinitions) {
    if (d.kind === 'export') out.push(item('warn', null, 'env-in-primary', `${displayPath(d.file, f.home)}:${d.line} exports CLAUDE_CONFIG_DIR for every shell, so plain claude isn't the primary there`))
  }
  return out
}

export async function gatherDoctorFacts(e: ProfilesEnv, detected?: DetectedSetup): Promise<DoctorFacts> {
  const r = await readRegistry(e)
  const det = detected ?? (await detectSetup(e, { registry: r.registry, quick: true }))
  const pp = pathFor(e.os)
  const profiles: DoctorFacts['profiles'] = {}
  const copies = await loadCopies(e)
  for (const p of r.registry?.profiles ?? []) {
    const dir = expandConfigDir(p.config_dir, e.home, e.os)
    const settings = pp.join(dir, 'settings.json')
    const st = await lstat(settings).catch(() => null)
    let env: Record<string, unknown> | null = null
    let apiKeyHelper = false
    try {
      const s = JSON.parse(await readFile(settings, 'utf8')) as { env?: Record<string, unknown>; apiKeyHelper?: unknown }
      env = s.env && typeof s.env === 'object' ? s.env : {}
      apiKeyHelper = typeof s.apiKeyHelper === 'string' && !!s.apiKeyHelper
    } catch {
      // missing or unreadable
    }
    const links: { item: string; status: LinkStatus }[] = []
    if (!isPrimaryConfigDir(p.config_dir, e.home, e.os)) {
      for (const it of r.registry?.shared ?? []) links.push({ item: it, status: await linkStatus(pp.join(dir, it), pp.join(primaryDir(e.home, e.os), it), e.os, copies) })
    }
    profiles[p.name] = {
      dirExists: existsSync(dir),
      settingsIsLink: !!st?.isSymbolicLink(),
      settingsEnv: env,
      apiKeyHelper,
      // The login is keyed by the exact CLAUDE_CONFIG_DIR value (null for the primary).
      login: await loginPresence(isPrimaryConfigDir(p.config_dir, e.home, e.os) ? null : dir, e),
      shims: p.command && !/^claude(\.|$)/i.test(p.command) ? shimPaths(p.command, e).map((s) => ({ path: s, exists: existsSync(s), managed: existsSync(s) && isAppShim(s) })) : [],
      links,
    }
  }
  const commandOnPath: DoctorFacts['commandOnPath'] = {}
  for (const p of r.registry?.profiles ?? []) if (p.command) commandOnPath[p.command] = whichAll(p.command, e).map((x) => ({ path: x, appMade: isAppShim(x) }))
  return {
    registry: r.registry,
    registryErrors: r.errors,
    detected: det,
    home: e.home,
    os: e.os,
    shimDir: shimDir(e),
    // Same rule as the planner: on PATH now, or the app's PATH line / user-PATH entry is in place (new shells).
    shimDirOnPath: await pathIsSetUp(e, typeof r.registry?.rc_file === 'string' && r.registry.rc_file ? expandConfigDir(r.registry.rc_file, e.home, e.os) : defaultRcFile(e)),
    profiles,
    claudeOnPath: whichAll('claude', e).map((x) => ({ path: x, appMade: isAppShim(x) })),
    commandOnPath,
  }
}

export async function doctor(e: ProfilesEnv, detected?: DetectedSetup): Promise<HealthItem[]> {
  return diagnose(await gatherDoctorFacts(e, detected))
}

export type { RcDefinition }
