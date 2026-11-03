import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { contextWindow } from '../src/core/pricing.js'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

describe('context window', () => {
  it('is 1M for Claude 4.6+ and 5.x, 200K for older models', () => {
    expect(contextWindow('claude-opus-5-5')).toBe(1_000_000)
    expect(contextWindow('claude-opus-4-6')).toBe(1_000_000)
    expect(contextWindow('claude-fable-5-1')).toBe(1_000_000)
    expect(contextWindow('claude-haiku-4-5-20251001')).toBe(200_000)
    expect(contextWindow('claude-opus-4-5-20251101')).toBe(200_000)
    expect(contextWindow('claude-sonnet-4-5[1m]')).toBe(1_000_000)
  })
})

describe('conversation context', () => {
  it('follows the main conversation, once per reply, and records compactions', async () => {
    const root = path.join(mkdtempSync(path.join(os.tmpdir(), 'ads-ctx-')), '.claude-ctx')
    const dir = path.join(root, 'projects', '-tmp-demo')
    mkdirSync(dir, { recursive: true })
    const id = '22222222-2222-2222-2222-222222222222'
    const reply = (uuid: string, msgId: string, t: string, input: number, read: number, sidechain = false) =>
      JSON.stringify({
        type: 'assistant', uuid, isSidechain: sidechain, sessionId: id, cwd: '/tmp/demo', timestamp: t,
        message: { id: msgId, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: 1 } },
      })
    writeFileSync(
      path.join(dir, `${id}.jsonl`),
      [
        reply('a', 'm1', '2026-11-01T10:00:00Z', 1000, 0),
        reply('b', 'm1', '2026-11-01T10:00:01Z', 1000, 0), // same reply written twice
        reply('c', 'm2', '2026-11-01T10:01:00Z', 500, 900_000),
        reply('s', 'm9', '2026-11-01T10:01:30Z', 5, 5_000_000, true), // a sub-agent: not this conversation's context
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-01T10:02:00Z', compactMetadata: { trigger: 'auto', preTokens: 900_500, postTokens: 20_000 } }),
        reply('d', 'm3', '2026-11-01T10:03:00Z', 100, 20_000),
      ].join('\n') + '\n',
    )
    const PORT = 4993
    const app = createApp({ port: PORT, key: 'k', profileDirs: [root] })
    const get = async (url: string) => (await app.request(url, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })).json()

    const s = (await get('/api/claude/claude-ctx/sessions'))[0].sessions[0]
    expect(s.context).toEqual({ tokens: 20_100, peak: 900_500, model: 'claude-opus-5-5', compactions: 1, window: 1_000_000 })

    const d = await get(`/api/claude/claude-ctx/sessions/-tmp-demo/${id}`)
    expect(d.context.map((p: { tokens: number }) => p.tokens)).toEqual([1000, 900_500, 20_100])
    expect(d.compactions).toEqual([{ at: Date.parse('2026-11-01T10:02:00Z'), trigger: 'auto', before: 900_500, after: 20_000 }])
  })
})
