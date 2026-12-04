// Fake homes for the profile tests: nothing here touches the real home, PATH, rc files, registry or keychain.
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ExecFn, ProfilesEnv } from '../src/core/profiles/paths.js'
import { currentOS, keychainService } from '../src/core/profiles/paths.js'

export const IS_WIN = process.platform === 'win32'
export const FIXTURE_MAC = path.join(import.meta.dirname, 'fixtures/profiles-mac-home')

export const WORK_ALIAS = `alias claude-work="CLAUDE_CONFIG_DIR=\\$HOME/.claude-work CLAUDE_CODE_USE_VERTEX=1 ANTHROPIC_VERTEX_PROJECT_ID=my-gcp-project CLOUD_ML_REGION=global ANTHROPIC_DEFAULT_SONNET_MODEL='claude-sonnet-5-5[1m]' ANTHROPIC_DEFAULT_OPUS_MODEL='claude-opus-5-5[1m]' ANTHROPIC_DEFAULT_HAIKU_MODEL='claude-haiku-5-5[1m]' claude --dangerously-skip-permissions"`

export function tmpDir(prefix = 'ads-prof-'): string {
  // realpath: macOS tmpdir is a symlink (/var → /private/var); keep paths comparable
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)))
}

export interface FakeMachine {
  home: string
  e: ProfilesEnv
  calls: [string, string[]][]
  /** Keychain services that "exist". */
  keychain: Set<string>
  userPath: { value: string }
  /**
   * Gives the profile with this CLAUDE_CONFIG_DIR value (null = the primary) a login, the way Claude Code stores
   * it on this OS: a macOS keychain item named after the value, elsewhere `<dir>/.credentials.json`.
   */
  addLogin: (configDirValue: string | null) => void
}

/** A ProfilesEnv on a fake home: PATH = the given dirs, exec faked (keychain names, Windows user PATH). */
export function fakeMachine(home: string, opts: { pathDirs?: string[]; os?: ProfilesEnv['os']; env?: Record<string, string> } = {}): FakeMachine {
  const calls: [string, string[]][] = []
  const keychain = new Set<string>()
  const userPath = { value: '' }
  const exec: ExecFn = async (cmd, args) => {
    calls.push([cmd, args])
    if (cmd === 'security') return { code: keychain.has(args[args.indexOf('-s') + 1]) ? 0 : 44, stdout: '', stderr: '' }
    if (cmd === 'powershell.exe') {
      const script = args[args.length - 1]
      // writeUserPath sets HKCU\Environment\Path through the registry (REG_EXPAND_SZ); readUserPath reads it raw
      const m = script.match(/SetValue\('Path', '((?:[^']|'')*)', \[Microsoft\.Win32\.RegistryValueKind\]::ExpandString\)/)
      if (m) userPath.value = m[1].replace(/''/g, "'")
      return { code: 0, stdout: m ? '' : userPath.value, stderr: '' }
    }
    return { code: 127, stdout: '', stderr: 'not faked' }
  }
  const o = opts.os ?? currentOS()
  const pathDirs = opts.pathDirs ?? [path.join(home, '.local', 'bin')]
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), PATH: pathDirs.join(o === 'win32' ? ';' : ':'), SHELL: '/bin/zsh', ...opts.env }
  const cacheDir = tmpDir('ads-prof-cache-')
  return {
    home,
    calls,
    keychain,
    userPath,
    addLogin: (value) => {
      if (o === 'darwin') keychain.add(keychainService(value))
      else write(path.join(value ?? path.join(home, '.claude'), '.credentials.json'), '{}')
    },
    e: { home, os: o, env, exec, cacheDir, registryPath: path.join(home, '.claude-profiles.json'), now: () => Date.UTC(2026, 11, 4, 12, 0, 0) },
  }
}

/** A copy of this Mac's layout in a temp folder. */
export function macHome(): string {
  const home = tmpDir('ads-home-')
  cpSync(FIXTURE_MAC, home, { recursive: true })
  if (!IS_WIN) chmodSync(path.join(home, '.local/bin/claude'), 0o755)
  return home
}

/** path → content hash (files), link target (symlinks), "dir" — for before/after comparisons. */
export function treeSnapshot(root: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = path.join(d, name)
      const rel = path.relative(root, full).split(path.sep).join('/')
      const st = lstatSync(full)
      if (st.isSymbolicLink()) out.set(rel, 'link:' + readlinkSync(full))
      else if (st.isDirectory()) {
        out.set(rel, 'dir')
        walk(full)
      } else out.set(rel, createHash('sha256').update(readFileSync(full)).digest('hex') + ':' + (IS_WIN ? '' : (st.mode & 0o777).toString(8)))
    }
  }
  walk(root)
  return out
}

export function changedPaths(a: Map<string, string>, b: Map<string, string>): string[] {
  const keys = new Set([...a.keys(), ...b.keys()])
  return [...keys].filter((k) => a.get(k) !== b.get(k)).sort()
}

export function write(file: string, content: string, mode?: number) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  if (mode !== undefined && !IS_WIN) chmodSync(file, mode)
}
