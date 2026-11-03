// "Open in…": show a file or folder in Finder, a terminal or an editor. The only thing AgentsDotSync does on the
// machine besides reading. Files are never opened with their default app (that could run an app or a script):
// Finder only reveals, terminals start in the folder, editors open the path as text.

import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CustomApp } from './settings.js'

export interface Opener {
  id: string
  label: string
  kind: 'files' | 'terminal' | 'editor'
}

interface OpenerDef extends Opener {
  /** Command and arguments; `target` is a file or folder, `dir` is the folder (the file's folder for files). */
  command: (target: string, dir: string) => [string, string[]]
  available: () => boolean
}

const macApp = (name: string) => [path.join('/Applications', `${name}.app`), path.join(os.homedir(), 'Applications', `${name}.app`)].some(existsSync)
const onPath = (bin: string) =>
  (process.env.PATH ?? '').split(path.delimiter).some((d) => d && existsSync(path.join(d, process.platform === 'win32' ? `${bin}.cmd` : bin)))

function defs(): OpenerDef[] {
  if (process.platform === 'darwin') {
    const app = (id: string, label: string, kind: Opener['kind'], name: string, useDir = false): OpenerDef => ({
      id,
      label,
      kind,
      command: (target, dir) => ['open', ['-a', name, useDir ? dir : target]],
      available: () => macApp(name) || name === 'Terminal',
    })
    return [
      { id: 'finder', label: 'Finder', kind: 'files', command: (target) => ['open', ['-R', target]], available: () => true },
      app('terminal', 'Terminal', 'terminal', 'Terminal', true),
      app('ghostty', 'Ghostty', 'terminal', 'Ghostty', true),
      app('iterm', 'iTerm', 'terminal', 'iTerm', true),
      app('warp', 'Warp', 'terminal', 'Warp', true),
      app('vscode', 'VS Code', 'editor', 'Visual Studio Code'),
      app('cursor', 'Cursor', 'editor', 'Cursor'),
      app('windsurf', 'Windsurf', 'editor', 'Windsurf'),
      app('zed', 'Zed', 'editor', 'Zed'),
      app('sublime', 'Sublime Text', 'editor', 'Sublime Text'),
    ]
  }
  if (process.platform === 'win32') {
    return [
      { id: 'explorer', label: 'File Explorer', kind: 'files', command: (target) => ['explorer.exe', [`/select,${target}`]], available: () => true },
      { id: 'vscode', label: 'VS Code', kind: 'editor', command: (target) => ['code.cmd', [target]], available: () => onPath('code') },
      { id: 'cursor', label: 'Cursor', kind: 'editor', command: (target) => ['cursor.cmd', [target]], available: () => onPath('cursor') },
    ]
  }
  return [
    { id: 'files', label: 'File manager', kind: 'files', command: (_t, dir) => ['xdg-open', [dir]], available: () => onPath('xdg-open') },
    { id: 'vscode', label: 'VS Code', kind: 'editor', command: (target) => ['code', [target]], available: () => onPath('code') },
    { id: 'cursor', label: 'Cursor', kind: 'editor', command: (target) => ['cursor', [target]], available: () => onPath('cursor') },
  ]
}

let cached: OpenerDef[] | null = null
const detected = () => (cached ??= defs().filter((d) => d.available()))

export interface OpenInSettings {
  order: string[]
  hidden: string[]
  custom: CustomApp[]
  readOnly: boolean
}

const NO_SETTINGS: OpenInSettings = { order: [], hidden: [], custom: [], readOnly: false }

/** Detected apps plus the user's custom ones, without hidden ones, preferred ones first. Empty in read-only mode. */
function available(s: OpenInSettings): OpenerDef[] {
  if (s.readOnly) return []
  const custom: OpenerDef[] = s.custom.map((a) => ({
    id: `custom-${a.id}`,
    label: a.label,
    kind: a.kind,
    command: (target, dir) => [a.command, a.args.map((x) => x.replaceAll('{path}', target).replaceAll('{dir}', dir))],
    available: () => true,
  }))
  const rank = (id: string) => (s.order.includes(id) ? s.order.indexOf(id) : s.order.length)
  return [...detected(), ...custom].filter((d) => !s.hidden.includes(d.id)).sort((a, b) => rank(a.id) - rank(b.id))
}

export function listOpeners(s: OpenInSettings = NO_SETTINGS): Opener[] {
  return available(s).map(({ id, label, kind }) => ({ id, label, kind }))
}

/** Every app that could be offered, hidden ones included, for the Settings page. */
export function allOpeners(s: OpenInSettings = NO_SETTINGS): Opener[] {
  return listOpeners({ ...s, hidden: [], readOnly: false })
}

export type Runner = (command: string, args: string[]) => Promise<void>

/** Runs without a shell, so a path can never be read as extra commands. */
export const defaultRunner: Runner = (command, args) =>
  new Promise((resolve, reject) => execFile(command, args, (err) => (err ? reject(err) : resolve())))

export async function openIn(openerId: string, target: string, run: Runner = defaultRunner, s: OpenInSettings = NO_SETTINGS): Promise<void> {
  if (s.readOnly) throw new Error('Open in is turned off (read-only mode in settings)')
  const def = available(s).find((d) => d.id === openerId)
  if (!def) throw new Error('Unknown app')
  const st = statSync(target, { throwIfNoEntry: false })
  if (!st) throw new Error('That file or folder no longer exists')
  const dir = st.isDirectory() ? target : path.dirname(target)
  const [command, args] = def.command(target, dir)
  await run(command, args)
}
