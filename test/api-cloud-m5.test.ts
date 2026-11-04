// M5 / M7 routes: encryption switch, start over, clean up, forget a device, live view. Two "computers" (separate
// homes, caches and memory key stores) share one temporary cloud folder. Never touches the real keychain or Drive.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { forgetSettings, settingsFile } from '../src/core/settings.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import { createApp } from '../src/server/app.js'

const SID = '55555555-5555-4555-8555-555555555555'
const LIVE = '66666666-6666-4666-8666-666666666666'
const SECRET = 'sk-ant-api03-PLANTEDSECRETabcdefghijklmnop'
const LATER_SECRET = 'ghp_PLANTEDGITHUBTOKEN1234567890abcd'
const PASS = 'correct horse battery'
const PORT = 4992

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-api-m5-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const cloudFolder = path.join(tmp, 'cloud')

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}
const userLine = (sid: string, cwd: string, text: string, uuid: string) =>
  JSON.stringify({ type: 'user', uuid, cwd, sessionId: sid, timestamp: '2026-11-01T10:00:00Z', message: { role: 'user', content: text } }) + '\n'
const toolLines = (sid: string, cwd: string) =>
  JSON.stringify({ type: 'assistant', uuid: 'a1', cwd, sessionId: sid, timestamp: '2026-11-01T10:01:00Z', message: { model: 'claude-opus-4-1', content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } }) +
  '\n'
const toolResult = (sid: string, cwd: string) =>
  JSON.stringify({ type: 'user', uuid: 'r1', cwd, sessionId: sid, timestamp: '2026-11-01T10:02:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: `files ${LATER_SECRET}` }] } }) + '\n'

function computer(name: string, id: string) {
  const home = path.join(tmp, name, 'home')
  const cache = path.join(tmp, name, 'cache')
  const claude = path.join(home, '.claude')
  mkdirSync(claude, { recursive: true })
  write(path.join(claude, 'CLAUDE.md'), `# ${name} rules\n`)
  const app = path.join(home, 'Code', 'app')
  const proj = path.join(claude, 'projects', encodeProjectPath(app))
  const live = new Set<string>()
  const keyStore = memoryKeyStore()
  const api = createApp({
    port: PORT,
    key: 'k',
    profileDirs: [claude],
    home,
    sync: {
      home,
      cacheDir: cache,
      keyStore,
      device: { id, name },
      scrypt: { N: 1024 },
      liveIds: async () => live,
      now: () => Date.now() + 5 * 60_000,
      settings: null,
      cleanupGraceMs: 0,
      tailIntervalMs: 0,
    },
  })
  const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }
  const req = async (url: string, method = 'GET', body?: unknown) => {
    const res = await api.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, text, json: JSON.parse(text || '{}') }
  }
  const sync = async () => {
    const p = await req('/api/sync/preview', 'POST', {})
    expect(p.status, p.text).toBe(200)
    const a = await req('/api/sync/apply', 'POST', { previewId: p.json.id, resolutions: {} })
    expect(a.status, a.text).toBe(200)
    return p.json
  }
  return { home, claude, app, proj, live, keyStore, api, req, sync }
}

const A = computer('a', 'aaaaaaaaaa')
const B = computer('b', 'bbbbbbbbbb')

beforeAll(() => {
  process.env.ADS_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-config-'))
  mkdirSync(cloudFolder, { recursive: true })
  write(settingsFile(), JSON.stringify({ cloud: { mode: 'folder', folder: cloudFolder } }))
  forgetSettings()
  write(path.join(A.proj, `${SID}.jsonl`), userLine(SID, A.app, 'hello from A', 'u1'))
})

const ROUTES: [string, string][] = [
  ['POST', '/api/cloud/encryption'],
  ['POST', '/api/cloud/encryption/finish'],
  ['POST', '/api/cloud/start-over'],
  ['POST', '/api/sync/cleanup/preview'],
  ['POST', '/api/sync/cleanup'],
  ['POST', '/api/sync/devices/bbbbbbbbbb/forget'],
  ['POST', '/api/sync/tails'],
  ['GET', '/api/sync/live?profile=default'],
  ['GET', `/api/sync/live/default/${LIVE}?device=aaaaaaaaaa&since=0`],
]

describe('M5/M7 routes', () => {
  it('need the key and the right Host', async () => {
    for (const [method, url] of ROUTES) {
      const noKey = await A.api.request(url, { method, headers: { host: `127.0.0.1:${PORT}`, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      expect(noKey.status, url).toBe(401)
      const badHost = await A.api.request(url, { method, headers: { host: 'evil.example:80', cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      expect(badHost.status, url).toBe(403)
    }
  })

  it('live list is empty (not an error) before setup', async () => {
    const r = await A.req('/api/sync/live?profile=default')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ setUp: false, sessions: [] })
  })

  it('both computers set up / unlock and sync', async () => {
    expect((await A.req('/api/cloud/setup', 'POST', { encrypt: true, passphrase: PASS })).status).toBe(200)
    expect((await B.req('/api/cloud/unlock', 'POST', { passphrase: PASS })).status).toBe(200)
    await A.sync()
    await B.sync()
    expect(existsSync(path.join(B.proj, `${SID}.jsonl`))).toBe(true)
  })

  it('live: a session open on A shows on B, masked, and new lines arrive since a position', async () => {
    const file = path.join(A.proj, `${LIVE}.jsonl`)
    write(file, userLine(LIVE, A.app, `please use ${SECRET} for the deploy`, 'l1') + toolLines(LIVE, A.app))
    A.live.add(LIVE)
    const t = await A.req('/api/sync/tails', 'POST', {})
    expect(t.status).toBe(200)
    expect(t.json.written).toBeGreaterThan(0)

    const list = await B.req('/api/sync/live?profile=default')
    expect(list.status).toBe(200)
    expect(list.json.setUp).toBe(true)
    expect(list.json.sessions).toEqual([expect.objectContaining({ sessionId: LIVE, device: { id: 'aaaaaaaaaa', name: 'a' }, projectDir: encodeProjectPath(B.app), projectPath: B.app })])
    expect(list.json.sessions[0].title).toMatch(/^please use ••••••/)
    expect(list.text).not.toContain(SECRET)
    // A doesn't list its own open sessions as "on another device"
    expect((await A.req('/api/sync/live?profile=default')).json.sessions).toEqual([])

    const r = await B.req(`/api/sync/live/default/${LIVE}?device=aaaaaaaaaa&since=0`)
    expect(r.status, r.text).toBe(200)
    expect(r.json).toMatchObject({ live: true, device: { id: 'aaaaaaaaaa', name: 'a' }, reset: false })
    expect(r.json.items.map((i: { kind: string }) => i.kind)).toEqual(['prompt', 'text', 'tool'])
    expect(r.json.items[0].text).toContain('••••••')
    expect(r.text).not.toContain(SECRET)
    expect(r.json.nextPos).toBe(readFileSync(file).length)

    appendFileSync(file, toolResult(LIVE, A.app) + userLine(LIVE, A.app, `next ${SECRET}`, 'l2'))
    expect((await A.req('/api/sync/tails', 'POST', {})).json.written).toBeGreaterThan(0)
    const r2 = await B.req(`/api/sync/live/default/${LIVE}?device=aaaaaaaaaa&since=${r.json.nextPos}`)
    expect(r2.status).toBe(200)
    expect(r2.json.items).toEqual([expect.objectContaining({ kind: 'prompt', text: 'next ••••••' })])
    expect(r2.json.toolResults).toEqual([{ id: 'tu1', result: 'files ••••••', isError: false }]) // patches the call from the first read
    expect(r2.text).not.toContain(SECRET)
    expect(r2.text).not.toContain(LATER_SECRET)
    expect(r2.json.nextPos).toBe(readFileSync(file).length)

    // nothing new: no items, same position
    const r3 = await B.req(`/api/sync/live/default/${LIVE}?device=aaaaaaaaaa&since=${r2.json.nextPos}`)
    expect(r3.json.items).toEqual([])
    expect(r3.json.nextPos).toBe(r2.json.nextPos)
  })

  it('live read: bad input is a 400, an unknown session a clear error', async () => {
    expect((await B.req(`/api/sync/live/nope/${LIVE}`)).status).toBe(400)
    expect((await B.req('/api/sync/live/default/..%2Fx')).status).toBe(400)
    expect((await B.req(`/api/sync/live/default/${LIVE}?device=NOT-AN-ID`)).status).toBe(400)
    const r = await B.req('/api/sync/live/default/77777777-7777-4777-8777-777777777777')
    expect(r.status).toBe(400)
    expect(r.json.error).toMatch(/not in the sync folder/)
  })

  it('clean up old versions: preview, then remove; a used preview is refused', async () => {
    A.live.clear()
    write(path.join(A.claude, 'CLAUDE.md'), '# a rules, version 2\n')
    await A.sync()
    write(path.join(A.claude, 'CLAUDE.md'), '# a rules, version 3\n')
    await A.sync()
    await B.sync()
    const p = await A.req('/api/sync/cleanup/preview', 'POST', {})
    expect(p.status, p.text).toBe(200)
    expect(p.json.count).toBeGreaterThan(0)
    expect(p.json.bytes).toBeGreaterThan(0)
    expect(p.json.profiles.default.count).toBe(p.json.count)
    expect((await A.req('/api/sync/cleanup', 'POST', {})).status).toBe(400)
    const r = await A.req('/api/sync/cleanup', 'POST', { previewId: p.json.id })
    expect(r.status).toBe(200)
    expect(r.json.removed).toBe(p.json.count)
    expect((await A.req('/api/sync/cleanup', 'POST', { previewId: p.json.id })).status).toBe(409)
    expect((await A.req('/api/sync/cleanup/preview', 'POST', {})).json.count).toBe(0)
  })

  it('forget a device and undo it', async () => {
    const f = await A.req('/api/sync/devices/bbbbbbbbbb/forget', 'POST', {})
    expect(f.status).toBe(200)
    expect(f.json.forgotten).toEqual(['bbbbbbbbbb'])
    const d = await A.req('/api/sync/devices')
    expect(d.json.find((x: { id: string }) => x.id === 'bbbbbbbbbb')).toMatchObject({ forgotten: true, name: 'b' })
    // still listed (to undo) once its files are gone from the folder
    const listFile = readdirSync(path.join(cloudFolder, 'AgentsDotSync', 'claude', 'default', 'devices')).find((n) => n.startsWith('bbbbbbbbbb'))!
    const listPath = path.join(cloudFolder, 'AgentsDotSync', 'claude', 'default', 'devices', listFile)
    const saved = readFileSync(listPath)
    rmSync(listPath)
    expect((await A.req('/api/sync/devices')).json.find((x: { id: string }) => x.id === 'bbbbbbbbbb')).toMatchObject({ forgotten: true, name: 'b' })
    writeFileSync(listPath, saved)
    const u = await A.req('/api/sync/devices/bbbbbbbbbb/forget', 'POST', { undo: true })
    expect(u.json.forgotten).toEqual([])
    expect((await A.req('/api/sync/devices')).json.find((x: { id: string }) => x.id === 'bbbbbbbbbb').forgotten).toBeUndefined()
    expect((await A.req('/api/sync/devices/aaaaaaaaaa/forget', 'POST', {})).status).toBe(400) // itself
    expect((await A.req('/api/sync/devices/NOPE/forget', 'POST', {})).status).toBe(400)
  })

  it('turning encryption off needs DECRYPT; the other device is paused mid-switch', async () => {
    const no = await A.req('/api/cloud/encryption', 'POST', { to: 'plain' })
    expect(no.status).toBe(400)
    expect(no.json).toMatchObject({ code: 'confirm', expected: 'DECRYPT' })
    expect((await A.req('/api/cloud/encryption', 'POST', { to: 'plain', confirm: 'decrypt' })).status).toBe(400)
    expect((await A.req('/api/cloud/encryption', 'POST', { to: 'sideways' })).status).toBe(400)
    expect((await A.req('/api/cloud/encryption', 'POST', { to: 'encrypted', passphrase: PASS })).status).toBe(400) // already on

    const r = await A.req('/api/cloud/encryption', 'POST', { to: 'plain', confirm: 'DECRYPT' })
    expect(r.status, r.text).toBe(200)
    expect(r.json).toMatchObject({ to: 'plain', recoveryWords: null })
    expect(r.json.phase).toBe('following') // B still has to follow
    {
      expect(r.json.pending.map((d: { id: string }) => d.id)).toContain('bbbbbbbbbb')
      const s = await A.req('/api/cloud/status')
      expect(s.json.status.migrating).toMatchObject({ to: 'plain', by: 'aaaaaaaaaa', phase: 'following' })
      // B can't start its own switch while A's is running
      const busy = await B.req('/api/cloud/encryption', 'POST', { to: 'encrypted', passphrase: PASS })
      expect(busy.status).toBe(409)
      expect(busy.json.code).toBe('migrating')
      // B follows on its next sync, then A finishes
      await B.sync()
      const fin = await A.req('/api/cloud/encryption/finish', 'POST', {})
      expect(fin.status, fin.text).toBe(200)
      expect(fin.json.phase).toBe('done')
    }
    expect((await A.req('/api/cloud/status')).json.status).toMatchObject({ encrypted: false, migrating: null })
    expect((await A.req('/api/cloud/encryption/finish', 'POST', {})).json.phase).toBe('done') // nothing to finish
  })

  it('turning encryption on needs a long passphrase and returns the recovery words once; force finishes without B', async () => {
    expect((await A.req('/api/cloud/encryption', 'POST', { to: 'encrypted', passphrase: 'short' })).status).toBe(400)
    const r = await A.req('/api/cloud/encryption', 'POST', { to: 'encrypted', passphrase: 'a new long passphrase' })
    expect(r.status, r.text).toBe(200)
    expect(r.json.recoveryWords).toHaveLength(24)
    expect(r.json.confirmIndexes).toHaveLength(3)
    expect(r.text).not.toContain('a new long passphrase')
    expect(r.json.phase).toBe('following')
    const wait = await A.req('/api/cloud/encryption/finish', 'POST', {})
    expect(wait.json).toMatchObject({ phase: 'following', pending: [{ id: 'bbbbbbbbbb', name: 'b' }] })
    const f = await A.req('/api/cloud/encryption/finish', 'POST', { force: true })
    expect(f.status, f.text).toBe(200)
    expect(f.json.phase).toBe('done')
    expect((await A.req('/api/cloud/status')).json.status).toMatchObject({ encrypted: true, migrating: null })
    expect((await A.req('/api/cloud/status')).text).not.toContain(r.json.recoveryWords.join(' '))
  })

  it('a paused preview is surfaced (a switch stopped mid-copy on another computer)', async () => {
    // B has no key for the new data key yet: unlock with the new passphrase first
    expect((await B.req('/api/cloud/unlock', 'POST', { passphrase: 'a new long passphrase' })).status).toBe(200)
    // write meta.json as a switch interrupted while copying
    const metaFile = path.join(cloudFolder, 'AgentsDotSync', 'meta.json')
    const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
    const saved = JSON.stringify(meta)
    writeFileSync(metaFile, JSON.stringify({ ...meta, migrating: { to: 'plain', by: 'aaaaaaaaaa', byName: 'a', startedAt: new Date().toISOString(), phase: 'copying', done: 3, total: 10 } }))
    const p = await B.req('/api/sync/preview', 'POST', {})
    expect(p.status).toBe(200)
    expect(p.json.paused).toMatchObject({ reason: 'encryption-switch', self: false, by: { id: 'aaaaaaaaaa', name: 'a' } })
    expect(p.json.paused.message).toMatch(/Paused: encryption is being changed on a/)
    expect(p.json.uploads).toEqual([])
    expect((await B.req('/api/cloud/status')).json.status.migrating).toMatchObject({ done: 3, total: 10, phase: 'copying' })
    const a = await B.req('/api/sync/apply', 'POST', { previewId: p.json.id })
    expect(a.status).toBe(200)
    expect(a.json.profiles).toEqual([])
    expect((await B.req('/api/sync/cleanup/preview', 'POST', {})).status).toBe(409)
    writeFileSync(metaFile, saved)
  })

  it('start over needs START OVER, empties the cloud folder and keeps local files', async () => {
    const no = await A.req('/api/cloud/start-over', 'POST', { confirm: 'start over' })
    expect(no.status).toBe(400)
    expect(no.json).toMatchObject({ code: 'confirm', expected: 'START OVER' })
    const before = readdirSync(A.proj).sort()
    const r = await A.req('/api/cloud/start-over', 'POST', { confirm: 'START OVER' })
    expect(r.status, r.text).toBe(200)
    expect(r.json.removed).toBeGreaterThan(1)
    expect(existsSync(path.join(cloudFolder, 'AgentsDotSync', 'meta.json'))).toBe(false)
    expect((await A.req('/api/cloud/status')).json.status).toMatchObject({ setUp: false })
    expect(readdirSync(A.proj).sort()).toEqual(before)
    expect(readFileSync(path.join(A.claude, 'CLAUDE.md'), 'utf8')).toContain('version 3')
    expect(A.keyStore.size()).toBe(0)
    // set up again from local files
    expect((await A.req('/api/cloud/setup', 'POST', { encrypt: false })).status).toBe(200)
    await A.sync()
  })
})
