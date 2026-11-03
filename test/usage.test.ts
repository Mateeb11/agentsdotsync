import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

const ROOT = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const PORT = 4994
const app = createApp({ port: PORT, key: 'k', profileDirs: [ROOT] })
const get = async (url: string) => (await app.request(url, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })).text()

describe('usage', () => {
  it('reads plan limits from the status line cache, known keys only', async () => {
    const text = await get('/api/claude/default/usage')
    expect(text).not.toContain('sk-ant-FAKE')
    expect(text).not.toContain('access_token')
    const u = JSON.parse(text)
    expect(u.limits.windows).toEqual([
      { id: 'five', label: '5-hour window', pct: 53, resetsAt: 1793700000000 },
      { id: 'seven', label: 'Weekly · all models', pct: 34, resetsAt: 1794000000000 },
      { id: 'scoped', label: 'Weekly · Fable', pct: 0, resetsAt: 1794000000000 },
    ])
    expect(u.limits.fetchedAt).toBe(1793690000000)
  })

  it('counts each reply once, including sub-agent replies', async () => {
    const groups = JSON.parse(await get('/api/claude/default/sessions'))
    const s = groups.flatMap((g: { sessions: unknown[] }) => g.sessions)[0]
    expect(s.tokens).toEqual({ input: 10, output: 100, cacheRead: 1000, cacheWrite: 5, replies: 1 })
  })
})

it('copes with a messy cache file from another script', async () => {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'ads-messy-')), '.claude-messy')
  mkdirSync(dir)
  writeFileSync(
    path.join(dir, 'usage-cache.env'),
    '# comment\nfive_pct="33"\nfive_reset=1793711329000\nseven_pct = 70\nscoped_name=Sonnet <b>bold</b>\nscoped_pct=abc\naccess_token=sk-ant-SHOULDNEVERSHOWUP123456\n',
  )
  const messy = createApp({ port: PORT, key: 'k', profileDirs: [dir] })
  const text = await (await messy.request('/api/claude/claude-messy/usage', { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })).text()
  expect(text).not.toContain('SHOULDNEVER')
  expect(JSON.parse(text).limits.windows).toEqual([
    { id: 'five', label: '5-hour window', pct: 33, resetsAt: 1793711329000 },
    { id: 'seven', label: 'Weekly · all models', pct: 70, resetsAt: null },
    { id: 'scoped', label: 'Weekly · Sonnet bold', pct: null, resetsAt: null },
  ])
})
