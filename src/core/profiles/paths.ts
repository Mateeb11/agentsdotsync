// Where things live, per OS, and how a stored config_dir string becomes the exact value Claude Code sees.
// Everything that touches the machine (home, PATH, env, exec) goes through ProfilesEnv so tests never touch
// the real home, rc files, PATH, registry or keychain.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cacheDir } from '../index-cache.js'
import type { OS } from './types.js'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}
export type ExecFn = (cmd: string, args: string[], opts?: { input?: string }) => Promise<ExecResult>

export interface ProfilesEnv {
  home: string
  os: OS
  /** The process environment (PATH, SHELL, LOCALAPPDATA, …). Never mutated. */
  env: Record<string, string | undefined>
  exec: ExecFn
  cacheDir: string
  registryPath: string
  now: () => number
}

export const realExec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      // A non-zero exit puts the number in err.code; spawn failures (ENOENT, …) put a string there.
      const errCode = (err as { code?: unknown } | null)?.code
      const code = !err ? 0 : typeof errCode === 'number' ? errCode : 127
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    if (opts?.input !== undefined) child.stdin?.end(opts.input)
  })

export function currentOS(): OS {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

/** The real machine, unless overridden (tests pass a fake home, PATH and exec). */
export function profilesEnv(over: Partial<ProfilesEnv> = {}): ProfilesEnv {
  const home = over.home ?? os.homedir()
  const env = over.env ?? process.env
  return {
    home,
    os: over.os ?? currentOS(),
    env,
    exec: over.exec ?? realExec,
    cacheDir: over.cacheDir ?? cacheDir(),
    registryPath: over.registryPath ?? env.CLAUDE_PROFILES_FILE ?? path.join(home, '.claude-profiles.json'),
    now: over.now ?? Date.now,
  }
}

export const pathFor = (o: OS) => (o === 'win32' ? path.win32 : path.posix)

/**
 * The exact string a shell would hand to Claude Code for a stored config_dir. Only a leading `~`, `$HOME`,
 * `${HOME}` (and on Windows `%USERPROFILE%`, `$env:USERPROFILE`) is replaced; the rest is kept byte for byte
 * (no normalising, no trailing-slash trimming) because the login keychain entry is derived from this string.
 */
export function expandConfigDir(stored: string, home: string, o: OS = currentOS()): string {
  const prefixes = ['${HOME}', '$HOME', ...(o === 'win32' ? ['%USERPROFILE%', '$env:USERPROFILE', '${env:USERPROFILE}'] : [])]
  if (stored === '~') return home
  if (stored.startsWith('~/') || (o === 'win32' && stored.startsWith('~\\'))) return home + stored.slice(1)
  for (const p of prefixes) {
    if (stored === p) return home
    if (stored.startsWith(p + '/') || (o === 'win32' && stored.startsWith(p + '\\'))) return home + stored.slice(p.length)
  }
  return stored
}

/** Comparable form of a directory (for "is this the same folder", never for CLAUDE_CONFIG_DIR). */
export function normDir(p: string, o: OS = currentOS()): string {
  const pp = pathFor(o)
  const n = pp.resolve(p)
  return o === 'win32' ? n.toLowerCase() : n
}

export function primaryDir(home: string, o: OS = currentOS()): string {
  return pathFor(o).join(home, '.claude')
}

/**
 * Do two paths name the same folder? Same file (dev + inode) when both exist; otherwise the real parent folder +
 * name, case-insensitive on macOS/Windows. Only for "same folder?" checks, never for the CLAUDE_CONFIG_DIR value.
 */
export function sameDir(a: string, b: string, o: OS = currentOS()): boolean {
  const na = normDir(a, o)
  const nb = normDir(b, o)
  if (na === nb) return true
  const local = o === currentOS()
  if (local) {
    const sa = statSync(na, { throwIfNoEntry: false })
    const sb = statSync(nb, { throwIfNoEntry: false })
    if (sa && sb) return sa.dev === sb.dev && sa.ino === sb.ino
  }
  const pp = pathFor(o)
  const real = (p: string) => {
    if (!local) return p
    try {
      return pp.join(realpathSync.native(pp.dirname(p)), pp.basename(p))
    } catch {
      return p
    }
  }
  const ra = real(na)
  const rb = real(nb)
  return ra === rb || (o !== 'linux' && ra.toLowerCase() === rb.toLowerCase())
}

export function isPrimaryConfigDir(stored: string, home: string, o: OS = currentOS()): boolean {
  return sameDir(expandConfigDir(stored, home, o), primaryDir(home, o), o)
}

/** `~/…` for display. */
export function displayPath(p: string, home: string): string {
  if (p === home) return '~'
  for (const sep of ['/', '\\']) if (p.startsWith(home + sep)) return '~' + sep + p.slice(home.length + 1)
  return p
}

/** Global app state file: `~/.claude.json` for the primary, `<dir>/.claude.json` for the others. */
export function claudeJsonOf(stored: string, home: string, o: OS = currentOS()): string {
  const pp = pathFor(o)
  return isPrimaryConfigDir(stored, home, o) ? pp.join(home, '.claude.json') : pp.join(expandConfigDir(stored, home, o), '.claude.json')
}

/** App-owned folder for command files. */
export function shimDir(e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): string {
  if (e.os === 'win32') {
    const local = e.env.LOCALAPPDATA ?? path.win32.join(e.home, 'AppData', 'Local')
    return path.win32.join(local, 'agentsdotsync', 'bin')
  }
  return path.posix.join(e.home, '.local', 'bin')
}

export function pathDirs(e: Pick<ProfilesEnv, 'os' | 'env'>): string[] {
  const raw = e.env.PATH ?? e.env.Path ?? ''
  return raw.split(e.os === 'win32' ? ';' : ':').filter(Boolean)
}

export function onPath(dir: string, e: Pick<ProfilesEnv, 'os' | 'env' | 'home'>): boolean {
  const want = normDir(dir, e.os)
  return pathDirs(e).some((d) => normDir(expandConfigDir(d, e.home, e.os), e.os) === want)
}

/** macOS keychain service holding the login for a CLAUDE_CONFIG_DIR value (null = unset, the primary). */
export function keychainService(configDirValue: string | null): string {
  if (configDirValue === null) return 'Claude Code-credentials'
  return `Claude Code-credentials-${createHash('sha256').update(configDirValue).digest('hex').slice(0, 8)}`
}

/** The rc file of the user's login shell. */
export function defaultRcFile(e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): string | null {
  if (e.os === 'win32') return null
  const shell = path.basename(e.env.SHELL ?? '')
  if (shell === 'bash') return path.posix.join(e.home, e.os === 'darwin' ? '.bash_profile' : '.bashrc')
  if (shell === 'fish') return path.posix.join(e.home, '.config', 'fish', 'config.fish')
  return path.posix.join(e.home, '.zshrc')
}
