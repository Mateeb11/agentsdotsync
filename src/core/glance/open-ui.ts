// "Open AgentsDotSync" from the menu bar: opens the full web UI in the browser, starting the local server first when
// it isn't running. The page key is only ever put in the URL handed to the browser, never printed or logged.

import { spawn as realSpawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cacheDir } from '../index-cache.js'
import { realExec, type ExecFn } from '../profiles/paths.js'

export const UI_PORT = 4417

type SpawnFn = (cmd: string, args: string[], opts: { detached: boolean; stdio: 'ignore' }) => { unref(): void }

export interface OpenUiOptions {
  page?: string
  port?: number
  exec?: ExecFn
  spawn?: SpawnFn
  fetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<unknown>
  /** The machine's page key (default: <cacheDir>/key, the file the server keeps it in). */
  readKey?: () => string | null
  /** dist/cli.js to start the server with. */
  cliPath?: string
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
  platform?: NodeJS.Platform
}

/** The key the web server uses: see persistentKey() in src/server/app.ts ("One key per machine"). */
export function readUiKey(): string | null {
  try {
    const k = readFileSync(path.join(cacheDir(), 'key'), 'utf8').trim()
    return k.length >= 32 ? k : null
  } catch {
    return null
  }
}

/** dist/cli.js next to this bundle; when running from source, the built one in the repo. */
export function defaultCliPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [path.join(here, 'cli.js'), path.resolve(here, '../../../dist/cli.js')]
  return candidates.find((c) => existsSync(c)) ?? candidates[0]
}

/** Only simple route paths ("sync", "/profiles/work"); anything else opens the start page. */
function cleanPage(page: string | undefined): string {
  const p = (page ?? '').replace(/^\/+/, '')
  return /^[A-Za-z0-9/_-]{0,200}$/.test(p) && !p.includes('//') ? p : ''
}

export async function openFullUi(opts: OpenUiOptions = {}): Promise<{ url: string; started: boolean }> {
  const port = opts.port ?? UI_PORT
  const base = `http://127.0.0.1:${port}`
  const doFetch = opts.fetch ?? ((u: string, init?: { signal?: AbortSignal }) => fetch(u, init))
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const exec = opts.exec ?? realExec
  const readKey = opts.readKey ?? readUiKey

  const up = async () => {
    try {
      await doFetch(`${base}/`, { signal: AbortSignal.timeout(1000) })
      return true
    } catch {
      return false
    }
  }

  let started = false
  if (!(await up())) {
    const child = (opts.spawn ?? (realSpawn as unknown as SpawnFn))(process.execPath, [opts.cliPath ?? defaultCliPath(), '--no-open', '--port', String(port)], { detached: true, stdio: 'ignore' })
    child.unref()
    started = true
    const tries = Math.max(1, Math.ceil((opts.waitMs ?? 8000) / 200))
    let ok = false
    for (let i = 0; i < tries && !ok; i++) {
      await sleep(200)
      ok = await up()
    }
    if (!ok) throw new Error(`AgentsDotSync did not start on port ${port}`)
  }

  const key = readKey()
  const url = `${base}/${cleanPage(opts.page)}${key ? `?key=${encodeURIComponent(key)}` : ''}`
  const platform = opts.platform ?? process.platform
  const opener = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open'
  const r = await exec(opener, [url])
  // explorer exits 1 even when it worked
  if (r.code !== 0 && platform !== 'win32') throw new Error('Could not open the browser')
  return { url, started }
}
