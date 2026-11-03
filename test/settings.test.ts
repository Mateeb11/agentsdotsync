import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULTS, forgetSettings, loadSettings, MACHINE_ONLY, sanitize, settingsFile } from '../src/core/settings.js'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

const ROOT = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const PORT = 4990
const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }
const calls: [string, string[]][] = []
const app = createApp({ port: PORT, key: 'k', profileDirs: [ROOT], runner: async (cmd, args) => void calls.push([cmd, args]) })
const req = (url: string, method = 'GET', body?: unknown) =>
  app.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })

beforeEach(() => {
  process.env.ADS_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-config-'))
  forgetSettings()
})

describe('settings file', () => {
  it('uses the defaults when the file is missing or broken', async () => {
    expect(await loadSettings()).toEqual(DEFAULTS)
    mkdirSync(path.dirname(settingsFile()), { recursive: true })
    writeFileSync(settingsFile(), '{ not json')
    forgetSettings()
    expect(await loadSettings()).toEqual(DEFAULTS)
  })

  it('drops invalid values, keeps valid ones and unknown keys', () => {
    const s = sanitize({ ui: { theme: 'dark', endedWindow: 99 }, warnings: { contextNearLimit: 'lots' }, future: { x: 1 } }) as unknown as Record<string, unknown>
    expect((s.ui as Record<string, unknown>).theme).toBe('dark')
    expect((s.ui as Record<string, unknown>).endedWindow).toBe(24)
    expect((s.warnings as Record<string, unknown>).contextNearLimit).toBe(80)
    expect(s.future).toEqual({ x: 1 })
  })

  it('saves changes from the UI, owner-only, keeping unknown keys', async () => {
    mkdirSync(path.dirname(settingsFile()), { recursive: true })
    writeFileSync(settingsFile(), JSON.stringify({ future: { kept: true } }))
    forgetSettings()
    const res = await req('/api/settings', 'PATCH', { ui: { theme: 'dark', messageOrder: 'oldest' } })
    expect(res.status).toBe(200)
    const saved = JSON.parse(readFileSync(settingsFile(), 'utf8'))
    expect(saved.ui).toMatchObject({ theme: 'dark', messageOrder: 'oldest' })
    expect(saved.future).toEqual({ kept: true })
    if (process.platform !== 'win32') expect(statSync(settingsFile()).mode & 0o777).toBe(0o600)
  })

  it('refuses unknown, invalid and file-only settings, writing nothing', async () => {
    for (const patch of [{ ui: { nope: 1 } }, { ui: { theme: 'neon' } }, { nope: {} }, { openIn: { custom: [] } }, { profiles: { extraFolders: ['/etc'] } }, { privacy: { safeEnvNames: ['X'] } }, { ui: { theme: 'dark', endedWindow: 5 } }]) {
      expect((await req('/api/settings', 'PATCH', patch)).status, JSON.stringify(patch)).toBe(400)
    }
    expect(() => statSync(settingsFile())).toThrow()
  })

  it('resets a section but keeps file-only settings', async () => {
    mkdirSync(path.dirname(settingsFile()), { recursive: true })
    writeFileSync(settingsFile(), JSON.stringify({ profiles: { extraFolders: ['/tmp'], hidden: ['x'] } }))
    forgetSettings()
    const body = await (await req('/api/settings/reset', 'POST', { sections: ['profiles'] })).json()
    expect(body.settings.profiles).toMatchObject({ extraFolders: ['/tmp'], hidden: [] })
  })
})

describe('settings change behavior', () => {
  it('masks extra text patterns from settings', async () => {
    await req('/api/settings', 'PATCH', { privacy: { secretTextPatterns: ['nice'] } })
    const view = await (await req('/api/claude/default/file?path=CLAUDE.md')).json()
    expect(view.text).not.toContain('nice')
  })

  it('shows env values only for names listed in the file', async () => {
    let c = await (await req('/api/claude/default/file?path=settings.json')).json()
    expect(c.data.env.GITHUB_TOKEN).toBe('••••••')
    mkdirSync(path.dirname(settingsFile()), { recursive: true })
    writeFileSync(settingsFile(), JSON.stringify({ privacy: { safeEnvNames: ['GITHUB_TOKEN'] } }))
    await req('/api/settings/reload', 'POST')
    c = await (await req('/api/claude/default/file?path=settings.json')).json()
    // the name is allowed, but the value still goes through text masking, which catches the token format
    expect(c.data.env.GITHUB_TOKEN).toBe('••••••')
  })

  it('shows a harmless env value once its name is allowed in the file', async () => {
    const root = path.join(mkdtempSync(path.join(os.tmpdir(), 'ads-env-')), '.claude-env')
    mkdirSync(root)
    writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ env: { CLOUD_ML_REGION: 'global' } }))
    const envApp = createApp({ port: PORT, key: 'k', profileDirs: [root] })
    const view = async () => (await (await envApp.request('/api/claude/claude-env/file?path=settings.json', { headers })).json()).data.env.CLOUD_ML_REGION
    expect(await view()).toBe('••••••')
    mkdirSync(path.dirname(settingsFile()), { recursive: true })
    writeFileSync(settingsFile(), JSON.stringify({ privacy: { safeEnvNames: ['CLOUD_ML_REGION'] } }))
    forgetSettings()
    expect(await view()).toBe('global')
  })

  it('applies the price adjustment to costs', async () => {
    const before = (await (await req('/api/claude/default/sessions')).json())[0].sessions[0].tokens.costUSD
    await req('/api/settings', 'PATCH', { cost: { adjustmentPercent: 100 } })
    const after = (await (await req('/api/claude/default/sessions')).json())[0].sessions[0].tokens.costUSD
    expect(after).toBeCloseTo(before * 2, 12)
  })

  it('hides profiles and turns Open in off in read-only mode', async () => {
    await req('/api/settings', 'PATCH', { profiles: { hidden: ['default'] }, openIn: { readOnly: true } })
    expect(await (await req('/api/claude/profiles')).json()).toEqual([])
    expect(await (await req('/api/openers')).json()).toEqual([])
    calls.length = 0
    expect((await req('/api/claude/default/open', 'POST', { app: 'finder', scope: 'root' })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe('cloud settings', () => {
  const fakeHome = () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'ads-home-'))
    const drive = path.join(home, 'Library/CloudStorage/GoogleDrive-me@example.com/My Drive')
    mkdirSync(drive, { recursive: true })
    const other = mkdtempSync(path.join(os.tmpdir(), 'ads-other-'))
    return { home, drive, other }
  }

  it('defaults to no cloud, with this computer as the device name', async () => {
    const s = await loadSettings()
    expect(s.cloud).toMatchObject({ mode: 'none', folder: '', autoSync: false, profileMap: {} })
    expect(s.cloud.deviceName.length).toBeGreaterThan(0)
    expect(MACHINE_ONLY).toEqual(expect.arrayContaining(['cloud.folder', 'cloud.deviceName', 'cloud.profileMap']))
    expect(MACHINE_ONLY).not.toContain('cloud.autoSync')
  })

  it('sets cloud.folder through the API only to a detected folder', async () => {
    const { home, drive, other } = fakeHome()
    const cloudApp = createApp({ port: PORT, key: 'k', profileDirs: [ROOT], home })
    const patch = (body: unknown) => cloudApp.request('/api/settings', { method: 'PATCH', headers, body: JSON.stringify(body) })
    expect((await patch({ cloud: { mode: 'folder', folder: other } })).status).toBe(400)
    expect((await patch({ cloud: { folder: '/etc' } })).status).toBe(400)
    expect((await patch({ cloud: { folder: 'relative' } })).status).toBe(400)
    expect(() => statSync(settingsFile())).toThrow()
    const res = await patch({ cloud: { mode: 'folder', folder: drive, deviceName: 'Work Mac' } })
    expect(res.status).toBe(200)
    expect((await res.json()).settings.cloud).toMatchObject({ mode: 'folder', folder: drive, deviceName: 'Work Mac' })
    expect((await patch({ cloud: { folder: '' } })).status).toBe(200)
  })

  it('keeps any folder set in the file', async () => {
    const { other } = fakeHome()
    mkdirSync(path.dirname(settingsFile()), { recursive: true })
    writeFileSync(settingsFile(), JSON.stringify({ cloud: { mode: 'folder', folder: other } }))
    forgetSettings()
    expect((await loadSettings()).cloud).toMatchObject({ mode: 'folder', folder: other })
    expect(sanitize({ cloud: { folder: 'not/absolute', deviceName: '', profileMap: { a: 1 } } }).cloud).toMatchObject({ folder: '', profileMap: {} })
  })

  it('records when each setting changed, and _changed is not editable', async () => {
    const t0 = Date.now()
    await req('/api/settings', 'PATCH', { ui: { theme: 'dark' }, cost: { show: true } })
    const saved = JSON.parse(readFileSync(settingsFile(), 'utf8'))
    expect(Object.keys(saved._changed)).toEqual(['ui.theme']) // cost.show didn't change
    expect(Date.parse(saved._changed['ui.theme'])).toBeGreaterThanOrEqual(t0 - 1000)
    expect((await req('/api/settings', 'PATCH', { _changed: { 'ui.theme': '2000-01-01T00:00:00Z' } })).status).toBe(400)
    await req('/api/settings/reset', 'POST', { sections: ['ui'] })
    const after = JSON.parse(readFileSync(settingsFile(), 'utf8'))
    expect(after.ui.theme).toBe('system')
    expect(after._changed['ui.theme']).toBeDefined()
  })

  it('drops invalid change times from the file', () => {
    const s = sanitize({ _changed: { 'ui.theme': '2026-01-01T00:00:00Z', 'ui.x': 'nope', '../x': '2026-01-01T00:00:00Z' } })
    expect(s._changed).toEqual({ 'ui.theme': '2026-01-01T00:00:00Z' })
  })

  it('lists detected cloud folders with the current choice', async () => {
    const { home, drive } = fakeHome()
    mkdirSync(path.join(drive, 'AgentsDotSync'))
    writeFileSync(path.join(drive, 'AgentsDotSync/meta.json'), '{}')
    const cloudApp = createApp({ port: PORT, key: 'k', profileDirs: [ROOT], home })
    await cloudApp.request('/api/settings', { method: 'PATCH', headers, body: JSON.stringify({ cloud: { mode: 'folder', folder: drive } }) })
    const res = await cloudApp.request('/api/cloud/folders', { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.folders).toEqual([{ id: 'google-drive-me-example-com', kind: 'google-drive', label: 'Google Drive (me@example.com)', path: drive, account: 'me@example.com', hasData: true }])
    expect(body.current).toEqual({ mode: 'folder', folder: drive, detected: true, hasData: true })
    // same key and Host checks as every other route
    expect((await cloudApp.request('/api/cloud/folders', { headers: { host: headers.host } })).status).toBe(401)
    expect((await cloudApp.request('/api/cloud/folders', { headers: { ...headers, host: 'evil.com' } })).status).toBe(403)
  })
})
