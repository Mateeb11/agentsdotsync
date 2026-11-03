// Cloud sync routes: two "computers" (separate homes, caches and key stores) sharing one temporary cloud folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { forgetSettings, settingsFile } from '../src/core/settings.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import { createApp } from '../src/server/app.js'

const SID = '44444444-4444-4444-4444-444444444444'
const MARKER = 'API_CLOUD_MARKER_91c2'
const PASS = 'correct horse battery'
const PORT = 4991

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-api-cloud-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const cloudFolder = path.join(tmp, 'cloud')

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function computer(name: string, id: string, withSession: boolean) {
  const home = path.join(tmp, name, 'home')
  const cache = path.join(tmp, name, 'cache')
  const claude = path.join(home, '.claude')
  mkdirSync(claude, { recursive: true })
  write(path.join(claude, 'CLAUDE.md'), `# ${name} rules\n`)
  const app = path.join(home, 'Code', 'app')
  if (withSession) {
    const line = JSON.stringify({ type: 'user', uuid: 'u1', cwd: app, sessionId: SID, timestamp: '2026-11-01T10:00:00Z', message: { role: 'user', content: `hello ${MARKER}` } })
    write(path.join(claude, 'projects', encodeProjectPath(app), `${SID}.jsonl`), line + '\n')
  }
  const keyStore = memoryKeyStore()
  const api = createApp({
    port: PORT,
    key: 'k',
    profileDirs: [claude],
    home,
    sync: { home, cacheDir: cache, keyStore, device: { id, name }, scrypt: { N: 1024 }, liveIds: async () => new Set(), now: () => Date.now() + 5 * 60_000, settings: null },
  })
  const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }
  const req = async (url: string, method = 'GET', body?: unknown) => {
    const res = await api.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, text, json: JSON.parse(text || '{}') }
  }
  return { home, claude, app, keyStore, api, req }
}

const A = computer('a', 'aaaaaaaaaa', true)
const B = computer('b', 'bbbbbbbbbb', false)
let words: string[] = []

beforeAll(() => {
  process.env.ADS_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-config-'))
  mkdirSync(cloudFolder, { recursive: true })
  // any folder can be set in the file (only detected folders through the API)
  write(settingsFile(), JSON.stringify({ cloud: { mode: 'folder', folder: cloudFolder } }))
  forgetSettings()
})

const ROUTES: [string, string][] = [
  ['GET', '/api/cloud/status'],
  ['POST', '/api/cloud/setup'],
  ['POST', '/api/cloud/unlock'],
  ['POST', '/api/cloud/passphrase'],
  ['POST', '/api/cloud/recovery'],
  ['POST', '/api/cloud/disconnect'],
  ['POST', '/api/sync/preview'],
  ['POST', '/api/sync/apply'],
  ['GET', '/api/sync/devices'],
  ['GET', '/api/sync/sessions?profile=default'],
]

describe('cloud routes', () => {
  it('need the key', async () => {
    for (const [method, url] of ROUTES) {
      const res = await A.api.request(url, { method, headers: { host: `127.0.0.1:${PORT}`, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      expect(res.status, url).toBe(401)
    }
  })

  it('status before setup', async () => {
    const { json } = await A.req('/api/cloud/status')
    expect(json).toMatchObject({ mode: 'folder', folder: cloudFolder, minPassphrase: 10 })
    expect(json.status).toMatchObject({ setUp: false, unlocked: false })
  })

  it('refuses a short passphrase', async () => {
    const r = await A.req('/api/cloud/setup', 'POST', { encrypt: true, passphrase: 'short' })
    expect(r.status).toBe(400)
    expect(r.json.error).toMatch(/10 characters/)
  })

  it('sets up encrypted sync and shows the recovery words once', async () => {
    const r = await A.req('/api/cloud/setup', 'POST', { encrypt: true, passphrase: PASS })
    expect(r.status).toBe(200)
    words = r.json.recoveryWords
    expect(words).toHaveLength(24)
    expect(r.json.confirmIndexes).toHaveLength(3)
    expect(r.text).not.toContain(PASS)
    const { json, text } = await A.req('/api/cloud/status')
    expect(json.status).toMatchObject({ setUp: true, encrypted: true, unlocked: true })
    expect(text).not.toContain(words.join(' '))
    expect(text).not.toContain(PASS)
  })

  it("can't set up twice", async () => {
    expect((await A.req('/api/cloud/setup', 'POST', { encrypt: true, passphrase: PASS })).status).toBe(409)
    expect((await B.req('/api/cloud/setup', 'POST', { encrypt: false })).status).toBe(409)
  })

  it('A previews and syncs its session up', async () => {
    const p = await A.req('/api/sync/preview', 'POST', {})
    expect(p.status).toBe(200)
    expect(p.json.uploads.map((u: { name: string }) => u.name)).toContain(`project:$HOME/Code/app//${SID}.jsonl`)
    expect(p.text).not.toContain(MARKER)
    const waiting = await A.req('/api/sync/sessions?profile=default')
    expect(waiting.json.sessions[SID]).toEqual({ state: 'waiting' })
    const a = await A.req('/api/sync/apply', 'POST', { previewId: p.json.id, resolutions: {} })
    expect(a.status).toBe(200)
    expect(a.json.profiles[0].uploaded).toBeGreaterThan(0)
    expect((await A.req('/api/sync/apply', 'POST', { previewId: p.json.id })).status).toBe(409) // used up
    const synced = await A.req('/api/sync/sessions?profile=default')
    expect(synced.json.sessions[SID]).toEqual({ state: 'synced' })
    expect(synced.json.lastSyncAt).toBeTruthy()
  })

  it('B is locked until it unlocks', async () => {
    const s = await B.req('/api/cloud/status')
    expect(s.json.status).toMatchObject({ setUp: true, encrypted: true, unlocked: false })
    expect((await B.req('/api/sync/preview', 'POST', {})).status).toBe(423)
    expect((await B.req('/api/sync/devices')).status).toBe(423)
    expect((await B.req('/api/cloud/passphrase', 'POST', { newPassphrase: 'another long passphrase' })).status).toBe(423)
  })

  it('a wrong passphrase or recovery key is refused', async () => {
    const r = await B.req('/api/cloud/unlock', 'POST', { passphrase: 'not the passphrase' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('wrong-secret')
    expect((await B.req('/api/cloud/unlock', 'POST', { recoveryWords: 'abandon ability able' })).status).toBe(400)
    expect((await B.req('/api/cloud/unlock', 'POST', {})).status).toBe(400)
    expect(B.keyStore.size()).toBe(0)
  })

  it('B unlocks with the passphrase, then (after forgetting the key) with the recovery words', async () => {
    const r = await B.req('/api/cloud/unlock', 'POST', { passphrase: PASS })
    expect(r.status).toBe(200)
    expect(r.text).not.toContain(PASS)
    expect((await B.req('/api/cloud/status')).json.status.unlocked).toBe(true)

    const d = await B.req('/api/cloud/disconnect', 'POST', { forgetKey: true })
    expect(d.json).toMatchObject({ ok: true, forgotKey: true })
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8')).cloud.mode).toBe('none')
    expect(existsSync(path.join(cloudFolder, 'AgentsDotSync', 'meta.json'))).toBe(true) // cloud data kept
    expect((await B.req('/api/cloud/unlock', 'POST', { passphrase: PASS })).status).toBe(409) // no folder in use
    write(settingsFile(), JSON.stringify({ cloud: { mode: 'folder', folder: cloudFolder } }))
    forgetSettings()
    expect((await B.req('/api/cloud/status')).json.status.unlocked).toBe(false)

    const w = await B.req('/api/cloud/unlock', 'POST', { recoveryWords: words.join(' ') })
    expect(w.status).toBe(200)
    expect((await B.req('/api/cloud/status')).json.status.unlocked).toBe(true)
  })

  it('B previews and applies: the session is copied to B', async () => {
    const p = await B.req('/api/sync/preview', 'POST', { profiles: ['default'] })
    expect(p.status).toBe(200)
    expect(p.json.downloads.map((u: { name: string }) => u.name)).toContain(`project:$HOME/Code/app//${SID}.jsonl`)
    const a = await B.req('/api/sync/apply', 'POST', { previewId: p.json.id, resolutions: {} })
    expect(a.status).toBe(200)
    const file = path.join(B.claude, 'projects', encodeProjectPath(path.join(B.home, 'Code', 'app')), `${SID}.jsonl`)
    expect(readFileSync(file, 'utf8')).toContain(MARKER)
  })

  it('lists both devices', async () => {
    const d = await B.req('/api/sync/devices')
    expect(d.status).toBe(200)
    const byName = Object.fromEntries(d.json.map((x: { name: string }) => [x.name, x]))
    expect(byName.b).toMatchObject({ self: true })
    expect(byName.a).toMatchObject({ self: false })
    expect(byName.a.files).toBeGreaterThan(0)
  })

  it('changes the passphrase and makes a new recovery key', async () => {
    expect((await A.req('/api/cloud/passphrase', 'POST', { newPassphrase: 'short' })).status).toBe(400)
    const c = await A.req('/api/cloud/passphrase', 'POST', { newPassphrase: 'a brand new passphrase' })
    expect(c.status).toBe(200)
    expect(c.text).not.toContain('a brand new passphrase')
    const r = await A.req('/api/cloud/recovery', 'POST', {})
    expect(r.status).toBe(200)
    expect(r.json.recoveryWords).toHaveLength(24)
    expect(r.json.recoveryWords).not.toEqual(words)

    // a third computer: the old passphrase and old words no longer work, the new ones do
    const C = computer('c', 'cccccccccc', false)
    expect((await C.req('/api/cloud/unlock', 'POST', { passphrase: PASS })).status).toBe(400)
    expect((await C.req('/api/cloud/unlock', 'POST', { recoveryWords: words })).status).toBe(400)
    expect((await C.req('/api/cloud/unlock', 'POST', { recoveryWords: r.json.recoveryWords })).status).toBe(200)
    expect((await C.req('/api/cloud/unlock', 'POST', { passphrase: 'a brand new passphrase' })).status).toBe(200)
  })

  it('unknown preview and bad bodies are clear errors', async () => {
    expect((await A.req('/api/sync/apply', 'POST', { previewId: 'nope' })).status).toBe(409)
    expect((await A.req('/api/sync/apply', 'POST', {})).status).toBe(400)
    expect((await A.req('/api/sync/preview', 'POST', { profiles: ['nope'] })).status).toBe(400)
  })
})

describe('plain (unencrypted) folder', () => {
  it('sets up without a passphrase and has no keys to change', async () => {
    const folder = path.join(tmp, 'plain-cloud')
    mkdirSync(folder, { recursive: true })
    write(settingsFile(), JSON.stringify({ cloud: { mode: 'folder', folder } }))
    forgetSettings()
    const r = await A.req('/api/cloud/setup', 'POST', { encrypt: false })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ encrypted: false, recoveryWords: null })
    expect((await B.req('/api/cloud/status')).json.status).toMatchObject({ setUp: true, encrypted: false, unlocked: true })
    expect((await A.req('/api/cloud/recovery', 'POST', {})).status).toBe(409)
  })
})
