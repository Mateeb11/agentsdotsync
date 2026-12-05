// `ads tray`: the menu bar app. One Node process runs the glance service (writes glance.json) and the control socket;
// it starts the native menu bar app (tray/, Rust) and lives as long as it does. Without --foreground it starts
// itself in the background and returns. Plan: ~/.claude/plans/phase4-tray.md
import { spawn } from 'node:child_process'
import { existsSync, openSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncCommand } from '../../commands.js'
import { cacheDir } from '../index-cache.js'
import { realExec } from '../profiles/paths.js'
import { forgetSettings, loadSettings, updateSettings } from '../settings.js'
import { controlRequest, startControlServer } from './control.js'
import { openFullUi, UI_PORT } from './open-ui.js'
import { startGlanceService } from './service.js'
import { detectTerminals, launchInTerminal, LaunchError } from './terminals.js'
import { CONTROL_SOCKET, GLANCE_FILE, type GlanceSnapshot, type TerminalId } from './types.js'

export interface TrayIO {
  out: (l: string) => void
  err: (l: string) => void
}

const here = path.dirname(fileURLToPath(import.meta.url))

/** The menu bar app binary: $ADS_TRAY_BIN, else the build in this checkout (tray/src-tauri/target/release). */
const BUILT = ['tray', 'src-tauri', 'target', 'release', 'agentsdotsync-tray']

export function trayBinary(): string | null {
  const candidates = [
    process.env.ADS_TRAY_BIN,
    path.resolve(here, '..', ...BUILT), // dist/ads.js → <repo>/tray/…
    path.resolve(here, '..', '..', '..', ...BUILT), // src/core/glance/tray.ts (tsx) → <repo>/tray/…
  ]
  return candidates.find((c): c is string => !!c && existsSync(c)) ?? null
}

const paths = () => ({ dir: cacheDir(), socket: path.join(cacheDir(), CONTROL_SOCKET), status: path.join(cacheDir(), GLANCE_FILE), log: path.join(cacheDir(), 'tray.log') })

async function running(socket: string): Promise<boolean> {
  return controlRequest(socket, { id: 1, op: 'ping' }, 800)
    .then((r) => r.ok)
    .catch(() => false)
}

async function uiStatus(): Promise<{ running: boolean; url: string | null }> {
  const url = `http://127.0.0.1:${UI_PORT}/`
  try {
    await fetch(url, { signal: AbortSignal.timeout(500) })
    return { running: true, url }
  } catch {
    return { running: false, url: null }
  }
}

/** A short macOS notification (used when Start falls back to "type the command yourself"). */
function notify(message: string) {
  if (process.platform !== 'darwin') return
  void realExec('osascript', ['-e', 'on run argv\ndisplay notification (item 1 of argv) with title "AgentsDotSync"\nend run', message])
}

/** `ads tray [--foreground|stop]`. */
export async function trayMain(args: string[], io: TrayIO): Promise<number> {
  const p = paths()
  if (args[0] === 'stop') {
    const s = await readFile(p.status, 'utf8').then((t) => JSON.parse(t) as GlanceSnapshot).catch(() => null)
    if (!s || !(await running(p.socket))) {
      io.out('The menu bar app is not running.')
      return 0
    }
    process.kill(s.pid, 'SIGTERM')
    io.out('Stopped the menu bar app.')
    return 0
  }
  if (process.platform !== 'darwin') {
    io.err('The menu bar app is macOS only for now. Use: ads status')
    return 1
  }
  const bin = trayBinary()
  if (!bin) {
    io.err('The menu bar app is not built. Build it with: (cd tray/src-tauri && cargo build --release), or set ADS_TRAY_BIN.')
    return 1
  }
  if (await running(p.socket)) {
    io.out('The menu bar app is already running. Stop it with: ads tray stop')
    return 0
  }
  if (args[0] !== '--foreground') {
    await mkdir(p.dir, { recursive: true, mode: 0o700 })
    const log = openSync(p.log, 'a', 0o600)
    const child = spawn(process.execPath, [process.argv[1]!, 'tray', '--foreground'], { detached: true, stdio: ['ignore', log, log], env: process.env })
    child.unref()
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250))
      if (await running(p.socket)) {
        io.out('AgentsDotSync is in the menu bar. Stop it with: ads tray stop')
        return 0
      }
    }
    io.err(`The menu bar app did not start; see ${p.log}`)
    return 1
  }
  return runForeground(bin, p)
}

async function runForeground(bin: string, p: ReturnType<typeof paths>): Promise<number> {
  const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`)
  const terminals = async () => {
    forgetSettings()
    const s = await loadSettings()
    return detectTerminals({ setting: s.tray?.terminal })
  }
  // A working session changes its transcript constantly: rebuild at most every ~10 s then (each rebuild re-reads it).
  const service = await startGlanceService({ cacheDir: p.dir, terminals, uiStatus, debounceMs: 2000, maxWaitMs: 10_000, onError: (e) => log(`refresh failed: ${(e as Error).message}`) })
  await service.refresh()

  const server = await startControlServer({
    path: p.socket,
    handlers: {
      snapshot: async () => service.current(),
      refresh: async () => service.refresh(),
      syncNow: async () => {
        const lines: string[] = []
        const code = await syncCommand({ io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) } })
        service.refreshSoon()
        if (code === 1) throw new Error(lines.at(-1) ?? 'Sync failed')
        return { code, summary: lines.slice(-3).join('\n') }
      },
      startClaude: async (req) => {
        const s = service.current() ?? (await service.refresh())
        const prof = s.profiles.find((x) => x.name === req.profile)
        if (!prof) throw new Error(`No profile named "${req.profile}".`)
        const terminal: TerminalId | undefined = req.terminal ?? s.terminals.chosen ?? s.terminals.available[0]
        if (!terminal) throw new Error('No terminal app found.')
        try {
          const r = await launchInTerminal({ terminal, cwd: req.cwd, command: prof.startCommand, title: `${prof.name} · ${path.basename(req.cwd)}` })
          if (r.warning) notify(r.warning)
          log(`started ${prof.startCommand} in ${terminal}${r.warning ? ` (warning: ${r.warning})` : ''}`)
          return r
        } catch (e) {
          throw new Error(e instanceof LaunchError ? e.message : `Could not open ${terminal}: ${(e as Error).message}`)
        }
      },
      openUi: async (req) => {
        const r = await openFullUi({ page: req.page })
        service.refreshSoon()
        return { url: r.url.replace(/key=[^&]+/, 'key=…'), started: r.started }
      },
      setTerminal: async (req) => {
        await updateSettings({ tray: { terminal: req.terminal } })
        return service.refresh()
      },
    },
  })
  log(`service up: ${p.status}, socket ${p.socket}`)

  const tray = spawn(bin, ['--status', p.status, '--socket', p.socket], { stdio: 'inherit', env: { ...process.env, ADS_CACHE_DIR: p.dir } })
  let stopping = false
  const stop = async (code: number) => {
    if (stopping) return
    stopping = true
    if (tray.exitCode === null) tray.kill('SIGTERM')
    await server.close().catch(() => {})
    await service.stop().catch(() => {})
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
