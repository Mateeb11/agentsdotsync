import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { encodeProjectPath, guessProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { createApp } from '../src/server/app.js'

// Keep the session index cache out of the real ~/.cache during tests.
process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

const ROOT = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const PORT = 4998
const app = createApp({ port: PORT, key: 'k', profileDirs: [ROOT] })
const get = async (url: string) => {
  const res = await app.request(url, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })
  return { status: res.status, text: await res.text() }
}
const json = async (url: string) => JSON.parse((await get(url)).text)

const DIR = '-Users-test-Code-demo'
const ID = '11111111-1111-1111-1111-111111111111'

describe('path codec', () => {
  it('encodes like Claude Code does', () => {
    expect(encodeProjectPath('/Users/alex/Documents/Code/my app')).toBe('-Users-alex-Documents-Code-my-app')
    expect(guessProjectPath(DIR)).toBe('/Users/test/Code/demo')
  })
})

describe('sessions API', () => {
  it('groups sessions by project with the real path and a summary', async () => {
    const groups = await json('/api/claude/default/sessions')
    expect(groups.filter((g: { sessions: unknown[] }) => g.sessions.length)).toHaveLength(2) // demo + the agent swarm (agents.test.ts)
    expect(groups[0].path).toBe('/Users/test/Code/demo')
    expect(groups[0].pathGuessed).toBe(false)
    const s = groups[0].sessions[0]
    expect(s).toMatchObject({ id: ID, title: 'Demo session', titleSource: 'ai', prompts: 1, replies: 1, model: 'claude-opus-5-5' })
  })

  it('reads a conversation, tolerating unknown records and a cut-off last line', async () => {
    const d = await json(`/api/claude/default/sessions/${DIR}/${ID}`)
    expect(d.items.map((i: { kind: string }) => i.kind)).toEqual(['prompt', 'text'])
    expect(d.items[1].text).toBe('Hi!')
  })

  it('rejects path tricks in session ids', async () => {
    expect((await get(`/api/claude/default/sessions/..%2F..%2F/${ID}`)).status).toBe(404)
    expect((await get(`/api/claude/default/sessions/${DIR}/..%2Fsettings`)).status).toBe(404)
  })

  it('searches prompts', async () => {
    const hits = await json('/api/claude/default/search?q=hello')
    expect(hits).toHaveLength(1)
    expect((await json('/api/claude/default/search?q=nothing-like-this')).length).toBe(0)
  })

  it('marks a status file whose process is gone as stale', async () => {
    const live = await json('/api/claude/default/live')
    expect(live).toEqual([expect.objectContaining({ sessionId: ID, pid: 999999, status: 'stale' })])
  })

  it('leaks no planted secret through session routes', async () => {
    for (const url of ['/api/claude/default/sessions', `/api/claude/default/sessions/${DIR}/${ID}`, '/api/claude/default/search?q=key', '/api/claude/default/live']) {
      expect((await get(url)).text, url).not.toContain('sk-ant-FAKE')
    }
  })
})
