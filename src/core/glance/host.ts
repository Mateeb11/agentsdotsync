// The glance "host": the glance service (keeps glance.json current) plus the control socket and its handlers. Two
// processes can host it: the background sync (`adsync daemon`, started at login) and, without it, a standalone
// `ads tray`. Only one may answer on <cacheDir>/ctl.sock; the daemon takes over from a standalone host.
// Plan: ~/.claude/plans/phase4-tray.md

import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { syncCommand } from '../../commands.js'
import { cacheDir } from '../index-cache.js'
import { forgetSettings, loadSettings, updateSettings } from '../settings.js'
import { pidAlive } from '../sync/daemon.js'
import { actionHandlers, type ActionContext } from './actions.js'
import { controlRequest, startControlServer, type ControlHandlers, type ControlServer } from './control.js'
import { createNotifier, type NotifierOptions } from './notify.js'
import { openFullUi, UI_PORT } from './open-ui.js'
import { startGlanceService, type GlanceService, type GlanceServiceOptions } from './service.js'
import { detectTerminals } from './terminals.js'
import { CONTROL_SOCKET, GLANCE_FILE, type GlanceSnapshot } from './types.js'

export type HostKind = 'daemon' | 'tray'

export interface HostPaths {
  dir: string
  socket: string
  status: string
  /** Output of the menu bar app (and of a standalone host). */
  log: string
  /** The menu bar app's pid, written by whoever started it (see tray.ts). */
  appPid: string
}

export const hostPaths = (dir = cacheDir()): HostPaths => ({
  dir,
  socket: path.join(dir, CONTROL_SOCKET),
  status: path.join(dir, GLANCE_FILE),
  log: path.join(dir, 'tray.log'),
  appPid: path.join(dir, 'tray.pid'),
})

export interface GlanceHostOptions {
  kind: HostKind
  cacheDir?: string
  /** "Sync now". The daemon passes its own runner (one sync at a time); default: a one-shot `adsync sync`. */
  syncNow?: () => Promise<unknown>
  log?: (line: string) => void
  /** Passed to the glance service (tests: env, settings, terminals, uiStatus, liveSessions, intervals). */
  service?: Partial<GlanceServiceOptions>
  /** Passed to actionHandlers (tests: launch, exec, settings, notify). */
  actions?: Omit<ActionContext, 'service' | 'log'>
  /** Passed to createNotifier (tests: platform, exec). */
  notifier?: NotifierOptions
  /** Extra handlers, added after the built-in ones (they win on the same op). */
  handlers?: ControlHandlers
}

export interface GlanceHost {
  kind: HostKind
  paths: HostPaths
  service: GlanceService
  server: ControlServer
  stop(): Promise<void>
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

/** "Sync now" through a one-shot `adsync sync` (standalone host: no daemon runner to share). */
async function oneShotSync(): Promise<unknown> {
  const lines: string[] = []
  const code = await syncCommand({ io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) } })
  if (code === 1) throw new Error(lines.at(-1) ?? 'Sync failed')
  return { code, summary: lines.slice(-3).join('\n') }
}

/**
 * The ops every host answers: snapshot, refresh, syncNow, openUi, setTerminal, plus actions.ts (startClaude,
 * chooseFolderAndStart, pauseSync, resumeSync).
 */
export function hostHandlers(service: GlanceService, o: { kind: HostKind; syncNow: () => Promise<unknown>; log: (l: string) => void; actions?: Omit<ActionContext, 'service' | 'log'> }): ControlHandlers {
  return {
    snapshot: async () => {
      const s = service.current() ?? (await service.refresh())
      return { ...s, host: o.kind } satisfies GlanceSnapshot
    },
    refresh: async () => service.refresh(),
    syncNow: async () => {
      try {
        return await o.syncNow()
      } finally {
        service.refreshSoon()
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
    ...actionHandlers({ ...o.actions, service, log: o.log }),
  }
}

/** Starts the glance service and the control socket. Throws when another host already answers on the socket. */
export async function startGlanceHost(opts: GlanceHostOptions): Promise<GlanceHost> {
  const paths = hostPaths(opts.cacheDir)
  const log = opts.log ?? ((l: string) => console.log(`${new Date().toISOString()} ${l}`))
  const terminals = async () => {
    forgetSettings()
    const s = await loadSettings()
    return detectTerminals({ setting: s.tray?.terminal })
  }
  // Sync conflicts / errors notify once per problem (one notifier per host).
  const notifier = createNotifier(opts.notifier)
  const notify = (s: GlanceSnapshot | null) => void notifier.onSnapshot(s).catch(() => {})
  // A working session changes its transcript constantly: rebuild at most every ~10 s then (each rebuild re-reads it).
  const service = await startGlanceService({
    host: opts.kind,
    terminals,
    uiStatus,
    debounceMs: 2000,
    maxWaitMs: 10_000,
    onError: (e) => log(`refresh failed: ${(e as Error).message}`),
    ...opts.service,
    onChange: (s) => {
      opts.service?.onChange?.(s)
      notify(s)
    },
    cacheDir: paths.dir,
  })
  notify(service.current())
  const handlers: ControlHandlers = { ...hostHandlers(service, { kind: opts.kind, syncNow: opts.syncNow ?? oneShotSync, log, actions: opts.actions }), ...opts.handlers }
  let server: ControlServer
  try {
    server = await startControlServer({ path: paths.socket, handlers })
  } catch (e) {
    await service.stop().catch(() => {})
    throw e
  }
  log(`glance host (${opts.kind}) up: ${paths.status}, socket ${paths.socket}`)
  let stopped = false
  return {
    kind: opts.kind,
    paths,
    service,
    server,
    async stop() {
      if (stopped) return
      stopped = true
      await server.close().catch(() => {})
      await service.stop().catch(() => {})
      // Without a host the snapshot goes stale: remove it, so a still-open menu bar app shows "service not running"
      // (and picks the data up again as soon as a new host writes it).
      await rm(paths.status, { force: true }).catch(() => {})
    },
  }
}

/** Who answers on the socket: null when nothing does. `host` is null for a host from before the field existed. */
export async function whoServes(socket: string, timeoutMs = 1500): Promise<{ host: HostKind | null; pid: number | null } | null> {
  try {
    const r = await controlRequest(socket, { id: 1, op: 'snapshot' }, timeoutMs)
    if (!r.ok) return { host: null, pid: null }
    const s = r.result as Partial<GlanceSnapshot> | null
    return { host: s?.host ?? null, pid: typeof s?.pid === 'number' ? s.pid : null }
  } catch {
    return null
  }
}

/** True when something answers ping on the socket. */
export async function hostAnswers(socket: string, timeoutMs = 800): Promise<boolean> {
  return controlRequest(socket, { id: 1, op: 'ping' }, timeoutMs)
    .then((r) => r.ok)
    .catch(() => false)
}

/**
 * The daemon starting while a standalone `ads tray` hosts the socket: asks that process to exit (SIGTERM; it closes
 * its socket and its menu bar app) and waits for the socket to go quiet. Returns 'none' (nothing to take over),
 * 'took-over', or 'failed' (another daemon answers, or the old host didn't stop in time).
 */
export async function takeOverStandalone(paths: HostPaths, o: { log: (l: string) => void; timeoutMs?: number; kill?: (pid: number) => void } = { log: () => {} }): Promise<'none' | 'took-over' | 'failed'> {
  const who = await whoServes(paths.socket)
  if (!who) return 'none'
  if (who.host === 'daemon') {
    o.log('another background service already hosts the menu bar socket')
    return 'failed'
  }
  // The pid comes from the answer; an old host's glance.json says the same.
  const pid = who.pid ?? (await readFile(paths.status, 'utf8').then((t) => (JSON.parse(t) as GlanceSnapshot).pid).catch(() => null))
  if (!pid || pid === process.pid || !pidAlive(pid)) {
    o.log('the menu bar socket answers but its process is unknown; not taking over')
    return 'failed'
  }
  o.log(`taking over the menu bar from the standalone "ads tray" (pid ${pid})`)
  try {
    ;(o.kill ?? ((p: number) => process.kill(p, 'SIGTERM')))(pid)
  } catch (e) {
    o.log(`could not stop pid ${pid}: ${(e as Error).message}`)
    return 'failed'
  }
  const until = Date.now() + (o.timeoutMs ?? 5000)
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100))
    if (!(await hostAnswers(paths.socket, 300))) return 'took-over'
  }
  o.log(`pid ${pid} still answers on the menu bar socket; not taking over`)
  return 'failed'
}
