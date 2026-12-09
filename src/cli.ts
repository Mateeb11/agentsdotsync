#!/usr/bin/env node
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { daemonCommand, syncCommand, trayCommand } from './commands.js'
import { loadSettings, settingsFile } from './core/settings.js'
import { startServer } from './server/app.js'
import pkg from '../package.json' with { type: 'json' }

// `adsync run <profile> [claude args…]` passes everything after the profile to claude, so it's routed before parseArgs.
if (process.argv[2] === 'run') {
  const { adsMain } = await import('./core/profiles/cli.js')
  process.exit(await adsMain(process.argv.slice(3)))
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    profile: { type: 'string', multiple: true },
    key: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    preview: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    yes: { type: 'boolean', short: 'y', default: false },
    ignore: { type: 'string', multiple: true },
    cwd: { type: 'string' },
    terminal: { type: 'string' },
    foreground: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  },
})

if (values.version) {
  console.log(pkg.version)
  process.exit(0)
}

const [command, sub] = positionals

if (values.help) {
  console.log(`AgentsDotSync — see your AI coding agents' setup

Usage: agentsdotsync [options]            Start the local UI (short: adsync)
       adsync sync [--preview] [--profile <dir>] [--json]
                                         Sync once: show what would change; without --preview, apply it
                                         when there are no conflicts (exit code 2 when there are)
       adsync daemon                     Run background sync in the foreground (Ctrl+C to stop)
       adsync daemon install [--dry-run] Run background sync at login (macOS launchd, Linux systemd,
                                         Windows Task Scheduler)
       adsync daemon uninstall           Stop it and remove it
       adsync daemon status [--json]     Installed? Running? Last run, what needs you, log
       adsync tray [stop]                Show the menu bar app (macOS; same as ads tray) / stop it
       adsync tray install [--dry-run]   Show it at login (the background service starts it; installed if needed)
       adsync tray uninstall [--dry-run] Don't show it at login, and stop it (background sync keeps running)

Profiles (several Claude Code accounts side by side):
       ads <profile> [claude args…]      Start claude as that profile (ads work --check: show, start nothing)
       adsync run <profile> [args…]      Same as ads
       adsync profile list [--json]      Profiles, folders, launchers that can be adopted, health
       adsync profile check [<profile>]  Health check (+ launch spec and login presence for one profile)
       adsync profile adopt [<command>…] [--dry-run] [--yes] [--ignore <folder>]
                                         Manage a hand-written alias here (old lines commented out, not deleted)
       adsync profile add | edit <profile> | remove <profile> [--dry-run] [--yes]
       adsync profile undo               Undo the last profile change
       adsync start <profile> [--cwd <dir>] [--terminal cmux|ghostty|iterm|terminal]
                                         Open a new terminal in <dir> (default: here) running that profile

Options:
  --port <n>        Port on 127.0.0.1 (default from settings, else 4417)
  --profile <dir>   Use this folder instead of detected profiles (repeatable)
  --no-open         Don't open the browser
  -v, --version     Print the version
  -h, --help        Show this help`)
  process.exit(0)
}

// exitCode rather than process.exit(), so piped output is flushed first
if (command === 'sync') {
  process.exitCode = await syncCommand({ preview: values.preview, profileDirs: values.profile, json: values.json })
} else if (command === 'profile' || command === 'profiles') {
  const { profileCommand } = await import('./core/profiles/cli.js')
  process.exitCode = await profileCommand(sub, positionals.slice(2), { dryRun: values['dry-run'], yes: values.yes, json: values.json, ignore: values.ignore })
} else if (command === 'start') {
  const { startCommand } = await import('./core/glance/terminals.js')
  process.exitCode = await startCommand(sub, { cwd: values.cwd, terminal: values.terminal })
} else if (command === 'daemon') {
  process.exitCode = await daemonCommand(sub, { dryRun: values['dry-run'], json: values.json })
} else if (command === 'tray') {
  if (sub === 'install' || sub === 'uninstall') process.exitCode = await trayCommand(sub, { dryRun: values['dry-run'] })
  else process.exitCode = await (await import('./core/glance/tray.js')).trayMain(values.foreground ? ['--foreground'] : positionals.slice(1), { out: (l: string) => console.log(l), err: (l: string) => console.error(l) })
} else if (command) {
  console.error(`Unknown command: ${command}. See adsync --help.`)
  process.exitCode = 1
} else {
  await serve()
}

async function serve() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // Flags win over settings; settings win over the built-in defaults.
  const settings = await loadSettings()
  const port = values.port ? Number(values.port) : settings.general.port
  const openBrowser = !values['no-open'] && settings.general.openBrowser
  const { url, server } = startServer({
    port,
    key: values.key ?? process.env.ADS_KEY,
    profileDirs: values.profile,
    webDir: path.join(here, 'web'),
  })

  server.on('listening', () => {
    const mode = settings.cloud.mode === 'folder' ? 'read-only; sync writes only with backups' : 'read-only'
    console.log(`\n  AgentsDotSync is running (${mode})\n\n  Open: ${url}\n  Settings: ${settingsFile()}\n\n  Press Ctrl+C to stop.\n`)
    if (openBrowser) {
      const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
      execFile(cmd, [url], () => {})
    }
  })
  server.on('error', (e: NodeJS.ErrnoException) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Try --port <another>.` : e.message)
    process.exit(1)
  })
}
