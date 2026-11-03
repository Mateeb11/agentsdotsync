import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { classify } from '../src/core/providers/claude/classify.js'
import { redactJson, redactText } from '../src/core/redact.js'
import { createApp } from '../src/server/app.js'

const HOME = path.join(import.meta.dirname, 'fixtures/fake-home')
const ROOT = path.join(HOME, '.claude')
const PORT = 4999
const KEY = 'test-key'
const FAKE_SECRETS = ['FAKE_USER_ID_123', 'FAKE_SECRET_ENV_VALUE', 'ghp_FAKEFAKE', 'sk-ant-FAKE', 'FAKE_SESSION_KEY_MATERIAL', 'test@example.com']

const app = createApp({ port: PORT, key: KEY, profileDirs: [ROOT] })
const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=${KEY}` }
const get = (url: string, h: Record<string, string> = headers) => app.request(url, { headers: h })

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isSymbolicLink()) continue // links are checked through their targets
      if (e.isDirectory()) walk(p)
      else out[p] = createHash('sha256').update(readFileSync(p)).digest('hex') + ':' + statSync(p).mtimeMs
    }
  }
  walk(dir)
  return out
}

describe('classify', () => {
  it.each([
    ['settings.json', false, 'config'],
    ['skills/hello/SKILL.md', false, 'config'],
    ['projects/-Users-x/abc.jsonl', false, 'sessions'],
    ['history.jsonl', false, 'sessions'],
    ['plans/quiet-fox.md', false, 'sessions'],
    ['plugins/installed_plugins.json', false, 'config'],
    ['plugins/cache/x/a.txt', false, 'rebuildable'],
    ['sessions/123.json', false, 'machine'],
    ['sessions/123.abc.key', false, 'secret'],
    ['.credentials.json', false, 'secret'],
    ['usage-cache.env', false, 'machine'],
    ['other.env', false, 'secret'],
    ['daemon.log', false, 'machine'],
    ['settings.json.bak-20261014', false, 'machine'],
    ['usage-refresh.sh', false, 'config'],
    ['something-new', true, 'unknown'],
  ])('%s → %s', (rel, isDir, cat) => {
    expect(classify(rel, isDir as boolean)).toBe(cat)
  })
})

describe('redact', () => {
  it('masks secret keys, MCP env and token-looking text', () => {
    const out = JSON.stringify(
      redactJson({ userID: 'u', apiKey: 'k', mcpServers: { a: { env: { X: 'v' } } }, note: 'use ghp_ABCDEFGHIJKLMNOPQRSTUVWX', hasTrustDialogAccepted: true }),
    )
    expect(out).not.toMatch(/"u"|"k"|"v"|ghp_ABC/)
    expect(out).toContain('hasTrustDialogAccepted":true')
  })
  it('keeps the Bearer prefix', () => {
    expect(redactText('Authorization: Bearer abcdefghijklmnop')).toBe('Authorization: Bearer ••••••')
  })
})

describe('server security', () => {
  it('rejects a foreign Host header', async () => {
    expect((await get('/api/providers', { ...headers, host: 'evil.com' })).status).toBe(403)
  })
  it('rejects requests without the key', async () => {
    expect((await get('/api/providers', { host: headers.host })).status).toBe(401)
  })
  it('trades the link key for a cookie', async () => {
    const res = await app.request(`/api/session?key=${KEY}`, { method: 'POST', headers: { host: headers.host } })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toContain(`ads_key_${PORT}=`)
  })
  it('refuses paths outside the profile', async () => {
    expect((await get('/api/claude/default/file?path=../../../package.json')).status).toBe(400)
  })
})

describe('explorer API', () => {
  it('lists the root with categories and the app state file', async () => {
    const entries = (await (await get('/api/claude/default/tree')).json()) as { name: string; category: string }[]
    const byName = Object.fromEntries(entries.map((e) => [e.name, e.category]))
    expect(byName['settings.json']).toBe('config')
    expect(byName['projects']).toBe('sessions')
    expect(byName['.claude.json']).toBe('config')
  })
  it('never reads secret files', async () => {
    const body = (await (await get('/api/claude/default/file?path=sessions/123.abc.key')).json()) as { kind: string }
    expect(body.kind).toBe('secret')
  })
  it('summarizes transcripts, tolerating unknown types and a cut-off last line', async () => {
    const body = (await (await get('/api/claude/default/file?path=projects/-Users-test-Code-demo/11111111-1111-1111-1111-111111111111.jsonl')).json()) as {
      kind: string
      types: Record<string, number>
    }
    expect(body.kind).toBe('jsonl')
    expect(body.types['some-future-type']).toBe(1)
    expect(body.types['(unreadable line)']).toBe(1)
  })
  it('leaks no planted secret through any route and changes no file', async () => {
    const before = snapshot(HOME)
    const urls = ['/api/providers', '/api/claude/profiles', '/api/claude/default/tree']
    for (const rel of Object.keys(before).map((p) => path.relative(ROOT, p))) {
      urls.push(`/api/claude/default/file?path=${encodeURIComponent(rel.startsWith('..') ? '.claude.json' : rel)}`)
    }
    for (const dir of ['projects', 'sessions', 'skills/hello', 'plugins']) urls.push(`/api/claude/default/tree?path=${dir}`)
    for (const url of urls) {
      const text = await (await get(url)).text()
      for (const s of FAKE_SECRETS) expect(text, `${url} leaked ${s}`).not.toContain(s)
    }
    expect(snapshot(HOME)).toEqual(before)
  })
})

describe('redact command-line secrets', () => {
  it('masks values after secret-looking flags, in text and in args lists', () => {
    expect(redactText('npx srv --api-key abc123 --name x')).toBe('npx srv --api-key •••••• --name x')
    expect(redactText('run --token=abc123')).toBe('run --token=••••••')
    expect(redactText('Re-authenticate the Google Cloud CLI')).toBe('Re-authenticate the Google Cloud CLI')
    expect(redactText('use non-auth mode')).toBe('use non-auth mode')
    expect(redactJson({ args: ['--api-key', 'abc123', '--port', '80'] })).toEqual({ args: ['--api-key', '••••••', '--port', '80'] })
  })
  it('hides account objects completely, field names included', () => {
    expect(redactJson({ oauthAccount: { accountUuid: 'u', emailAddress: 'a@b.c' } })).toEqual({ oauthAccount: '••••••' })
  })
})
