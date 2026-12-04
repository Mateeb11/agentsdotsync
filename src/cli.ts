#!/usr/bin/env node
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { daemonCommand, syncCommand } from './commands.js'
import { loadSettings, settingsFile } from './core/settings.js'
import { startServer } from './server/app.js'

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
    help: { type: 'boolean', short: 'h', default: false },
  },
})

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

Options:
  --port <n>        Port on 127.0.0.1 (default from settings, else 4417)
  --profile <dir>   Use this folder instead of detected profiles (repeatable)
  --no-open         Don't open the browser
  -h, --help        Show this help`)
  process.exit(0)
}

// exitCode rather than process.exit(), so piped output is flushed first
if (command === 'sync') {
  process.exitCode = await syncCommand({ preview: values.preview, profileDirs: values.profile, json: values.json })
} else if (command === 'daemon') {
  process.exitCode = await daemonCommand(sub, { dryRun: values['dry-run'], json: values.json })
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
