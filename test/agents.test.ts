import { cpSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentConversation, AgentRun, AgentsDashboard, SessionAgents } from '../src/core/agents-types.js'
import { cacheFile } from '../src/core/index-cache.js'
import { replyCost } from '../src/core/pricing.js'
import type { ProjectGroup, SessionItem, TokenCounts } from '../src/core/provider.js'
import { agentHints, costAs, duplicateGroups, isReadOnly, mergeHints, type HintSubject } from '../src/core/providers/claude/agent-hints.js'
import { agentsDashboard, readAgentConversation, readSessionAgents } from '../src/core/providers/claude/agents.js'
import { profileFromDir } from '../src/core/providers/claude/profiles.js'
import { emptyTokens } from '../src/core/providers/claude/sessions.js'
import { createApp } from '../src/server/app.js'

// A copy of the fixture home, so file times can be set and the big background report written without touching
// test/fixtures (other test files snapshot it).
const FIXTURE = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const ROOT = path.join(mkdtempSync(path.join(os.tmpdir(), 'ads-agents-')), '.claude')
const DIR = '-Users-test-Code-swarm'
const SID = '33333333-3333-3333-3333-333333333333'
const SUB = path.join(ROOT, 'projects', DIR, SID, 'subagents')
const MAIN_FILE = path.join(ROOT, 'projects', DIR, `${SID}.jsonl`)
const SECRET = 'ghp_SwarmPlanted1234567890abcdefABCDEF12'
const REPORT_CHARS = 84_000
const ID = {
  explore: 'a1000000000000001',
  planner: 'a2000000000000002',
  worker: 'a3000000000000003',
  counter: 'a4000000000000004',
  live: 'a5000000000000005',
  broken: 'a6000000000000006',
  dupA: 'a7000000000000007',
  dupB: 'a8000000000000008',
  dupC: 'a9000000000000009',
}
const OLD = new Date('2026-10-20T11:00:00Z')

const PORT = 4988
const KEY = 'k'
const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=${KEY}` }
let app: ReturnType<typeof createApp>
const get = (url: string, h: Record<string, string> = headers) => app.request(url, { headers: h })
const json = async <T>(url: string): Promise<T> => (await get(url)).json() as Promise<T>
const patchSettings = (body: unknown) => app.request('/api/settings', { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) })

const profile = () => profileFromDir(ROOT)
const run = (s: SessionAgents, id: string) => s.runs.find((r) => r.id === id)!
const all = (t: TokenCounts) => t.input + t.output + t.cacheRead + t.cacheWrite

beforeAll(() => {
  cpSync(FIXTURE, ROOT, { recursive: true })
  // The background planner's final report arrives in a later notification: make it ~21K tokens.
  writeFileSync(MAIN_FILE, readFileSync(MAIN_FILE, 'utf8').replace('PLANNER_FINAL_REPORT', 'R'.repeat(REPORT_CHARS)))
  utimesSync(MAIN_FILE, OLD, OLD)
  for (const id of Object.values(ID)) utimesSync(path.join(SUB, `agent-${id}.jsonl`), OLD, OLD)
  const now = new Date()
  utimesSync(path.join(SUB, `agent-${ID.live}.jsonl`), now, now) // still working
  app = createApp({ port: PORT, key: KEY, profileDirs: [ROOT] })
})

describe('agent tree', () => {
  it('links every agent to its parent, nesting three deep', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    expect(s.runs[0]).toMatchObject({ id: 'main', parentId: null, depth: 0, description: 'Swarm audit', children: 7, sentBack: null })
    expect(s.runs).toHaveLength(10)
    const links = Object.fromEntries(s.runs.slice(1).map((r) => [r.id, [r.parentId, r.depth]]))
    expect(links).toEqual({
      [ID.explore]: ['main', 1],
      [ID.planner]: ['main', 1],
      [ID.worker]: [ID.planner, 2], // meta toolUseId found in the planner's transcript
      [ID.counter]: [ID.worker, 3], // no meta: matched by its prompt
      [ID.live]: ['main', 1],
      [ID.broken]: ['main', 1],
      [ID.dupA]: ['main', 1],
      [ID.dupB]: ['main', 1],
      [ID.dupC]: ['main', 1],
    })
    expect(run(s, ID.planner).children).toBe(1)
    expect(run(s, ID.worker).children).toBe(1)
    // sub-agents in start order after main
    const starts = s.runs.slice(1).map((r) => r.startedAt!)
    expect(starts).toEqual([...starts].sort((a, b) => a - b))
  })

  it('reads type, description and background from meta or the Agent call', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    expect(run(s, ID.explore)).toMatchObject({ type: 'Explore', description: 'Map auth code', background: false })
    expect(run(s, ID.planner)).toMatchObject({ type: 'general-purpose', background: true })
    expect(run(s, ID.counter)).toMatchObject({ type: null, description: 'Count TODOs', background: false })
    expect(run(s, ID.counter).promptPreview).toBe('Count the TODO comments in src/ and list them.')
  })

  it('counts tokens and cost per model, each reply once', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    const explore = run(s, ID.explore)
    expect(explore.models.map((m) => m.model)).toEqual(['claude-opus-5-5'])
    expect(explore.totals).toMatchObject({ input: 1500, output: 3000, cacheRead: 22000, cacheWrite: 0, replies: 2 })
    // Opus 5.5: $4 in, $20 out, $0.20 cache read per million
    expect(explore.totals.costUSD).toBeCloseTo((1500 * 4 + 3000 * 20 + 22000 * 0.2) / 1e6, 12)
    expect(explore.tools).toBe(2)
    expect(explore.toolTop.map((t) => t.name).sort()).toEqual(['Grep', 'Read'])
    expect(run(s, ID.worker).models.map((m) => m.model)).toEqual(['claude-haiku-4-5'])
    expect(run(s, ID.planner).models.map((m) => m.model)).toEqual(['claude-sonnet-5-5'])
    expect(s.byModel.map((m) => m.model).sort()).toEqual(['claude-haiku-4-5', 'claude-opus-5-5', 'claude-sonnet-5-5'])
  })

  it('totals are the sums of the runs and match the session summary', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    const sum = (f: (r: AgentRun) => number, runs = s.runs) => runs.reduce((a, r) => a + f(r), 0)
    const subs = s.runs.slice(1)
    expect(s.totalCostUSD).toBeCloseTo(sum((r) => r.totals.costUSD), 12)
    expect(s.subagentsCostUSD).toBeCloseTo(sum((r) => r.totals.costUSD, subs), 12)
    expect(s.subagentsShare).toBeCloseTo(sum((r) => all(r.totals), subs) / sum((r) => all(r.totals)), 12)
    expect(s.subagentsShare).toBeGreaterThan(0)
    expect(s.subagentsShare).toBeLessThan(1)
    const byModelCost = s.byModel.reduce((a, m) => a + m.tokens.costUSD, 0)
    expect(byModelCost).toBeCloseTo(s.totalCostUSD, 12)
    for (const r of s.runs) expect(r.models.reduce((a, m) => a + m.tokens.costUSD, 0)).toBeCloseTo(r.totals.costUSD, 12)

    const groups = await json<ProjectGroup[]>('/api/claude/default/sessions')
    const summary = groups.flatMap((g) => g.sessions).find((x) => x.id === SID)!
    expect(summary.tokens.input).toBe(sum((r) => r.totals.input))
    expect(summary.tokens.output).toBe(sum((r) => r.totals.output))
    expect(summary.tokens.costUSD).toBeCloseTo(s.totalCostUSD, 12)
    expect(summary.agentCount).toBe(9)
    expect(summary.agentsCostUSD).toBeCloseTo(s.subagentsCostUSD, 12)
  })

  it('measures what each agent sent back, including a background final report', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    expect(run(s, ID.planner).sentBack).toBe(REPORT_CHARS / 4) // the notification's report, not "async launched"
    expect(run(s, ID.explore).sentBack).toBe(Math.round('Auth lives in src/auth/login.ts and src/auth/session.ts.'.length / 4))
    expect(run(s, ID.worker).sentBack).toBe(Math.round('Session store refactored; 7 TODOs left.'.length / 4))
    expect(run(s, ID.live).sentBack).toBeNull() // still running
  })

  it('tells running, done, failed and stopped apart', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    expect(Object.fromEntries(s.runs.slice(1).map((r) => [r.id, r.status]))).toEqual({
      [ID.explore]: 'done',
      [ID.planner]: 'done',
      [ID.worker]: 'done',
      [ID.counter]: 'done',
      [ID.live]: 'running',
      [ID.broken]: 'failed',
      [ID.dupA]: 'done',
      [ID.dupB]: 'done',
      [ID.dupC]: 'done',
    })
    expect({ running: s.running, done: s.done, failed: s.failed, stopped: s.stopped }).toEqual({ running: 1, done: 7, failed: 1, stopped: 0 })
    expect(run(s, ID.live).endedAt).toBeNull()
    expect(run(s, ID.explore).durationMs).toBe(40_000)
    expect(run(s, 'main').status).toBe('done')

    // An hour later nothing has changed: the agent that never finished is stopped.
    const later = (await readSessionAgents(profile(), DIR, SID, Date.now() + 3_600_000))!
    expect(run(later, ID.live).status).toBe('stopped')
    expect(later.stopped).toBe(1)
  })

  it('tracks each agent its own context and compactions', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    expect(run(s, ID.worker).context).toEqual({ tokens: 1000, peak: 185_000, window: 200_000, model: 'claude-haiku-4-5', compactions: 1 })
    expect(run(s, ID.worker).contextSeries.map((p) => p.tokens)).toEqual([100_000, 185_000, 1000])
    expect(run(s, 'main').context.peak).toBe(60_050)
  })

  it('masks secrets in prompts', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    expect(JSON.stringify(s)).not.toContain(SECRET)
    expect(run(s, ID.dupA).promptPreview).toContain('••••••')
  })
})

describe('hints', () => {
  it('finds the expensive model, large result, context limit and duplicate tasks', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    const kinds = Object.fromEntries(s.hints.map((h) => [h.kind, h]))
    expect(Object.keys(kinds).sort()).toEqual(['context-limit', 'duplicate-prompts', 'expensive-model', 'large-result'])
    expect(kinds['expensive-model'].agentIds).toEqual([ID.explore])
    // Same tokens at Sonnet 5.5 prices ($2 in, $10 out, $0.10 cache read)
    const opus = (1500 * 4 + 3000 * 20 + 22000 * 0.2) / 1e6
    const sonnet = (1500 * 2 + 3000 * 10 + 22000 * 0.1) / 1e6
    expect(kinds['expensive-model'].savingUSD).toBeCloseTo(opus - sonnet, 6)
    expect(kinds['large-result'].agentIds).toEqual([ID.planner])
    // read once more by the Opus 5.5 parent, as a cache write ($5 per million), above a 5K summary
    expect(kinds['large-result'].savingUSD).toBeCloseTo(((REPORT_CHARS / 4 - 5000) * 5) / 1e6, 6)
    expect(kinds['context-limit'].agentIds).toEqual([ID.worker])
    expect(kinds['context-limit'].message).toContain('93%')
    expect(kinds['duplicate-prompts'].agentIds.sort()).toEqual([ID.dupA, ID.dupB, ID.dupC])
    expect(kinds['duplicate-prompts'].savingUSD).toBeGreaterThan(0)
    for (const h of s.hints) expect(h.message).not.toMatch(/\$/) // amounts only in savingUSD
    // each agent carries its own hints
    expect(run(s, ID.explore).hints.map((h) => h.kind)).toEqual(['expensive-model'])
    expect(run(s, ID.dupB).hints.map((h) => h.kind)).toEqual(['duplicate-prompts'])
    expect(run(s, 'main').hints).toEqual([])
    // most saving first
    const savings = s.hints.map((h) => h.savingUSD ?? -1)
    expect(savings).toEqual([...savings].sort((a, b) => b - a))
  })

  const subject = (over: Partial<HintSubject>): HintSubject => ({
    id: 'a1',
    type: 'general-purpose',
    description: 'x',
    prompt: '',
    models: [],
    sentBack: null,
    context: { peak: 0, window: 1_000_000 },
    toolNames: [],
    parentModel: null,
    ...over,
  })
  const tokens = (t: Partial<TokenCounts>): TokenCounts => ({ ...emptyTokens(), ...t })

  it('flags Opus or Fable only for read-only work', () => {
    const t = tokens({ input: 1_000_000, output: 100_000, costUSD: 6 })
    expect(agentHints(subject({ type: 'Explore', models: [{ model: 'claude-opus-5-5', tokens: t }] }))[0].kind).toBe('expensive-model')
    expect(agentHints(subject({ toolNames: ['Read', 'Grep'], models: [{ model: 'claude-fable-5-1', tokens: t }] }))[0].savingUSD).toBeCloseTo(costAs('claude-fable-5-1', t)! - costAs('claude-sonnet-5-5', t)!, 6)
    expect(agentHints(subject({ toolNames: ['Read', 'Edit'], models: [{ model: 'claude-opus-5-5', tokens: t }] }))).toEqual([])
    expect(agentHints(subject({ type: 'Explore', models: [{ model: 'claude-sonnet-5-5', tokens: t }] }))).toEqual([])
    expect(isReadOnly({ type: null, toolNames: [] })).toBe(false)
  })

  it('large result and context limit thresholds', () => {
    expect(agentHints(subject({ sentBack: 20_000 }))).toEqual([])
    const big = agentHints(subject({ sentBack: 20_001, parentModel: 'claude-opus-5-5' }))[0]
    expect(big.kind).toBe('large-result')
    expect(big.savingUSD).toBeCloseTo(replyCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 15_001, cacheWrite1h: 0 })!, 9)
    expect(agentHints(subject({ sentBack: 30_000 }))[0].savingUSD).toBeNull() // parent model unknown
    expect(agentHints(subject({ context: { peak: 899_999, window: 1_000_000 } }))).toEqual([])
    expect(agentHints(subject({ context: { peak: 900_000, window: 1_000_000 } }))[0].kind).toBe('context-limit')
  })

  it('duplicates need three near-identical tasks, not a shared template', () => {
    const p = 'Review the payment module for race conditions and report file:line for each one you find.'
    expect(duplicateGroups([1, 2, 3].map((i) => ({ id: `a${i}`, description: 'Review payments', prompt: p })))).toEqual([['a1', 'a2', 'a3']])
    expect(duplicateGroups([1, 2].map((i) => ({ id: `a${i}`, description: 'Review payments', prompt: p })))).toEqual([])
    // a verifier template with a different finding each time
    const verify = (f: string) => `You are a VERIFIER. Return one verdict with file:line. Finding: ${f}. Repo: /x. Diff: /y.`
    expect(duplicateGroups(['lock stampede', 'missing guard', 'bad header'].map((f, i) => ({ id: `v${i}`, description: `Verify: ${f}`, prompt: verify(f) })))).toEqual([])
    // the same skill aimed at different pull requests
    const review = (n: number) => `Review target: https://github.com/o/r/pull/${n} high effort. You are reviewing for recall.`
    expect(duplicateGroups([1, 2, 3].map((n) => ({ id: `r${n}`, description: '/code-review high https://github.com/o/…', prompt: review(n) })))).toEqual([])
  })

  it('merges dashboard hints by kind, agent type and model', () => {
    const merged = mergeHints(
      [
        { kind: 'expensive-model', message: 'Explore agent only read and searched but ran on Opus. Sonnet would likely do.', savingUSD: 1, agentIds: ['a1'] },
        { kind: 'expensive-model', message: 'Explore agent only read and searched but ran on Opus. Sonnet would likely do.', savingUSD: 2, agentIds: ['a2'] },
        { kind: 'context-limit', message: '…', savingUSD: null, agentIds: ['a3'] },
      ],
      () => 'Explore',
    )
    expect(merged).toEqual([
      { kind: 'expensive-model', message: '2 Explore agents ran on Opus but only read and searched. Sonnet would likely do.', savingUSD: 3, agentIds: ['a1', 'a2'] },
      { kind: 'context-limit', message: '1 agent came within 10% of the context window. Split big tasks.', savingUSD: null, agentIds: ['a3'] },
    ])
  })
})

describe('agent conversation', () => {
  it('shows a sub-agent conversation with the shared renderer, masked', async () => {
    const c = (await readAgentConversation(profile(), DIR, SID, ID.dupA))!
    expect(c.run.id).toBe(ID.dupA)
    const items = c.items as SessionItem[]
    expect(items.map((i) => i.kind)).toEqual(['prompt', 'tool', 'text'])
    expect(JSON.stringify(items)).not.toContain(SECRET)
    expect(items[1]).toMatchObject({ kind: 'tool', name: 'Read', result: 'code' })
  })

  it('returns null for unknown agents, ids that are paths, and bad sessions', async () => {
    expect(await readAgentConversation(profile(), DIR, SID, 'a0000000000000000')).toBeNull()
    expect(await readAgentConversation(profile(), DIR, SID, '../x')).toBeNull()
    expect(await readAgentConversation(profile(), '..', SID, ID.dupA)).toBeNull()
    expect(await readSessionAgents(profile(), DIR, '44444444-4444-4444-4444-444444444444')).toBeNull()
  })
})

describe('agents dashboard', () => {
  const at = (iso: string) => Date.parse(iso)

  it('aggregates sub-agents per period', async () => {
    const day = await agentsDashboard(profile(), 'today', at('2026-10-20T12:00:00'))
    expect(day.runs).toBe(9)
    expect(day.sessions).toBe(1)
    expect(day.daily).toEqual([{ date: '2026-10-20', runs: 9, costUSD: day.costUSD }])
    expect((await agentsDashboard(profile(), 'today', at('2026-10-21T12:00:00'))).runs).toBe(0)

    const week = await agentsDashboard(profile(), '7d', at('2026-10-26T12:00:00'))
    expect(week.runs).toBe(9)
    expect(week.daily).toHaveLength(7)
    expect(week.daily[0].date).toBe('2026-10-20')

    // 30 days and all time also include the demo session's sub-agent (2026-11-01)
    expect((await agentsDashboard(profile(), '30d', at('2026-11-05T12:00:00'))).runs).toBe(10)
    const everything = await agentsDashboard(profile(), 'all')
    expect(everything.runs).toBe(10)
    expect(everything.sessions).toBe(2)
  })

  it('has the right averages, models, types, heaviest agents and hints', async () => {
    const s = (await readSessionAgents(profile(), DIR, SID))!
    const d = await agentsDashboard(profile(), 'today', at('2026-10-20T12:00:00'))
    const subs = s.runs.slice(1)
    expect(d.costUSD).toBeCloseTo(s.subagentsCostUSD, 12)
    expect(d.avgCostUSD).toBeCloseTo(s.subagentsCostUSD / 9, 12)
    expect(d.avgTokens).toBeCloseTo(subs.reduce((a, r) => a + all(r.totals), 0) / 9, 6)
    const sent = subs.map((r) => r.sentBack).filter((x): x is number => x !== null)
    expect(d.avgSentBack).toBeCloseTo(sent.reduce((a, x) => a + x, 0) / sent.length, 6)
    expect(d.models.map((m) => m.model).sort()).toEqual(['claude-haiku-4-5', 'claude-opus-5-5', 'claude-sonnet-5-5'])
    expect(d.models.find((m) => m.model === 'claude-sonnet-5-5')!.runs).toBe(5)
    expect(d.types.find((t) => t.type === 'Explore')).toMatchObject({ runs: 1, models: ['claude-opus-5-5'] })
    expect(d.types.find((t) => t.type === 'unknown')!.runs).toBe(1) // the agent without meta
    expect(d.heaviest[0].costUSD).toBe(Math.max(...subs.map((r) => r.totals.costUSD)))
    expect(d.heaviest[0]).toMatchObject({ sessionId: SID, dir: DIR, sessionTitle: 'Swarm audit' })
    expect(d.sessionsByCost).toEqual([{ sessionId: SID, dir: DIR, title: 'Swarm audit', runs: 9, subagentsCostUSD: d.costUSD, share: expect.closeTo(s.subagentsShare, 9) }])
    expect(d.hints.map((h) => h.kind).sort()).toEqual(['context-limit', 'duplicate-prompts', 'expensive-model', 'large-result'])
    expect(d.hints.find((h) => h.kind === 'expensive-model')!.message).toBe('1 Explore agent ran on Opus but only read and searched. Sonnet would likely do.')
  })

  it('keeps per-agent summaries in the session index (cache version 11)', async () => {
    await agentsDashboard(profile(), 'all')
    const cache = JSON.parse(readFileSync(cacheFile('claude-sessions', ROOT), 'utf8')) as { version: number; data: Record<string, { agents: { id: string }[]; agentHints: unknown[] }> }
    expect(cache.version).toBe(11)
    const entry = cache.data[`${DIR}/${SID}.jsonl`]
    expect(entry.agents.map((a) => a.id).sort()).toEqual(Object.values(ID).sort())
    expect(entry.agentHints.length).toBe(4)
    expect(JSON.stringify(cache)).not.toContain(SECRET)
  })
})

describe('agent routes', () => {
  const base = `/api/claude/default/sessions/${DIR}/${SID}/agents`

  it('need the key and a local Host', async () => {
    expect((await get(base, { host: headers.host })).status).toBe(401)
    expect((await get(base, { ...headers, host: 'evil.com' })).status).toBe(403)
    expect((await get('/api/claude/default/agents', { host: headers.host })).status).toBe(401)
  })

  it('serve the session graph, a conversation and the dashboard', async () => {
    const s = await json<SessionAgents>(base)
    expect(s.runs).toHaveLength(10)
    expect(s.sessionId).toBe(SID)
    const c = await json<AgentConversation>(`${base}/${ID.worker}`)
    expect(c.run.parentId).toBe(ID.planner)
    const d = await json<AgentsDashboard>('/api/claude/default/agents?period=all')
    expect(d).toMatchObject({ period: 'all', runs: 10 })
    expect((await json<AgentsDashboard>('/api/claude/default/agents?period=bogus')).period).toBe('30d')
  })

  it('reject bad ids and report missing ones', async () => {
    expect((await get(`${base}/not-an-agent`)).status).toBe(400)
    expect((await get(`${base}/a..b`)).status).toBe(400)
    expect((await get(`${base}/${encodeURIComponent('a1/../../x')}`)).status).toBe(400)
    expect((await get(`${base}/a0000000000000000`)).status).toBe(404)
    expect((await get(`/api/claude/default/sessions/${DIR}/not-a-session/agents`)).status).toBe(404)
    expect((await get(`/api/claude/default/sessions/..%2F..%2Fetc/${SID}/agents`)).status).toBe(404)
    expect((await get(`/api/claude/nobody/sessions/${DIR}/${SID}/agents`)).status).toBe(404)
  })

  it('never leak the planted secret', async () => {
    for (const url of [base, `${base}/${ID.dupA}`, '/api/claude/default/agents?period=all', `/api/claude/default/sessions/${DIR}/${SID}`]) {
      expect(await (await get(url)).text(), url).not.toContain(SECRET)
    }
  })

  it('follow the cost settings: adjusted, or hidden', async () => {
    const plain = await json<SessionAgents>(base)
    const dash = await json<AgentsDashboard>('/api/claude/default/agents?period=all')
    try {
      expect((await patchSettings({ cost: { adjustmentPercent: 10 } })).status).toBe(200)
      const up = await json<SessionAgents>(base)
      expect(up.totalCostUSD).toBeCloseTo(plain.totalCostUSD * 1.1, 9)
      expect(up.subagentsCostUSD).toBeCloseTo(plain.subagentsCostUSD * 1.1, 9)
      expect(up.runs[1].totals.costUSD).toBeCloseTo(plain.runs[1].totals.costUSD * 1.1, 9)
      expect(up.hints[0].savingUSD).toBeCloseTo(plain.hints[0].savingUSD! * 1.1, 9)
      const upDash = await json<AgentsDashboard>('/api/claude/default/agents?period=all')
      expect(upDash.avgCostUSD).toBeCloseTo(dash.avgCostUSD * 1.1, 9)
      expect(upDash.sessionsByCost[0].subagentsCostUSD).toBeCloseTo(dash.sessionsByCost[0].subagentsCostUSD * 1.1, 9)
      const list = await json<ProjectGroup[]>('/api/claude/default/sessions')
      const listed = list.flatMap((g) => g.sessions).find((x) => x.id === SID)!
      expect(listed.agentsCostUSD).toBeCloseTo(plain.subagentsCostUSD * 1.1, 9)

      expect((await patchSettings({ cost: { show: false } })).status).toBe(200)
      const hidden = await (await get(base)).text()
      const h = JSON.parse(hidden) as SessionAgents
      expect(h.totalCostUSD).toBeNull()
      expect(h.runs[1].totals.costUSD).toBeNull()
      expect(h.hints.every((x) => x.savingUSD === null)).toBe(true)
      expect(hidden).not.toMatch(/"(costUSD|savingUSD|[a-zA-Z]+CostUSD)":\d/)
      const hiddenDash = await (await get('/api/claude/default/agents?period=all')).text()
      expect(hiddenDash).not.toMatch(/"(costUSD|savingUSD|[a-zA-Z]+CostUSD)":\d/)
      expect(await (await get(`${base}/${ID.dupA}`)).text()).not.toMatch(/"costUSD":\d/)
    } finally {
      await patchSettings({ cost: { show: true, adjustmentPercent: 0 } })
    }
  })
})
