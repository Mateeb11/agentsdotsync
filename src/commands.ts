// CLI subcommands besides the server: `adsync sync` (one-shot), `adsync daemon [install|uninstall|status]` and
// `adsync tray [install|uninstall]`. Output goes through `out` / `err` so tests can capture it. Secrets are never printed.

import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type Settings, forgetSettings, loadSettings, settingsFile, updateSettings } from './core/settings.js'
import { DEFAULT_INTERVAL_MS, type DaemonControl, DaemonRunningError, runDaemon, syncProfiles } from './core/sync/daemon.js'
import { DaemonUnsupportedError, daemonEnv, daemonStatus, installDaemon, logTail, uninstallDaemon, type DaemonEnv } from './core/sync/daemon-install.js'
import { LockedError, NotSetUpError, type SyncEngine, createSyncEngine } from './core/sync/engine.js'
import { SyncBusyError } from './core/sync/lock.js'

export interface CommandIO {
  out: (line: string) => void
  err: (line: string) => void
}
const consoleIO: CommandIO = { out: (l) => console.log(l), err: (l) => console.error(l) }

export interface SyncCommandOptions {
  preview?: boolean
  profileDirs?: string[]
  json?: boolean
  engine?: SyncEngine
  settings?: Settings
  home?: string
  io?: CommandIO
}

/**
 * One sync. Prints the preview summary; without --preview applies it when there are no conflicts.
 * Exit codes: 0 ok, 1 error, 2 conflicts (nothing applied) or paused.
 */
export async function syncCommand(opts: SyncCommandOptions = {}): Promise<number> {
  const io = opts.io ?? consoleIO
  try {
    if (!opts.settings) forgetSettings()
    const settings = opts.settings ?? (await loadSettings())
    const { mode, folder, profileMap } = settings.cloud
    if (mode !== 'folder' || !folder) {
      io.err('No cloud folder chosen. Choose one in Settings → Cloud (or set cloud.folder in the settings file).')
      return 1
    }
    const profiles = await syncProfiles(settings, { profileDirs: opts.profileDirs, home: opts.home })
    if (!profiles.length) {
      io.err('No profile to sync.')
      return 1
    }
    const engine = opts.engine ?? createSyncEngine({ home: opts.home })
    const preview = await engine.syncPreview({ folder, profiles, profileMap })
    const n = (x: unknown[]) => x.length
    if (opts.json && opts.preview) {
      io.out(JSON.stringify(preview, null, 2))
      return preview.paused || preview.conflicts.length ? 2 : 0
    }
    io.out(`Cloud folder: ${folder}`)
    io.out(`Profiles: ${profiles.map((p) => p.id).join(', ')}`)
    if (preview.paused) {
      io.out(preview.paused.message)
      return 2
    }
    io.out(`To upload: ${n(preview.uploads)}  To download: ${n(preview.downloads)}  To update: ${n(preview.updates)}  To merge: ${n(preview.merges)}`)
    io.out(`Skipped: ${n(preview.skipped)}  Conflicts: ${n(preview.conflicts)}${preview.errors.length ? `  Unreadable device lists: ${n(preview.errors)}` : ''}`)
    if (Object.keys(preview.settings).length) io.out(`Settings from other devices: ${Object.keys(preview.settings).length}`)
    if (preview.duplicateDevice) io.out('Warning: another computer is writing this device\'s list (same device id).')
    if (preview.conflicts.length) {
      io.out('')
      io.out('Conflicts (resolve them on the Sync page):')
      for (const c of preview.conflicts) io.out(`  ${c.profile}: ${c.name}`)
      if (!opts.preview) io.out('Nothing was applied.')
      return 2
    }
    if (opts.preview) return 0
    if (preview.duplicateDevice) {
      io.out('Nothing was applied. Sync from the Sync page to decide.')
      return 2
    }
    const result = await engine.syncApply(preview.id)
    const written = result.profiles.reduce((s, p) => s + p.written.length, 0)
    const uploaded = result.profiles.reduce((s, p) => s + p.uploaded, 0)
    const backups = result.profiles.reduce((s, p) => s + p.backups.length, 0)
    io.out(`Synced: ${written} file${written === 1 ? '' : 's'} written here, ${uploaded} uploaded${backups ? `, ${backups} backed up first` : ''}.`)
    return 0
  } catch (e) {
    if (e instanceof LockedError || e instanceof NotSetUpError || e instanceof SyncBusyError) io.err(e.message)
    else io.err(`Sync failed: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}

const ago = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : 'never')

export async function daemonCommand(sub: string | undefined, opts: { dryRun?: boolean; json?: boolean; intervalMs?: number; env?: DaemonEnv; io?: CommandIO } = {}): Promise<number> {
  const io = opts.io ?? consoleIO
  const env = opts.env ?? daemonEnv()
  try {
    switch (sub) {
      case undefined:
      case 'run': {
        const ac = new AbortController()
        const stop = () => ac.abort()
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
        if (process.stdout.isTTY) io.out(`Background sync running (every ${Math.round((opts.intervalMs ?? DEFAULT_INTERVAL_MS) / 60_000)} min). Log: ${(await daemonStatus({ env })).logFile}. Ctrl+C to stop.`)
        // The daemon also hosts the menu bar's glance service and control socket (and the app, when tray.showAtLogin).
        const host = async (d: DaemonControl) => (await import('./core/glance/tray.js')).startDaemonGlance(d)
        await runDaemon({ signal: ac.signal, intervalMs: opts.intervalMs, echo: !!process.stdout.isTTY, host })
        return 0
      }
      case 'install': {
        const r = await installDaemon({ dryRun: opts.dryRun, env })
        if (opts.dryRun) {
          io.out(`Would write ${r.file}:\n`)
          io.out(r.content)
          for (const a of r.also ?? []) io.out(`Would write ${a.file}:\n\n${a.content}`)
          io.out('Then run:')
          for (const c of r.commands) io.out(`  ${c.join(' ')}`)
        } else {
          await rm(daemonByTrayFile(env), { force: true }) // installed for sync now, not only for the menu bar
          io.out(`Installed ${r.file} and started background sync.`)
          io.out('It syncs only when cloud.autoSync is on (Settings → Cloud → Background sync).')
        }
        return 0
      }
      case 'uninstall': {
        const r = await uninstallDaemon({ env })
        await rm(daemonByTrayFile(env), { force: true })
        io.out(r.removed ? `Stopped background sync and removed ${r.file}.` : 'Background sync was not installed.')
        return 0
      }
      case 'status': {
        const s = await daemonStatus({ env })
        if (opts.json) {
          io.out(JSON.stringify(s, null, 2))
          return 0
        }
        io.out(`Installed: ${s.supported ? (s.installed ? `yes (${s.file})` : 'no') : `not supported on ${s.platform}`}`)
        io.out(`Running: ${s.running ? `yes (pid ${s.pid})` : 'no'}`)
        const st = s.status
        if (st) {
          io.out(`Auto sync: ${st.autoSync ? 'on' : 'off'}`)
          io.out(`Last run: ${ago(st.lastRun?.at)}${st.lastRun ? ` — ${st.lastRun.outcome}${st.lastRun.message ? ` (${st.lastRun.message})` : ''}` : ''}`)
          if (s.running) io.out(`Next run: ${ago(st.nextRun)}`)
          const na = st.needsAttention
          if (na.conflicts) io.out(`Needs you: ${na.conflicts} conflict${na.conflicts === 1 ? '' : 's'} — open the Sync page.`)
          if (na.locked) io.out('Needs you: unlock sync on this computer (Settings → Cloud).')
          if (na.paused) io.out(`Paused: ${na.paused}`)
          for (const e of na.errors) io.out(`Error: ${e}`)
        }
        io.out(`Log: ${s.logFile}`)
        const tail = await logTail(env, 5)
        if (tail.length) io.out(tail.map((l) => `  ${l}`).join('\n'))
        return 0
      }
      default:
        io.err(`Unknown daemon command: ${sub}. Use install, uninstall or status.`)
        return 1
    }
  } catch (e) {
    if (e instanceof DaemonRunningError || e instanceof DaemonUnsupportedError) io.err(e.message)
    else io.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}

/** Marks a daemon login item that `adsync tray install` added (it wasn't there for sync), so uninstall can remove it. */
const daemonByTrayFile = (env: DaemonEnv) => path.join(env.cacheDir, 'daemon-by-tray')

export interface TrayCommandOptions {
  dryRun?: boolean
  env?: DaemonEnv
  io?: CommandIO
  /** The app binary (default: found like `ads tray`); tests pass null. */
  bin?: string | null
}

/**
 * `adsync tray install|uninstall [--dry-run]`. install: tray.showAtLogin on, and the background service (which starts
 * the app at login) installed if it isn't. uninstall: the setting off and the app stopped; the background service stays
 * (it runs sync) unless `tray install` alone added it and background sync is off.
 */
export async function trayCommand(sub: string | undefined, opts: TrayCommandOptions = {}): Promise<number> {
  const io = opts.io ?? consoleIO
  const env = opts.env ?? daemonEnv()
  const tray = await import('./core/glance/tray.js')
  const { hostPaths, whoServes } = await import('./core/glance/host.js')
  const paths = hostPaths(env.cacheDir)
  const dry = !!opts.dryRun
  try {
    if (sub !== 'install' && sub !== 'uninstall') {
      io.err(`Unknown tray command: ${sub ?? '(none)'}. Use install or uninstall (start the app with: ads tray).`)
      return 1
    }
    if (env.platform !== 'darwin') {
      io.err('The menu bar app is macOS only for now. Use: ads status')
      return 1
    }
    const info = await daemonStatus({ env })
    forgetSettings()
    const settings = await loadSettings()
    const marker = daemonByTrayFile(env)
    if (sub === 'install') {
      const bin = opts.bin === undefined ? tray.trayBinary() : opts.bin
      if (dry) {
        io.out(`Would set tray.showAtLogin = true in ${settingsFile()}${settings.tray.showAtLogin ? ' (already on)' : ''}.`)
        if (info.installed) io.out(`The background service is already installed (${info.file}); it starts the menu bar app at login.`)
        else {
          const r = await installDaemon({ dryRun: true, env })
          io.out(`The background service (adsync daemon) starts the menu bar app at login. It isn't installed, so this would write ${r.file}:\n`)
          io.out(r.content)
          io.out('Then run:')
          for (const c of r.commands) io.out(`  ${c.join(' ')}`)
          io.out(`and note in ${marker} that it was added for the menu bar.`)
          io.out('It syncs only when cloud.autoSync is on.')
        }
        if (!bin) io.out('Note: the menu bar app is not built yet: (cd tray/src-tauri && cargo build --release), or set ADS_TRAY_BIN.')
        io.out('Nothing was changed (dry run).')
        return 0
      }
      await updateSettings({ tray: { showAtLogin: true } })
      io.out(`Set tray.showAtLogin = true in ${settingsFile()}.`)
      if (!info.installed) {
        const r = await installDaemon({ env })
        await writeFile(marker, new Date().toISOString() + '\n', { mode: 0o600 })
        io.out(`Installed ${r.file} and started the background service; it starts the menu bar app now and at each login.`)
        io.out('It syncs only when cloud.autoSync is on.')
      } else {
        io.out(`The background service is already installed (${info.file}); it starts the menu bar app at login.`)
        if ((await whoServes(paths.socket))?.host === 'daemon' && bin) {
          const r = await tray.launchTrayApp(bin, paths)
          io.out(r === 'started' ? 'Started the menu bar app.' : 'The menu bar app is already running.')
        } else io.out('Start it now with: ads tray')
      }
      if (!bin) io.out('Note: the menu bar app is not built yet: (cd tray/src-tauri && cargo build --release), or set ADS_TRAY_BIN.')
      return 0
    }
    // uninstall
    const removeDaemon = info.installed && existsSync(marker) && !settings.cloud.autoSync
    if (dry) {
      io.out(`Would set tray.showAtLogin = false in ${settingsFile()} and stop the menu bar app.`)
      if (removeDaemon) io.out(`Would also remove the background service (${info.file}): "adsync tray install" added it and background sync is off.`)
      else if (info.installed) io.out(`The background service stays installed (${info.file}): it runs background sync. Remove it with: adsync daemon uninstall`)
      io.out('Nothing was changed (dry run).')
      return 0
    }
    await updateSettings({ tray: { showAtLogin: false } })
    const stopped = await tray.stopTrayApp(paths)
    io.out(`The menu bar app no longer starts at login${stopped ? ' and was stopped' : ''}.`)
    if (removeDaemon) {
      const r = await uninstallDaemon({ env })
      await rm(marker, { force: true })
      io.out(`Removed the background service too (${r.file}): "adsync tray install" added it and background sync is off.`)
    } else if (info.installed) io.out(`The background service stays installed (${info.file}): it runs background sync. Remove it with: adsync daemon uninstall`)
    return 0
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}
