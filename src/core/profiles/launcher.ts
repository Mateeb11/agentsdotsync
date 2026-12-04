// `ads <profile> [claude args…]`: the same Node code on every OS.
// 1. clears the env keys used by any profile (only those), 2. sets CLAUDE_CONFIG_DIR to the exact stored string
// (expanded like a shell would) — or unsets it for the primary, 3. sets this profile's env, 4. adds the skip flag,
// 5. repairs shared links / kept-in-step copies, 6. (optional hook, e.g. MCP sync), 7. starts the real claude
// with the terminal attached and passes through its exit code and signals.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { constants } from 'node:os'
import { loginPresence, resolveRealClaude } from './detect.js'
import { resolveProgram, runBeforeStart, splitRun, stepsFor, type StepsResult } from './before-start.js'
import { repairLinks, type RepairResult } from './links.js'
import { expandConfigDir, isPrimaryConfigDir, type ProfilesEnv } from './paths.js'
import { accountOf, allEnvKeys, envKeyProblem, findProfile } from './registry.js'
import { claudeArgs, SKIP_FLAG } from './shims.js'
import type { LaunchSpec, OS, Registry } from './types.js'

export class ProfileNotFoundError extends Error {}

export interface BuildLaunchOptions {
  home?: string
  /** Finds the real claude (default: first `claude` on PATH that isn't an app shim). */
  resolveClaude?: () => string | null
}

/** What `ads <profile>` will do. Pure apart from looking up `claude` on PATH. */
export function buildLaunch(reg: Registry, profileName: string, args: string[], env: Record<string, string | undefined>, os: OS, opts: BuildLaunchOptions = {}): LaunchSpec {
  const home = opts.home ?? env.HOME ?? env.USERPROFILE ?? ''
  const profile = findProfile(reg, profileName)
  if (!profile) throw new ProfileNotFoundError(`No profile named "${profileName}". Profiles: ${reg.profiles.map((p) => p.name).join(', ') || '(none)'}`)
  const primary = isPrimaryConfigDir(profile.config_dir, home, os)
  const problems: string[] = []
  const set: Record<string, string> = {}
  let configDir: string | null = null
  let unexpandable = false
  if (!primary) {
    configDir = expandConfigDir(profile.config_dir, home, os)
    if (/\$|%|`/.test(configDir) || configDir.startsWith('~')) {
      problems.push(`config_dir "${profile.config_dir}" has a variable the launcher can't expand; not starting (it would create a new, empty profile)`)
      unexpandable = true
    }
    set.CLAUDE_CONFIG_DIR = configDir
  }
  // Rule 1: CLAUDE_CONFIG_DIR only ever comes from config_dir (never from env), and the primary never gets it.
  for (const [k, v] of Object.entries(profile.env ?? {})) if (!envKeyProblem(k)) set[k] = v
  const unset = allEnvKeys(reg).filter((k) => !(k in set) && !envKeyProblem(k))
  if (primary) unset.unshift('CLAUDE_CONFIG_DIR')
  // Profile args go first, like the old alias did (a later flag from the user wins); only the skip flag is
  // de-duplicated, because removing single tokens would split pairs such as `--model opus`.
  const own = claudeArgs(profile).filter((a) => a !== SKIP_FLAG || !args.includes(SKIP_FLAG))
  const claude = (opts.resolveClaude ?? (() => resolveRealClaude({ os, env, home })))()
  if (!claude) problems.push('claude was not found on PATH (install Claude Code first)')
  return { profile: profile.name, primary, configDir, set, unset, args: [...own, ...args], claude, loginFound: null, problems, beforeStart: stepsFor(reg, profile), ...(unexpandable ? { unexpandable } : {}) }
}

/** The child's environment: base env minus `unset`, plus `set`. Other variables survive untouched. */
export function launchEnv(spec: Pick<LaunchSpec, 'set' | 'unset'>, base: Record<string, string | undefined>, os: OS): Record<string, string> {
  const out: Record<string, string> = {}
  const drop = new Set([...spec.unset, ...Object.keys(spec.set)].map((k) => (os === 'win32' ? k.toUpperCase() : k)))
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (drop.has(os === 'win32' ? k.toUpperCase() : k)) continue
    out[k] = v
  }
  return { ...out, ...spec.set }
}

/** `ads <profile> --check`: adds login presence and folder checks to the spec. Reads names only, never secrets. */
export async function checkLaunch(reg: Registry, spec: LaunchSpec, e: Pick<ProfilesEnv, 'home' | 'os' | 'exec'>): Promise<LaunchSpec> {
  const profile = findProfile(reg, spec.profile)!
  const out = { ...spec, problems: [...spec.problems] }
  const dir = spec.configDir ?? expandConfigDir('~/.claude', e.home, e.os)
  out.notes = existsSync(dir) ? [] : [`folder ${dir} does not exist yet (claude creates it on the first start)`]
  out.loginFound = await loginPresence(spec.configDir, e)
  const type = accountOf(profile).type
  if (out.loginFound === false && (type === 'claude-ai' || type === 'api-key')) out.problems.push(`no login for this folder yet: run ${profile.command || 'claude'} and then /login`)
  return out
}

const SECRETISH = /(key|token|secret|password|passwd|credential|auth|headers)/i

/** Human-readable --check output. Values of secret-looking keys are masked. */
export function formatSpec(spec: LaunchSpec, reg: Registry, where?: { home: string; os: OS }): string[] {
  const profile = findProfile(reg, spec.profile)
  const acct = profile ? accountOf(profile) : null
  const lines = [`Profile: ${spec.profile}${spec.primary ? ' (primary)' : ''}${profile?.command ? `  command: ${profile.command}` : ''}`]
  if (acct) lines.push(`Account: ${acct.type}${acct.project ? ` · project ${acct.project}` : ''}${acct.region ? ` · region ${acct.region}` : ''}${acct.awsProfile ? ` · AWS profile ${acct.awsProfile}` : ''}`)
  lines.push(`CLAUDE_CONFIG_DIR: ${spec.configDir === null ? '(unset — primary)' : spec.configDir}${profile && spec.configDir !== null && profile.config_dir !== spec.configDir ? `   (stored as ${profile.config_dir})` : ''}`)
  const set = Object.entries(spec.set).filter(([k]) => k !== 'CLAUDE_CONFIG_DIR')
  lines.push(`Sets: ${set.length ? set.map(([k, v]) => `${k}=${SECRETISH.test(k) ? '••••••' : v}`).join(' ') : '(nothing)'}`)
  lines.push(`Clears: ${spec.unset.length ? spec.unset.join(' ') : '(nothing)'}`)
  for (const s of spec.beforeStart ?? []) {
    const flags = [s.skipInsideSession ? 'skipped inside a session' : '', s.continueOnError ? 'failures continue' : 'failure stops the launch'].filter(Boolean).join(', ')
    const missing = where && !resolveProgram(splitRun(s.run, where.home, where.os).program, where.os, process.env) ? ' — not found, would be skipped' : ''
    lines.push(`Before start: ${s.run}  (${flags})${missing}`)
  }
  lines.push(`Runs: ${spec.claude ?? 'claude (not found)'}${spec.args.length ? ' ' + spec.args.join(' ') : ''}`)
  lines.push(`Login: ${spec.loginFound === null ? 'unknown' : spec.loginFound ? 'found' : 'not found'}`)
  for (const n of spec.notes ?? []) lines.push(`Note: ${n}`)
  for (const p of spec.problems) lines.push(`Problem: ${p}`)
  return lines
}

export interface RunLaunchOptions {
  registry: Registry
  env: Pick<ProfilesEnv, 'home' | 'os' | 'cacheDir'>
  baseEnv?: Record<string, string | undefined>
  /** Runs after link repair, before claude starts (e.g. MCP sync). Failures are reported, not fatal. */
  beforeStart?: (spec: LaunchSpec) => Promise<void>
  onNotice?: (line: string) => void
  /** For tests. */
  spawnImpl?: typeof spawn
}

/**
 * npm's `claude.cmd` only runs `node <dp0>\node_modules\…\cli.js %*`. Running that script with node directly avoids
 * cmd.exe, which would expand `%VAR%` inside arguments and cut them at line breaks. null when the file isn't such a shim.
 */
export function npmCmdTarget(cmdFile: string, text: string): string | null {
  const m = text.match(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:c|m)?js)"/i)
  if (!m) return null
  return path.win32.join(path.win32.dirname(cmdFile), m[1])
}

/** The existing script behind an npm `.cmd` shim, or null. */
function npmScriptOf(cmdFile: string): string | null {
  try {
    const target = npmCmdTarget(cmdFile, readFileSync(cmdFile, 'utf8'))
    return target && existsSync(target) ? target : null
  } catch {
    return null
  }
}

const quoteCmd = (a: string) => (/^[\w./:=@-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`)

/** Starts claude per the spec; resolves with its exit code (or the signal that ended it). */
export async function runLaunch(spec: LaunchSpec, opts: RunLaunchOptions): Promise<{ code: number | null; signal: NodeJS.Signals | null; repair: RepairResult | null; steps?: StepsResult }> {
  if (!spec.claude) throw new Error(spec.problems.join('; ') || 'claude not found')
  if (spec.unexpandable) throw new Error(spec.problems.join('; '))
  const notice = opts.onNotice ?? ((l: string) => process.stderr.write(`ads: ${l}\n`))
  let repair: RepairResult | null = null
  try {
    repair = await repairLinks(opts.registry, spec.profile, opts.env)
    for (const f of repair.repaired) notice(`re-linked ${f}`)
    for (const f of repair.copies.updated) notice(`kept in step: ${f}`)
    for (const c of repair.copies.conflicts) notice(`${c.path} and ${c.target} both changed; both kept`)
  } catch (err) {
    notice(`could not check shared items: ${(err as Error).message}`)
  }
  const env = launchEnv(spec, opts.baseEnv ?? process.env, opts.env.os)
  const steps = await runBeforeStart(spec.beforeStart ?? [], { env, home: opts.env.home, os: opts.env.os, notice })
  if (!steps.ok) return { code: 1, signal: null, repair, steps }
  if (opts.beforeStart) await opts.beforeStart(spec).catch((err: Error) => notice(`before-start step failed, continuing: ${err.message}`))

  const doSpawn = opts.spawnImpl ?? spawn
  const isWin = opts.env.os === 'win32'
  const cmdLike = isWin && /\.(cmd|bat)$/i.test(spec.claude)
  const ps1 = isWin && /\.ps1$/i.test(spec.claude)
  let child
  const viaNode = cmdLike ? npmScriptOf(spec.claude) : null
  if (cmdLike && !viaNode && spec.args.some((a) => /[%\r\n]/.test(a))) notice('claude is a .cmd file; "%" and line breaks in arguments may be changed by cmd.exe')
  if (viaNode) child = doSpawn(process.execPath, [viaNode, ...spec.args], { stdio: 'inherit', env })
  else if (ps1) child = doSpawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', spec.claude, ...spec.args], { stdio: 'inherit', env })
  else if (cmdLike) child = doSpawn([quoteCmd(spec.claude), ...spec.args.map(quoteCmd)].join(' '), { stdio: 'inherit', env, shell: true }) // .cmd needs a shell
  else child = doSpawn(spec.claude, spec.args, { stdio: 'inherit', env })

  // Ctrl+C reaches claude directly (same process group); we only stay alive so claude decides what it means.
  // Signals sent to us alone (kill, closed terminal) are passed on.
  const forward = (sig: NodeJS.Signals) => () => {
    if (sig !== 'SIGINT') child.kill(sig)
  }
  const sigs: NodeJS.Signals[] = isWin ? ['SIGINT', 'SIGBREAK' as NodeJS.Signals] : ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
  const handlers = sigs.map((s) => [s, forward(s)] as const)
  for (const [s, h] of handlers) process.on(s, h)
  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('exit', (code, signal) => resolve({ code, signal, repair, steps }))
    })
  } finally {
    for (const [s, h] of handlers) process.off(s, h)
  }
}

/** Exit this process the way the child exited (same code, or the same signal). */
export function exitLike(result: { code: number | null; signal: NodeJS.Signals | null }): never {
  if (result.signal) {
    try {
      process.kill(process.pid, result.signal) // our handlers are gone, so this ends us the same way
    } catch {
      // not deliverable on this OS: fall through to the conventional exit code
    }
    process.exit(128 + (constants.signals[result.signal] ?? 0))
  }
  process.exit(result.code ?? 1)
}

export { SKIP_FLAG }
