// Command files ("shims") in an app-owned folder: `claude-work` runs `ads work` when AgentsDotSync is installed,
// and otherwise starts `claude` directly with the same baked-in settings, so it keeps working without the app.
// A shim is never named `claude` and the shim folder is only ever appended to PATH, so the real `claude` is
// never shadowed.

import { SHIM_MARKER } from './detect.js'
import { expandConfigDir, isPrimaryConfigDir, onPath, pathFor, shimDir, type ProfilesEnv } from './paths.js'
import { allEnvKeys, COMMAND_NAME_RE, envKeyProblem, PROFILE_NAME_RE } from './registry.js'
import { stepsFor } from './before-start.js'
import { PATH_MARKER, shellWords } from './rcparse.js'
import type { Action, BeforeStartStep, OS, Registry, RegistryProfile } from './types.js'

export { SHIM_MARKER, shimDir }

export const SKIP_FLAG = '--dangerously-skip-permissions'

export class ShimNameError extends Error {}

/** Throws for anything that would be the `claude` command itself (any case, any Windows extension). */
export function assertNotClaude(fileOrName: string) {
  const base = fileOrName.split(/[/\\]/).pop()!.replace(/\.(cmd|ps1|exe|bat|com)$/i, '')
  if (base.toLowerCase() === 'claude') throw new ShimNameError(`Refusing to create a command named "${base}": the real claude is never shadowed.`)
}

/** Extra claude arguments stored on an adopted profile (`args` field), besides the skip flag. */
export function extraArgs(p: RegistryProfile): string[] {
  return Array.isArray(p.args) ? (p.args as unknown[]).filter((a): a is string => typeof a === 'string' && a !== SKIP_FLAG) : []
}

export function claudeArgs(p: RegistryProfile): string[] {
  return [...(p.skip_permissions ? [SKIP_FLAG] : []), ...extraArgs(p)]
}

export interface ShimFile {
  path: string
  content: string
  mode: number
}

/** Splits a stored config_dir into "starts at home?" + the exact rest, so every shell rebuilds the same string. Same rule as expandConfigDir. */
function splitHome(stored: string, o: OS): { home: boolean; rest: string } {
  const marker = '\u0000HOME\u0000'
  const expanded = expandConfigDir(stored, marker, o)
  return expanded.startsWith(marker) ? { home: true, rest: expanded.slice(marker.length) } : { home: false, rest: stored }
}

const shSingle = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const shDouble = (s: string) => s.replace(/(["\\$`])/g, '\\$1')
const psSingle = (s: string) => `'${s.replace(/'/g, "''")}'`
const cmdValue = (s: string) => s.replace(/%/g, '%%').replace(/"/g, '')

function shConfigDir(stored: string): string {
  const { home, rest } = splitHome(stored, 'linux')
  return home ? `"$HOME${shDouble(rest)}"` : shSingle(rest)
}

export function shimPaths(command: string, e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): string[] {
  const p = pathFor(e.os)
  const dir = shimDir(e)
  // Windows: only a .cmd — it works from cmd and PowerShell; a .ps1 would win in PowerShell and the default
  // "Restricted" execution policy refuses to run it.
  return e.os === 'win32' ? [p.join(dir, `${command}.cmd`)] : [p.join(dir, command)]
}

/** The command file(s) for one profile on this OS. */
export function shimFiles(reg: Registry, profile: RegistryProfile, e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): ShimFile[] {
  if (!profile.command) return []
  assertNotClaude(profile.command)
  if (!PROFILE_NAME_RE.test(profile.name)) throw new ShimNameError(`Profile name "${profile.name}" can't be used in a command file.`)
  if (!COMMAND_NAME_RE.test(profile.command)) throw new ShimNameError(`Command "${profile.command}" can't be used as a file name.`)
  for (const k of Object.keys(profile.env)) if (envKeyProblem(k)) throw new ShimNameError(envKeyProblem(k)!)
  const primary = isPrimaryConfigDir(profile.config_dir, e.home, e.os)
  const keys = allEnvKeys(reg).filter((k) => !(k in profile.env) && !envKeyProblem(k))
  const args = claudeArgs(profile)
  const files = shimPaths(profile.command, e)
  for (const f of files) assertNotClaude(f)
  const steps = stepsFor(reg, profile)
  if (e.os !== 'win32') return [{ path: files[0], content: shContent(profile, primary, keys, args, steps), mode: 0o755 }]
  return [{ path: files[0], content: cmdContent(profile, primary, keys, args, steps), mode: 0o644 }]
}

function header(profile: RegistryProfile, comment: string): string[] {
  return [`${comment} ${SHIM_MARKER} — profile "${profile.name}". Change it with: adsync profile edit ${profile.name}`]
}

/** One pre-launch step as sh: same checks as the launcher (inside-session skip, executable test, message on failure). */
const shWord = (w: string) => {
  const { home, rest } = splitHome(w, 'linux')
  return home ? `"$HOME${shDouble(rest)}"` : shSingle(rest)
}

function shStep(s: BeforeStartStep, label: string): string {
  const words = shellWords(s.run).map((w) => w.value)
  const prog = shWord(words[0] ?? '')
  const run = [prog, ...words.slice(1).map(shWord)].join(' ')
  const found = /\//.test(words[0] ?? '') ? `[ -x ${prog} ]` : `command -v ${prog} >/dev/null 2>&1`
  const tests = [...(s.skipInsideSession ? ['[ -z "${CLAUDECODE:-}" ]'] : []), found].join(' && ')
  const onFail = s.continueOnError ? `echo ${shSingle(`${label}: pre-launch step failed, continuing`)} >&2` : `{ echo ${shSingle(`${label}: pre-launch step failed`)} >&2; exit 1; }`
  return `if ${tests}; then ${run} || ${onFail}; fi`
}

const cmdWord = (w: string) => {
  const { home, rest } = splitHome(w, 'win32')
  return `"${home ? '%USERPROFILE%' : ''}${cmdValue(rest)}"`
}

function cmdStep(s: BeforeStartStep, label: string): string {
  const words = shellWords(s.run, 'powershell').map((w) => w.value)
  const first = words[0] ?? ''
  const prog = cmdWord(first)
  const args = words.slice(1).map(cmdWord)
  const run = /\.ps1$/i.test(first) ? ['powershell.exe -NoProfile -ExecutionPolicy Bypass -File', prog, ...args].join(' ') : ['call', prog, ...args].join(' ')
  const found = /[\\/]/.test(first) ? `if exist ${prog}` : `where ${prog} >nul 2>nul &&`
  const onFail = s.continueOnError ? `echo ${label}: pre-launch step failed, continuing 1>&2` : `(echo ${label}: pre-launch step failed 1>&2 & exit /b 1)`
  return `${s.skipInsideSession ? 'if not defined CLAUDECODE ' : ''}${found} ${run} || ${onFail}`
}

function shContent(profile: RegistryProfile, primary: boolean, clear: string[], args: string[], steps: BeforeStartStep[]): string {
  const lines = ['#!/bin/sh', ...header(profile, '#')]
  lines.push(`if command -v ads >/dev/null 2>&1; then exec ads ${shSingle(profile.name)} "$@"; fi`)
  lines.push('# AgentsDotSync is not installed: start claude directly with the same settings.')
  const unset = [...clear, ...(primary ? ['CLAUDE_CONFIG_DIR'] : [])]
  if (unset.length) lines.push(`unset ${unset.join(' ')}`)
  if (!primary) lines.push(`export CLAUDE_CONFIG_DIR=${shConfigDir(profile.config_dir)}`)
  for (const [k, v] of Object.entries(profile.env)) lines.push(`export ${k}=${shSingle(v)}`)
  for (const st of steps) lines.push(shStep(st, profile.command))
  lines.push(`exec claude${args.map((a) => ' ' + shSingle(a)).join('')} "$@"`)
  return lines.join('\n') + '\n'
}

function cmdContent(profile: RegistryProfile, primary: boolean, clear: string[], args: string[], steps: BeforeStartStep[]): string {
  const lines = ['@echo off', ...header(profile, 'rem'), 'setlocal']
  // No ( … ) block: cmd expands %ERRORLEVEL% when it reads a block, which would hide claude's exit code.
  lines.push('where ads >nul 2>nul || goto noads', `call ads ${profile.name} %*`, 'exit /b %ERRORLEVEL%', ':noads')
  lines.push('rem AgentsDotSync is not installed: start claude directly with the same settings.')
  for (const k of [...clear, ...(primary ? ['CLAUDE_CONFIG_DIR'] : [])]) lines.push(`set "${k}="`)
  if (!primary) {
    const { home, rest } = splitHome(profile.config_dir, 'win32')
    lines.push(`set "CLAUDE_CONFIG_DIR=${home ? '%USERPROFILE%' : ''}${cmdValue(rest)}"`)
  }
  for (const [k, v] of Object.entries(profile.env)) lines.push(`set "${k}=${cmdValue(v)}"`)
  for (const st of steps) lines.push(cmdStep(st, profile.command))
  lines.push(`call claude${args.map((a) => ` "${cmdValue(a)}"`).join('')} %*`)
  lines.push('exit /b %ERRORLEVEL%')
  return lines.join('\r\n') + '\r\n'
}

/** What the fallback path of a shim would set: used by tests to prove it matches the launcher. */
export function fallbackConfigDir(profile: RegistryProfile, home: string, o: OS): string | null {
  return isPrimaryConfigDir(profile.config_dir, home, o) ? null : expandConfigDir(profile.config_dir, home, o)
}

// ---- PATH --------------------------------------------------------------------------------------------------

/** The one marked rc line that appends the shim folder to PATH (appended, never prepended). */
export function pathRcLine(dir: string, home: string, rcFile: string): string {
  const d = dir.startsWith(home + '/') ? `$HOME/${dir.slice(home.length + 1)}` : dir
  if (rcFile.endsWith('.fish')) return `set -gx PATH $PATH ${d.replace(/ /g, '\\ ')}  ${PATH_MARKER}`
  return `export PATH="$PATH:${shDouble(d).replace(/\\\$HOME/, '$HOME')}"  ${PATH_MARKER}`
}

/** PATH action for the shim folder: nothing when it's already there, else an rc line (macOS/Linux) or user PATH. */
export function pathEntryAction(e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>, rcFile: string | null): Extract<Action, { kind: 'path-entry' }> {
  const dir = shimDir(e)
  if (onPath(dir, e)) return { kind: 'path-entry', os: e.os, dir, how: 'already' }
  if (e.os === 'win32' || !rcFile) return { kind: 'path-entry', os: e.os, dir, how: 'user-path' }
  return { kind: 'path-entry', os: e.os, dir, how: 'rc-line', file: rcFile, line: pathRcLine(dir, e.home, rcFile) }
}

/**
 * Windows user PATH (HKCU\Environment\Path), read and written raw: `%VAR%` entries stay unexpanded and the value stays
 * REG_EXPAND_SZ. Returns the previous value for undo.
 */
export async function readUserPath(e: Pick<ProfilesEnv, 'exec'>): Promise<string> {
  const ps = "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); if ($k) { [Console]::Out.Write($k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)) }"
  const r = await e.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])
  if (r.code !== 0) throw new Error(`Could not read the user PATH: ${r.stderr.trim() || r.code}`)
  return r.stdout.replace(/\r?\n$/, '')
}

export async function writeUserPath(value: string, e: Pick<ProfilesEnv, 'exec'>): Promise<void> {
  // Writing through the registry keeps REG_EXPAND_SZ; touching a dummy user variable afterwards makes Windows
  // broadcast the change so new terminals see it.
  const ps = [
    "$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    `$k.SetValue('Path', ${psSingle(value)}, [Microsoft.Win32.RegistryValueKind]::ExpandString)`,
    '$k.Close()',
    "[Environment]::SetEnvironmentVariable('AGENTSDOTSYNC_PATH_REFRESH', '1', 'User')",
    "[Environment]::SetEnvironmentVariable('AGENTSDOTSYNC_PATH_REFRESH', $null, 'User')",
  ].join('; ')
  const r = await e.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])
  if (r.code !== 0) throw new Error(`Could not set the user PATH: ${r.stderr.trim() || r.code}`)
}

/** Appends `dir` to the user PATH unless present (other entries kept byte for byte). Returns the old value (null when nothing changed). */
export async function appendUserPath(dir: string, e: Pick<ProfilesEnv, 'exec'>): Promise<string | null> {
  const old = await readUserPath(e)
  const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase()
  if (old.split(';').some((p) => norm(p) === norm(dir))) return null
  await writeUserPath(old === '' ? dir : old.endsWith(';') ? old + dir : `${old};${dir}`, e)
  return old
}
