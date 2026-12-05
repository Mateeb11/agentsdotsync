// Phase 4: one background process. The glance host (service + control socket) shared by `adsync daemon` and a
// standalone `ads tray`, the daemon's own "Sync now", taking over from a standalone host, the menu bar app
// supervisor, and `adsync tray install|uninstall`. Temp homes, temp cache folders (short /tmp paths: macOS limits
// socket paths), fake spawns and fake launchctl only: no real login item, cache, menu bar app or port 4417.
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { trayCommand } from '../src/commands.js'
import { controlRequest } from '../src/core/glance/control.js'
import { hostPaths, startGlanceHost, takeOverStandalone, whoServes, type GlanceHost } from '../src/core/glance/host.js'
import { launchTrayApp, startDaemonGlance, superviseTrayApp, trayAppPid, trayMain } from '../src/core/glance/tray.js'
import type { GlanceSnapshot } from '../src/core/glance/types.js'
import { forgetSettings, loadSettings, sanitize, updateSettings } from '../src/core/settings.js'
import { AlreadySyncingError, type DaemonControl, DaemonLog, type RunResult, runDaemon } from '../src/core/sync/daemon.js'
import { daemonEnv, type DaemonEnv, type Exec } from '../src/core/sync/daemon-install.js'
import type { SyncEngine } from '../src/core/sync/engine.js'
import { fakeMachine, tmpDir } from './profiles-helpers.js'

// Menu bar features are macOS-only for now (Unix sockets, /tmp, app bundles): not run on Windows.
const IS_WIN = process.platform === 'win32'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/** A short cache folder in /tmp (socket paths must stay under ~104 bytes). */
function cache() {
  const d = mkdtempSync('/tmp/ads-h-')
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

/** Glance service options on a fake home: nothing of the real machine is read. */
function serviceOpts() {
  const m = fakeMachine(tmpDir('ads-host-home-'), { env: {} })
  mkdirSync(path.join(m.home, '.claude'), { recursive: true })
  return { env: m.e, settings: sanitize({}), terminals: async () => ({ available: [], chosen: null }), uiStatus: async () => ({ running: false, url: null }), intervalMs: 3_600_000 }
}

async function host(kind: 'daemon' | 'tray', dir: string, syncNow?: () => Promise<unknown>): Promise<GlanceHost> {
  const h = await startGlanceHost({ kind, cacheDir: dir, syncNow, log: () => {}, service: serviceOpts(), notifier: { platform: 'linux' } })
  cleanups.push(() => h.stop())
  return h
}

const until = async (f: () => boolean | Promise<boolean>, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await f()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timed out')
}

describe.skipIf(IS_WIN)('glance host', () => {
  it('serves snapshot (with host), syncNow through the given runner, and writes glance.json', async () => {
    const dir = cache()
    let calls = 0
    const h = await host('daemon', dir, async () => ({ outcome: 'applied', n: ++calls }))
    const snap = await controlRequest(h.paths.socket, { id: 1, op: 'snapshot' })
    expect(snap).toMatchObject({ ok: true, result: { version: 2, host: 'daemon', pid: process.pid } })
    expect(await controlRequest(h.paths.socket, { id: 2, op: 'syncNow' })).toEqual({ id: 2, ok: true, result: { outcome: 'applied', n: 1 } })
    expect(JSON.parse(readFileSync(path.join(dir, 'glance.json'), 'utf8'))).toMatchObject({ version: 2, socket: h.paths.socket, host: 'daemon' })
    expect(await whoServes(h.paths.socket)).toEqual({ host: 'daemon', pid: process.pid })
    // actions.ts is wired in: pause needs a configured cloud folder
    expect(await controlRequest(h.paths.socket, { id: 3, op: 'pauseSync' })).toMatchObject({ ok: false })
    expect(await controlRequest(h.paths.socket, { id: 4, op: 'startClaude', profile: 'nope', cwd: '/tmp' })).toMatchObject({ ok: false, error: 'No profile named "nope".' })
  })

  it('a second host on the same socket is refused; stop() frees the socket', async () => {
    const dir = cache()
    const a = await host('tray', dir)
    await expect(startGlanceHost({ kind: 'daemon', cacheDir: dir, log: () => {}, service: serviceOpts() })).rejects.toThrow(/already answering/)
    await a.stop()
    expect(await whoServes(a.paths.socket)).toBeNull()
    // no stale snapshot left behind: an open menu bar app shows "service not running" instead of old numbers
    expect(existsSync(path.join(dir, 'glance.json'))).toBe(false)
  })
})

// ---- daemon: its own "Sync now" ----

const RESULT_PREVIEW = { id: 'p1', uploads: [], downloads: [], updates: [], merges: [], conflicts: [], skipped: [], errors: [], settings: {}, paused: null, duplicateDevice: false }

/** An engine whose preview waits for `gate` (so a run can be held "in progress"). */
function fakeEngine() {
  let open: (() => void) | null = null
  let previews = 0
  let applies = 0
  const engine = {
    getStatus: async () => ({ setUp: true, unlocked: true, error: null }),
    syncPreview: async () => {
      previews++
      await new Promise<void>((r) => (open = r))
      return RESULT_PREVIEW
    },
    syncApply: async () => {
      applies++
      return { profiles: [] }
    },
    writeTails: async () => ({ written: [] }),
    liveWatch: () => () => {},
  } as unknown as SyncEngine
  return { engine, release: () => open?.(), counts: () => ({ previews, applies }) }
}

describe.skipIf(IS_WIN)('daemon sync now', () => {
  it('runs in the daemon loop (even with auto sync off), one at a time; "already syncing" while busy', async () => {
    const dir = cache()
    const f = fakeEngine()
    let control!: DaemonControl
    const ac = new AbortController()
    const settings = sanitize({ cloud: { mode: 'folder', folder: '/tmp/ads-fake-cloud', autoSync: false } })
    const done = runDaemon({
      cacheDir: dir,
      signal: ac.signal,
      watch: false,
      intervalMs: 3_600_000,
      engine: f.engine,
      settings: async () => settings,
      profiles: async () => [{ id: 'claude', name: 'claude', root: '/tmp/ads-fake-profile' } as never],
      liveIds: async () => new Set(),
      host: async (d) => {
        control = d
        return async () => {}
      },
    })
    cleanups.push(async () => {
      ac.abort()
      f.release()
      await done.catch(() => {})
    })
    await until(() => !!control)
    // the first scheduled run says "off" (auto sync off) without previewing
    await until(async () => JSON.parse(readFileSync(path.join(dir, 'daemon-status.json'), 'utf8')).nextRun !== null)
    expect(f.counts().previews).toBe(0)

    const first = control.syncNow()
    await until(() => f.counts().previews === 1)
    await expect(control.syncNow()).rejects.toBeInstanceOf(AlreadySyncingError)
    f.release()
    const r: RunResult = await first
    expect(r.outcome).toBe('up-to-date')
    expect(f.counts().applies).toBe(1) // manual: applies even when nothing changed
  })
})

// ---- takeover of a standalone host ----

/** A stand-in for a running standalone `ads tray`: answers snapshot (host tray), exits on SIGTERM. */
function fakeStandalone(socket: string, host: 'tray' | 'daemon' | null = 'tray'): Promise<ChildProcess> {
  const script = `
    const net = require('node:net'); const fs = require('node:fs')
    const host = ${JSON.stringify(host)}
    const srv = net.createServer((s) => s.on('data', (d) => {
      const req = JSON.parse(String(d).split('\\n')[0])
      s.write(JSON.stringify({ id: req.id, ok: true, result: req.op === 'ping' ? 'pong' : { pid: process.pid, ...(host ? { host } : {}) } }) + '\\n')
    }))
    srv.listen(${JSON.stringify(socket)}, () => console.log('up'))
    process.on('SIGTERM', () => srv.close(() => { try { fs.unlinkSync(${JSON.stringify(socket)}) } catch {} ; process.exit(0) }))
  `
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
  cleanups.push(() => {
    if (child.exitCode === null) child.kill('SIGKILL')
  })
  return new Promise((resolve) => child.stdout!.once('data', () => resolve(child)))
}

class FakeApp extends EventEmitter {
  static next = 4_190_000
  pid = FakeApp.next++
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  args: string[] = []
  end(code: number | null, sig: NodeJS.Signals | null = null) {
    this.exitCode = code
    this.signalCode = sig
    this.emit('exit', code, sig)
  }
  kill() {
    this.end(null, 'SIGTERM')
    return true
  }
  unref() {}
}

function fakeSpawn() {
  const apps: FakeApp[] = []
  const fn = ((_cmd: string, args: string[]) => {
    const a = new FakeApp()
    a.args = args
    apps.push(a)
    return a
  }) as unknown as typeof spawn
  return { apps, fn }
}

const daemonControl = (dir: string): DaemonControl => ({ cacheDir: dir, log: new DaemonLog(path.join(dir, 'daemon.log')), syncNow: async () => ({ outcome: 'up-to-date' }) as RunResult })

describe.skipIf(IS_WIN)('daemon takes over from a standalone ads tray', () => {
  it('stops the standalone host (SIGTERM), hosts the socket itself, and reopens the menu bar app it had', async () => {
    const dir = cache()
    const p = hostPaths(dir)
    const old = await fakeStandalone(p.socket)
    expect(await whoServes(p.socket)).toEqual({ host: 'tray', pid: old.pid })
    const sp = fakeSpawn()
    const stop = await startDaemonGlance(daemonControl(dir), { platform: 'darwin', bin: '/fake/agentsdotsync-tray', showAtLogin: async () => false, spawn: sp.fn, host: { service: serviceOpts(), notifier: { platform: 'linux' } } })
    cleanups.push(async () => stop?.())
    await until(() => old.exitCode !== null)
    expect(await whoServes(p.socket)).toEqual({ host: 'daemon', pid: process.pid })
    expect(sp.apps).toHaveLength(1)
    expect(sp.apps[0]!.args).toEqual(['--status', p.status, '--socket', p.socket])
    expect(readFileSync(path.join(dir, 'daemon.log'), 'utf8')).toMatch(/taking over the menu bar from the standalone "ads tray"/)
  })

  it('a host from before the `host` field counts as standalone', async () => {
    const dir = cache()
    const old = await fakeStandalone(hostPaths(dir).socket, null)
    expect(await takeOverStandalone(hostPaths(dir), { log: () => {} })).toBe('took-over')
    await until(() => old.exitCode !== null)
  })

  it('never stops another daemon; starts no app when tray.showAtLogin is off', async () => {
    const dir = cache()
    const other = await fakeStandalone(hostPaths(dir).socket, 'daemon')
    expect(await takeOverStandalone(hostPaths(dir), { log: () => {} })).toBe('failed')
    expect(other.exitCode).toBeNull()

    const dir2 = cache()
    const sp = fakeSpawn()
    const stop = await startDaemonGlance(daemonControl(dir2), { platform: 'darwin', bin: '/fake/agentsdotsync-tray', showAtLogin: async () => false, spawn: sp.fn, host: { service: serviceOpts(), notifier: { platform: 'linux' } } })
    cleanups.push(async () => stop?.())
    expect(sp.apps).toHaveLength(0)
    expect(await whoServes(hostPaths(dir2).socket)).toMatchObject({ host: 'daemon' })
  })

  it('starts the app when tray.showAtLogin is on (macOS only); Windows hosts nothing', async () => {
    const dir = cache()
    const sp = fakeSpawn()
    const stop = await startDaemonGlance(daemonControl(dir), { platform: 'darwin', bin: '/fake/agentsdotsync-tray', showAtLogin: async () => true, spawn: sp.fn, host: { service: serviceOpts(), notifier: { platform: 'linux' } } })
    cleanups.push(async () => stop?.())
    expect(sp.apps).toHaveLength(1)
    await stop!()
    expect(sp.apps[0]!.signalCode).toBe('SIGTERM') // the daemon stopping closes its app
    expect(await whoServes(hostPaths(dir).socket)).toBeNull()

    const win = await startDaemonGlance(daemonControl(cache()), { platform: 'win32', spawn: sp.fn })
    expect(win).toBeUndefined()
  })
})

// ---- the supervisor ----

describe.skipIf(IS_WIN)('menu bar app supervisor', () => {
  const sup = (dir: string, sp: ReturnType<typeof fakeSpawn>, lines: string[] = []) => {
    const s = superviseTrayApp({ bin: '/fake/agentsdotsync-tray', paths: hostPaths(dir), log: (l) => lines.push(l), spawn: sp.fn, backoffMs: [0, 0, 0] })
    cleanups.push(() => s.stop())
    return s
  }

  it('restarts after a crash, at most 3 times in 10 minutes', async () => {
    const dir = cache()
    const sp = fakeSpawn()
    const lines: string[] = []
    const s = sup(dir, sp, lines)
    await until(() => existsSync(hostPaths(dir).appPid))
    expect(JSON.parse(readFileSync(hostPaths(dir).appPid, 'utf8'))).toEqual({ pid: sp.apps[0]!.pid, bin: '/fake/agentsdotsync-tray' })
    for (let i = 0; i < 3; i++) {
      sp.apps[i]!.end(i === 1 ? null : 101, i === 1 ? 'SIGSEGV' : null)
      await until(() => sp.apps.length === i + 2)
    }
    sp.apps[3]!.end(101)
    expect(await s.done).toBe('gave-up')
    expect(sp.apps).toHaveLength(4)
    expect(lines.join('\n')).toMatch(/not restarting/)
    expect(existsSync(hostPaths(dir).appPid)).toBe(false)
  })

  it('Quit (exit 0) is not a crash: it stays closed', async () => {
    const dir = cache()
    const sp = fakeSpawn()
    const s = sup(dir, sp)
    await until(() => existsSync(hostPaths(dir).appPid))
    sp.apps[0]!.end(0)
    expect(await s.done).toBe('quit')
    expect(sp.apps).toHaveLength(1)
  })

  it('"ads tray stop" (tray.pid removed, then SIGTERM) is not a crash either', async () => {
    const dir = cache()
    const sp = fakeSpawn()
    const s = sup(dir, sp)
    await until(() => existsSync(hostPaths(dir).appPid))
    rmSync(hostPaths(dir).appPid)
    sp.apps[0]!.end(null, 'SIGTERM')
    expect(await s.done).toBe('stopped')
    expect(sp.apps).toHaveLength(1)
  })
})

// ---- `ads tray` when the daemon hosts ----

describe.skipIf(IS_WIN)('ads tray with the daemon running', () => {
  /** A real, harmless process standing in for the app (`node`, idle), so tray.pid checks and SIGTERM are real. */
  function idleNodeSpawn() {
    const kids: ChildProcess[] = []
    const fn = ((_cmd: string, _args: string[], o: object) => {
      const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...o, stdio: 'ignore' })
      kids.push(c)
      return c
    }) as unknown as typeof spawn
    cleanups.push(() => {
      for (const k of kids) if (k.exitCode === null) k.kill('SIGKILL')
    })
    return { kids, fn }
  }

  it('only launches the app (once); "ads tray stop" stops the app, never the daemon host', async () => {
    const dir = cache()
    await host('daemon', dir)
    const sp = idleNodeSpawn()
    const out: string[] = []
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) }
    const opts = { cacheDir: dir, platform: 'darwin' as const, bin: process.execPath, spawn: sp.fn }
    expect(await trayMain([], io, opts)).toBe(0)
    expect(out.at(-1)).toMatch(/served by the background sync/)
    const pid = await trayAppPid(hostPaths(dir))
    expect(pid).toBe(sp.kids[0]!.pid)
    expect(await launchTrayApp(process.execPath, hostPaths(dir), { spawn: sp.fn })).toBe('already-running')
    expect(sp.kids).toHaveLength(1)

    expect(await trayMain(['stop'], io, opts)).toBe(0)
    expect(out.at(-1)).toMatch(/background sync keeps running/)
    await until(() => sp.kids[0]!.exitCode !== null || sp.kids[0]!.signalCode !== null)
    expect(existsSync(hostPaths(dir).appPid)).toBe(false)
    expect(await whoServes(hostPaths(dir).socket)).toMatchObject({ host: 'daemon' })
  })

  it('a quick exit 0 of the new app means another copy already runs', async () => {
    const dir = cache()
    const fn = ((_c: string, _a: string[], o: object) => spawn(process.execPath, ['-e', 'process.exit(0)'], { ...o, stdio: 'ignore' })) as unknown as typeof spawn
    expect(await launchTrayApp('/fake/agentsdotsync-tray', hostPaths(dir), { spawn: fn })).toBe('already-running')
    expect(existsSync(hostPaths(dir).appPid)).toBe(false)
  })
})

// ---- `adsync tray install|uninstall` ----

describe.skipIf(IS_WIN)('adsync tray install / uninstall', () => {
  function env(platform: NodeJS.Platform = 'darwin') {
    const calls: string[][] = []
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
    const dir = tmpDir('ads-trayinst-')
    const e: DaemonEnv = daemonEnv({ platform, home: path.join(dir, 'home'), uid: 501, nodePath: '/usr/local/bin/node', cliPath: path.join(dir, 'dist', 'cli.js'), cacheDir: cache(), exec, env: {} })
    mkdirSync(path.dirname(e.cliPath), { recursive: true })
    writeFileSync(e.cliPath, '')
    return { e, calls }
  }
  const run = async (sub: string, e: DaemonEnv, dryRun = false) => {
    const out: string[] = []
    const code = await trayCommand(sub, { env: e, dryRun, bin: null, io: { out: (l) => out.push(l), err: (l) => out.push(`ERR ${l}`) } })
    return { code, text: out.join('\n') }
  }
  const plist = (e: DaemonEnv) => path.join(e.home, 'Library', 'LaunchAgents', 'com.agentsdotsync.daemon.plist')
  const showAtLogin = async () => {
    forgetSettings()
    return (await loadSettings()).tray.showAtLogin
  }

  afterEach(async () => {
    await updateSettings({ tray: { showAtLogin: false }, cloud: { autoSync: false } })
  })

  it('--dry-run previews the setting and the login item; changes nothing', async () => {
    const { e, calls } = env()
    const r = await run('install', e, true)
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/Would set tray\.showAtLogin = true/)
    expect(r.text).toContain(`this would write ${plist(e)}`)
    expect(r.text).toContain('<string>daemon</string>')
    expect(r.text).toMatch(/launchctl bootstrap gui\/501/)
    expect(r.text).toMatch(/Nothing was changed/)
    expect(calls).toEqual([])
    expect(existsSync(plist(e))).toBe(false)
    expect(await showAtLogin()).toBe(false)
    expect((await run('uninstall', e, true)).text).toMatch(/Would set tray\.showAtLogin = false/)
  })

  it('install turns the setting on and adds the login item; uninstall removes it again when sync does not use it', async () => {
    const { e, calls } = env()
    expect((await run('install', e)).code).toBe(0)
    expect(await showAtLogin()).toBe(true)
    expect(existsSync(plist(e))).toBe(true)
    expect(calls).toContainEqual(['launchctl', 'bootstrap', 'gui/501', plist(e)])
    const r = await run('uninstall', e)
    expect(r.text).toMatch(/Removed the background service too/)
    expect(await showAtLogin()).toBe(false)
    expect(existsSync(plist(e))).toBe(false)
  })

  it('uninstall keeps the login item when background sync uses it', async () => {
    const { e } = env()
    await run('install', e)
    await updateSettings({ cloud: { autoSync: true } })
    const r = await run('uninstall', e)
    expect(r.text).toMatch(/stays installed .* runs background sync/)
    expect(existsSync(plist(e))).toBe(true)
  })

  it('an existing login item is kept on uninstall', async () => {
    const { e } = env()
    mkdirSync(path.dirname(plist(e)), { recursive: true })
    writeFileSync(plist(e), 'installed by adsync daemon install')
    expect((await run('install', e)).text).toMatch(/already installed/)
    expect((await run('uninstall', e)).text).toMatch(/stays installed/)
    expect(readFileSync(plist(e), 'utf8')).toBe('installed by adsync daemon install')
  })

  it('macOS only', async () => {
    expect((await run('install', env('linux').e)).code).toBe(1)
  })
})

it('settings: tray.showAtLogin defaults to off and is per machine', async () => {
  const { DEFAULTS, MACHINE_ONLY } = await import('../src/core/settings.js')
  expect(DEFAULTS.tray.showAtLogin).toBe(false)
  expect(MACHINE_ONLY).toContain('tray.showAtLogin')
  expect(sanitize({ tray: { showAtLogin: 'yes' } }).tray.showAtLogin).toBe(false)
  expect(sanitize({ tray: { showAtLogin: true } }).tray.showAtLogin).toBe(true)
})

export type { GlanceSnapshot }
