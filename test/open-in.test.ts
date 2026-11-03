import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

const ROOT = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const PORT = 4995
const calls: [string, string[]][] = []
const app = createApp({ port: PORT, key: 'k', profileDirs: [ROOT], runner: async (cmd, args) => void calls.push([cmd, args]) })
const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }
const open = (body: object) => app.request('/api/claude/default/open', { method: 'POST', headers, body: JSON.stringify(body) })

describe('open in', () => {
  it('lists the apps that can open things on this machine', async () => {
    const openers = (await (await app.request('/api/openers', { headers })).json()) as { id: string; kind: string }[]
    expect(openers.length).toBeGreaterThan(0)
    expect(openers.some((o) => o.kind === 'files')).toBe(true)
  })

  it('opens a file or folder of the profile with the chosen app, without a shell', async () => {
    const openers = (await (await app.request('/api/openers', { headers })).json()) as { id: string }[]
    calls.length = 0
    const res = await open({ app: openers[0].id, scope: 'file', value: 'skills/hello' })
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0][1].join(' ')).toContain(path.join(ROOT, 'skills/hello'))
  })

  it('opens listed plans and the profile folder', async () => {
    const [opener] = (await (await app.request('/api/openers', { headers })).json()) as { id: string }[]
    const plans = (await (await app.request('/api/claude/default/plans', { headers })).json()) as { id: string; name: string }[]
    const plan = plans.find((p) => p.name === 'quiet-fox.md')!
    expect((await open({ app: opener.id, scope: 'plan', value: plan.id })).status).toBe(200)
    expect((await open({ app: opener.id, scope: 'root' })).status).toBe(200)
  })

  it('refuses anything it does not list', async () => {
    const [opener] = (await (await app.request('/api/openers', { headers })).json()) as { id: string }[]
    calls.length = 0
    expect((await open({ app: opener.id, scope: 'file', value: '../../../package.json' })).status).toBe(400)
    expect((await open({ app: opener.id, scope: 'project', value: '/etc' })).status).toBe(404)
    expect((await open({ app: opener.id, scope: 'plan', value: 'made-up' })).status).toBe(404)
    expect((await open({ app: opener.id, scope: 'something-else', value: '/' })).status).toBe(404)
    expect((await open({ app: 'not-an-app', scope: 'root' })).status).toBe(400)
    // a known project whose folder doesn't exist on this machine
    expect((await open({ app: opener.id, scope: 'project', value: '/Users/test/Code/demo' })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  it('needs POST and the key', async () => {
    expect((await app.request('/api/claude/default/open', { headers })).status).toBe(404)
    const res = await app.request('/api/claude/default/open', { method: 'POST', headers: { host: headers.host }, body: '{}' })
    expect(res.status).toBe(401)
  })
})
