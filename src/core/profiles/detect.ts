// What exists on this machine, independent of the registry: ~/.claude* folders (with login presence, sessions,
// size), Claude launchers in shell rc files, claude-* commands on PATH and the real `claude`. Read-only.
// Login presence: names only, never values (macOS keychain service exists? / <dir>/.credentials.json exists?).

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { liveSessions } from '../providers/claude/live.js'
import { profileFromDir } from '../providers/claude/profiles.js'
import { expandConfigDir, keychainService, normDir, pathDirs, pathFor, primaryDir, shimDir, type ProfilesEnv } from './paths.js'
import { parseRc, type RcDefinition } from './rcparse.js'
import { ignoredFolders } from './registry.js'
import type { DetectedSetup, Registry } from './types.js'

export const SHIM_MARKER = 'managed by agentsdotsync'
const WIN_EXTS = ['.exe', '.cmd', '.bat', '.ps1', '.com']

/** rc files that may hold Claude launchers, per OS. */
export function rcFiles(e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>): string[] {
  const p = pathFor(e.os)
  if (e.os === 'win32') {
    const docs = e.env.USERPROFILE ? p.join(e.env.USERPROFILE, 'Documents') : p.join(e.home, 'Documents')
    return [p.join(docs, 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), p.join(docs, 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'), p.join(docs, 'PowerShell', 'profile.ps1')]
  }
  return ['.zshrc', '.zprofile', '.zshenv', '.bashrc', '.bash_profile', '.profile', '.config/fish/config.fish'].map((f) => p.join(e.home, f))
}

export async function readRcDefinitions(e: Pick<ProfilesEnv, 'home' | 'os' | 'env'>, files = rcFiles(e)): Promise<RcDefinition[]> {
  const out: RcDefinition[] = []
  const all = [...files]
  if (e.os !== 'win32') {
    const fnDir = pathFor(e.os).join(e.home, '.config', 'fish', 'functions')
    for (const f of await readdir(fnDir).catch(() => [] as string[])) if (f.endsWith('.fish')) all.push(pathFor(e.os).join(fnDir, f))
  }
  for (const f of all) {
    const text = await readFile(f, 'utf8').catch(() => null)
    if (text !== null) out.push(...parseRc(f, text))
  }
  return out
}

/** Is there a login for this CLAUDE_CONFIG_DIR value (null = unset)? Names only; null when it can't be told. */
export async function loginPresence(configDirValue: string | null, e: Pick<ProfilesEnv, 'home' | 'os' | 'exec'>): Promise<boolean | null> {
  if (e.os === 'darwin') {
    try {
      // Without -g/-w only the item's attributes are printed (discarded); the secret is never read.
      const r = await e.exec('security', ['find-generic-password', '-s', keychainService(configDirValue)])
      return r.code === 0 ? true : r.code === 44 ? false : null
    } catch {
      return null
    }
  }
  const dir = configDirValue ?? primaryDir(e.home, e.os)
  return existsSync(pathFor(e.os).join(dir, '.credentials.json'))
}

/** Counts transcripts and the newest one, and adds up the folder size (symlinks not followed). */
async function folderStats(dir: string, o: ProfilesEnv['os']): Promise<{ sessions: number; lastUsed: number | null; sizeBytes: number }> {
  const p = pathFor(o)
  let sessions = 0
  let lastUsed: number | null = null
  const projects = p.join(dir, 'projects')
  for (const proj of await readdir(projects).catch(() => [] as string[])) {
    for (const f of await readdir(p.join(projects, proj)).catch(() => [] as string[])) {
      if (!f.endsWith('.jsonl')) continue
      sessions++
      const m = await stat(p.join(projects, proj, f)).then((s) => s.mtimeMs).catch(() => 0)
      if (m && (lastUsed === null || m > lastUsed)) lastUsed = m
    }
  }
  let sizeBytes = 0
  let budget = 200_000 // keep detection fast on huge folders; the size is then a lower bound
  const walk = async (d: string): Promise<void> => {
    for (const ent of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (--budget < 0) return
      const full = p.join(d, ent.name)
      if (ent.isDirectory()) await walk(full)
      else if (ent.isFile()) sizeBytes += await lstat(full).then((s) => s.size).catch(() => 0)
    }
  }
  await walk(dir)
  return { sessions, lastUsed, sizeBytes }
}

/** Sessions open right now in a folder (stale status files don't count). */
export async function openSessionCount(dir: string): Promise<number> {
  try {
    return (await liveSessions(profileFromDir(dir))).filter((s) => s.status !== 'stale').length
  } catch {
    return 0
  }
}

function readHead(file: string, bytes = 1024): string {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(bytes)
    const n = readSync(fd, buf, 0, bytes, 0)
    return buf.subarray(0, n).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export const isAppShim = (file: string) => readHead(file).includes(SHIM_MARKER)

function isExecutableFile(file: string, o: ProfilesEnv['os']): boolean {
  try {
    const s = statSync(file)
    return s.isFile() && (o === 'win32' || (s.mode & 0o111) !== 0)
  } catch {
    return false
  }
}

/** Every `name` on PATH in order (Windows: with PATHEXT extensions). */
export function whichAll(name: string, e: Pick<ProfilesEnv, 'os' | 'env' | 'home'>): string[] {
  const p = pathFor(e.os)
  const exts = e.os === 'win32' ? (e.env.PATHEXT ? e.env.PATHEXT.toLowerCase().split(';').filter(Boolean) : WIN_EXTS).concat(['.ps1']) : ['']
  const out: string[] = []
  for (const d of pathDirs(e)) {
    const dir = expandConfigDir(d, e.home, e.os)
    for (const ext of exts) {
      const f = p.join(dir, name + ext)
      if (isExecutableFile(f, e.os) && !out.includes(f)) out.push(f)
    }
  }
  return out
}

/** The real `claude`: the first one on PATH that is not a file the app made. Never a shim. */
export function resolveRealClaude(e: Pick<ProfilesEnv, 'os' | 'env' | 'home'>): string | null {
  return whichAll('claude', e).find((f) => !isAppShim(f)) ?? null
}

/** claude-* commands on PATH (first hit per name). */
export async function pathCommands(e: Pick<ProfilesEnv, 'os' | 'env' | 'home'>): Promise<DetectedSetup['pathCommands']> {
  const p = pathFor(e.os)
  const seen = new Set<string>()
  const out: DetectedSetup['pathCommands'] = []
  for (const d of pathDirs(e)) {
    const dir = expandConfigDir(d, e.home, e.os)
    for (const f of (await readdir(dir).catch(() => [] as string[])).sort()) {
      const name = e.os === 'win32' ? f.replace(/\.(exe|cmd|bat|ps1|com)$/i, '') : f
      if (!/^claude-/i.test(name) || seen.has(name)) continue
      const full = p.join(dir, f)
      if (!isExecutableFile(full, e.os)) continue
      seen.add(name)
      out.push({ name, path: full, managedByApp: isAppShim(full) })
    }
  }
  return out
}

/** Command names that already exist and are not the app's (PATH files and rc aliases/functions). */
export async function existingCommandNames(e: Pick<ProfilesEnv, 'os' | 'env' | 'home'>, defs?: RcDefinition[], names: string[] = []): Promise<Set<string>> {
  const out = new Set<string>()
  for (const c of await pathCommands(e)) if (!c.managedByApp) out.add(c.name)
  for (const n of names) if (whichAll(n, e).some((f) => !isAppShim(f))) out.add(n)
  for (const d of defs ?? (await readRcDefinitions(e))) if (d.kind === 'alias' || d.kind === 'function') out.add(d.name)
  return out
}

export interface DetectOptions {
  registry?: Registry | null
  /** Skip the size walk (faster; sizeBytes = 0). */
  quick?: boolean
}

export type DetectedFolder = DetectedSetup['folders'][number] & { openSessions: number; configDirValue: string | null }

export async function detectSetup(e: ProfilesEnv, opts: DetectOptions = {}): Promise<DetectedSetup & { folders: DetectedFolder[] }> {
  const p = pathFor(e.os)
  const ignored = new Set(ignoredFolders(opts.registry ?? null, e.env).map((f) => normDir(expandConfigDir(f, e.home, e.os), e.os)))
  const primary = primaryDir(e.home, e.os)
  const folders: DetectedFolder[] = []
  const entries = await readdir(e.home, { withFileTypes: true }).catch(() => [])
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!/^\.claude(-[\w.-]+)?$/.test(ent.name) || !(ent.isDirectory() || ent.isSymbolicLink())) continue
    const dir = p.join(e.home, ent.name)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const isPrimary = normDir(dir, e.os) === normDir(primary, e.os)
    // For a folder found on disk the CLAUDE_CONFIG_DIR value is the plain absolute path (what `$HOME/.claude-x` expands to).
    const configDirValue = isPrimary ? null : dir
    const stats = opts.quick ? { sessions: 0, lastUsed: null, sizeBytes: 0 } : await folderStats(dir, e.os)
    folders.push({
      path: dir,
      configDirValue,
      hasLogin: await loginPresence(configDirValue, e),
      hasClaudeJson: existsSync(isPrimary ? p.join(e.home, '.claude.json') : p.join(dir, '.claude.json')),
      ...stats,
      ignored: ignored.has(normDir(dir, e.os)),
      openSessions: await openSessionCount(dir),
    })
  }
  return {
    folders,
    rcDefinitions: await readRcDefinitions(e),
    pathCommands: await pathCommands(e),
    realClaude: resolveRealClaude(e),
    os: e.os,
  }
}

export { shimDir }
