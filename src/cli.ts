#!/usr/bin/env node
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { startServer } from './server/app.js'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4417' },
    profile: { type: 'string', multiple: true },
    key: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (values.help) {
  console.log(`AgentsDotSync — see your AI coding agents' setup

Usage: agentsdotsync [options]   (short: adsync)

  --port <n>        Port on 127.0.0.1 (default 4417)
  --profile <dir>   Show this folder instead of detected profiles (repeatable)
  --no-open         Don't open the browser
  -h, --help        Show this help`)
  process.exit(0)
}

const here = path.dirname(fileURLToPath(import.meta.url))
const { url, server } = startServer({
  port: Number(values.port),
  key: values.key ?? process.env.ADS_KEY,
  profileDirs: values.profile,
  webDir: path.join(here, 'web'),
})

server.on('listening', () => {
  console.log(`\n  AgentsDotSync is running (read-only)\n\n  Open: ${url}\n\n  Press Ctrl+C to stop.\n`)
  if (!values['no-open']) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
    execFile(cmd, [url], () => {})
  }
})
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${values.port} is in use. Try --port <another>.` : e.message)
  process.exit(1)
})
