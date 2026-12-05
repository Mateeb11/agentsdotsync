// Control socket for the menu bar app: a Unix socket (mode 0600) in the cache folder. One JSON request per line,
// one JSON response line per request, answered in order. The glance service supplies the handlers.

import { chmodSync, mkdirSync } from 'node:fs'
import { lstat, unlink } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { cacheDir } from '../index-cache.js'
import { CONTROL_SOCKET, type ControlRequest, type ControlResponse } from './types.js'
import { isTerminalId } from './terminals.js'

export const MAX_LINE = 64 * 1024

export const controlSocketPath = () => path.join(cacheDir(), CONTROL_SOCKET)

type Op = ControlRequest['op']
export type ControlHandlers = { [K in Op]?: (req: Extract<ControlRequest, { op: K }>) => Promise<unknown> }

const OPS: Op[] = ['ping', 'snapshot', 'refresh', 'syncNow', 'startClaude', 'openUi', 'setTerminal', 'chooseFolderAndStart', 'pauseSync', 'resumeSync']

export interface ControlServer {
  path: string
  close(): Promise<void>
}

/** Checks the fields an op needs; returns an error message or null. */
function invalid(req: Record<string, unknown>): string | null {
  const str = (k: string, optional = false) => (optional && req[k] === undefined) || (typeof req[k] === 'string' && (req[k] as string).length <= 4096)
  switch (req.op as Op) {
    case 'startClaude':
      return str('profile') && str('cwd') && (req.terminal === undefined || isTerminalId(req.terminal)) ? null : 'startClaude needs profile, cwd and an optional known terminal'
    case 'chooseFolderAndStart':
      return str('profile') && (req.terminal === undefined || isTerminalId(req.terminal)) ? null : 'chooseFolderAndStart needs profile and an optional known terminal'
    case 'openUi':
      return str('page', true) ? null : 'openUi: page must be a string'
    case 'setTerminal':
      return isTerminalId(req.terminal) ? null : 'setTerminal: unknown terminal'
    default:
      return null
  }
}

async function answer(line: string, handlers: ControlHandlers): Promise<ControlResponse> {
  let req: unknown
  try {
    req = JSON.parse(line)
  } catch {
    return { id: 0, ok: false, error: 'bad JSON' }
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) return { id: 0, ok: false, error: 'expected a JSON object' }
  const r = req as Record<string, unknown>
  const id = Number.isSafeInteger(r.id) ? (r.id as number) : 0
  if (!OPS.includes(r.op as Op)) return { id, ok: false, error: `unknown op: ${String(r.op).slice(0, 40)}` }
  const bad = invalid(r)
  if (bad) return { id, ok: false, error: bad }
  const handler = (handlers as Record<string, ((q: unknown) => Promise<unknown>) | undefined>)[r.op as string] ?? (r.op === 'ping' ? async () => 'pong' : undefined)
  if (!handler) return { id, ok: false, error: `${String(r.op)} is not available` }
  try {
    const result = await handler(r)
    return result === undefined ? { id, ok: true } : { id, ok: true, result }
  } catch (e) {
    return { id, ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

function serveConnection(sock: net.Socket, handlers: ControlHandlers) {
  sock.setEncoding('utf8')
  let buf = ''
  let discarding = false // inside a line that was already rejected as too long
  let queue = Promise.resolve()
  const send = (res: ControlResponse) => {
    if (!sock.destroyed) sock.write(JSON.stringify(res) + '\n')
  }
  // Responses go out in request order, even when a later handler finishes first.
  const enqueue = (work: () => Promise<ControlResponse>) => {
    queue = queue.then(work).then(send, () => {})
  }
  sock.on('data', (chunk: string) => {
    buf += chunk
    let nl: number
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (discarding) {
        discarding = false
        continue
      }
      if (line.length > MAX_LINE) {
        enqueue(async () => ({ id: 0, ok: false, error: 'request too long' }))
        continue
      }
      if (line.trim()) enqueue(() => answer(line, handlers))
    }
    if (buf.length > MAX_LINE) {
      if (!discarding) enqueue(async () => ({ id: 0, ok: false, error: 'request too long' }))
      discarding = true
      buf = ''
    }
  })
  sock.on('error', () => {})
}

/** True when a server answers ping on `p`. */
async function alive(p: string): Promise<boolean> {
  try {
    return (await controlRequest(p, { id: 0, op: 'ping' }, 500)).ok
  } catch {
    return false
  }
}

/**
 * Listens on `path` (default <cacheDir>/ctl.sock). A leftover socket file is removed only when nothing answers on it;
 * if another server is live this throws.
 */
export async function startControlServer(opts: { path?: string; handlers: ControlHandlers }): Promise<ControlServer> {
  const p = opts.path ?? controlSocketPath()
  mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 })
  const st = await lstat(p).catch(() => null)
  if (st) {
    if (!st.isSocket()) throw new Error(`${p} exists and is not a socket`)
    if (await alive(p)) throw new Error(`Another glance service is already answering on ${p}`)
    await unlink(p)
  }
  const server = net.createServer((sock) => serveConnection(sock, opts.handlers))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // The socket file is created by the synchronous bind inside listen(): a tight umask keeps it private from the
    // start, and the chmod below makes sure.
    const old = process.umask(0o177)
    try {
      server.listen(p, () => {
        server.off('error', reject)
        resolve()
      })
    } finally {
      process.umask(old)
    }
  })
  chmodSync(p, 0o600)
  let closed = false
  return {
    path: p,
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((r) => server.close(() => r()))
      await unlink(p).catch(() => {})
    },
  }
}

/** Sends one request and resolves with its response line. Rejects on connect errors, timeout or a bad reply. */
export function controlRequest(p: string, req: ControlRequest, timeoutMs = 2000): Promise<ControlResponse> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(p)
    let buf = ''
    const done = (err: Error | null, res?: ControlResponse) => {
      clearTimeout(timer)
      sock.destroy()
      if (err) reject(err)
      else resolve(res!)
    }
    const timer = setTimeout(() => done(new Error(`No answer from ${p} within ${timeoutMs} ms`)), timeoutMs)
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'))
    sock.on('data', (chunk: string) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl === -1) {
        if (buf.length > 16 * 1024 * 1024) done(new Error('reply too long'))
        return
      }
      try {
        done(null, JSON.parse(buf.slice(0, nl)) as ControlResponse)
      } catch {
        done(new Error('bad reply'))
      }
    })
    sock.on('error', (e) => done(e))
    sock.on('close', () => done(new Error('connection closed without a reply')))
  })
}
