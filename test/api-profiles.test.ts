// Profiles routes on a fake copy of this Mac's layout (temp home, fake PATH, fake keychain): nothing real is touched.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { createApp } from '../src/server/app.js'
import { fakeMachine, IS_WIN, macHome, write } from './profiles-helpers.js'

const PORT = 4993
const SID = '55555555-5555-4555-8555-555555555555'

const home = macHome()
// a second launcher for the folder the user wants ignored: it must stop being offered once ignored
const zshrc = path.join(home, '.zshrc')
writeFileSync(zshrc, readFileSync(zshrc, 'utf8') + 'alias claude-personal="CLAUDE_CONFIG_DIR=$HOME/.claude-personal claude"\n')
const zshrcBefore = readFileSync(zshrc, 'utf8')
const fm = fakeMachine(home)
const clock = { now: Date.now() }
fm.e.now = () => clock.now
fm.addLogin(null)
fm.addLogin(path.join(home, '.claude-work'))

// a conversation in the primary, and an MCP server with a key
const project = path.join(home, 'Code', 'app')
write(
  path.join(home, '.claude', 'projects', encodeProjectPath(project), `${SID}.jsonl`),
  JSON.stringify({ type: 'user', uuid: 'u1', cwd: project, sessionId: SID, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'hello' } }) + '\n',
)
writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer SECRET_TOKEN_123' } } } }))

const opened: string[][] = []
const api = createApp({ port: PORT, key: 'k', profileDirs: [path.join(home, '.claude')], home, profiles: fm.e, runner: async (cmd, args) => void opened.push([cmd, ...args]) })
const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }
async function req(url: string, method = 'GET', body?: unknown, h: Record<string, string> = headers) {
  const res = await api.request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: any = {}
  try {
    json = JSON.parse(text || '{}')
  } catch {
    // export etc.
  }
  return { status: res.status, text, json }
}

afterAll(async () => {
  await req('/api/settings', 'PATCH', { openIn: { readOnly: false } })
})

const ROUTES: [string, string][] = [
  ['GET', '/api/profiles/manage'],
  ['GET', '/api/profiles/health'],
  ['POST', '/api/profiles/plan'],
  ['POST', '/api/profiles/apply'],
  ['POST', '/api/profiles/undo'],
  ['POST', '/api/profiles/check/work'],
  ['POST', '/api/profiles/adopt/plan'],
  ['POST', '/api/profiles/ignore'],
  ['POST', '/api/profiles/validate-command'],
  ['POST', '/api/profiles/validate-folder'],
  ['GET', '/api/profiles/settings'],
  ['POST', '/api/profiles/settings/plan'],
  ['POST', '/api/profiles/settings/apply'],
  ['GET', '/api/profiles/mcp'],
  ['POST', '/api/profiles/mcp/plan'],
  ['POST', '/api/profiles/mcp/apply'],
  ['POST', `/api/sessions/x/${SID}/copy-to-profile/plan`],
  ['POST', `/api/sessions/x/${SID}/copy-to-profile/apply`],
  ['GET', '/api/profiles/export'],
  ['POST', '/api/profiles/from-device/plan'],
  ['POST', '/api/profiles/open'],
]

describe.skipIf(IS_WIN)('profiles API', () => {
  it('every route needs the key and the right Host', async () => {
    for (const [method, url] of ROUTES) {
      const b = method === 'GET' ? undefined : {}
      const noKey = await req(url, method, b, { host: headers.host, 'content-type': 'application/json' })
      expect(noKey.status, `${method} ${url} without key`).toBe(401)
      const badHost = await req(url, method, b, { ...headers, host: 'evil.example:4993' })
      expect(badHost.status, `${method} ${url} bad host`).toBe(403)
    }
  })

  it('overview: offers claude-work (and the personal launcher) for adoption; nothing managed yet', async () => {
    const r = await req('/api/profiles/manage')
    expect(r.status).toBe(200)
    expect(r.json.registryExists).toBe(false)
    expect(r.json.profiles).toEqual([])
    const names = r.json.adoptable.map((a: { name: string }) => a.name)
    expect(names).toContain('claude-work')
    expect(names).toContain('claude-personal')
    const work = r.json.adoptable.find((a: { name: string }) => a.name === 'claude-work')
    expect(work.file).toBe('~/.zshrc')
    expect(work.profile).toMatchObject({ name: 'work', command: 'claude-work', config_dir: '$HOME/.claude-work', skip_permissions: true })
    const personal = r.json.folders.find((f: { path: string }) => f.path === '~/.claude-personal')
    expect(personal).toMatchObject({ ignored: false })
    expect(r.json.shimDir).toBe('~/.local/bin')
    expect(r.json.pathState).toBe('on-path')
    expect(r.json.modelSuggestions).toContain('claude-opus-5-5')
  })

  it('ignoring ~/.claude-personal is a previewed registry write; then it is no longer offered', async () => {
    const plan = await req('/api/profiles/ignore', 'POST', { folder: '~/.claude-personal', ignored: true })
    expect(plan.status).toBe(200)
    expect(plan.json.actions.map((a: { group: string }) => a.group)).toEqual(['registry'])
    expect(existsSync(fm.e.registryPath)).toBe(false) // nothing written by a preview
    const applied = await req('/api/profiles/apply', 'POST', { planId: plan.json.id })
    expect(applied.status).toBe(200)
    const reg = JSON.parse(readFileSync(fm.e.registryPath, 'utf8'))
    expect(reg.ignored).toEqual(['~/.claude-personal'])
    const r = await req('/api/profiles/manage')
    expect(r.json.adoptable.map((a: { name: string }) => a.name)).toEqual(['claude-work'])
    expect(r.json.folders.find((f: { path: string }) => f.path === '~/.claude-personal')).toMatchObject({ ignored: true })
    expect(r.json.ignored).toEqual(['~/.claude-personal'])
    // undo the ignore so the rest starts from no registry
    expect((await req('/api/profiles/undo', 'POST', {})).status).toBe(200)
    expect(existsSync(fm.e.registryPath)).toBe(false)
    expect(readFileSync(zshrc, 'utf8')).toBe(zshrcBefore)
  })

  it('validate-command refuses claude and clashes, and suggests another name', async () => {
    const claude = await req('/api/profiles/validate-command', 'POST', { name: 'claude' })
    expect(claude.json.ok).toBe(false)
    expect(claude.json.reason).toMatch(/never replaced/)
    const clash = await req('/api/profiles/validate-command', 'POST', { name: 'claude-yolo' })
    expect(clash.json).toMatchObject({ ok: false, suggestion: 'claude-yolo-2' })
    expect((await req('/api/profiles/validate-command', 'POST', { name: 'claude-side' })).json.ok).toBe(true)
    expect((await req('/api/profiles/validate-command', 'POST', { name: 'claude-work', replacing: ['claude-work'] })).json.ok).toBe(true)
  })

  it('adopt plan: same behaviour proven (equal), change set lists the registry, the command file and the exact commented line', async () => {
    const r = await req('/api/profiles/adopt/plan', 'POST', { definition: 'claude-work' })
    expect(r.status).toBe(200)
    expect(r.json.comparison.equal).toBe(true)
    expect(r.json.comparison.old.env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('my-gcp-project')
    expect(r.json.comparison.new.configDir).toBe(path.join(home, '.claude-work'))
    expect(r.json.comparison.notes.join(' ')).toMatch(/claude` function/)
    expect(r.json.newCommand).toMatchObject({ command: 'claude-work', runs: 'ads work', file: '~/.local/bin/claude-work' })
    expect(r.json.keptAsIs.map((k: { name: string }) => k.name)).toEqual(expect.arrayContaining(['claude-yolo', 'claude-me', 'claude']))
    const groups = r.json.changeSet.actions.map((a: { group: string }) => a.group)
    expect(groups).toEqual(expect.arrayContaining(['registry', 'commands', 'shell']))
    expect(groups).not.toContain('path') // ~/.local/bin is on PATH already
    const shell = r.json.changeSet.actions.find((a: { group: string }) => a.group === 'shell')
    expect(shell.lines[0].before).toBe(r.json.oldCommand)
    expect(shell.lines[0].after).toMatch(/^# agentsdotsync: replaced by ~\/\.local\/bin\/claude-work — alias claude-work=/)
    expect(readFileSync(zshrc, 'utf8')).toBe(zshrcBefore)
  })

  it('apply needs a valid, unexpired plan id', async () => {
    expect((await req('/api/profiles/apply', 'POST', {})).status).toBe(400)
    expect((await req('/api/profiles/apply', 'POST', { planId: 'nope' })).status).toBe(409)
    const plan = await req('/api/profiles/adopt/plan', 'POST', { definition: 'claude-work' })
    clock.now += 16 * 60 * 1000
    const expired = await req('/api/profiles/apply', 'POST', { planId: plan.json.changeSet.id })
    expect(expired.status).toBe(409)
    expect(expired.json.error).toMatch(/expired/)
    clock.now = Date.now()
  })

  it('read-only mode refuses apply and undo with 403', async () => {
    const plan = await req('/api/profiles/adopt/plan', 'POST', { definition: 'claude-work' })
    expect((await req('/api/settings', 'PATCH', { openIn: { readOnly: true } })).status).toBe(200)
    const r = await req('/api/profiles/apply', 'POST', { planId: plan.json.changeSet.id })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('read-only')
    expect((await req('/api/profiles/undo', 'POST', {})).status).toBe(403)
    expect((await req('/api/settings', 'PATCH', { openIn: { readOnly: false } })).status).toBe(200)
    expect(existsSync(fm.e.registryPath)).toBe(false)
  })

  it('adopt apply writes the shim and comments the alias; check reports the exact folder; undo restores everything', async () => {
    const plan = await req('/api/profiles/adopt/plan', 'POST', { definition: 'claude-work' })
    const applied = await req('/api/profiles/apply', 'POST', { planId: plan.json.changeSet.id })
    expect(applied.status).toBe(200)
    expect(applied.json.finish).toMatchObject({ command: 'claude-work', profile: 'work' })
    const shim = path.join(home, '.local', 'bin', 'claude-work')
    expect(readFileSync(shim, 'utf8')).toContain('managed by agentsdotsync')
    expect(readFileSync(zshrc, 'utf8')).toContain('# agentsdotsync: replaced by ~/.local/bin/claude-work — alias claude-work=')
    // the same plan can't be applied twice
    expect((await req('/api/profiles/apply', 'POST', { planId: plan.json.changeSet.id })).status).toBe(409)

    const check = await req('/api/profiles/check/work', 'POST', {})
    expect(check.status).toBe(200)
    expect(check.json).toMatchObject({ profile: 'work', primary: false, configDir: path.join(home, '.claude-work'), loginFound: true, args: ['--dangerously-skip-permissions'] })
    expect(check.json.set.ANTHROPIC_VERTEX_PROJECT_ID).toBe('my-gcp-project')
    const primary = await req('/api/profiles/check/personal', 'POST', {})
    expect(primary.json).toMatchObject({ primary: true, configDir: null })
    expect(primary.json.unset).toContain('CLAUDE_CONFIG_DIR')

    const manage = await req('/api/profiles/manage')
    expect(manage.json.profiles.map((p: { profile: { name: string } }) => p.profile.name)).toEqual(['personal', 'work'])
    expect(manage.json.lastChange.title).toMatch(/Adopt claude-work/)
    expect(Array.isArray(manage.json.beforeStart)).toBe(true)
    expect(manage.json.profiles[1].beforeStart).toEqual(expect.any(Array))

    const u = await req('/api/profiles/undo', 'POST', {})
    expect(u.status).toBe(200)
    expect(readFileSync(zshrc, 'utf8')).toBe(zshrcBefore)
    expect(existsSync(shim)).toBe(false)
    expect(existsSync(fm.e.registryPath)).toBe(false)
  })

  it('create: refuses claude as a command and a second primary; previews a new profile', async () => {
    const bad = await req('/api/profiles/plan', 'POST', { intent: 'create', profile: { name: 'side', command: 'claude', config_dir: '~/.claude-side' } })
    expect(bad.status).toBe(400)
    const primary = await req('/api/profiles/plan', 'POST', { intent: 'create', profile: { name: 'side', command: 'claude-side', config_dir: '~/.claude' } })
    expect(primary.status).toBe(400)
    const ok = await req('/api/profiles/plan', 'POST', {
      intent: 'create',
      profile: { name: 'side', command: 'claude-side', config_dir: '~/.claude-side', account: { type: 'vertex', project: 'p1', region: 'global' }, models: { opus: 'claude-opus-5-5[1m]' } },
      shared: ['skills'],
    })
    expect(ok.status).toBe(200)
    const kinds = ok.json.actions.map((a: { kind: string }) => a.kind)
    expect(kinds).toEqual(expect.arrayContaining(['write-file', 'mkdir', 'link']))
    expect(ok.json.actions.some((a: { path?: string }) => a.path === '~/.local/bin/claude-side')).toBe(true)
  })

  it('copy a conversation to another profile: plan → apply → resume command', async () => {
    // adopt first so there is a "work" profile
    const plan = await req('/api/profiles/adopt/plan', 'POST', { definition: 'claude-work' })
    expect((await req('/api/profiles/apply', 'POST', { planId: plan.json.changeSet.id })).status).toBe(200)
    const dir = encodeProjectPath(project)
    const p = await req(`/api/sessions/${dir}/${SID}/copy-to-profile/plan`, 'POST', { to: 'work' })
    expect(p.status).toBe(200)
    expect(p.json.resume).toBe(`cd '${project}' && claude-work --resume ${SID}`)
    expect(p.json.changeSet.actions[0].group).toBe('sessions')
    const wrongKind = await req('/api/profiles/settings/apply', 'POST', { planId: p.json.changeSet.id })
    expect(wrongKind.status).toBe(409)
    const a = await req(`/api/sessions/${dir}/${SID}/copy-to-profile/apply`, 'POST', { planId: p.json.changeSet.id })
    expect(a.status).toBe(200)
    expect(a.json.finish.resume).toBe(p.json.resume)
    expect(existsSync(path.join(home, '.claude-work', 'projects', dir, `${SID}.jsonl`))).toBe(true)
    expect(existsSync(path.join(home, '.claude', 'projects', dir, `${SID}.jsonl`))).toBe(true) // copy, not move
  })

  it('settings across profiles: compare rows; account keys refused across profiles; a shared key previews per profile', async () => {
    const s = await req('/api/profiles/settings')
    expect(s.status).toBe(200)
    expect(s.json.rows.find((r: { key: string }) => r.key === 'model')).toBeTruthy()
    const refused = await req('/api/profiles/settings/plan', 'POST', { change: { op: 'set', value: { env: { CLOUD_ML_REGION: 'us-east5' } } } })
    expect(refused.status).toBe(400)
    expect(refused.json.error).toMatch(/account settings/)
    const ok = await req('/api/profiles/settings/plan', 'POST', { change: { op: 'addAllow', rules: ['Bash(git status:*)'] } })
    expect(ok.status).toBe(200)
    expect(ok.json.actions.length).toBe(2)
    expect(ok.json.actions[0]).toMatchObject({ group: 'settings', pointer: '/permissions' })
    const applied = await req('/api/profiles/settings/apply', 'POST', { planId: ok.json.id })
    expect(applied.status).toBe(200)
    expect(JSON.parse(readFileSync(path.join(home, '.claude-work', 'settings.json'), 'utf8')).permissions.allow).toContain('Bash(git status:*)')
  })

  it('MCP across profiles: matrix, copy without keys by default (and the preview masks them)', async () => {
    const m = await req('/api/profiles/mcp')
    expect(m.status).toBe(200)
    const docs = m.json.servers.find((s: { name: string }) => s.name === 'docs')
    expect(docs.cells.personal).toMatchObject({ present: true, hasSecrets: true })
    expect(docs.cells.work.present).toBe(false)
    expect(JSON.stringify(m.json)).not.toContain('SECRET_TOKEN_123')
    const plan = await req('/api/profiles/mcp/plan', 'POST', { requests: [{ server: 'docs', from: 'personal', to: ['work'] }] })
    expect(plan.status).toBe(200)
    expect(plan.json.actions[0].after.headers).toBeUndefined()
    expect(plan.json.warnings.join(' ')).toMatch(/keys/)
    const withKeys = await req('/api/profiles/mcp/plan', 'POST', { requests: [{ server: 'docs', from: 'personal', to: ['work'], includeSecrets: true }] })
    expect(withKeys.text).not.toContain('SECRET_TOKEN_123')
    const a = await req('/api/profiles/mcp/apply', 'POST', { planId: plan.json.id })
    expect(a.status).toBe(200)
    const work = JSON.parse(readFileSync(path.join(home, '.claude-work', '.claude.json'), 'utf8'))
    expect(work.mcpServers.docs).toEqual({ type: 'http', url: 'https://docs.example/mcp' })
  })

  it('export has no secrets and no machine paths', async () => {
    const reg = JSON.parse(readFileSync(fm.e.registryPath, 'utf8'))
    reg.profiles[1].env.ANTHROPIC_API_KEY = 'sk-ant-SECRET'
    reg.profiles[1].env.ANTHROPIC_BASE_URL = 'https://proxy.internal'
    writeFileSync(fm.e.registryPath, JSON.stringify(reg, null, 2))
    const r = await req('/api/profiles/export')
    expect(r.status).toBe(200)
    expect(r.text).not.toContain('sk-ant-SECRET')
    expect(r.text).not.toContain('proxy.internal')
    expect(r.text).not.toContain(home)
    expect(r.json.profiles.find((p: { name: string }) => p.name === 'work')).toMatchObject({ command: 'claude-work', config_dir: '~/.claude-work' })
  })

  it('open in: only the registry, profile folders and the command folder', async () => {
    const r = await req('/api/profiles/open', 'POST', { app: 'finder', target: 'folder', profile: 'work' })
    expect([200, 400]).toContain(r.status) // 400 only when Finder isn't an opener on this OS
    expect((await req('/api/profiles/open', 'POST', { app: 'finder', target: 'elsewhere' })).status).toBe(404)
  })

  it('review fixes: secrets never leave the server (manage, check, apply responses)', async () => {
    // the export test above put an API key into the work profile's env
    const m = await req('/api/profiles/manage')
    expect(m.status).toBe(200)
    expect(m.text).not.toContain('sk-ant-SECRET')
    const c = await req('/api/profiles/check/work', 'POST', {})
    expect(c.text).not.toContain('sk-ant-SECRET')
    const plan = await req('/api/profiles/mcp/plan', 'POST', { requests: [{ server: 'docs', from: 'personal', to: ['work'], includeSecrets: true }] })
    expect(plan.status).toBe(200)
    const a = await req('/api/profiles/mcp/apply', 'POST', { planId: plan.json.id })
    expect(a.status).toBe(200)
    expect(a.text).not.toContain('SECRET_TOKEN_123')
    await req('/api/profiles/undo', 'POST', {})
  })

  it('review fixes: masked values, empty selection, renames and bad folders are refused', async () => {
    const masked = await req('/api/profiles/settings/plan', 'POST', { change: { op: 'set', value: { env: { DISABLE_TELEMETRY: '••••••' } } }, only: ['work'] })
    expect(masked.status).toBe(400)
    expect(masked.json.error).toMatch(/masked/)
    const none = await req('/api/profiles/settings/plan', 'POST', { change: { op: 'addAllow', rules: ['Bash(ls)'] }, only: [] })
    expect(none.status).toBe(400)
    const helper = await req('/api/profiles/settings/plan', 'POST', { change: { op: 'set', value: { apiKeyHelper: '/bin/x' } } })
    expect(helper.status).toBe(400)
    const rename = await req('/api/profiles/plan', 'POST', { intent: 'edit', name: 'work', profile: { name: 'personal' } })
    expect(rename.status).toBe(400)
    for (const folder of ['~', '~/.claude/projects', 'relative-dir', '~/.claude-work/inner']) {
      const r = await req('/api/profiles/plan', 'POST', { intent: 'create', profile: { name: 'lab', command: 'claude-lab', config_dir: folder } })
      expect(r.status, folder).toBe(400)
    }
    const v = await req('/api/profiles/validate-folder', 'POST', { folder: '~' })
    expect(v.json.problem).toBeTruthy()
    const envKey = await req('/api/profiles/plan', 'POST', { intent: 'create', profile: { name: 'lab', command: 'claude-lab', config_dir: '~/.claude-lab', env: { CLAUDE_CONFIG_DIR: '/tmp/x' } } })
    expect(envKey.status).toBe(400)
  })

  it('review fixes: writes from another origin are refused; plans only apply through their own route', async () => {
    const cross = await req('/api/profiles/undo', 'POST', {}, { ...headers, origin: 'http://localhost:3000' })
    expect(cross.status).toBe(403)
    const site = await req('/api/profiles/undo', 'POST', {}, { ...headers, 'sec-fetch-site': 'same-site' })
    expect(site.status).toBe(403)
    expect((await req('/api/profiles/manage', 'GET', undefined, { ...headers, origin: 'http://localhost:3000' })).status).toBe(200)
    const s = await req('/api/profiles/settings/plan', 'POST', { change: { op: 'addAllow', rules: ['Bash(pwd)'] } })
    const wrong = await req('/api/profiles/apply', 'POST', { planId: s.json.id })
    expect(wrong.status).toBe(409)
  })
})
