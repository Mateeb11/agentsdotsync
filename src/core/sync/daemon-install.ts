// Installs `adsync daemon` as a per-user background service: a launchd agent on macOS, a systemd user unit on Linux.
// Windows is not supported yet. Every path and the command runner are injectable, so tests never touch the real
// launchd / systemd.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cacheDir as defaultCacheDir } from '../index-cache.js'
import { type DaemonStatus, daemonLogFile, daemonStatusFile, pidAlive, readDaemonStatus } from './daemon.js'

export const DAEMON_LABEL = 'com.agentsdotsync.daemon'
export const SYSTEMD_UNIT = 'agentsdotsync.service'
/** Environment passed on to the service so it uses the same settings and cache as the install. */
const PASSED_ENV = ['ADS_CONFIG_DIR', 'ADS_CACHE_DIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME']

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}
export type Exec = (cmd: string, args: string[]) => Promise<ExecResult>

export interface DaemonEnv {
  platform: NodeJS.Platform
  home: string
  uid: number
  /** Absolute path of the node binary. */
  nodePath: string
  /** Absolute path of the built CLI (dist/cli.js). */
  cliPath: string
  cacheDir: string
  exec: Exec
  env: Record<string, string | undefined>
}

export class DaemonUnsupportedError extends Error {
  constructor(platform: string) {
    super(platform === 'win32' ? 'Background sync is not available on Windows yet. Use "Sync now" or run "adsync daemon" in a terminal.' : `Background sync can't be installed on ${platform}.`)
    this.name = 'DaemonUnsupportedError'
  }
}

const defaultExec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) })
    })
  })

/** dist/cli.js of this package: the running bundle itself, or found from the source tree (dev, tests). */
export function defaultCliPath(): string {
  const here = fileURLToPath(import.meta.url)
  if (path.basename(here) === 'cli.js') return here
  let dir = path.dirname(here)
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, 'package.json'))) return path.join(dir, 'dist', 'cli.js')
    dir = path.dirname(dir)
  }
  return path.resolve('dist', 'cli.js')
}

export function daemonEnv(over: Partial<DaemonEnv> = {}): DaemonEnv {
  return {
    platform: process.platform,
    home: os.homedir(),
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    nodePath: process.execPath,
    cliPath: defaultCliPath(),
    cacheDir: defaultCacheDir(),
    exec: defaultExec,
    env: process.env,
    ...over,
  }
}

export const plistPath = (e: DaemonEnv) => path.join(e.home, 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`)
export const unitPath = (e: DaemonEnv) => path.join(e.env.XDG_CONFIG_HOME || path.join(e.home, '.config'), 'systemd', 'user', SYSTEMD_UNIT)
const serviceFile = (e: DaemonEnv) => (e.platform === 'darwin' ? plistPath(e) : e.platform === 'linux' ? unitPath(e) : null)
const passedEnv = (e: DaemonEnv) => PASSED_ENV.filter((k) => e.env[k]).map((k) => [k, e.env[k]!] as const)

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function launchdPlist(e: DaemonEnv): string {
  const log = xml(daemonLogFile(e.cacheDir))
  const vars = passedEnv(e)
  const envBlock = vars.length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${vars.map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>\n`).join('')}  </dict>\n`
    : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DAEMON_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(e.nodePath)}</string>
    <string>${xml(e.cliPath)}</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
${envBlock}</dict>
</plist>
`
}

/** One systemd argument: quoted, with backslashes, quotes and % escaped. */
const sdArg = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`

export function systemdUnit(e: DaemonEnv): string {
  const log = daemonLogFile(e.cacheDir).replace(/%/g, '%%')
  const env = passedEnv(e)
    .map(([k, v]) => `Environment=${sdArg(`${k}=${v}`)}\n`)
    .join('')
  return `[Unit]
Description=AgentsDotSync background sync
After=default.target

[Service]
Type=simple
ExecStart=${sdArg(e.nodePath)} ${sdArg(e.cliPath)} daemon
Restart=on-failure
RestartSec=30
${env}StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`
}

export interface InstallResult {
  platform: NodeJS.Platform
  file: string
  content: string
  commands: string[][]
  dryRun: boolean
}

const launchTarget = (e: DaemonEnv) => `gui/${e.uid}`

/** Writes the service file and starts it (or, with dryRun, only says what it would do). */
export async function installDaemon(opts: { dryRun?: boolean; env?: DaemonEnv } = {}): Promise<InstallResult> {
  const e = opts.env ?? daemonEnv()
  const file = serviceFile(e)
  if (!file) throw new DaemonUnsupportedError(e.platform)
  const mac = e.platform === 'darwin'
  const content = mac ? launchdPlist(e) : systemdUnit(e)
  const commands = mac
    ? [
        ['launchctl', 'bootout', `${launchTarget(e)}/${DAEMON_LABEL}`],
        ['launchctl', 'bootstrap', launchTarget(e), file],
      ]
    : [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT],
        ['systemctl', '--user', 'restart', SYSTEMD_UNIT],
      ]
  const result: InstallResult = { platform: e.platform, file, content, commands, dryRun: !!opts.dryRun }
  if (opts.dryRun) return result
  if (!existsSync(e.cliPath)) throw new Error(`${e.cliPath} is missing. Build AgentsDotSync first (npm run build).`)
  await mkdir(path.dirname(file), { recursive: true })
  await mkdir(e.cacheDir, { recursive: true, mode: 0o700 })
  await writeFile(file, content, { mode: 0o644 })
  if (mac) {
    await e.exec(commands[0]![0]!, commands[0]!.slice(1)) // not loaded yet is fine
    let r = await e.exec(commands[1]![0]!, commands[1]!.slice(1))
    if (r.code !== 0) {
      // bootout finishes asynchronously; one retry
      await new Promise((res) => setTimeout(res, 500))
      r = await e.exec(commands[1]![0]!, commands[1]!.slice(1))
    }
    if (r.code !== 0) throw new Error(`launchctl bootstrap failed: ${(r.stderr || r.stdout).trim()}`)
  } else {
    for (const [cmd, ...args] of commands) {
      const r = await e.exec(cmd!, args)
      if (r.code !== 0) throw new Error(`${[cmd, ...args].join(' ')} failed: ${(r.stderr || r.stdout).trim()}`)
    }
  }
  return result
}

/** Stops the service and removes its file. Safe when it isn't installed. */
export async function uninstallDaemon(opts: { env?: DaemonEnv } = {}): Promise<{ removed: boolean; file: string }> {
  const e = opts.env ?? daemonEnv()
  const file = serviceFile(e)
  if (!file) throw new DaemonUnsupportedError(e.platform)
  const had = existsSync(file)
  if (e.platform === 'darwin') {
    await e.exec('launchctl', ['bootout', `${launchTarget(e)}/${DAEMON_LABEL}`])
    await rm(file, { force: true })
  } else {
    await e.exec('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT])
    await rm(file, { force: true })
    await e.exec('systemctl', ['--user', 'daemon-reload'])
  }
  return { removed: had, file }
}

export interface DaemonInfo {
  platform: NodeJS.Platform
  supported: boolean
  /** The service file exists. */
  installed: boolean
  /** launchd / systemd has it loaded (null: unknown or unsupported). */
  loaded: boolean | null
  /** A daemon process is running (from the status file's pid). */
  running: boolean
  pid: number | null
  file: string | null
  logFile: string
  statusFile: string
  status: DaemonStatus | null
}

export async function daemonStatus(opts: { env?: DaemonEnv } = {}): Promise<DaemonInfo> {
  const e = opts.env ?? daemonEnv()
  const file = serviceFile(e)
  const status = await readDaemonStatus(e.cacheDir)
  const running = !!status && !status.stoppedAt && pidAlive(status.pid)
  let loaded: boolean | null = null
  if (file && existsSync(file)) {
    if (e.platform === 'darwin') loaded = (await e.exec('launchctl', ['print', `${launchTarget(e)}/${DAEMON_LABEL}`]).catch(() => ({ code: 1 }))).code === 0
    else loaded = (await e.exec('systemctl', ['--user', 'is-active', SYSTEMD_UNIT]).catch(() => ({ code: 1, stdout: '' }) as ExecResult)).stdout.trim() === 'active'
  } else if (file) loaded = false
  return {
    platform: e.platform,
    supported: !!file,
    installed: !!file && existsSync(file),
    loaded,
    running,
    pid: running ? status!.pid : null,
    file,
    logFile: daemonLogFile(e.cacheDir),
    statusFile: daemonStatusFile(e.cacheDir),
    status,
  }
}

/** The last lines of the log (for `adsync daemon status`). */
export async function logTail(env: DaemonEnv, lines = 10): Promise<string[]> {
  const text = await readFile(daemonLogFile(env.cacheDir), 'utf8').catch(() => '')
  return text.trimEnd().split('\n').filter(Boolean).slice(-lines)
}
