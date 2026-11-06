import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CommandGroup, CommandUsage, SessionCommands } from '../src/core/commands-types.js'
import { cacheFile } from '../src/core/index-cache.js'
import { replyCost } from '../src/core/pricing.js'
import type { UsageView } from '../src/core/provider.js'
import { readSessionAgents } from '../src/core/providers/claude/agents.js'
import { commandCostsUsage, cronIntervalMs, loopHints, sessionCommandCosts } from '../src/core/providers/claude/commands.js'
import { profileFromDir } from '../src/core/providers/claude/profiles.js'
import { indexedSession } from '../src/core/providers/claude/sessions.js'
import { createApp } from '../src/server/app.js'

// Two sessions: one in the newer format (turnOrigin / turnPosition) with /goal, /loop and its scheduled runs, a goal
// check-in, a finished agent, a peer message and typed prompts; one older transcript without those fields.
const ROOT = path.join(import.meta.dirname, 'fixtures/commands-home/.claude')
const DIR = '-Users-test-Code-cmds'
const NEW = '44444444-4444-4444-4444-444444444444'
const OLD = '55555555-5555-5555-5555-555555555555'
const SECRET = 'ghp_CmdPlanted1234567890abcdefABCDEF12'
const DAY = Date.parse('2026-10-20T15:00:00Z')

const PORT = 4989
const KEY = 'k'
const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=${KEY}` }
let app: ReturnType<typeof createApp>
const get = (url: string, h: Record<string, string> = headers) => app.request(url, { headers: h })
const json = async <T>(url: string): Promise<T> => (await get(url)).json() as Promise<T>
const patchSettings = (body: unknown) => app.request('/api/settings', { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) })

const profile = () => profileFromDir(ROOT)
const opus = (input: number, output: number, cacheRead: number, cacheWrite = 0) => replyCost('claude-opus-5-5', { input, output, cacheRead, cacheWrite5m: cacheWrite, cacheWrite1h: 0 })!
const sonnet = (input: number, output: number, cacheRead: number) => replyCost('claude-sonnet-5-5', { input, output, cacheRead, cacheWrite5m: 0, cacheWrite1h: 0 })!
const REPLY = opus(100, 200, 1000) // the fixture's ordinary reply
const RUN = opus(10, 50, 2000, 100) // one scheduled run's reply
const AGENT = 2 * sonnet(500, 1000, 5000) // the /goal's agent: two replies
const NESTED = sonnet(100, 300, 800) // the agent it started

let s: SessionCommands
const group = (key: string, x: SessionCommands = s): CommandGroup => {
  const g = x.groups.find((g) => g.key === key)
  if (!g) throw new Error(`no group ${key}: ${x.groups.map((g) => g.key).join(', ')}`)
  return g
}

beforeAll(async () => {
  app = createApp({ port: PORT, key: KEY, profileDirs: [ROOT] })
  s = (await sessionCommandCosts(profile(), DIR, NEW))!
})

describe('cost by command, newer transcripts', () => {
  it('groups turns by command, scheduled task and origin', () => {
    expect(s.groups.map((g) => g.key).sort()).toEqual(['agent-finished', 'cmd:/goal', 'cmd:/loop', 'goal-checkin', 'loop:check the build', 'other:peer', 'typed'].sort())
    // /clear got no reply: no row. The typed prompt after it shares its promptId but is a turn of its own.
    expect(s.groups.some((g) => g.key === 'cmd:/clear')).toBe(false)
    expect(group('typed')).toMatchObject({ kind: 'typed', label: 'Typed prompts', turns: 2, uses: 2 })
    expect(group('typed').tokens.costUSD).toBeCloseTo(REPLY + sonnet(100, 200, 1000), 12) // the duplicated reply counted once
    expect(group('other:peer')).toMatchObject({ kind: 'other', label: 'Other (peer)', turns: 1 })
    expect(group('agent-finished')).toMatchObject({ kind: 'agent-finished', label: 'Agent finished', turns: 1 })
  })

  it('counts continuation turns under the command of their promptIndex', () => {
    const goal = group('cmd:/goal')
    expect(goal).toMatchObject({ kind: 'command', label: '/goal', command: '/goal', turns: 2, uses: 1 })
    expect(goal.args).toContain('ship the release')
  })

  it('adds each sub-agent, nested ones too, to the turn that launched it', async () => {
    const goal = group('cmd:/goal')
    expect(goal.agentsCostUSD).toBeCloseTo(AGENT + NESTED, 12)
    // m2, m3, m3b (after the compaction, same turn), m4 (continuation turn)
    expect(goal.tokens.costUSD).toBeCloseTo(4 * REPLY + AGENT + NESTED, 12)
    const agents = (await readSessionAgents(profile(), DIR, NEW))!
    expect(goal.agentsCostUSD).toBeCloseTo(agents.subagentsCostUSD, 12)
  })

  it('shows what a command set off later: its agents finishing, check-ins, loop runs', () => {
    expect(group('cmd:/goal')).toMatchObject({ followUpTurns: 2 }) // the check-in and its agent finishing
    expect(group('cmd:/goal').followUpCostUSD).toBeCloseTo(2 * REPLY, 12)
    expect(group('cmd:/loop')).toMatchObject({ followUpTurns: 6 })
    expect(group('cmd:/loop').followUpCostUSD).toBeCloseTo(6 * RUN, 12)
  })

  it('makes a /loop row per scheduled task with runs, cost per run and interval', () => {
    const loop = group('loop:check the build')
    expect(loop).toMatchObject({ kind: 'loop', command: '/loop', label: '/loop 10m check the build', args: '10m check the build', turns: 6, runs: 6, uses: 6, intervalMs: 10 * 60_000, schedule: 'Every 10 minutes' })
    expect(loop.tokens.costUSD).toBeCloseTo(6 * RUN, 12)
    expect(loop.avgCostPerRunUSD).toBeCloseTo(RUN, 12)
    expect(loop.firstAt).toBe(Date.parse('2026-10-20T11:10:00Z'))
    expect(loop.lastAt).toBe(Date.parse('2026-10-20T11:50:00Z'))
    // the /loop command's own turn: setting it up (two replies)
    expect(group('cmd:/loop')).toMatchObject({ turns: 1, uses: 1, args: '10m check the build' })
  })

  it('attributes goal check-ins to their goal', () => {
    expect(group('goal-checkin')).toMatchObject({ kind: 'goal-checkin', label: '/goal check-ins', command: '/goal', turns: 1 })
    expect(group('goal-checkin').args).toContain('ship the release')
  })

  it('adds up to the session cost', async () => {
    const summary = (await indexedSession(profile(), DIR, NEW))!
    expect(s.totalCostUSD).toBeCloseTo(summary.tokens.costUSD, 12)
    expect(s.groups.reduce((n, g) => n + g.tokens.replies, 0)).toBe(summary.tokens.replies)
    expect(s.groups.reduce((n, g) => n + g.tokens.output, 0)).toBe(summary.tokens.output)
    // most cost first
    expect(s.groups.map((g) => g.tokens.costUSD)).toEqual([...s.groups.map((g) => g.tokens.costUSD)].sort((a, b) => b - a))
  })

  it('masks secrets in arguments', () => {
    expect(JSON.stringify(s)).not.toContain(SECRET)
  })
})

describe('cost by command, older transcripts', () => {
  it('starts turns at typed prompts, slash commands and notifications', async () => {
    const o = (await sessionCommandCosts(profile(), DIR, OLD))!
    expect(o.groups.map((g) => g.key).sort()).toEqual(['cmd:/review', 'other:background-task', 'typed'])
    expect(group('cmd:/review', o)).toMatchObject({ turns: 2, uses: 2, args: 'PR 13' })
    // the sub-agent reply written into the main file counts as sub-agent cost of the turn it happened in
    const side = replyCost('claude-haiku-4-5', { input: 100, output: 200, cacheRead: 1000, cacheWrite5m: 0, cacheWrite1h: 0 })!
    expect(group('typed', o).agentsCostUSD).toBeCloseTo(side, 12)
    expect(group('typed', o).tokens.costUSD).toBeCloseTo(2 * REPLY + side, 12)
    expect(o.totalCostUSD).toBeCloseTo((await indexedSession(profile(), DIR, OLD))!.tokens.costUSD, 12)
  })
})

describe('loop hints', () => {
  it('suggest a longer interval for loops that ran 5+ times, without amounts in the text', () => {
    expect(s.hints).toHaveLength(1)
    const h = s.hints[0]
    expect(h).toMatchObject({ kind: 'loop-interval', runs: 6, key: 'loop:check the build', sessionId: NEW, dir: DIR })
    expect(h.message).toBe('Your /loop 10m check the build ran 6 times. Doubling its interval would halve the runs and about half the cost.')
    expect(h.message).not.toContain('$')
    expect(h.savingUSD).toBeCloseTo((6 * RUN) / 2, 6)
    expect(h.avgCostPerRunUSD).toBeCloseTo(RUN, 6)
  })

  it('skip loops that ran fewer times', () => {
    const g = group('loop:check the build')
    expect(loopHints([{ ...g, runs: 4 }])).toEqual([])
    expect(loopHints([{ ...g, kind: 'command' }])).toEqual([])
  })

  it('read cron intervals', () => {
    expect(cronIntervalMs('*/5 * * * *')).toBe(5 * 60_000)
    expect(cronIntervalMs('* * * * *')).toBe(60_000)
    expect(cronIntervalMs('7 * * * *')).toBe(60 * 60_000)
    expect(cronIntervalMs('0 */2 * * *')).toBe(2 * 60 * 60_000)
    expect(cronIntervalMs('3 0 * * *')).toBeNull() // a one-off wake-up
    expect(cronIntervalMs('0 9 * * 1')).toBeNull()
    expect(cronIntervalMs(undefined)).toBeNull()
  })
})

describe('cost by command across sessions', () => {
  it('aggregates by command for the period, with top sessions and hints', async () => {
    const u = await commandCostsUsage(profile(), 'today', DAY)
    const row = (key: string) => u.rows.find((r) => r.key === key)!
    expect(row('typed')).toMatchObject({ sessions: 2, turns: 3 })
    expect(row('cmd:/review')).toMatchObject({ sessions: 1, uses: 2 })
    expect(row('cmd:/goal').avgCostPerRunUSD).toBeCloseTo(group('cmd:/goal').tokens.costUSD, 12)
    expect(row('loop:check the build')).toMatchObject({ runs: 6, uses: 6 })
    expect(row('loop:check the build').avgCostPerRunUSD).toBeCloseTo(RUN, 12)
    expect(row('typed').topSessions.map((t) => t.sessionId).sort()).toEqual([NEW, OLD])
    const total = (await indexedSession(profile(), DIR, NEW))!.tokens.costUSD + (await indexedSession(profile(), DIR, OLD))!.tokens.costUSD
    expect(u.totalCostUSD).toBeCloseTo(total, 12)
    expect(u.rows.reduce((n, r) => n + r.share, 0)).toBeCloseTo(1, 9)
    expect(u.hints.map((h) => h.key)).toEqual(['loop:check the build'])
    // another day: nothing
    expect((await commandCostsUsage(profile(), 'week', Date.parse('2026-11-20T12:00:00Z'))).rows).toEqual([])
  })

  it('keeps the groups in the session index (cache version 11)', async () => {
    await sessionCommandCosts(profile(), DIR, NEW)
    const cache = JSON.parse(readFileSync(cacheFile('claude-sessions', ROOT), 'utf8')) as { version: number; data: Record<string, { commandGroups: { key: string; days: Record<string, unknown> }[] }> }
    expect(cache.version).toBe(11)
    const entry = cache.data[`${DIR}/${NEW}.jsonl`]
    expect(entry.commandGroups.map((g) => g.key)).toContain('loop:check the build')
    expect(Object.keys(entry.commandGroups[0].days)).toEqual(['2026-10-20'])
    expect(JSON.stringify(cache)).not.toContain(SECRET)
  })
})

describe('command routes', () => {
  const base = `/api/claude/default/sessions/${DIR}/${NEW}/commands`

  it('need the key and a local Host', async () => {
    expect((await get(base, { host: headers.host })).status).toBe(401)
    expect((await get(base, { ...headers, host: 'evil.com' })).status).toBe(403)
  })

  it('serve a session and report missing ones', async () => {
    const x = await json<SessionCommands>(base)
    expect(x.sessionId).toBe(NEW)
    expect(x.groups.length).toBe(s.groups.length)
    expect((await get(`/api/claude/default/sessions/${DIR}/not-a-session/commands`)).status).toBe(404)
    expect((await get(`/api/claude/default/sessions/..%2F..%2Fetc/${NEW}/commands`)).status).toBe(404)
  })

  it('add commands to the usage response', async () => {
    const u = await json<UsageView>('/api/claude/default/usage')
    for (const p of ['today', 'week', 'month'] as const) expect(u.commands[p]).toMatchObject({ rows: expect.any(Array), hints: expect.any(Array) })
    expect(await (await get('/api/claude/default/usage')).text()).not.toContain(SECRET)
  })

  it('follow the cost settings: adjusted, or hidden', async () => {
    const plain = await json<SessionCommands>(base)
    try {
      expect((await patchSettings({ cost: { adjustmentPercent: 10 } })).status).toBe(200)
      const up = await json<SessionCommands>(base)
      expect(up.totalCostUSD).toBeCloseTo(plain.totalCostUSD * 1.1, 9)
      const g = up.groups.find((x) => x.key === 'cmd:/goal')!
      const p = plain.groups.find((x) => x.key === 'cmd:/goal')!
      expect(g.tokens.costUSD).toBeCloseTo(p.tokens.costUSD * 1.1, 9)
      expect(g.agentsCostUSD).toBeCloseTo(p.agentsCostUSD * 1.1, 9)
      expect(g.followUpCostUSD).toBeCloseTo(p.followUpCostUSD! * 1.1, 9)
      expect(up.groups.find((x) => x.kind === 'loop')!.avgCostPerRunUSD).toBeCloseTo(plain.groups.find((x) => x.kind === 'loop')!.avgCostPerRunUSD! * 1.1, 9)
      expect(up.hints[0].savingUSD).toBeCloseTo(plain.hints[0].savingUSD! * 1.1, 9)
      expect(up.hints[0].avgCostPerRunUSD).toBeCloseTo(plain.hints[0].avgCostPerRunUSD! * 1.1, 9)
      expect(up.groups[0].tokens.output).toBe(plain.groups[0].tokens.output) // tokens unchanged

      expect((await patchSettings({ cost: { show: false } })).status).toBe(200)
      const hidden = await (await get(base)).text()
      expect(hidden).not.toMatch(/"(costUSD|savingUSD|[a-zA-Z]+CostUSD|avgCostPerRunUSD)":\d/)
      const h = JSON.parse(hidden) as SessionCommands
      expect(h.totalCostUSD).toBeNull()
      expect(h.groups[0].tokens.output).toBe(plain.groups[0].tokens.output) // tokens stay
      expect(h.hints[0].message).toBe(plain.hints[0].message)
    } finally {
      await patchSettings({ cost: { show: true, adjustmentPercent: 0 } })
    }
  })

  it('adjust the usage page costs too', async () => {
    const plain = (await json<UsageView>('/api/claude/default/usage')).commands.month as CommandUsage
    try {
      await patchSettings({ cost: { adjustmentPercent: 10 } })
      const up = (await json<UsageView>('/api/claude/default/usage')).commands.month as CommandUsage
      expect(up.totalCostUSD).toBeCloseTo(plain.totalCostUSD * 1.1, 9)
    } finally {
      await patchSettings({ cost: { show: true, adjustmentPercent: 0 } })
    }
  })
})
