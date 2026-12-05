// Usage for the menu bar: tokens and estimated cost today (since local midnight) and over the last 7 days.
// Built from the session index (sessions.ts usageEntries), which is cached on disk and in memory by file size + mtime,
// so a refresh only re-reads transcripts that changed since the last one. Days are local calendar days, the same keys
// the index buckets replies by.

import type { UsageByDay } from '../provider.js'
import { localDay } from '../providers/claude/sessions.js'
import type { GlanceTokens, GlanceUsageSpan } from './types.js'

const DAY = 24 * 60 * 60 * 1000

/** Raw sums before the cost display rule is applied. */
export interface UsageSums {
  tokens: GlanceTokens
  costUSD: number
}

export const emptySums = (): UsageSums => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0 })

export function addSums(a: UsageSums, b: UsageSums): UsageSums {
  a.tokens.input += b.tokens.input
  a.tokens.output += b.tokens.output
  a.tokens.cacheRead += b.tokens.cacheRead
  a.tokens.cacheWrite += b.tokens.cacheWrite
  a.costUSD += b.costUSD
  return a
}

/** Local day keys of the last `n` days, today included (today last). */
export function lastDays(now: number, n: number): string[] {
  // Step from local noon so a DST change can't skip or repeat a day.
  const d = new Date(now)
  const noon = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime()
  return Array.from({ length: n }, (_, i) => localDay(noon - (n - 1 - i) * DAY))
}

/** Today and the last 7 days, summed over conversations' usage-by-day. */
export function sumUsage(entries: Iterable<{ usage: UsageByDay }>, now: number): { today: UsageSums; week: UsageSums } {
  const week = lastDays(now, 7)
  const today = week[week.length - 1]
  const inWeek = new Set(week)
  const out = { today: emptySums(), week: emptySums() }
  for (const { usage } of entries) {
    for (const [day, byModel] of Object.entries(usage)) {
      if (!inWeek.has(day)) continue
      for (const t of Object.values(byModel)) {
        const s: UsageSums = { tokens: { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite }, costUSD: t.costUSD }
        addSums(out.week, s)
        if (day === today) addSums(out.today, s)
      }
    }
  }
  return out
}

/**
 * The span as shown: cost follows settings (`cost.show` off → null; `cost.adjustmentPercent` applied like the
 * web UI does), rounded to cents.
 */
export function toSpan(s: UsageSums, cost: { show: boolean; adjustmentPercent: number }): GlanceUsageSpan {
  const { input, output, cacheRead, cacheWrite } = s.tokens
  const factor = 1 + cost.adjustmentPercent / 100
  return {
    tokens: { input, output, cacheRead, cacheWrite },
    total: input + output + cacheRead + cacheWrite,
    costUSD: cost.show ? Math.round(s.costUSD * factor * 100) / 100 : null,
  }
}
