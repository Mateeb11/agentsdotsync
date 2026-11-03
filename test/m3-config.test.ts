import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

const ROOT = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const PORT = 4996
const app = createApp({ port: PORT, key: 'k', profileDirs: [ROOT] })
const get = async (url: string) => (await app.request(url, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })).text()
const json = async (url: string) => JSON.parse(await get(url))
const FAKE_SECRETS = ['FAKE_USER_ID_123', 'FAKE_SECRET_ENV_VALUE', 'ghp_FAKEFAKE', 'sk-ant-FAKE', 'test@example.com', 'FAKE-UUID', 'accountUuid']

describe('config', () => {
  it('reads settings, permissions, env names and MCP servers', async () => {
    const c = await json('/api/claude/default/config')
    expect(c.settings).toEqual([expect.objectContaining({ key: 'model', value: 'opus', source: 'user', overridden: false })])
    expect(c.permissions.rules).toEqual([{ kind: 'allow', rule: 'Bash(ls:*)', source: 'user' }])
    expect(c.env).toEqual([{ name: 'GITHUB_TOKEN', source: 'user' }])
    expect(c.mcpServers).toEqual([expect.objectContaining({ name: 'demo', scope: 'user', type: 'stdio', target: 'node server.js' })])
    expect(c.instructions.exists).toBe(true)
  })
})

describe('app state', () => {
  it('summarizes .claude.json without account details', async () => {
    const a = await json('/api/claude/default/appstate')
    expect(a.signedIn).toBe(true)
    expect(a.projects).toEqual([expect.objectContaining({ path: '/Users/test/Code/demo', trusted: true })])
    expect(a.raw.oauthAccount).toBe('••••••')
  })
})

describe('history and memory', () => {
  it('lists prompts and memory files', async () => {
    const h = await json('/api/claude/default/history?q=hel')
    expect(h.total).toBe(1)
    expect(h.prompts[0]).toMatchObject({ text: 'hello', project: '/Users/test/Code/demo' })
    const m = await json('/api/claude/default/memory')
    expect(m).toEqual([expect.objectContaining({ path: '/Users/test/Code/demo', files: [expect.objectContaining({ name: 'MEMORY.md' }), expect.objectContaining({ name: 'demo-plan.md' })] })])
  })
})

it('leaks no planted secret through config, app state or history', async () => {
  for (const url of ['/api/claude/default/config', '/api/claude/default/appstate', '/api/claude/default/history', '/api/claude/default/memory']) {
    const text = await get(url)
    for (const s of FAKE_SECRETS) expect(text, `${url} leaked ${s}`).not.toContain(s)
  }
})
