// Pure helpers of the menu bar panel (web/src/panel/model.ts): labels, formatting (the web UI's src/lib/format.ts),
// sync line.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  accountLabel,
  attentionAction,
  errorText,
  isCancelled,
  openBadge,
  profileShares,
  spanLabel,
  syncLine,
  syncMenu,
  terminalLabel,
  todayHeadline,
} from '../web/src/panel/model.js'
import type { GlanceSnapshot, GlanceSync } from '../web/src/panel/types.js'

const sample = JSON.parse(readFileSync(new URL('../tray/fixtures/glance-sample.json', import.meta.url), 'utf8')) as GlanceSnapshot
const NOW = Date.parse('2026-12-05T10:00:00.000Z')
const sync = (o: Partial<GlanceSync>): GlanceSync => ({ ...sample.sync, ...o })

describe('labels', () => {
  it('names accounts', () => {
    expect(accountLabel({ type: 'claude-ai' })).toBe('Claude')
    expect(accountLabel({ type: 'vertex', project: 'my-gcp-project' })).toBe('Vertex · my-gcp-project')
    expect(accountLabel({ type: 'vertex' })).toBe('Vertex')
    expect(accountLabel({ type: 'bedrock' })).toBe('Bedrock')
    expect(accountLabel({ type: 'api-key' })).toBe('API key')
  })
  it('names terminals, unknown ones as-is', () => {
    expect(['cmux', 'ghostty', 'iterm', 'terminal', 'wezterm'].map(terminalLabel)).toEqual(['cmux', 'Ghostty', 'iTerm', 'Terminal', 'wezterm'])
  })
  it('open badge', () => {
    expect(openBadge(2)).toEqual({ text: '2 open', active: true })
    expect(openBadge(0)).toEqual({ text: '0 open', active: false })
  })
  it('attention actions', () => {
    expect(attentionAction({ level: 'error', kind: 'sync-conflicts', message: 'x', page: '/sync' })).toEqual({ label: 'Resolve…', req: { op: 'openUi', page: '/sync' } })
    expect(attentionAction({ level: 'warn', kind: 'login-missing', message: 'x', profile: 'work' })).toEqual({ label: 'Log In…', req: { op: 'openUi', page: '/profiles' } })
    // Without a page: the same fallback as the tray menu (sync* → /sync, anything else → /profiles).
    expect(attentionAction({ level: 'warn', kind: 'something-new', message: 'x' })).toEqual({ label: 'Open…', req: { op: 'openUi', page: '/profiles' } })
    expect(attentionAction({ level: 'warn', kind: 'command-missing', message: 'x', profile: 'work' })).toEqual({ label: 'Open…', req: { op: 'openUi', page: '/profiles' } })
    expect(attentionAction({ level: 'error', kind: 'sync-error', message: 'x' })).toEqual({ label: 'Open…', req: { op: 'openUi', page: '/sync' } })
  })
})

describe('numbers', () => {
  it('formats cost and tokens like the web UI, a tiny cost as <$0.01', () => {
    const span = (total: number, costUSD: number | null) => ({ tokens: { input: total, output: 0, cacheRead: 0, cacheWrite: 0 }, total, costUSD })
    expect(spanLabel(span(1, 3.217), true)).toBe('$3.22')
    expect(spanLabel(span(0, 0), true)).toBe('$0.00')
    expect(spanLabel(span(1, 0.004), true)).toBe('<$0.01')
    expect(spanLabel(span(750, null), true)).toBe('750 tokens')
    expect(spanLabel(span(12_300, 1), false)).toBe('12.3k tokens')
    expect(spanLabel(span(1_260_400, 1), false)).toBe('1.3M tokens')
    expect(spanLabel(span(250_000_000, 1), false)).toBe('250M tokens')
    expect(spanLabel(span(2_000_000_000, 1), false)).toBe('2.0B tokens')
  })
  it('today headline with and without cost', () => {
    expect(todayHeadline(sample.usage)).toEqual({ big: '$3.22', sub: '1.3M tokens', week: '7 days $21.51' })
    const noCost = { ...sample.usage, showCost: false }
    expect(todayHeadline(noCost)).toEqual({ big: '1.3M', sub: 'tokens', week: '7 days 8.5M tokens' })
    expect(spanLabel(sample.profiles[1].week, true)).toBe('$0.01')
    expect(spanLabel({ ...sample.profiles[1].week, costUSD: null }, true)).toBe('750 tokens')
  })
  it('profile shares of the week', () => {
    const r = profileShares(sample)
    expect(r.by).toBe('cost')
    expect(r.shares.map((s) => [s.name, s.label, s.amount])).toEqual([
      ['personal', '>99%', '$21.50'],
      ['work', '<1%', '$0.01'],
    ])
    const byTokens = profileShares({ ...sample, usage: { ...sample.usage, showCost: false } })
    expect(byTokens.by).toBe('tokens')
    expect(byTokens.shares.map((s) => s.amount)).toEqual(['8.5M tokens', '750 tokens'])
    const idle = sample.profiles.map((p) => ({ ...p, week: { ...p.week, total: 0, costUSD: 0 } }))
    expect(profileShares({ ...sample, profiles: idle }).shares).toEqual([])
  })
})

describe('syncLine', () => {
  it('off / not configured', () => {
    expect(syncLine(sync({ configured: false, state: 'off' }), NOW)).toEqual({ tone: 'off', text: 'Sync off' })
    expect(syncLine(sync({ configured: true, state: 'off' }), NOW)).toEqual({ tone: 'off', text: 'Sync off' })
  })
  it('idle → synced time', () => {
    expect(syncLine(sync({ state: 'idle' }), NOW)).toEqual({ tone: 'ok', text: 'Synced 5 min ago' })
    expect(syncLine(sync({ state: 'idle', lastAppliedAt: null, lastRunAt: null }), NOW).text).toBe('Synced')
    expect(syncLine(sync({ state: 'idle', lastAppliedAt: 'not a date', lastRunAt: null }), NOW).text).toBe('Synced')
    expect(syncLine(sync({ state: 'idle', lastAppliedAt: '2026-12-04T08:00:00.000Z' }), NOW).text).toBe('Synced 1 day ago')
  })
  it('paused, syncing, conflicts and error', () => {
    expect(syncLine(sync({ state: 'paused' }), NOW)).toEqual({ tone: 'warn', text: 'Sync paused' })
    expect(syncLine(sync({ state: 'syncing' }), NOW)).toEqual({ tone: 'busy', text: 'Syncing…' })
    expect(syncLine(sync({ state: 'conflicts', conflicts: 2 }), NOW)).toEqual({ tone: 'error', text: '2 sync conflicts' })
    expect(syncLine(sync({ state: 'conflicts', conflicts: 1 }), NOW).text).toBe('1 sync conflict')
    expect(syncLine(sync({ state: 'error', errors: ['boom'] }), NOW)).toEqual({ tone: 'error', text: 'Sync error: boom' })
    expect(syncLine(sync({ state: 'error', errors: [] }), NOW).text).toBe('Sync error')
  })
})

describe('syncMenu', () => {
  const labels = (o: Partial<GlanceSync>) => syncMenu(sync(o)).map((i) => i.label)
  it('not configured → set up (opens the app at /sync)', () => {
    expect(syncMenu(sync({ configured: false, state: 'off' }))).toEqual([
      { key: 'sync-setup', label: 'Set Up Cloud Sync…', req: { op: 'openUi', page: '/sync' }, hideOnOk: true },
    ])
    expect(labels({ configured: true, state: 'off' })).toEqual(['Set Up Cloud Sync…'])
  })
  it('configured → Sync Now and Pause/Resume', () => {
    expect(labels({ state: 'idle' })).toEqual(['Sync Now', 'Pause Sync'])
    expect(syncMenu(sync({ state: 'idle' })).map((i) => i.req)).toEqual([{ op: 'syncNow' }, { op: 'pauseSync' }])
    expect(labels({ state: 'paused' })).toEqual(['Sync Now', 'Resume Sync'])
    expect(syncMenu(sync({ state: 'paused' }))[1].req).toEqual({ op: 'resumeSync' })
    expect(syncMenu(sync({ state: 'syncing' }))[0].disabled).toBe(true)
    expect(syncMenu(sync({ state: 'error' }))[0].disabled).toBe(false)
  })
})

describe('responses', () => {
  it('error text and cancelled', () => {
    expect(errorText(new Error('Folder not found:\n /x'))).toBe('Folder not found: /x')
    expect(errorText('x'.repeat(300))).toHaveLength(158)
    expect(errorText(undefined)).toBe('Something went wrong')
    expect(isCancelled({ cancelled: true })).toBe(true)
    expect(isCancelled({ terminal: 'cmux' })).toBe(false)
    expect(isCancelled(undefined)).toBe(false)
  })
})
