// Opens a new terminal tab/workspace running a profile's start command in a folder (the menu bar "Start ▸" item and
// `adsync start`). macOS only for now. Every external command goes through an injectable exec, so tests never open
// real apps; arguments are passed as data (execFile), and the few strings typed into a shell are quoted for it.

import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findProfile, readRegistry } from '../profiles/registry.js'
import { profilesEnv, realExec, type ExecFn, type ProfilesEnv } from '../profiles/paths.js'
import { loadSettings } from '../settings.js'
import type { TerminalId } from './types.js'

export const TERMINAL_IDS: TerminalId[] = ['cmux', 'ghostty', 'iterm', 'terminal'] // order of preference

export const isTerminalId = (v: unknown): v is TerminalId => TERMINAL_IDS.includes(v as TerminalId)

/** What may be typed into the new shell: `ads <profile>` or a claude alias. Anything else is refused. */
export const START_COMMAND_RE = /^(ads [a-z0-9][a-z0-9-]*|claude(-[A-Za-z0-9._-]+)?)$/

export class LaunchError extends Error {}

export interface DetectEnv {
  platform?: NodeJS.Platform
  home?: string
  exists?: (p: string) => boolean
  /** settings tray.terminal */
  setting?: 'auto' | TerminalId
}

const CMUX_CLI = 'Contents/Resources/bin/cmux'
const APP_NAMES: Record<Exclude<TerminalId, 'terminal'>, string> = { cmux: 'cmux.app', ghostty: 'Ghostty.app', iterm: 'iTerm.app' }

/** The app bundle for a terminal: /Applications first, then ~/Applications. */
function appPath(id: Exclude<TerminalId, 'terminal'>, home: string, exists: (p: string) => boolean): string | null {
  for (const dir of ['/Applications', path.join(home, 'Applications')]) {
    const p = path.join(dir, APP_NAMES[id])
    if (exists(p) && (id !== 'cmux' || exists(path.join(p, CMUX_CLI)))) return p
  }
  return null
}

/** Installed terminals (preference order) and the one "Start" uses: the setting when installed, else the first. */
export function detectTerminals(env: DetectEnv = {}): { available: TerminalId[]; chosen: TerminalId | null } {
  if ((env.platform ?? process.platform) !== 'darwin') return { available: [], chosen: null }
  const home = env.home ?? os.homedir()
  const exists = env.exists ?? existsSync
  const available = TERMINAL_IDS.filter((id) => id === 'terminal' || appPath(id, home, exists) !== null)
  const setting = env.setting ?? 'auto'
  const chosen = setting !== 'auto' && available.includes(setting) ? setting : available[0]
  return { available, chosen }
}

/** POSIX shell single-quoting (also valid in fish). */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** A leading `~` or `~/` → the user's home folder (`~user/…` and everything else unchanged). Callers (menu bar panel,
 *  socket, CLI) may send `~`; folders are validated after this. */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === '~') return home
  // Join in the home folder's own style (a POSIX home stays POSIX even when this runs on Windows, and vice versa).
  if (p.startsWith('~/')) return (/^[A-Za-z]:[\\/]|\\/.test(home) ? path.win32 : path.posix).join(home, p.slice(2))
  return p
}

function checkInputs(cwd: string, command: string) {
  if (!START_COMMAND_RE.test(command)) throw new LaunchError(`Refusing to start "${command}": not a profile start command`)
  if (!path.isAbsolute(cwd) || CONTROL_CHARS.test(cwd)) throw new LaunchError(`Folder must be an absolute path: ${cwd}`)
  let isDir = false
  try {
    isDir = statSync(cwd).isDirectory()
  } catch {
    // missing
  }
  if (!isDir) throw new LaunchError(`Folder not found: ${cwd}`)
}

export interface LaunchOptions {
  terminal: TerminalId
  cwd: string
  command: string
  title?: string
  /** Process environment (SHELL, CMUX_* …). Default process.env. */
  env?: Record<string, string | undefined>
  home?: string
  exec?: ExecFn
  sleep?: (ms: number) => Promise<void>
  exists?: (p: string) => boolean
  /** How long to wait for a freshly launched cmux to answer ping (ms). */
  cmuxWaitMs?: number
}

export interface LaunchResult {
  terminal: TerminalId
  /** Set when Claude could not be started automatically; tells the user what to do. */
  warning?: string
}

/** Opens `terminal` in `cwd` and runs `command` in the user's interactive shell. Throws LaunchError on failure. */
export async function launchInTerminal(opts: LaunchOptions): Promise<LaunchResult> {
  const { terminal, command } = opts
  const home = opts.home ?? os.homedir()
  const cwd = expandHome(opts.cwd, home)
  checkInputs(cwd, command)
  const exec = opts.exec ?? realExec
  const exists = opts.exists ?? existsSync
  const env = opts.env ?? process.env
  const title = (opts.title ?? `${command} · ${path.basename(cwd)}`).replace(CONTROL_CHARS, ' ').slice(0, 80)
  const fail = (what: string, r: { stderr: string; stdout: string }) => {
    throw new LaunchError(`${what}: ${(r.stderr || r.stdout).trim().split('\n')[0] || 'unknown error'}`)
  }

  switch (terminal) {
    case 'cmux': {
      const app = appPath('cmux', home, exists)
      if (!app) throw new LaunchError('cmux is not installed')
      return launchCmux({ app, cli: path.join(app, CMUX_CLI), cwd, command, title, env, exec, sleep: opts.sleep ?? delay, waitMs: opts.cmuxWaitMs ?? 8000 })
    }
    case 'ghostty': {
      const app = appPath('ghostty', home, exists)
      if (!app) throw new LaunchError('Ghostty is not installed')
      // Ghostty 1.3+: a new tab (or window) through AppleScript; Ghostty types `initial input` into the user's own
      // shell once it is ready, so aliases and PATH apply and the shell stays open after claude exits.
      const viaScript = await exec('osascript', [...GHOSTTY_SCRIPT.flatMap((l) => ['-e', l]), cwd, `${command}\n`])
      if (viaScript.code === 0) return { terminal }
      // Older Ghostty (no AppleScript): a new app instance with a login + interactive shell.
      const shell = loginShell(env)
      const r = await exec('open', ['-na', app, '--args', `--working-directory=${cwd}`, '-e', shell, '-l', '-i', '-c', `${command}; exec ${shq(shell)} -l`])
      if (r.code !== 0) fail('Could not open Ghostty', r)
      return { terminal }
    }
    case 'iterm':
    case 'terminal': {
      // The line is typed into the terminal's own (login, interactive) shell. It reaches AppleScript as an argument,
      // so only shell quoting is needed.
      const line = `cd ${shq(cwd)} && ${command}`
      const script = terminal === 'iterm' ? ITERM_SCRIPT : TERMINAL_SCRIPT
      const r = await exec('osascript', [...script.flatMap((l) => ['-e', l]), line])
      if (r.code !== 0) fail(`Could not open ${terminal === 'iterm' ? 'iTerm' : 'Terminal'}`, r)
      return { terminal }
    }
    default:
      throw new LaunchError(`Unknown terminal: ${String(terminal)}`)
  }
}

const ITERM_SCRIPT = [
  'on run argv',
  'tell application "iTerm"',
  'activate',
  'if (count of windows) = 0 then',
  'create window with default profile',
  'else',
  'tell current window to create tab with default profile',
  'end if',
  'tell current session of current window to write text (item 1 of argv)',
  'end tell',
  'end run',
]

const GHOSTTY_SCRIPT = [
  'on run argv',
  'tell application "Ghostty"',
  'activate',
  'set cfg to new surface configuration',
  'set initial working directory of cfg to (item 1 of argv)',
  'set initial input of cfg to (item 2 of argv)',
  'if (count of windows) = 0 then',
  'new window with configuration cfg',
  'else',
  'new tab in front window with configuration cfg',
  'end if',
  'end tell',
  'end run',
]

/**
 * cmux through AppleScript (not subject to cmux's socket access mode): a new workspace, then the command typed into
 * its shell. cmux's AppleScript can't pass a command, so the new workspace is shown (its shell starts then) and we
 * wait for the prompt (argv 2, seconds) before typing.
 */
const CMUX_SCRIPT = [
  'on run argv',
  'tell application "cmux"',
  'activate',
  'repeat 25 times',
  'if (count of windows) > 0 then exit repeat',
  'delay 0.2',
  'end repeat',
  'if (count of windows) = 0 then new window',
  'set t to new tab in front window',
  // cmux starts a workspace's shell when it is shown: select and focus it before waiting for the prompt
  'select tab t',
  'set term to focused terminal of t',
  'focus term',
  'delay ((item 2 of argv) as real)',
  'input text (item 1 of argv) to term',
  'perform action "text:\\\\n" on term',
  'end tell',
  'end run',
]

const TERMINAL_SCRIPT = ['on run argv', 'tell application "Terminal"', 'activate', 'do script (item 1 of argv)', 'end tell', 'end run']

function loginShell(env: Record<string, string | undefined>): string {
  const s = env.SHELL
  return s && path.isAbsolute(s) && /^[\w./+-]+$/.test(s) ? s : '/bin/zsh'
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// cmux answers "Socket not found" / "Connection refused" when it isn't running, and drops the connection (broken
// pipe) when its socket access mode refuses callers that weren't started inside cmux (the default "cmuxOnly").
const NOT_RUNNING = /socket not found|no such file|connection refused|ECONNREFUSED|ENOENT|not running/i

interface CmuxArgs {
  app: string
  cli: string
  cwd: string
  command: string
  title: string
  env: Record<string, string | undefined>
  exec: ExecFn
  sleep: (ms: number) => Promise<void>
  waitMs: number
}

async function launchCmux(a: CmuxArgs): Promise<LaunchResult> {
  const { exec, cli } = a
  const out = (r: { stdout: string; stderr: string }) => `${r.stderr}\n${r.stdout}`

  let ping = await exec(cli, ['ping'])
  if (ping.code !== 0 && NOT_RUNNING.test(out(ping))) {
    // Start the app (no folder, so no extra workspace) and wait for its socket.
    await exec('open', ['-a', a.app])
    const tries = Math.max(1, Math.ceil(a.waitMs / 250))
    for (let i = 0; i < tries; i++) {
      await a.sleep(250)
      ping = await exec(cli, ['ping'])
      if (ping.code === 0 || !NOT_RUNNING.test(out(ping))) break
    }
    if (ping.code !== 0 && NOT_RUNNING.test(out(ping))) throw new LaunchError('cmux did not start in time')
  }
  if (ping.code !== 0) return cmuxFallback(a)

  const args = ['new-workspace', '--cwd', a.cwd, '--name', a.title, '--command', a.command, '--focus', 'true']
  // Outside a cmux terminal there is no "caller's window": target the selected window, or make one.
  if (!a.env.CMUX_WORKSPACE_ID && !a.env.CMUX_SURFACE_ID) {
    let win = await exec(cli, ['current-window'])
    let id = firstHandle(win.stdout)
    if (win.code !== 0 || !id) {
      win = await exec(cli, ['new-window'])
      id = firstHandle(win.stdout)
    }
    if (id) args.push('--window', id)
  }
  const r = await exec(cli, args)
  if (r.code !== 0) {
    // skip cmux's "is now an alias" notices when quoting the error
    const msg = out(r).split('\n').find((l) => l.trim() && !l.startsWith('cmux: ')) ?? ''
    if (NOT_RUNNING.test(out(r))) throw new LaunchError(`cmux stopped answering: ${msg.trim()}`)
    return cmuxFallback(a)
  }
  await exec('open', ['-a', a.app]) // bring cmux to the front; best effort
  return { terminal: 'cmux' }
}

/** Seconds to wait for a new cmux shell before typing (shell startup, e.g. conda init, takes ~1–1.5 s). */
export const CMUX_SHELL_WAIT_S = 2

/**
 * cmux refused the socket (its default access mode only trusts programs started inside cmux): use AppleScript
 * instead; if that is refused too (macOS Automation permission), open the folder and ask the user to type the command.
 */
async function cmuxFallback(a: CmuxArgs): Promise<LaunchResult> {
  const line = `cd ${shq(a.cwd)} && ${a.command}`
  const viaScript = await a.exec('osascript', [...CMUX_SCRIPT.flatMap((l) => ['-e', l]), line, String(CMUX_SHELL_WAIT_S)])
  if (viaScript.code === 0) return { terminal: 'cmux' }
  const denied = /-1743|not authori[sz]ed/i.test(`${viaScript.stderr}${viaScript.stdout}`)
  const r = await a.exec('open', ['-a', a.app, a.cwd])
  if (r.code !== 0) throw new LaunchError(`Could not open cmux: ${(r.stderr || r.stdout).trim()}`)
  return {
    terminal: 'cmux',
    warning: denied
      ? `macOS blocked AgentsDotSync from controlling cmux, so the folder was opened: type "${a.command}" there. Allow it in System Settings > Privacy & Security > Automation.`
      : `The folder was opened in cmux: type "${a.command}" there (cmux did not accept the command automatically).`,
  }
}

/** First window handle (UUID or window:N ref) in cmux output. */
function firstHandle(s: string): string | null {
  return s.match(/[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i)?.[0] ?? s.match(/\bwindow:\d+\b/)?.[0] ?? null
}

// ---------- start command for a profile ----------

/**
 * What "Start" types for a profile: `ads <name>` for a profile in ~/.claude-profiles.json, plain `claude` for the
 * unmanaged primary ("personal" or "primary"). Anything else is an error.
 */
export async function resolveStartCommand(name: string, e: Pick<ProfilesEnv, 'registryPath' | 'home' | 'os'>): Promise<string> {
  const { registry } = await readRegistry(e)
  const p = findProfile(registry, name)
  if (p) return `ads ${p.name}`
  if (name === 'personal' || name === 'primary') return 'claude'
  throw new LaunchError(`Unknown profile: ${name}. See adsync profile list.`)
}

/** `adsync start <profile> [--cwd <dir>] [--terminal <id>]`. Returns the exit code. */
export async function startCommand(profile: string | undefined, o: { cwd?: string; terminal?: string }, io = { out: console.log, err: console.error }): Promise<number> {
  if (!profile) {
    io.err('Usage: adsync start <profile> [--cwd <dir>] [--terminal cmux|ghostty|iterm|terminal]')
    return 1
  }
  if (o.terminal !== undefined && !isTerminalId(o.terminal)) {
    io.err(`Unknown terminal: ${o.terminal}. Use one of: ${TERMINAL_IDS.join(', ')}`)
    return 1
  }
  try {
    const command = await resolveStartCommand(profile, profilesEnv())
    const cwd = path.resolve(o.cwd === undefined ? process.cwd() : expandHome(o.cwd))
    const { available, chosen } = detectTerminals({ setting: (await loadSettings()).tray.terminal })
    const terminal = (o.terminal as TerminalId | undefined) ?? chosen
    if (!terminal) throw new LaunchError('No supported terminal found (macOS only for now)')
    if (!available.includes(terminal)) throw new LaunchError(`${terminal} is not installed`)
    const r = await launchInTerminal({ terminal, cwd, command, title: `${profile} · ${path.basename(cwd)}` })
    if (r.warning) io.err(r.warning)
    else io.out(`Started "${command}" in ${terminal} (${cwd})`)
    return 0
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}
