#!/usr/bin/env node
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { startServer } from './server/app.js'
import { loadSettings, settingsFile } from './core/settings.js'

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    profile: { type: 'string', multiple: true },
    key: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (values.help) {
  console.log(`AgentsDotSync — see your AI coding agents' setup

Usage: agentsdotsync [options]   (short: adsync)

  --port <n>        Port on 127.0.0.1 (default from settings, else 4417)
  --profile <dir>   Show this folder instead of detected profiles (repeatable)
  --no-open         Don't open the browser
  -h, --help        Show this help`)
  process.exit(0)
}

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
  console.log(`\n  AgentsDotSync is running (read-only)\n\n  Open: ${url}\n  Settings: ${settingsFile()}\n\n  Press Ctrl+C to stop.\n`)
  if (openBrowser) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
    execFile(cmd, [url], () => {})
  }
})
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Try --port <another>.` : e.message)
  process.exit(1)
})
