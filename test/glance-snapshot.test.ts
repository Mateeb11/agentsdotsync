// Phase 4 milestone 1: the glance snapshot, its usage sums, the glance service and `ads status`.
// Everything runs on temp homes, temp cache folders and injected settings; the real home is never read.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildGlanceSnapshot } from '../src/core/glance/snapshot.js'
import { startGlanceService, type GlanceService } from '../src/core/glance/service.js'
import { lastDays, sumUsage } from '../src/core/glance/usage.js'
import { adsMain } from '../src/core/profiles/cli.js'
import { validateProfileName } from '../src/core/profiles/registry.js'
import { sanitize } from '../src/core/settings.js'
import { fakeMachine, IS_WIN, tmpDir, WORK_ALIAS, write } from './profiles-helpers.js'

const NOW = new Date(2026, 11, 4, 12, 0, 0).getTime() // local noon
const at = (dayOffset: number, h: number, m = 0) => new Date(2026, 11, 4 + dayOffset, h, m).getTime()

/** One assistant reply (tokens + model) in a transcript line. */
function reply(cwd: string, time: number, t: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } = {}, model = 'claude-sonnet-4-5') {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(time).toISOString(),
    cwd,
    requestId: 'req_' + randomUUID(),
    message: { id: 'msg_' + randomUUID(), model, role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: t.input ?? 0, output_tokens: t.output ?? 0, cache_read_input_tokens: t.cacheRead ?? 0, cache_creation_input_tokens: t.cacheWrite ?? 0 } },
  })
}

function transcript(configDir: string, cwd: string, lines: string[], id = randomUUID()) {
  const enc = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  write(path.join(configDir, 'projects', enc, `${id}.jsonl`), lines.join('\n') + '\n')
  return id
}

function project(home: string, name: string) {
  const dir = path.join(home, 'code', name)
  mkdirSync(dir, { recursive: true })
  return dir
}

const settings = (over: Record<string, unknown> = {}) => sanitize({ cloud: { deviceName: 'test-mac' }, ...over })

/** Two managed profiles: personal (~/.claude, primary) and work (~/.claude-work, Vertex). */
function twoProfiles() {
  const home = tmpDir('ads-glance-home-')
  const m = fakeMachine(home, { env: {} })
  m.e.now = () => NOW
  write(
    path.join(home, '.claude-profiles.json'),
    JSON.stringify({
      launcher: 'shims',
      profiles: [
        { name: 'work', command: 'claude-work', config_dir: '~/.claude-work', skip_permissions: true, env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'my-gcp-project', SOME_SECRET_TOKEN: 'sekrit-value-123' } },
        { name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} },
      ],
    }),
  )
  mkdirSync(path.join(home, '.claude'), { recursive: true })
  mkdirSync(path.join(home, '.claude-work'), { recursive: true })
  return { home, m }
}

describe('usage sums', () => {
  it('today is the local day of now, week the last 7 local days', () => {
    const days = lastDays(NOW, 7)
    expect(days).toHaveLength(7)
    expect(days[6]).toBe('2026-12-04')
    expect(days[0]).toBe('2026-11-28')
    const t = (output: number) => ({ input: 1, output, cacheRead: 2, cacheWrite: 3, replies: 1, costUSD: 1, unpriced: 0, via: { anthropic: 1, vertex: 0, other: 0 } })
    const s = sumUsage([{ usage: { '2026-12-04': { a: t(10) }, '2026-12-03': { a: t(20) }, '2026-11-27': { a: t(99) } } }], NOW)
    expect(s.today.tokens.output).toBe(10)
    expect(s.week.tokens.output).toBe(30)
    expect(s.week.costUSD).toBe(2)
  })
})

describe('buildGlanceSnapshot', () => {
  it('managed profiles: order, commands, account, open sessions, recents, usage across midnight; no env values', async () => {
    const { home, m } = twoProfiles()
    m.addLogin(null) // primary logged in; work is Vertex (no login needed)
    const a = project(home, 'alpha')
    const b = project(home, 'beta')
    const gone = path.join(home, 'code', 'deleted')
    const primary = path.join(home, '.claude')
    // yesterday 23:30 and today 00:30 (local): only the second counts as today
    transcript(primary, a, [reply(a, at(-1, 23, 30), { input: 100, output: 1000 }), reply(a, at(0, 0, 30), { input: 10, output: 200, cacheRead: 5, cacheWrite: 7 })])
    transcript(primary, b, [reply(b, at(-3, 9), { output: 50 })])
    transcript(primary, a, [reply(a, at(-2, 9), { output: 1 })]) // same project twice → one recent entry
    transcript(primary, gone, [reply(gone, at(-1, 1), { output: 1 })]) // folder no longer exists → not a recent
    transcript(primary, b, [reply(b, at(-10, 9), { output: 5000 })]) // older than a week
    // one open session (this process) and one stale (dead pid)
    write(path.join(primary, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: randomUUID(), cwd: a, status: 'busy', startedAt: NOW, statusUpdatedAt: NOW }))
    write(path.join(primary, 'sessions', '999999.json'), JSON.stringify({ pid: 999999, sessionId: randomUUID(), cwd: b }))

    const s = await buildGlanceSnapshot({ env: m.e, settings: settings(), cacheDir: m.e.cacheDir })
    expect(s.version).toBe(2)
    expect(s.device).toBe('test-mac')
    expect(s.profiles.map((p) => p.name)).toEqual(['personal', 'work'])
    const [pers, work] = s.profiles
    expect(pers).toMatchObject({ command: 'claude', startCommand: 'ads personal', primary: true, managed: true, configDir: '~/.claude', account: { type: 'claude-ai' }, loginFound: true, openSessions: 1, openProjects: ['alpha'] })
    expect(work).toMatchObject({ command: 'claude-work', startCommand: 'ads work', primary: false, account: { type: 'vertex', project: 'my-gcp-project' }, openSessions: 0, health: 'warn' }) // command file not written in the fake home
    expect(pers.recentProjects.map((p) => p.name)).toEqual(['alpha', 'beta'])
    expect(pers.recentProjects[0].path).toBe(a)
    expect(pers.today.tokens).toEqual({ input: 10, output: 200, cacheRead: 5, cacheWrite: 7 })
    expect(pers.today.total).toBe(222)
    expect(pers.week.tokens.output).toBe(1000 + 200 + 50 + 1 + 1)
    expect(pers.today.costUSD).toBe(0) // $0.003 rounds to cents
    expect(s.usage.today.total).toBe(222)
    expect(s.usage.showCost).toBe(true)
    expect(s.terminals).toEqual({ available: [], chosen: null })
    expect(s.ui).toEqual({ running: false, url: null })
    expect(s.sync.state).toBe('off')
    expect(JSON.stringify(s)).not.toContain('sekrit-value-123')
  })

  it('cost: hidden → null; adjustment applied', async () => {
    const { home, m } = twoProfiles()
    const a = project(home, 'alpha')
    transcript(path.join(home, '.claude'), a, [reply(a, at(0, 9), { output: 1_000_000 }, 'claude-sonnet-4-5')]) // $15 list
    const off = await buildGlanceSnapshot({ env: m.e, settings: settings({ cost: { show: false } }) })
    expect(off.profiles[0].today.costUSD).toBeNull()
    expect(off.usage.today.costUSD).toBeNull()
    expect(off.usage.showCost).toBe(false)
    const adj = await buildGlanceSnapshot({ env: m.e, settings: settings({ cost: { show: true, adjustmentPercent: 10 } }) })
    expect(adj.profiles[0].today.costUSD).toBe(16.5)
  })

  it('recent projects: newest first, max 8', async () => {
    const { home, m } = twoProfiles()
    for (let i = 0; i < 10; i++) {
      const p = project(home, `p${i}`)
      transcript(path.join(home, '.claude'), p, [reply(p, at(0, 0, i))])
    }
    const s = await buildGlanceSnapshot({ env: m.e, settings: settings() })
    expect(s.profiles[0].recentProjects.map((p) => p.name)).toEqual(['p9', 'p8', 'p7', 'p6', 'p5', 'p4', 'p3', 'p2'])
  })

  it.skipIf(IS_WIN)('no registry: primary "personal" + adoptable launchers (unmanaged); ignored folders left out', async () => {
    const home = tmpDir('ads-glance-home-')
    const m = fakeMachine(home, { env: { ADS_PROFILES_IGNORE: '~/.claude-old' } })
    m.e.now = () => NOW
    mkdirSync(path.join(home, '.claude'), { recursive: true })
    mkdirSync(path.join(home, '.claude-work'), { recursive: true })
    mkdirSync(path.join(home, '.claude-old'), { recursive: true })
    write(path.join(home, '.zshrc'), `${WORK_ALIAS}\nalias claude-old="CLAUDE_CONFIG_DIR=$HOME/.claude-old claude"\n`)
    const s = await buildGlanceSnapshot({ env: m.e, settings: settings() })
    expect(s.profiles.map((p) => [p.name, p.command, p.startCommand, p.managed, p.primary])).toEqual([
      ['personal', 'claude', 'claude', false, true],
      ['work', 'claude-work', 'claude-work', false, false],
    ])
    expect(s.profiles[1].account).toEqual({ type: 'vertex', project: 'my-gcp-project' })
    // primary has no login → attention; work is Vertex → no login needed
    expect(s.profiles[0].loginFound).toBe(false)
    expect(s.profiles[0].health).toBe('warn')
    expect(s.attention.map((x) => x.kind)).toEqual(expect.arrayContaining(['login-missing', 'adopt-available']))
    expect(s.attention.find((x) => x.kind === 'adopt-available')!.message).toContain('claude-work')
    expect(s.attention.find((x) => x.kind === 'adopt-available')!.message).not.toContain('claude-old')
  })

  it('managed: adopt-available for a launcher not in the registry; login missing; command file missing', async () => {
    const { home, m } = twoProfiles()
    write(path.join(home, '.zshrc'), `alias claude-side="CLAUDE_CONFIG_DIR=$HOME/.claude-side claude"\n`)
    const s = await buildGlanceSnapshot({ env: m.e, settings: settings() })
    const kinds = s.attention.map((x) => `${x.kind}:${x.profile ?? ''}`)
    if (process.platform !== 'win32') expect(kinds).toContain('adopt-available:') // launchers are read from ~/.zshrc (not on Windows)
    expect(kinds).toContain('login-missing:personal')
    expect(kinds).toContain('command-missing:work') // no shim written in the fake home
  })

  it('sync: background sync switched off (menu Pause) shows paused; on shows idle', async () => {
    const { m } = twoProfiles()
    const cloud = tmpDir('ads-glance-cloud-')
    write(path.join(cloud, 'AgentsDotSync', 'meta.json'), JSON.stringify({ format: 1, folderId: 'abcdef0123456789', encrypted: false }))
    const off = await buildGlanceSnapshot({ env: m.e, settings: settings({ cloud: { mode: 'folder', folder: cloud, deviceName: 'test-mac', autoSync: false } }) })
    expect(off.sync).toMatchObject({ configured: true, state: 'paused' })
    const on = await buildGlanceSnapshot({ env: m.e, settings: settings({ cloud: { mode: 'folder', folder: cloud, deviceName: 'test-mac', autoSync: true } }) })
    expect(on.sync).toMatchObject({ configured: true, state: 'idle' })
  })

  it('sync: configured folder, daemon status with conflicts and an error, last sync', async () => {
    const { m } = twoProfiles()
    const cloud = tmpDir('ads-glance-cloud-')
    write(path.join(cloud, 'AgentsDotSync', 'meta.json'), JSON.stringify({ format: 1, folderId: 'abcdef0123456789', encrypted: false }))
    const cache = m.e.cacheDir
    write(
      path.join(cache, 'daemon-status.json'),
      JSON.stringify({
        version: 1,
        pid: process.pid,
        startedAt: new Date(NOW - 3600_000).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        stoppedAt: null,
        state: 'idle',
        folder: cloud,
        autoSync: true,
        intervalMs: 300000,
        lastRun: { at: new Date(NOW - 120_000).toISOString(), durationMs: 10, outcome: 'conflicts', message: null, counts: {}, written: 0, backups: 0 },
        lastApplied: new Date(NOW - 7200_000).toISOString(),
        lastResult: null,
        needsAttention: { conflicts: 2, locked: false, paused: null, errors: ['Could not read device list'] },
        nextRun: new Date(NOW + 180_000).toISOString(),
        lastTails: null,
      }),
    )
    const s = await buildGlanceSnapshot({ env: m.e, settings: settings({ cloud: { mode: 'folder', folder: cloud, deviceName: 'test-mac' } }) })
    expect(s.sync).toMatchObject({ configured: true, state: 'conflicts', daemonRunning: true, lastOutcome: 'conflicts', conflicts: 2, errors: ['Could not read device list'] })
    expect(s.sync.nextRunAt).not.toBeNull()
    expect(s.attention[0]).toMatchObject({ level: 'error', kind: 'sync-error', page: '/sync' })
    expect(s.attention.map((x) => x.kind)).toContain('sync-conflicts')
    // the cloud folder was only read
    expect(existsSync(path.join(cloud, 'AgentsDotSync', 'devices'))).toBe(false)
  })

  it('injected terminal and UI status are passed through', async () => {
    const { m } = twoProfiles()
    const s = await buildGlanceSnapshot({ env: m.e, settings: settings(), terminals: async () => ({ available: ['cmux', 'terminal'], chosen: 'cmux' }), uiStatus: async () => ({ running: true, url: 'http://127.0.0.1:1/' }) })
    expect(s.terminals).toEqual({ available: ['cmux', 'terminal'], chosen: 'cmux' })
    expect(s.ui.running).toBe(true)
  })
})

describe('glance service', () => {
  let svc: GlanceService | null = null
  afterEach(async () => {
    await svc?.stop()
    svc = null
  })

  it('writes glance.json (0600) only when it changes, refreshes on a new transcript, survives missing folders', async () => {
    const { home, m } = twoProfiles()
    const cache = tmpDir('ads-glance-svc-')
    let changes = 0
    // ~/.claude-work has no projects/ or sessions/ yet: watching them must not throw
    svc = await startGlanceService({ env: m.e, settings: settings(), cacheDir: cache, debounceMs: 50, intervalMs: 60_000, onChange: () => changes++ })
    const file = path.join(cache, 'glance.json')
    expect(svc.file).toBe(file)
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(2)
    if (!IS_WIN) expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(changes).toBe(1)
    const mtime = statSync(file).mtimeMs
    await svc.refresh()
    expect(changes).toBe(1) // only generatedAt differs → not rewritten
    expect(statSync(file).mtimeMs).toBe(mtime)

    const a = project(home, 'alpha')
    transcript(path.join(home, '.claude'), a, [reply(a, at(0, 9), { output: 42 })])
    svc.refreshSoon()
    await expect.poll(() => svc!.current()?.profiles[0].today.tokens.output, { timeout: 5000 }).toBe(42)
    expect(changes).toBe(2)
    expect(JSON.parse(readFileSync(file, 'utf8')).profiles[0].recentProjects[0].name).toBe('alpha')
  })

  it.skipIf(IS_WIN)('a change in a watched projects folder triggers a refresh by itself', async () => {
    const { home, m } = twoProfiles()
    const a = project(home, 'alpha')
    transcript(path.join(home, '.claude'), a, [reply(a, at(0, 9), { output: 1 })])
    svc = await startGlanceService({ env: m.e, settings: settings(), cacheDir: tmpDir('ads-glance-svc-'), debounceMs: 50 })
    expect(svc.current()!.profiles[0].today.tokens.output).toBe(1)
    await new Promise((r) => setTimeout(r, 200)) // let FSEvents settle before the change
    transcript(path.join(home, '.claude'), a, [reply(a, at(0, 10), { output: 5 })])
    await expect.poll(() => svc!.current()?.profiles[0].today.tokens.output, { timeout: 8000, interval: 100 }).toBe(6)
  })
})

describe('ads status', () => {
  const capture = () => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } }
  }

  it('--json prints the snapshot; plain prints a summary', async () => {
    const { home, m } = twoProfiles()
    const a = project(home, 'alpha')
    transcript(path.join(home, '.claude'), a, [reply(a, at(0, 9), { output: 1500 })])
    const j = capture()
    expect(await adsMain(['status', '--json'], { env: m.e, io: j.io })).toBe(0)
    const snap = JSON.parse(j.out.join('\n'))
    expect(snap.version).toBe(2)
    expect(snap.profiles.map((p: { name: string }) => p.name)).toEqual(['personal', 'work'])
    const h = capture()
    expect(await adsMain(['status'], { env: m.e, io: h.io })).toBe(0)
    const text = h.out.join('\n')
    expect(text).toContain('Profiles')
    expect(text).toMatch(/personal\s+claude\s+claude-ai\s+no open sessions · today 1\.5k tokens · \$/)
    expect(text).toContain('Sync: not set up')
    expect(text).toContain('Needs attention')
    const bad = capture()
    expect(await adsMain(['status', '--bogus'], { env: m.e, io: bad.io })).toBe(2)
  })

  it('"status" and "tray" are not profile names', () => {
    expect(validateProfileName('status', null)).toMatch(/ads command/)
    expect(validateProfileName('tray', null)).toMatch(/ads command/)
    expect(validateProfileName('stats', null)).toBeNull()
  })
})
