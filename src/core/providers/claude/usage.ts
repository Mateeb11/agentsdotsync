// Consumption: tokens by model and day (from conversations, kept ~30 days), prompts (history.jsonl, all time),
// Claude's own /stats cache for older months, and plan limits from the status line's usage-cache.env.
// Plan limits are never fetched here: that needs the login token, which AgentsDotSync does not read.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { LimitWindow, McpServerUsage, Profile, SessionSummary, TokenCounts, ToolsByDay, ToolUsage, UsagePeriod, UsageView } from '../../provider.js'
import { PRICES_CHECKED, replyCost } from '../../pricing.js'
import { readAccount } from './account.js'
import { loadHistory } from './history.js'
import { readConfig } from './config.js'
import { aggregateCommands } from './commands.js'
import { addTokens, commandEntries, emptyTokens, knownSkills, localDay, skillTotals, toolTotals, usageEntries, type CountsByDay } from './sessions.js'
import { listSkills } from './skills.js'

const DAY = 24 * 60 * 60 * 1000
const USAGE_CACHE = 'usage-cache.env'
// Only these keys are read from the cache; anything else in the file is ignored.
const LIMIT_KEYS = new Set(['five_pct', 'five_reset', 'seven_pct', 'seven_reset', 'scoped_pct', 'scoped_reset', 'scoped_name', 'fetched_at'])

const num = (v: string | undefined) => (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null)
/** Reset times and fetched_at are written as epoch seconds; accept milliseconds too. */
const toMs = (v: number | null) => (v === null ? null : v < 1e12 ? v * 1000 : v)

async function readLimits(profile: Profile): Promise<UsageView['limits']> {
  const file = path.join(profile.root, USAGE_CACHE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return null
  }
  const v: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-z_]+)\s*=\s*"?([^"\n]*)"?\s*$/)
    if (m && LIMIT_KEYS.has(m[1])) v[m[1]] = m[2].trim()
  }
  // Plain text only: drop any markup, then anything but letters, digits, spaces, dots and dashes.
  const name = (v.scoped_name ?? '').replace(/<[^>]*>/g, '').replace(/[^\w .-]/g, '').trim().slice(0, 30)
  const windows: LimitWindow[] = [
    { id: 'five', label: '5-hour window', pct: num(v.five_pct), resetsAt: toMs(num(v.five_reset)) },
    { id: 'seven', label: 'Weekly · all models', pct: num(v.seven_pct), resetsAt: toMs(num(v.seven_reset)) },
  ]
  if (name || num(v.scoped_pct) !== null) windows.push({ id: 'scoped', label: `Weekly · ${name || 'one model'}`, pct: num(v.scoped_pct), resetsAt: toMs(num(v.scoped_reset)) })
  const fetchedAt = toMs(num(v.fetched_at)) ?? (await stat(file)).mtimeMs
  return { file, fetchedAt, windows }
}

const add = addTokens

interface StatsCache {
  lastComputedDate?: string
  firstSessionDate?: string
  totalSessions?: number
  totalMessages?: number
  modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }>
}

async function readStatsCache(profile: Profile): Promise<UsageView['longTerm']> {
  try {
    const s = JSON.parse(await readFile(path.join(profile.root, 'stats-cache.json'), 'utf8')) as StatsCache
    const models = Object.entries(s.modelUsage ?? {})
      .map(([model, u]) => {
        const t = { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadInputTokens ?? 0, cacheWrite: u.cacheCreationInputTokens ?? 0 }
        // Claude's /stats totals don't split cache writes by duration; price them all as 5-minute writes.
        const cost = replyCost(model, { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite5m: t.cacheWrite, cacheWrite1h: 0 })
        return { model, ...t, replies: 0, costUSD: cost ?? 0, unpriced: cost === null ? 1 : 0, via: { anthropic: 0, vertex: 0, other: 0 } }
      })
      .sort((a, b) => b.output - a.output)
    return {
      lastComputed: s.lastComputedDate ?? null,
      firstSessionDate: s.firstSessionDate ?? null,
      totalSessions: s.totalSessions ?? null,
      totalMessages: s.totalMessages ?? null,
      models,
    }
  } catch {
    return null
  }
}

export async function readUsage(profile: Profile): Promise<UsageView> {
  const now = Date.now()
  const today = localDay(now)
  const days = Array.from({ length: 30 }, (_, i) => localDay(now - (29 - i) * DAY)) // oldest first
  const inWeek = new Set(days.slice(-7))
  const inMonth = new Set(days)

  const entries = await usageEntries(profile)
  const prompts = await loadHistory(profile)

  const period = (): UsagePeriod & { models: Record<string, number>; sessionIds: Set<string> } => ({
    prompts: 0,
    sessions: 0,
    tokens: emptyTokens(),
    topModel: null,
    models: {},
    sessionIds: new Set(),
  })
  const periods = { today: period(), week: period(), month: period() }
  const daily = new Map(days.map((d) => [d, { date: d, prompts: 0, sessions: 0, costUSD: 0, output: {} as Record<string, number>, ids: new Set<string>() }]))
  const models = new Map<string, TokenCounts>()
  const sessionOutput = new Map<string, number>()
  let tokensSince: string | null = null

  for (const { summary, usage } of entries) {
    for (const [day, byModel] of Object.entries(usage)) {
      if (!tokensSince || day < tokensSince) tokensSince = day
      if (!inMonth.has(day)) continue
      const d = daily.get(day)!
      d.ids.add(summary.id)
      for (const [model, t] of Object.entries(byModel)) {
        d.output[model] = (d.output[model] ?? 0) + t.output
        d.costUSD += t.costUSD
        add((models.get(model) ?? models.set(model, emptyTokens()).get(model))!, t)
        sessionOutput.set(summary.id, (sessionOutput.get(summary.id) ?? 0) + t.output)
        for (const [p, ok] of [
          [periods.today, day === today],
          [periods.week, inWeek.has(day)],
          [periods.month, true],
        ] as const) {
          if (!ok) continue
          add(p.tokens, t)
          p.models[model] = (p.models[model] ?? 0) + t.output
          p.sessionIds.add(summary.id)
        }
      }
    }
  }

  const hours = Array(24).fill(0) as number[]
  const projectPrompts = new Map<string, number>()
  for (const p of prompts) {
    if (p.at === null) continue
    hours[new Date(p.at).getHours()]++
    const day = localDay(p.at)
    if (!inMonth.has(day)) continue
    daily.get(day)!.prompts++
    if (p.project) projectPrompts.set(p.project, (projectPrompts.get(p.project) ?? 0) + 1)
    periods.month.prompts++
    if (inWeek.has(day)) periods.week.prompts++
    if (day === today) periods.today.prompts++
  }

  const finish = (p: ReturnType<typeof period>): UsagePeriod => ({
    prompts: p.prompts,
    sessions: p.sessionIds.size,
    tokens: p.tokens,
    topModel: Object.entries(p.models).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  })
  const byId = new Map<string, SessionSummary>(entries.map((e) => [e.summary.id, e.summary]))

  // Tools over the same 30 days: MCP tools (mcp__<server>__<tool>) are grouped by server.
  const allTools: ToolsByDay = {}
  for (const { tools } of entries) {
    for (const [day, byName] of Object.entries(tools)) {
      const d = (allTools[day] ??= {})
      for (const [name, c] of Object.entries(byName)) {
        const t = (d[name] ??= { calls: 0, errors: 0 })
        t.calls += c.calls
        t.errors += c.errors
      }
    }
  }
  const toolList = toolTotals(allTools, inMonth)
  const mcpByServer = new Map<string, McpServerUsage>()
  const plainTools: ToolUsage[] = []
  for (const t of toolList) {
    const m = t.name.match(/^mcp__(.+?)__(.+)$/)
    if (!m) {
      plainTools.push(t)
      continue
    }
    const s = mcpByServer.get(m[1]) ?? { name: m[1], calls: 0, errors: 0, lastDay: null, tools: 0 }
    s.calls += t.calls
    s.errors += t.errors
    s.tools++
    if (!s.lastDay || (t.lastDay && t.lastDay > s.lastDay)) s.lastDay = t.lastDay
    mcpByServer.set(m[1], s)
  }
  // Claude Code builds tool names from server names with anything unusual turned into "_".
  const norm = (n: string) => n.replace(/[^A-Za-z0-9_-]/g, '_').toLowerCase()
  const used = new Set([...mcpByServer.keys()].map(norm))
  const seenConfigured = new Set<string>()
  const mcpUnused = (await readConfig(profile)).mcpServers
    .filter((c) => !used.has(norm(c.name)))
    .filter((c) => {
      const key = `${c.scope}:${c.project}:${c.name}`
      if (seenConfigured.has(key)) return false
      seenConfigured.add(key)
      return true
    })
    .map((c) => ({ name: c.name, scope: c.scope, project: c.project }))

  // Skills over the same 30 days: what Claude used and what you started with /name.
  const allSkills: CountsByDay = {}
  const allCommands: CountsByDay = {}
  const merge = (into: CountsByDay, from: CountsByDay) => {
    for (const [day, byName] of Object.entries(from)) {
      const d = (into[day] ??= {})
      for (const [name, n] of Object.entries(byName)) d[name] = (d[name] ?? 0) + n
    }
  }
  for (const e of entries) {
    merge(allSkills, e.skills)
    merge(allCommands, e.commands)
  }
  const skills = skillTotals(allSkills, allCommands, await knownSkills(profile, entries), inMonth)
  const usedSkills = new Set(skills.map((s) => s.name))
  const skillsUnused = (await listSkills(profile))
    .filter((s) => !s.brokenLink && !usedSkills.has(s.name) && !usedSkills.has(s.relPath.split('/').pop()!))
    .map((s) => s.name)

  return {
    account: await readAccount(profile, periods.month.tokens.via),
    skills,
    skillsUnused,
    tools: plainTools,
    mcp: [...mcpByServer.values()].sort((a, b) => b.calls - a.calls),
    mcpUnused,
    pricesChecked: PRICES_CHECKED,
    limits: await readLimits(profile),
    today: finish(periods.today),
    week: finish(periods.week),
    month: finish(periods.month),
    daily: [...daily.values()].map(({ ids, ...d }) => ({ ...d, sessions: ids.size })),
    models: [...models.entries()].map(([model, t]) => ({ model, ...t })).sort((a, b) => b.output - a.output),
    hours,
    projects: [...projectPrompts.entries()].map(([p, n]) => ({ path: p, prompts: n })).sort((a, b) => b.prompts - a.prompts).slice(0, 10),
    topSessions: [...sessionOutput.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id]) => byId.get(id)!)
      .filter(Boolean),
    tokensSince,
    longTerm: await readStatsCache(profile),
    commands: await commandsByPeriod(profile, new Set([today]), inWeek, inMonth),
  }
}

/** Cost by command for the same three periods as the totals above. */
async function commandsByPeriod(profile: Profile, today: Set<string>, week: Set<string>, month: Set<string>): Promise<UsageView['commands']> {
  const entries = await commandEntries(profile)
  return { today: aggregateCommands(entries, today), week: aggregateCommands(entries, week), month: aggregateCommands(entries, month) }
}
