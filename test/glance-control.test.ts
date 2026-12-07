// Control socket (real Unix socket in a short /tmp folder: macOS limits socket paths to ~104 bytes) and openFullUi
// (fetch/spawn/exec faked: no server is started and no browser opened).
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { controlRequest, MAX_LINE, startControlServer, type ControlServer } from '../src/core/glance/control.js'
import { openFullUi } from '../src/core/glance/open-ui.js'
import type { ControlResponse } from '../src/core/glance/types.js'
import type { ExecFn } from '../src/core/profiles/paths.js'

// Menu bar features are macOS-only for now (Unix sockets, /tmp, app bundles): not run on Windows.
const IS_WIN = process.platform === 'win32'

const servers: ControlServer[] = []
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function sockPath() {
  const d = mkdtempSync('/tmp/ads-ctl-')
  dirs.push(d)
  return path.join(d, 'ctl.sock')
}

async function start(handlers: Parameters<typeof startControlServer>[0]['handlers'] = {}, p = sockPath()) {
  const s = await startControlServer({ path: p, handlers })
  servers.push(s)
  return s
}

/** Raw connection: send text, collect `n` response lines. */
function raw(p: string, text: string, n: number): Promise<ControlResponse[]> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(p)
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(text))
    sock.on('data', (c: string) => {
      buf += c
      const lines = buf.split('\n').filter(Boolean)
      if (lines.length >= n) {
        sock.destroy()
        resolve(lines.map((l) => JSON.parse(l)))
      }
    })
    sock.on('error', reject)
  })
}

describe.skipIf(IS_WIN)('control socket', () => {
  it('answers ping by default and runs handlers; socket is 0600', async () => {
    const s = await start({ snapshot: async () => ({ version: 2 }), refresh: async () => undefined })
    expect(statSync(s.path).mode & 0o777).toBe(0o600)
    expect(await controlRequest(s.path, { id: 1, op: 'ping' })).toEqual({ id: 1, ok: true, result: 'pong' })
    expect(await controlRequest(s.path, { id: 2, op: 'snapshot' })).toEqual({ id: 2, ok: true, result: { version: 2 } })
    expect(await controlRequest(s.path, { id: 3, op: 'refresh' })).toEqual({ id: 3, ok: true })
  })

  it('reports handler errors, missing handlers and bad fields', async () => {
    const s = await start({
      syncNow: async () => {
        throw new Error('sync is off')
      },
      startClaude: async (req) => req.profile,
    })
    expect(await controlRequest(s.path, { id: 1, op: 'syncNow' })).toEqual({ id: 1, ok: false, error: 'sync is off' })
    expect(await controlRequest(s.path, { id: 2, op: 'openUi' })).toEqual({ id: 2, ok: false, error: 'openUi is not available' })
    expect(await controlRequest(s.path, { id: 3, op: 'startClaude', profile: 'work', cwd: '/tmp' })).toEqual({ id: 3, ok: true, result: 'work' })
    const bad = await controlRequest(s.path, { id: 4, op: 'startClaude', profile: 'work', cwd: '/tmp', terminal: 'xterm' } as never)
    expect(bad).toMatchObject({ id: 4, ok: false })
    expect(await controlRequest(s.path, { id: 5, op: 'setTerminal', terminal: 'nope' } as never)).toMatchObject({ id: 5, ok: false })
  })

  it('accepts and validates chooseFolderAndStart, pauseSync and resumeSync', async () => {
    const s = await start({
      chooseFolderAndStart: async (req) => ({ profile: req.profile, terminal: req.terminal ?? null }),
      pauseSync: async () => ({ autoSync: false }),
    })
    expect(await controlRequest(s.path, { id: 1, op: 'chooseFolderAndStart', profile: 'work' })).toEqual({ id: 1, ok: true, result: { profile: 'work', terminal: null } })
    expect(await controlRequest(s.path, { id: 2, op: 'chooseFolderAndStart', profile: 'work', terminal: 'ghostty' })).toEqual({ id: 2, ok: true, result: { profile: 'work', terminal: 'ghostty' } })
    expect(await controlRequest(s.path, { id: 3, op: 'chooseFolderAndStart', profile: 'work', terminal: 'xterm' } as never)).toMatchObject({ id: 3, ok: false, error: expect.stringContaining('chooseFolderAndStart needs') })
    expect(await controlRequest(s.path, { id: 4, op: 'chooseFolderAndStart' } as never)).toMatchObject({ id: 4, ok: false })
    expect(await controlRequest(s.path, { id: 5, op: 'chooseFolderAndStart', profile: 7 } as never)).toMatchObject({ id: 5, ok: false })
    expect(await controlRequest(s.path, { id: 6, op: 'pauseSync' })).toEqual({ id: 6, ok: true, result: { autoSync: false } })
    expect(await controlRequest(s.path, { id: 7, op: 'resumeSync' })).toEqual({ id: 7, ok: false, error: 'resumeSync is not available' })
    expect(await controlRequest(s.path, { id: 8, op: 'startClaude', profile: 'work', cwd: '/tmp', terminal: 'terminal' })).toEqual({ id: 8, ok: false, error: 'startClaude is not available' })
  })

  it('bad JSON, unknown ops and over-long lines get an error; the connection keeps working', async () => {
    const s = await start()
    const long = 'x'.repeat(MAX_LINE + 10)
    const res = await raw(s.path, `not json\n{"id":7,"op":"rm"}\n[1]\n${long}\n{"id":8,"op":"ping"}\n`, 5)
    expect(res).toEqual([
      { id: 0, ok: false, error: 'bad JSON' },
      { id: 7, ok: false, error: 'unknown op: rm' },
      { id: 0, ok: false, error: 'expected a JSON object' },
      { id: 0, ok: false, error: 'request too long' },
      { id: 8, ok: true, result: 'pong' },
    ])
  })

  it('an over-long line split across many chunks is rejected once, then the next line works', async () => {
    const s = await start()
    const res = await new Promise<ControlResponse[]>((resolve, reject) => {
      const sock = net.createConnection(s.path)
      let buf = ''
      sock.setEncoding('utf8')
      sock.on('connect', async () => {
        for (let i = 0; i < 5; i++) sock.write('y'.repeat(30 * 1024))
        sock.write('\n{"id":9,"op":"ping"}\n')
      })
      sock.on('data', (c: string) => {
        buf += c
        const lines = buf.split('\n').filter(Boolean)
        if (lines.length >= 2) {
          sock.destroy()
          resolve(lines.map((l) => JSON.parse(l)))
        }
      })
      sock.on('error', reject)
    })
    expect(res).toEqual([
      { id: 0, ok: false, error: 'request too long' },
      { id: 9, ok: true, result: 'pong' },
    ])
  })

  it('answers in request order', async () => {
    const s = await start({
      snapshot: () => new Promise((r) => setTimeout(() => r('slow'), 50)),
      refresh: async () => 'fast',
    })
    const res = await raw(s.path, '{"id":1,"op":"snapshot"}\n{"id":2,"op":"refresh"}\n', 2)
    expect(res.map((r) => r.id)).toEqual([1, 2])
  })

  it('removes a stale socket but refuses to replace a live server or a non-socket file', async () => {
    const p = sockPath()
    // stale: a socket file with nobody listening
    const stale = net.createServer().listen(p)
    await new Promise((r) => stale.once('listening', r))
    await new Promise<void>((r) => {
      // close the handle without removing the file
      ;(stale as unknown as { _handle: { close(): void } })._handle.close()
      r()
    })
    const s = await start({}, p)
    expect((await controlRequest(p, { id: 1, op: 'ping' })).ok).toBe(true)
    await expect(startControlServer({ path: p, handlers: {} })).rejects.toThrow(/already answering/)
    await s.close()

    const f = sockPath()
    writeFileSync(f, 'not a socket')
    await expect(startControlServer({ path: f, handlers: {} })).rejects.toThrow(/not a socket/)
  })

  it('client times out and reports a missing socket', async () => {
    await expect(controlRequest(sockPath(), { id: 1, op: 'ping' }, 300)).rejects.toThrow()
    const s = await start({ snapshot: () => new Promise(() => {}) })
    await expect(controlRequest(s.path, { id: 1, op: 'snapshot' }, 100)).rejects.toThrow(/No answer/)
  })
})

describe.skipIf(IS_WIN)('openFullUi', () => {
  const KEY = 'k'.repeat(32)
  const fakes = (upAfter: number) => {
    let fetches = 0
    const opened: string[][] = []
    const spawned: string[][] = []
    let unrefd = false
    return {
      opened,
      spawned,
      get unrefd() {
        return unrefd
      },
      opts: {
        fetch: async (url: string) => {
          expect(url).toBe('http://127.0.0.1:4417/')
          if (fetches++ < upAfter) throw new Error('ECONNREFUSED')
          return {}
        },
        spawn: (cmd: string, args: string[], o: { detached: boolean; stdio: 'ignore' }) => {
          expect(o).toEqual({ detached: true, stdio: 'ignore' })
          spawned.push([cmd, ...args])
          return { unref: () => void (unrefd = true) }
        },
        exec: (async (cmd, args) => {
          opened.push([cmd, ...args])
          return { code: 0, stdout: '', stderr: '' }
        }) as ExecFn,
        readKey: () => KEY,
        cliPath: '/x/dist/cli.js',
        sleep: async () => {},
        platform: 'darwin' as const,
      },
    }
  }

  it('server up: opens the page with the key', async () => {
    const f = fakes(0)
    expect(await openFullUi({ ...f.opts, page: '/sync' })).toEqual({ url: `http://127.0.0.1:4417/sync?key=${KEY}`, started: false })
    expect(f.spawned).toEqual([])
    expect(f.opened).toEqual([['open', `http://127.0.0.1:4417/sync?key=${KEY}`]])
  })

  it('server down: starts it detached, waits, then opens', async () => {
    const f = fakes(3)
    const r = await openFullUi({ ...f.opts })
    expect(r).toEqual({ url: `http://127.0.0.1:4417/?key=${KEY}`, started: true })
    expect(f.spawned).toEqual([[process.execPath, '/x/dist/cli.js', '--no-open', '--port', '4417']])
    expect(f.unrefd).toBe(true)
    expect(f.opened).toHaveLength(1)
  })

  it('gives up when the server never answers', async () => {
    const f = fakes(Infinity)
    await expect(openFullUi({ ...f.opts, waitMs: 1000 })).rejects.toThrow(/did not start/)
    expect(f.opened).toEqual([])
  })

  it('ignores odd page values', async () => {
    const f = fakes(0)
    for (const page of ['//evil.com', 'a?b=1', 'https://x', '../..']) expect((await openFullUi({ ...f.opts, page })).url).toBe(`http://127.0.0.1:4417/?key=${KEY}`)
  })
})
