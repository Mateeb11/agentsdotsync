// `ads tray`: the menu bar app. Normally the background sync (`adsync daemon`) hosts the glance service and the
// control socket (host.ts) and `ads tray` only starts the native app (tray/, Rust). Without the daemon, one Node
// process hosts them and lives as long as the app does (without --foreground it starts itself in the background and
// returns). The daemon also starts the app at login when tray.showAtLogin is on, and restarts it after a crash.
// Plan: ~/.claude/plans/phase4-tray.md
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { realExec } from '../profiles/paths.js'
import { forgetSettings, loadSettings } from '../settings.js'
import { pidAlive, type DaemonControl, type RunResult } from '../sync/daemon.js'
import { hostAnswers, hostPaths, startGlanceHost, takeOverStandalone, whoServes, type HostPaths } from './host.js'
import { trayBinary } from './tray-binary.js'
import type { GlanceSnapshot } from './types.js'

export interface TrayIO {
  out: (l: string) => void
  err: (l: string) => void
}

/** The menu bar app binary ($ADS_TRAY_BIN, the optional npm package, or a dev build in this checkout). */
export { trayBinary } from './tray-binary.js'

// ---- the app process: <cacheDir>/tray.pid ----------------------------------------------------------------------

interface AppPid {
  pid: number
  bin: string
}

async function readAppPid(p: HostPaths): Promise<AppPid | null> {
  try {
    const v = JSON.parse(await readFile(p.appPid, 'utf8')) as AppPid
    return Number.isInteger(v.pid) && typeof v.bin === 'string' ? v : null
  } catch {
    return null
  }
}

/** Written atomically: readers never see a half-written file. */
async function writeAppPid(p: HostPaths, v: AppPid) {
  const tmp = `${p.appPid}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(v) + '\n', { mode: 0o600 })
  await rename(tmp, p.appPid)
}

/** Removes tray.pid when it still names `pid`. */
async function clearAppPid(p: HostPaths, pid: number) {
  if ((await readAppPid(p))?.pid === pid) await unlink(p.appPid).catch(() => {})
}

export interface AppDeps {
  spawn?: typeof spawn
  /** Is `pid` this menu bar app (and not a reused pid)? Default: alive and `ps` shows the binary. */
  isApp?: (pid: number, bin: string) => Promise<boolean>
}

async function psIsApp(pid: number, bin: string): Promise<boolean> {
  if (!pidAlive(pid)) return false
  const r = await realExec('ps', ['-p', String(pid), '-o', 'command='])
  return r.code === 0 && r.stdout.includes(path.basename(bin))
}

/** This user's running menu bar app found by process name (when tray.pid is gone), or null. */
async function openAppByName(bin: string): Promise<number | null> {
  const r = await realExec('pgrep', ['-x', '-U', String(process.getuid?.() ?? ''), path.basename(bin)])
  const pid = Number(r.stdout.trim().split('\n')[0])
  return r.code === 0 && pid > 0 && pidAlive(pid) ? pid : null
}

/** The running menu bar app's pid (from tray.pid, checked), or null. */
export async function trayAppPid(p: HostPaths, deps: AppDeps = {}): Promise<number | null> {
  const v = await readAppPid(p)
  if (!v) return null
  return (await (deps.isApp ?? psIsApp)(v.pid, v.bin)) ? v.pid : null
}

const appArgs = (p: HostPaths) => ['--status', p.status, '--socket', p.socket]
const appEnv = (p: HostPaths) => ({ ...process.env, ADS_CACHE_DIR: p.dir })

/**
 * Starts the app on its own (detached; it outlives this process). The app keeps a single-instance lock and a second
 * copy exits at once with code 0, so a quick exit 0 means "it was already running".
 */
export async function launchTrayApp(bin: string, p: HostPaths, deps: AppDeps = {}): Promise<'started' | 'already-running'> {
  if (await trayAppPid(p, deps)) return 'already-running'
  await mkdir(p.dir, { recursive: true, mode: 0o700 })
  const log = openSync(p.log, 'a', 0o600)
  const child = (deps.spawn ?? spawn)(bin, appArgs(p), { detached: true, stdio: ['ignore', log, log], env: appEnv(p) })
  closeSync(log)
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)))
  const failed = new Promise<Error>((r) => child.once('error', r))
  if (child.pid) await writeAppPid(p, { pid: child.pid, bin })
  const first = await Promise.race([exited.then((code) => ({ code })), failed.then((error) => ({ error })), new Promise<null>((r) => setTimeout(() => r(null), 1500))])
  child.unref()
  if (!first) return 'started'
  if (child.pid) await clearAppPid(p, child.pid)
  if ('error' in first) throw new Error(`Could not start the menu bar app: ${first.error.message}`)
  if (first.code === 0) return 'already-running'
  throw new Error(`The menu bar app exited at once (code ${first.code}); see ${p.log}`)
}

/** Stops the app (SIGTERM). tray.pid is removed first, so a supervising daemon sees a chosen stop, not a crash. */
export async function stopTrayApp(p: HostPaths, deps: AppDeps = {}): Promise<boolean> {
  const pid = await trayAppPid(p, deps)
  await unlink(p.appPid).catch(() => {})
  if (!pid) return false
  try {
    process.kill(pid, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

// ---- the daemon keeps the app running ----------------------------------------------------------------------------

export const RESTART_LIMIT = 3
export const RESTART_WINDOW_MS = 10 * 60_000
const BACKOFF_MS = [2_000, 10_000, 30_000]

export interface SuperviseOptions extends AppDeps {
  bin: string
  paths: HostPaths
  log: (l: string) => void
  /** Delays before restart n (default 2 s, 10 s, 30 s). */
  backoffMs?: number[]
  now?: () => number
}

export interface Supervisor {
  /** The current app process (null between a crash and its restart, and after it stopped for good). */
  child(): ChildProcess | null
  /** Resolves when the app is gone for good (chosen Quit, `ads tray stop`, too many crashes, or stop()). */
  readonly done: Promise<'quit' | 'stopped' | 'gave-up'>
  stop(): Promise<void>
}

/**
 * Runs the app as a child and restarts it when it crashes (non-zero exit or a signal), at most RESTART_LIMIT times per
 * RESTART_WINDOW_MS. Not after Quit (exit code 0) or `ads tray stop` (tray.pid removed): it stays closed until the
 * next login or `ads tray`.
 */
export function superviseTrayApp(o: SuperviseOptions): Supervisor {
  const now = o.now ?? Date.now
  const backoff = o.backoffMs ?? BACKOFF_MS
  const crashes: number[] = []
  let current: ChildProcess | null = null
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  let finish!: (why: 'quit' | 'stopped' | 'gave-up') => void
  const done = new Promise<'quit' | 'stopped' | 'gave-up'>((r) => (finish = r))

  const start = () => {
    timer = null
    if (stopped) return
    let log: number | 'ignore' = 'ignore'
    try {
      log = openSync(o.paths.log, 'a', 0o600)
    } catch {
      // no log file: still start the app
    }
    const child = (o.spawn ?? spawn)(o.bin, appArgs(o.paths), { stdio: ['ignore', log, log], env: appEnv(o.paths) })
    if (typeof log === 'number') closeSync(log) // the child has its own copy
    current = child
    const pid = child.pid
    const pidWritten = pid ? writeAppPid(o.paths, { pid, bin: o.bin }).catch(() => {}) : Promise.resolve()
    o.log(`menu bar app started (pid ${pid ?? '?'})`)
    let ended = false
    const onEnd = async (code: number | null, sig: NodeJS.Signals | null, err?: Error) => {
      if (ended) return
      ended = true
      current = null
      await pidWritten
      const chosenStop = pid ? (await readAppPid(o.paths))?.pid !== pid : false // `ads tray stop` removed tray.pid
      if (pid) await clearAppPid(o.paths, pid)
      if (stopped) return
      if (err) {
        o.log(`could not start the menu bar app: ${err.message}`)
        stopped = true
        return finish('gave-up')
      }
      if (code === 0 || chosenStop) {
        o.log(code === 0 ? 'menu bar app quit; it stays closed until the next login or "ads tray"' : 'menu bar app stopped ("ads tray stop")')
        stopped = true
        return finish(code === 0 ? 'quit' : 'stopped')
      }
      const t = now()
      while (crashes.length && t - crashes[0]! > RESTART_WINDOW_MS) crashes.shift()
      if (crashes.length >= RESTART_LIMIT) {
        o.log(`menu bar app crashed (${sig ?? `code ${code}`}) ${RESTART_LIMIT + 1} times in ${RESTART_WINDOW_MS / 60_000} min; not restarting. Start it with: ads tray`)
        stopped = true
        return finish('gave-up')
      }
      const delay = backoff[Math.min(crashes.length, backoff.length - 1)] ?? 0
      crashes.push(t)
      o.log(`menu bar app crashed (${sig ?? `code ${code}`}); restarting in ${Math.round(delay / 1000)} s`)
      timer = setTimeout(start, delay)
    }
    child.once('exit', (code, sig) => void onEnd(code, sig))
    child.once('error', (e) => void onEnd(null, null, e))
  }
  start()

  return {
    child: () => current,
    done,
    async stop() {
      if (stopped && !current) return
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
      const c = current
      if (c && c.exitCode === null && c.signalCode === null) {
        const gone = new Promise<void>((r) => c.once('exit', () => r()))
        c.kill('SIGTERM')
        await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))])
      }
      if (c?.pid) await clearAppPid(o.paths, c.pid)
      finish('stopped')
    },
  }
}

// ---- the daemon side ---------------------------------------------------------------------------------------------

/** Throws on a "Sync now" outcome the menu bar should show as an error; else a short result. */
export function syncNowResult(r: RunResult): { outcome: string; message: string | null; counts: RunResult['counts'] } {
  if (['error', 'busy', 'locked', 'not-set-up', 'paused', 'duplicate-device'].includes(r.outcome)) throw new Error(r.message ?? `Sync ${r.outcome}`)
  return { outcome: r.outcome, message: r.message, counts: r.counts }
}

export interface DaemonGlanceOptions extends AppDeps {
  platform?: NodeJS.Platform
  /** The app binary (default trayBinary()); null: none. */
  bin?: string | null
  /** tray.showAtLogin (default: from the settings file). */
  showAtLogin?: () => Promise<boolean>
  /** Passed to startGlanceHost (tests). */
  host?: Omit<Parameters<typeof startGlanceHost>[0], 'kind' | 'cacheDir' | 'syncNow' | 'log'>
  backoffMs?: number[]
  takeOverTimeoutMs?: number
}

/**
 * The daemon's menu bar part (macOS and Linux): takes over from a standalone `ads tray`, hosts the glance service and
 * the control socket with the daemon's own "Sync now", and on macOS starts the app when tray.showAtLogin is on (or
 * when it replaced a standalone host that had it open). Returns the stop function for runDaemon.
 */
export async function startDaemonGlance(d: DaemonControl, o: DaemonGlanceOptions = {}): Promise<(() => Promise<void>) | void> {
  const platform = o.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') return
  const paths = hostPaths(d.cacheDir)
  const log = (l: string) => void d.log.info(l)
  const took = await takeOverStandalone(paths, { log, timeoutMs: o.takeOverTimeoutMs })
  if (took === 'failed') return
  const host = await startGlanceHost({ ...o.host, kind: 'daemon', cacheDir: paths.dir, log, syncNow: async () => syncNowResult(await d.syncNow()) })
  let sup: Supervisor | null = null
  if (platform === 'darwin') {
    const bin = o.bin === undefined ? trayBinary() : o.bin
    const wanted =
      took === 'took-over' ||
      (await (o.showAtLogin ??
        (async () => {
          forgetSettings()
          return (await loadSettings()).tray.showAtLogin
        }))().catch(() => false))
    if (wanted && !bin) log('menu bar app not found (build it, or set ADS_TRAY_BIN); not starting it')
    else if (wanted && bin) {
      if (await trayAppPid(paths, o)) log('menu bar app already running')
      else sup = superviseTrayApp({ bin, paths, log, spawn: o.spawn, backoffMs: o.backoffMs })
    }
  }
  return async () => {
    await sup?.stop()
    await host.stop()
  }
}

// ---- `ads tray` ----------------------------------------------------------------------------------------------------

export interface TrayMainOptions extends AppDeps {
  cacheDir?: string
  platform?: NodeJS.Platform
  bin?: string | null
}

/** `ads tray [--foreground|stop]`. */
export async function trayMain(args: string[], io: TrayIO, o: TrayMainOptions = {}): Promise<number> {
  const p = hostPaths(o.cacheDir)
  if (args[0] === 'stop') return trayStop(p, io, o)
  if ((o.platform ?? process.platform) !== 'darwin') {
    io.err('The menu bar app is macOS only for now. Use: ads status')
    return 1
  }
  const bin = o.bin === undefined ? trayBinary() : o.bin
  if (!bin) {
    io.err('The menu bar app is not built. Build it with: (cd tray/src-tauri && cargo build --release), or set ADS_TRAY_BIN.')
    return 1
  }
  if (args[0] === '--foreground') return runForeground(bin, p)
  const who = await whoServes(p.socket)
  if (who?.host === 'daemon') {
    // The background service hosts everything: only the app is needed.
    try {
      const r = await launchTrayApp(bin, p, o)
      io.out(r === 'started' ? 'AgentsDotSync is in the menu bar (served by the background sync). Stop it with: ads tray stop' : 'The menu bar app is already running.')
      return 0
    } catch (e) {
      io.err((e as Error).message)
      return 1
    }
  }
  if (who) {
    io.out('The menu bar app is already running. Stop it with: ads tray stop')
    return 0
  }
  await mkdir(p.dir, { recursive: true, mode: 0o700 })
  const log = openSync(p.log, 'a', 0o600)
  const child = (o.spawn ?? spawn)(process.execPath, [process.argv[1]!, 'tray', '--foreground'], { detached: true, stdio: ['ignore', log, log], env: process.env })
  child.unref()
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250))
    if (await hostAnswers(p.socket)) {
      io.out('AgentsDotSync is in the menu bar. Stop it with: ads tray stop')
      return 0
    }
  }
  io.err(`The menu bar app did not start; see ${p.log}`)
  return 1
}

/** `ads tray stop`: the app, and a standalone host if that is what serves it. Never the background sync. */
async function trayStop(p: HostPaths, io: TrayIO, deps: AppDeps): Promise<number> {
  const app = await stopTrayApp(p, deps)
  const who = await whoServes(p.socket)
  let host = false
  if (who && who.host !== 'daemon') {
    const pid = who.pid ?? (await readFile(p.status, 'utf8').then((t) => (JSON.parse(t) as GlanceSnapshot).pid).catch(() => null))
    if (pid && pid !== process.pid && pidAlive(pid)) {
      process.kill(pid, 'SIGTERM')
      host = true
    }
  }
  if (!app && !host) io.out('The menu bar app is not running.')
  else io.out(who?.host === 'daemon' ? 'Stopped the menu bar app. (The background sync keeps running.)' : 'Stopped the menu bar app.')
  return 0
}

/** The standalone host: glance service + control socket + the app, until the app exits. */
async function runForeground(bin: string, p: HostPaths): Promise<number> {
  const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`)
  const host = await startGlanceHost({ kind: 'tray', cacheDir: p.dir, log })
  // An app left open by an earlier host (e.g. the background sync stopped) holds the single-instance lock: adopt it
  // (it reads the same snapshot and socket) and live as long as it does, instead of starting a second copy.
  const adopted = (await trayAppPid(p)) ?? (await openAppByName(bin))
  if (adopted) {
    await writeAppPid(p, { pid: adopted, bin }).catch(() => {})
    log(`serving the menu bar app that is already open (pid ${adopted})`)
    const stopAdopted = async () => {
      await host.stop()
      log('stopped')
      process.exit(0)
    }
    process.on('SIGTERM', () => {
      stopTrayApp(p).finally(() => void stopAdopted())
    })
    process.on('SIGINT', () => void stopAdopted())
    return new Promise<number>(() => {
      const timer = setInterval(() => {
        if (!pidAlive(adopted)) {
          clearInterval(timer)
          log('menu bar app exited')
          void stopAdopted()
        }
      }, 2000)
    })
  }
  const tray = spawn(bin, appArgs(p), { stdio: 'inherit', env: appEnv(p) })
  if (tray.pid) await writeAppPid(p, { pid: tray.pid, bin }).catch(() => {})
  let stopping = false
  const stop = async (code: number) => {
    if (stopping) return
    stopping = true
    if (tray.exitCode === null) tray.kill('SIGTERM')
    if (tray.pid) await clearAppPid(p, tray.pid)
    await host.stop()
    log('stopped')
    process.exit(code)
  }
  process.on('SIGTERM', () => void stop(0))
  process.on('SIGINT', () => void stop(0))
  return new Promise<number>((resolve) => {
    tray.on('exit', (code) => {
      log(`menu bar app exited (${code})`)
      void stop(0).then(() => resolve(0))
    })
    tray.on('error', (e) => {
      log(`could not start the menu bar app: ${e.message}`)
      void stop(1).then(() => resolve(1))
    })
  })
}
