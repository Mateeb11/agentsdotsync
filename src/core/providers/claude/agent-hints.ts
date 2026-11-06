// Reduction hints for sub-agents: pure functions over numbers already computed, so they're easy to test.
// Savings are rough estimates at list prices (pricing.ts); messages carry no dollar amounts, so the UI can hide or
// adjust costs from savingUSD alone.

import type { AgentHint, AgentModelUsage } from '../../agents-types.js'
import { baseModel, replyCost } from '../../pricing.js'
import type { TokenCounts } from '../../provider.js'

/** The cheaper model a read-only agent could use instead. */
export const CHEAPER_MODEL = 'claude-sonnet-5-5'
export const LARGE_RESULT_TOKENS = 20_000
/** What a summary sent back could reasonably be; the rest is counted as avoidable. */
export const SUMMARY_TOKENS = 5_000
export const CONTEXT_LIMIT_SHARE = 0.9
export const DUPLICATE_MIN = 3

/** Agent types that only search and read. */
const READ_ONLY_TYPE = /^(explore|plan|claude-code-guide|web-fetch)$|explore|search/i
/** Tools that don't change anything. */
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead', 'ToolSearch', 'TodoWrite', 'TaskList', 'TaskGet'])
const EXPENSIVE = /^claude-(opus|fable|mythos)-/

export interface HintSubject {
  id: string
  type: string | null
  description: string
  prompt: string // the task, for spotting duplicates
  models: AgentModelUsage[]
  sentBack: number | null
  context: { peak: number; window: number }
  toolNames: string[] // every tool it called
  parentModel: string | null // the model that reads what it sends back
}

export const isExpensiveModel = (model: string) => EXPENSIVE.test(baseModel(model))
const family = (model: string) => baseModel(model).match(/^claude-([a-z]+)/)?.[1]?.replace(/^./, (c) => c.toUpperCase()) ?? model

/** Cost of these tokens on another model (cache writes counted as 5-minute writes). */
export function costAs(model: string, t: TokenCounts): number | null {
  return replyCost(model, { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite5m: t.cacheWrite, cacheWrite1h: 0 })
}

export function isReadOnly(a: Pick<HintSubject, 'type' | 'toolNames'>): boolean {
  if (a.type && READ_ONLY_TYPE.test(a.type)) return true
  return a.toolNames.length > 0 && a.toolNames.every((n) => READ_TOOLS.has(n))
}

const round = (n: number) => Math.round(n * 1e6) / 1e6
const k = (n: number) => `${Math.round(n / 1000)}K`

/** Hints about one agent on its own. */
export function agentHints(a: HintSubject): AgentHint[] {
  const out: AgentHint[] = []
  const pricey = a.models.filter((m) => isExpensiveModel(m.model))
  if (pricey.length && isReadOnly(a)) {
    let saving = 0
    for (const m of pricey) {
      const now = costAs(m.model, m.tokens)
      const cheaper = costAs(CHEAPER_MODEL, m.tokens)
      if (now !== null && cheaper !== null) saving += Math.max(0, now - cheaper)
    }
    const what = a.type ? `${a.type} agent` : 'This agent'
    out.push({ kind: 'expensive-model', message: `${what} only read and searched but ran on ${family(pricey[0].model)}. Sonnet would likely do.`, savingUSD: round(saving), agentIds: [a.id] })
  }
  if (a.sentBack !== null && a.sentBack > LARGE_RESULT_TOKENS) {
    const excess = a.sentBack - SUMMARY_TOKENS
    const saving = a.parentModel ? replyCost(a.parentModel, { input: 0, output: 0, cacheRead: 0, cacheWrite5m: excess, cacheWrite1h: 0 }) : null
    out.push({ kind: 'large-result', message: `Sent back ≈ ${k(a.sentBack)} tokens to its parent. Ask for a shorter summary.`, savingUSD: saving === null ? null : round(saving), agentIds: [a.id] })
  }
  if (a.context.window > 0 && a.context.peak >= CONTEXT_LIMIT_SHARE * a.context.window) {
    const pct = Math.round((a.context.peak / a.context.window) * 100)
    out.push({ kind: 'context-limit', message: `Context reached ${pct}% of its ${k(a.context.window)} window. Split the task.`, savingUSD: null, agentIds: [a.id] })
  }
  return out
}

const HEAD_CHARS = 120
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1))
const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1
  let both = 0
  for (const w of a) if (b.has(w)) both++
  return both / (a.size + b.size - both)
}

interface TaskKey {
  head: string // start of the prompt, exactly: different targets (a PR, a file) usually show up here
  d: string
  dw: Set<string>
  pw: Set<string>
}

/**
 * Near-identical tasks: the prompt starts the same, and either the title is (nearly) the same with a similar prompt
 * or the prompt is almost word for word the same with a similar title. Template prompts that only differ in what to check
 * ("Verify: X", "Verify: Y", another PR) don't count.
 */
function sameTask(a: TaskKey, b: TaskKey): boolean {
  if (a.head !== b.head) return false
  const p = jaccard(a.pw, b.pw)
  const d = a.d && a.d === b.d ? 1 : jaccard(a.dw, b.dw)
  return (d >= 0.75 && p >= 0.6) || (d >= 0.5 && p >= 0.9)
}

/** Groups of DUPLICATE_MIN+ agents given nearly the same task. */
export function duplicateGroups(list: Pick<HintSubject, 'id' | 'description' | 'prompt'>[]): string[][] {
  const groups: { rep: TaskKey; ids: string[] }[] = []
  for (const a of list) {
    const key: TaskKey = { head: normalize(a.prompt).slice(0, HEAD_CHARS), d: normalize(a.description), dw: words(a.description), pw: words(a.prompt) }
    if (key.d.length < 4 && key.pw.size < 3) continue // too little to call it the same task
    const g = groups.find((x) => sameTask(x.rep, key))
    if (g) g.ids.push(a.id)
    else groups.push({ rep: key, ids: [a.id] })
  }
  return groups.filter((g) => g.ids.length >= DUPLICATE_MIN).map((g) => g.ids)
}

/** Duplicate-prompt hints; the saving is what all but the costliest copy cost. */
export function duplicateHints(list: (Pick<HintSubject, 'id' | 'description' | 'prompt'> & { costUSD: number })[]): AgentHint[] {
  const cost = new Map(list.map((a) => [a.id, a.costUSD]))
  return duplicateGroups(list).map((ids) => {
    const costs = ids.map((id) => cost.get(id) ?? 0)
    const saving = costs.reduce((s, c) => s + c, 0) - Math.max(...costs)
    return { kind: 'duplicate-prompts' as const, message: `${ids.length} agents got nearly the same task. Fewer may be enough.`, savingUSD: round(saving), agentIds: ids }
  })
}

const bySaving = (a: AgentHint, b: AgentHint) => (b.savingUSD ?? -1) - (a.savingUSD ?? -1)

/** Every hint of a session: each agent's own, then duplicates; most saving first. */
export function sessionHints(list: (HintSubject & { costUSD: number })[]): AgentHint[] {
  return [...list.flatMap(agentHints), ...duplicateHints(list)].sort(bySaving)
}

/**
 * Dashboard hints: session hints merged by kind (and by agent type and model family for expensive models), so the
 * page shows a few lines with total savings instead of one per agent.
 */
export function mergeHints(hints: AgentHint[], typeOf: (agentId: string) => string | null = () => null): AgentHint[] {
  const groups = new Map<string, { kind: AgentHint['kind']; label: string; hints: AgentHint[] }>()
  for (const h of hints) {
    let key: string = h.kind
    let label = ''
    if (h.kind === 'expensive-model') {
      label = h.message.match(/ran on (\w+)/)?.[1] ?? ''
      const type = typeOf(h.agentIds[0]) ?? ''
      key = `${h.kind}|${type}|${label}`
      label = `${type}|${label}`
    }
    const g = groups.get(key) ?? { kind: h.kind, label, hints: [] }
    g.hints.push(h)
    groups.set(key, g)
  }
  const out: AgentHint[] = []
  for (const g of groups.values()) {
    const agentIds = [...new Set(g.hints.flatMap((h) => h.agentIds))]
    const savings = g.hints.map((h) => h.savingUSD).filter((s): s is number => s !== null)
    const savingUSD = savings.length ? round(savings.reduce((s, x) => s + x, 0)) : null
    const n = agentIds.length
    const plural = (w: string) => (n === 1 ? w : `${w}s`)
    let message: string
    switch (g.kind) {
      case 'expensive-model': {
        const [type, fam] = g.label.split('|')
        message = `${n} ${type || 'read-only'} ${plural('agent')} ran on ${fam || 'an expensive model'} but only read and searched. Sonnet would likely do.`
        break
      }
      case 'large-result':
        message = `${n} ${plural('agent')} sent back more than ≈ ${k(LARGE_RESULT_TOKENS)} tokens. Ask for shorter summaries.`
        break
      case 'context-limit':
        message = `${n} ${plural('agent')} came within ${Math.round((1 - CONTEXT_LIMIT_SHARE) * 100)}% of the context window. Split big tasks.`
        break
      case 'duplicate-prompts':
        message = `${g.hints.length} ${g.hints.length === 1 ? 'group' : 'groups'} of agents (${n} in all) got nearly the same task. Fewer may be enough.`
        break
    }
    out.push({ kind: g.kind, message, savingUSD, agentIds })
  }
  return out.sort(bySaving)
}
