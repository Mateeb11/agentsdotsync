// Reads Claude Code transcripts (projects/<dir>/<sessionId>.jsonl).
// The format is undocumented and changes between versions, so every field is optional and unknown record types
// are skipped. Files are streamed line by line; summaries are cached by size + mtime.

import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { cacheFile, loadCache, saveCache } from '../../index-cache.js'
import { contextWindow, replyCost } from '../../pricing.js'
import type { Compaction, ContextPoint, ProjectGroup, Profile, SearchHit, SessionDetail, SessionItem, SessionSummary, SkillUsage, TokenCounts, ToolsByDay, ToolUsage, UsageByDay } from '../../provider.js'
import { redactText } from '../../redact.js'
import { encodeProjectPath, guessProjectPath } from './pathcodec.js'
import { listSkills } from './skills.js'
import type { AgentHint } from '../../agents-types.js'
import { forgetAgentScans, indexSessionAgents, type AgentIndexEntry } from './agents.js'
import type { IndexedCommandGroup } from '../../commands-types.js'
import { CommandTally } from './commands.js'
import { cloneWith, JsonlScanner } from './jsonl-scan.js'

const CACHE_VERSION = 11 // 11: cost by command (commandGroups)
const SEARCH_PROMPTS = 40 // prompts kept per session for search
const SEARCH_PROMPT_CHARS = 300
const TOOL_INPUT_CHARS = 2000
const TOOL_RESULT_CHARS = 4000
export const SESSION_FILE = /^[0-9a-f-]{36}\.jsonl$/i
// Plan documents Claude writes into projects: the name ends in "plan" as a word (PLAN.md, PROD_PLAN.md,
// ai-riyadh-phase-plan.md). explanation.md and MOBILY-PLANS-JOURNEY-API.md do not match.
export const PLAN_FILE = /(^|\/|[^a-z/])plans?\.md$/i
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit'])

// ---------- record helpers ----------

export type Rec = Record<string, unknown>
export type Block = { type?: string; text?: string; name?: string; id?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }

export const ts = (r: Rec): number | null => {
  const t = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
  return Number.isFinite(t) ? t : null
}

export const message = (r: Rec) => (r.message && typeof r.message === 'object' ? (r.message as { content?: unknown; model?: string; id?: string }) : null)

export function blocks(content: unknown): Block[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? (content as Block[]) : []
}

export function blockText(content: unknown): string {
  return blocks(content)
    .map((b) => (b.type === 'text' ? b.text ?? '' : b.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n')
}

export const tag = (text: string, name: string) => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim()

type UserKind =
  | { kind: 'prompt'; text: string; command?: boolean }
  | { kind: 'event'; label: string; text?: string }
  | { kind: 'tool-results'; results: Block[] }
  | { kind: 'skip' }

/** Decides what a "user" record really is: something you typed, a slash command, or something Claude Code injected. */
export function classifyUser(r: Rec, sidechain = false): UserKind {
  const msg = message(r)
  if (!msg) return { kind: 'skip' }
  const bs = blocks(msg.content)
  const results = bs.filter((b) => b.type === 'tool_result')
  if (results.length) return { kind: 'tool-results', results }
  if (r.isMeta) return { kind: 'skip' }
  let text = blockText(msg.content).trim()
  // A sub-agent's task: forks get boilerplate first; messages its parent sends later come from the "coordinator".
  if (sidechain) text = text.replace(/^<fork-boilerplate>[\s\S]*?<\/fork-boilerplate>\s*/, '')
  if (!text) return { kind: 'skip' }
  const origin = (r.origin as { kind?: string } | undefined)?.kind
  if (sidechain && origin === 'coordinator') return { kind: 'prompt', text }
  const cmd = tag(text, 'command-name')
  if (cmd) return { kind: 'prompt', text: [cmd, tag(text, 'command-args')].filter(Boolean).join(' '), command: true }
  if (text.startsWith('<local-command-stdout>')) return { kind: 'event', label: 'Command output', text: tag(text, 'local-command-stdout') }
  if (text.startsWith('<task-notification>') || origin === 'task-notification') return { kind: 'event', label: 'Background task finished', text: tag(text, 'summary') ?? tag(text, 'status') }
  if (text.startsWith('This session is being continued from a previous conversation')) return { kind: 'event', label: 'Continued from an earlier, compacted conversation' }
  if (origin && origin !== 'human') return { kind: 'skip' }
  if (!origin && text.startsWith('<')) return { kind: 'skip' } // other injected markup in older transcripts
  return { kind: 'prompt', text }
}

export async function* records(file: string): AsyncGenerator<Rec> {
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line) continue
    try {
      const r = JSON.parse(line)
      if (r && typeof r === 'object') yield r as Rec
    } catch {
      // a half-written last line while Claude is writing, or a damaged line: skip it
    }
  }
}

// ---------- summaries ----------

interface CacheEntry {
  size: number
  mtimeMs: number
  summary: SessionSummary
  search: string // lower-cased title + prompts
  plans: string[] // plan files this session (or its sub-agents) wrote: plan mode, plus *PLAN.md files written or edited
  subagentsStamp: number // newest change in the session's sub-agent transcripts, to notice when they change
  usage: UsageByDay // tokens by day and model, this conversation and its sub-agents
  tools: ToolsByDay // tool calls by day and tool, this conversation and its sub-agents
  skills: CountsByDay // skills Claude used (Skill tool) by day and skill name, sub-agents included
  commands: CountsByDay // slash commands you typed, by day and name (some are skills, some built in)
  agents: AgentIndexEntry[] // compact per-sub-agent summaries for the Agents dashboard
  agentHints: AgentHint[] // this session's agent hints (per agent and duplicate prompts)
  commandGroups: IndexedCommandGroup[] // cost by command, with numbers per day
}

// ---------- token usage ----------

export const emptyTokens = (): TokenCounts => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  replies: 0,
  costUSD: 0,
  unpriced: 0,
  via: { anthropic: 0, vertex: 0, other: 0 },
})

/** Adds b into a. */
export function addTokens(a: TokenCounts, b: TokenCounts) {
  a.input += b.input
  a.output += b.output
  a.cacheRead += b.cacheRead
  a.cacheWrite += b.cacheWrite
  a.replies += b.replies
  a.costUSD += b.costUSD
  a.unpriced += b.unpriced
  a.via.anthropic += b.via.anthropic
  a.via.vertex += b.via.vertex
  a.via.other += b.via.other
}

/** Who answered a reply, from its request id: Vertex AI ids start with req_vrtx_, Anthropic's with req_. */
function viaOf(requestId: unknown): keyof TokenCounts['via'] {
  if (typeof requestId !== 'string') return 'other'
  if (requestId.startsWith('req_vrtx_')) return 'vertex'
  return requestId.startsWith('req_') ? 'anthropic' : 'other'
}

/** Local calendar day of a timestamp, e.g. "2026-11-03". */
export function localDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Adds one assistant record's token usage. A reply is written as several records that share a message id and
 * repeat the same usage, so each id is counted once.
 */
export function addUsage(r: Rec, usage: UsageByDay, seen: Set<string>) {
  if (r.type !== 'assistant') return
  const msg = message(r) as { id?: string; model?: string; usage?: Record<string, unknown> } | null
  const u = msg?.usage
  const at = ts(r)
  if (!u || !msg?.model || msg.model === '<synthetic>' || at === null) return
  if (msg.id) {
    if (seen.has(msg.id)) return
    seen.add(msg.id)
  }
  const n = (v: unknown) => (typeof v === 'number' ? v : 0)
  const day = (usage[localDay(at)] ??= {})
  const t = (day[msg.model] ??= emptyTokens())
  const write = n(u.cache_creation_input_tokens)
  const split = (u.cache_creation ?? {}) as Record<string, unknown>
  const write1h = Math.min(write, n(split.ephemeral_1h_input_tokens))
  const reply = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite5m: write - write1h, cacheWrite1h: write1h }
  t.input += reply.input
  t.output += reply.output
  t.cacheRead += reply.cacheRead
  t.cacheWrite += write
  t.replies++
  const cost = replyCost(msg.model, reply)
  if (cost === null) t.unpriced++
  else t.costUSD += cost
  t.via[viaOf(r.requestId)]++
}

/**
 * Context sent with a main-conversation reply (new + cached input), once per message id; null otherwise.
 * With sidechain, a sub-agent's own transcript (every record is a sidechain there).
 */
export function replyContext(r: Rec, seen: Set<string>, sidechain = false): { tokens: number; model: string } | null {
  if (r.type !== 'assistant' || (r.isSidechain && !sidechain)) return null
  const msg = message(r) as { id?: string; model?: string; usage?: Record<string, unknown> } | null
  const u = msg?.usage
  if (!u || !msg?.model || msg.model === '<synthetic>') return null
  if (msg.id) {
    if (seen.has(msg.id)) return null
    seen.add(msg.id)
  }
  const n = (v: unknown) => (typeof v === 'number' ? v : 0)
  return { tokens: n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens), model: msg.model }
}

export function compactionOf(r: Rec): Compaction | null {
  if (r.type !== 'system' || r.subtype !== 'compact_boundary') return null
  const m = (r.compactMetadata ?? {}) as { trigger?: unknown; preTokens?: unknown; postTokens?: unknown }
  return {
    at: ts(r),
    trigger: typeof m.trigger === 'string' ? m.trigger : null,
    before: typeof m.preTokens === 'number' ? m.preTokens : null,
    after: typeof m.postTokens === 'number' ? m.postTokens : null,
  }
}

export function sumUsage(usage: UsageByDay): TokenCounts {
  const total = emptyTokens()
  for (const models of Object.values(usage)) for (const t of Object.values(models)) addTokens(total, t)
  return total
}

// ---------- tool calls ----------

/** Counts per local day and name. */
export type CountsByDay = Record<string, Record<string, number>>

function bump(counts: CountsByDay, day: string, name: string) {
  const d = (counts[day] ??= {})
  d[name] = (d[name] ?? 0) + 1
}

/** Counts tool calls once per call id, and failures by matching each error result back to its call. */
export class ToolTally {
  byDay: ToolsByDay = {}
  skills: CountsByDay = {}
  private calls = new Map<string, { name: string; day: string }>()

  add(r: Rec) {
    const content = message(r)?.content
    if (r.type === 'assistant') {
      const at = ts(r)
      if (at === null) return
      for (const b of blocks(content)) {
        if (b.type !== 'tool_use' || !b.id || this.calls.has(b.id)) continue
        const call = { name: b.name ?? 'tool', day: localDay(at) }
        this.calls.set(b.id, call)
        this.count(call).calls++
        const skill = (b.input as { skill?: unknown } | undefined)?.skill
        if (call.name === 'Skill' && typeof skill === 'string') bump(this.skills, call.day, skill)
      }
    } else if (r.type === 'user') {
      for (const b of blocks(content)) {
        const call = b.type === 'tool_result' && b.is_error ? this.calls.get(b.tool_use_id ?? '') : undefined
        if (call) this.count(call).errors++
      }
    }
  }

  private count(call: { name: string; day: string }) {
    const day = (this.byDay[call.day] ??= {})
    return (day[call.name] ??= { calls: 0, errors: 0 })
  }
}

/** Totals per tool across days, most calls first. */
export function toolTotals(byDay: ToolsByDay, days?: Set<string>): ToolUsage[] {
  const out = new Map<string, ToolUsage>()
  for (const [day, tools] of Object.entries(byDay)) {
    if (days && !days.has(day)) continue
    for (const [name, c] of Object.entries(tools)) {
      const t = out.get(name) ?? { name, calls: 0, errors: 0, lastDay: null }
      t.calls += c.calls
      t.errors += c.errors
      if (!t.lastDay || day > t.lastDay) t.lastDay = day
      out.set(name, t)
    }
  }
  return [...out.values()].sort((a, b) => b.calls - a.calls)
}

/**
 * Skill use per skill: Claude's Skill tool calls, plus slash commands you typed that name a known skill
 * (built-in commands like /clear aren't skills, so they're left out).
 */
export function skillTotals(skills: CountsByDay, commands: CountsByDay, known: Set<string>, days?: Set<string>): SkillUsage[] {
  const out = new Map<string, SkillUsage>()
  const add = (day: string, name: string, n: number, who: 'byClaude' | 'byYou') => {
    if (days && !days.has(day)) return
    const t = out.get(name) ?? { name, byClaude: 0, byYou: 0, lastDay: null }
    t[who] += n
    if (!t.lastDay || day > t.lastDay) t.lastDay = day
    out.set(name, t)
  }
  for (const [day, byName] of Object.entries(skills)) for (const [name, n] of Object.entries(byName)) add(day, name, n, 'byClaude')
  for (const [day, byName] of Object.entries(commands)) for (const [name, n] of Object.entries(byName)) if (known.has(name)) add(day, name, n, 'byYou')
  return [...out.values()].sort((a, b) => b.byClaude + b.byYou - (a.byClaude + a.byYou))
}

/** Sub-agent transcripts of a session: projects/<dir>/<sessionId>/subagents/*.jsonl */
async function subagentFiles(sessionFile: string): Promise<{ files: string[]; stamp: number }> {
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents')
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f))
  let stamp = 0
  for (const f of files) stamp = Math.max(stamp, (await stat(f).catch(() => null))?.mtimeMs ?? 0)
  return { files, stamp }
}

/**
 * What a sub-agent transcript adds to its session, in file order: the (trimmed) records that carry token usage, the
 * records with tool calls / failed results, and plan files written. The session replays these after its main file
 * with the main file's dedupe state, so a reply or tool call already counted (or one in an earlier sub-agent) isn't
 * counted twice; usage and tool counts go to separate totals, so replaying each list in order equals one pass.
 */
interface SubagentLog {
  usage: Rec[]
  tools: Rec[]
  plans: string[]
}

function subagentLine(log: SubagentLog, line: string) {
  const hasUsage = line.includes('"usage"')
  const hasPlan = line.includes('"file_path"') && /plans?\.md"/i.test(line)
  const hasTool = line.includes('"tool_use"') || line.includes('"tool_result"')
  if (!hasUsage && !hasPlan && !hasTool) return // cheap filter before parsing
  try {
    const r = JSON.parse(line) as Rec
    const msg = message(r) as { id?: string; model?: string; usage?: unknown; content?: unknown } | null
    if (hasUsage && r.type === 'assistant' && msg) log.usage.push({ type: r.type, timestamp: r.timestamp, requestId: r.requestId, message: { id: msg.id, model: msg.model, usage: msg.usage } })
    if (hasTool && (r.type === 'assistant' || r.type === 'user') && msg) {
      const kept = blocks(msg.content).flatMap((b): Block[] => {
        if (r.type === 'assistant' && b.type === 'tool_use') return [{ type: b.type, id: b.id, name: b.name, input: { skill: (b.input as { skill?: unknown } | undefined)?.skill } }]
        if (r.type === 'user' && b.type === 'tool_result' && b.is_error) return [{ type: b.type, tool_use_id: b.tool_use_id, is_error: true }]
        return []
      })
      if (kept.length) log.tools.push({ type: r.type, timestamp: r.timestamp, message: { content: kept } })
    }
    for (const b of blocks(msg?.content)) {
      const fp = (b.input as { file_path?: unknown } | undefined)?.file_path
      if (b.type === 'tool_use' && WRITE_TOOLS.has(b.name ?? '') && typeof fp === 'string' && PLAN_FILE.test(fp)) log.plans.push(fp)
    }
  } catch {
    // damaged line
  }
}

const subagentScanner = new JsonlScanner<SubagentLog>({
  create: () => ({ usage: [], tools: [], plans: [] }),
  clone: (l) => ({ usage: [...l.usage], tools: [...l.tools], plans: [...l.plans] }), // the records themselves are never changed
  line: subagentLine,
  max: 512,
})

/** Token usage, tool calls and plan files of a sub-agent transcript (sub-agents do much of the work). */
async function scanSubagent(file: string, into: Set<string>, usage: UsageByDay, seen: Set<string>, tools: ToolTally) {
  const log = (await subagentScanner.scan(file))?.state
  if (!log) return
  for (const r of log.usage) addUsage(r, usage, seen)
  for (const r of log.tools) tools.add(r)
  for (const p of log.plans) into.add(p)
}

/** Everything the index takes from a session's main file, built one record at a time so it can resume. */
class MainScan {
  aiTitle: string | null = null
  firstPrompt: string | null = null
  startedAt: number | null = null
  lastAt: number | null = null
  prompts = 0
  replyIds = new Set<string>()
  replies = 0
  model: string | null = null
  costUSD: number | null = null
  gitBranch: string | null = null
  cwd: string | null = null
  searchParts: string[] = []
  plans = new Set<string>()
  usage: UsageByDay = {}
  seenReplies = new Set<string>()
  seenContext = new Set<string>()
  tools = new ToolTally()
  commands: CountsByDay = {}
  byCommand = new CommandTally()
  ctx: { tokens: number; peak: number; model: string | null; compactions: number } | null = null

  line(text: string) {
    let r: unknown
    try {
      r = JSON.parse(text)
    } catch {
      return // a half-written last line while Claude is writing, or a damaged line: skip it
    }
    if (r && typeof r === 'object') this.add(r as Rec)
  }

  add(r: Rec) {
    addUsage(r, this.usage, this.seenReplies) // sidechain (sub-agent) replies use tokens too
    this.tools.add(r)
    this.byCommand.add(r)
    const ctx = this.ctx
    const c = replyContext(r, this.seenContext)
    if (c) this.ctx = { tokens: c.tokens, peak: Math.max(ctx?.peak ?? 0, c.tokens), model: c.model, compactions: ctx?.compactions ?? 0 }
    if (compactionOf(r)) this.ctx = { tokens: this.ctx?.tokens ?? 0, peak: this.ctx?.peak ?? 0, model: this.ctx?.model ?? null, compactions: (this.ctx?.compactions ?? 0) + 1 }
    if (r.isSidechain) return
    const t = ts(r)
    if (t !== null) {
      this.startedAt ??= t
      this.lastAt = t
    }
    if (typeof r.cwd === 'string') this.cwd ??= r.cwd
    if (typeof r.gitBranch === 'string' && r.gitBranch) this.gitBranch = r.gitBranch
    switch (r.type) {
      case 'ai-title':
        if (typeof r.aiTitle === 'string') this.aiTitle = r.aiTitle
        break
      case 'cost-state':
        if (typeof r.totalCostUSD === 'number') this.costUSD = r.totalCostUSD
        break
      case 'attachment': {
        const planFile = (r.attachment as { planFilePath?: unknown } | undefined)?.planFilePath
        if (typeof planFile === 'string') this.plans.add(planFile)
        break
      }
      case 'assistant': {
        const msg = message(r)
        for (const b of blocks(msg?.content)) {
          if (b.type !== 'tool_use') continue
          const input = (b.input ?? {}) as { planFilePath?: unknown; file_path?: unknown }
          if (typeof input.planFilePath === 'string') this.plans.add(input.planFilePath)
          if (WRITE_TOOLS.has(b.name ?? '') && typeof input.file_path === 'string' && PLAN_FILE.test(input.file_path)) this.plans.add(input.file_path)
        }
        if (msg?.model && msg.model !== '<synthetic>') this.model = msg.model
        if (msg?.id) this.replyIds.add(msg.id)
        else this.replies++
        break
      }
      case 'user': {
        const u = classifyUser(r)
        if (u.kind !== 'prompt') break
        const at = ts(r)
        if (u.command && at !== null) bump(this.commands, localDay(at), u.text.split(/\s/)[0].replace(/^\//, ''))
        this.prompts++
        this.firstPrompt ??= u.text
        if (this.searchParts.length < SEARCH_PROMPTS) this.searchParts.push(u.text.slice(0, SEARCH_PROMPT_CHARS))
        break
      }
    }
  }

  /** A deep copy: summarizing adds sub-agents into it, and the next scan resumes from the kept original. */
  clone(): MainScan {
    return cloneWith(this, [
      [(c) => c.tools, ToolTally.prototype],
      [(c) => c.byCommand, CommandTally.prototype],
    ])
  }
}

// Main-file parse state of recently changed sessions, so a session that is being written is parsed only where it grew.
const mainScanner = new JsonlScanner<MainScan>({
  create: () => new MainScan(),
  clone: (s) => s.clone(),
  line: (s, text) => s.line(text),
  max: 32,
  recentMs: 24 * 60 * 60 * 1000,
})

/** Drops kept parse state, so the next summaries parse whole files (tests compare both ways). */
export function forgetIncrementalState() {
  mainScanner.clear()
  subagentScanner.clear()
  forgetAgentScans()
}

async function summarize(file: string, projectDir: string, size: number, mtimeMs: number): Promise<CacheEntry> {
  const id = path.basename(file, '.jsonl')
  const scanned = await mainScanner.scan(file)
  if (!scanned) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
  const m = scanned.state.clone()
  const { aiTitle, firstPrompt, ctx, plans, usage, tools } = m

  const title = aiTitle ?? (firstPrompt ? firstPrompt.replace(/\s+/g, ' ').slice(0, 120) : 'Untitled session')
  const summary: SessionSummary = {
    id,
    projectDir,
    title: redactText(title),
    titleSource: aiTitle ? 'ai' : firstPrompt ? 'prompt' : 'none',
    startedAt: m.startedAt,
    lastAt: m.lastAt ?? mtimeMs,
    prompts: m.prompts,
    replies: m.replies + m.replyIds.size,
    model: m.model,
    costUSD: m.costUSD,
    gitBranch: m.gitBranch,
    cwd: m.cwd,
    size,
    mtimeMs,
    tokens: emptyTokens(),
    context: ctx ? { ...ctx, window: contextWindow(ctx.model) } : null,
  }
  const sub = await subagentFiles(file)
  for (const f of sub.files) await scanSubagent(f, plans, usage, m.seenReplies, tools)
  summary.tokens = sumUsage(usage)
  const agents = sub.files.length ? await indexSessionAgents(file, summary.title) : { agents: [], hints: [], runs: [] }
  summary.agentCount = agents.agents.length
  summary.agentsCostUSD = agents.agents.reduce((sum, a) => sum + a.costUSD, 0)
  return {
    size,
    mtimeMs,
    summary,
    search: redactText([title, ...m.searchParts].join('\n')).toLowerCase(),
    plans: [...plans],
    subagentsStamp: sub.stamp,
    usage,
    tools: tools.byDay,
    skills: tools.skills,
    commands: m.commands,
    agents: agents.agents,
    agentHints: agents.hints,
    commandGroups: m.byCommand.finish(agents.runs),
  }
}

// One index per profile, kept in memory and on disk. Concurrent callers share the same build.
const indexes = new Map<string, { entries: Record<string, CacheEntry>; building: Promise<Record<string, CacheEntry>> | null; loaded: boolean }>()

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++])
  }))
}

async function buildIndex(profile: Profile): Promise<Record<string, CacheEntry>> {
  let state = indexes.get(profile.root)
  if (!state) {
    state = { entries: {}, building: null, loaded: false }
    indexes.set(profile.root, state)
  }
  if (state.building) return state.building
  const s = state
  s.building = (async () => {
    const file = cacheFile('claude-sessions', profile.root)
    if (!s.loaded) {
      s.entries = (await loadCache<Record<string, CacheEntry>>(file, CACHE_VERSION)) ?? {}
      s.loaded = true
    }
    const projectsDir = path.join(profile.root, 'projects')
    const found: { rel: string; full: string; dir: string }[] = []
    for (const d of await readdir(projectsDir, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory()) continue
      for (const f of await readdir(path.join(projectsDir, d.name)).catch(() => [] as string[])) {
        if (SESSION_FILE.test(f)) found.push({ rel: `${d.name}/${f}`, full: path.join(projectsDir, d.name, f), dir: d.name })
      }
    }
    const next: Record<string, CacheEntry> = {}
    let changed = found.length !== Object.keys(s.entries).length
    await mapLimit(found, 8, async ({ rel, full, dir }) => {
      const st = await stat(full).catch(() => null)
      if (!st) return
      const old = s.entries[rel]
      if (old && old.size === st.size && old.mtimeMs === st.mtimeMs && old.subagentsStamp === (await subagentFiles(full)).stamp) {
        next[rel] = old
        return
      }
      changed = true
      next[rel] = await summarize(full, dir, st.size, st.mtimeMs)
    })
    s.entries = next
    if (changed) await saveCache(file, CACHE_VERSION, next)
    return next
  })().finally(() => {
    s.building = null
  })
  return s.building
}

/** Real project paths from history.jsonl ("project" on every prompt), keyed by Claude's folder name. */
const historyPaths = new Map<string, { mtimeMs: number; paths: Map<string, string> }>()

async function pathsFromHistory(profile: Profile): Promise<Map<string, string>> {
  const file = path.join(profile.root, 'history.jsonl')
  const st = await stat(file).catch(() => null)
  if (!st) return new Map()
  const hit = historyPaths.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.paths
  const paths = new Map<string, string>()
  for await (const r of records(file)) {
    if (typeof r.project === 'string') paths.set(encodeProjectPath(r.project), r.project)
  }
  historyPaths.set(file, { mtimeMs: st.mtimeMs, paths })
  return paths
}

/** Older Claude versions kept projects/<dir>/sessions-index.json, whose entries record the project path. */
async function pathFromOldIndex(dir: string): Promise<string | undefined> {
  try {
    const idx = JSON.parse(await readFile(path.join(dir, 'sessions-index.json'), 'utf8')) as { entries?: { projectPath?: string }[] }
    return idx.entries?.find((e) => typeof e.projectPath === 'string')?.projectPath
  } catch {
    return undefined
  }
}

async function countFiles(dir: string): Promise<number> {
  const list = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return list.filter((e) => e.isFile()).length
}

export async function listSessions(profile: Profile): Promise<ProjectGroup[]> {
  const entries = await buildIndex(profile)
  const groups = new Map<string, SessionSummary[]>()
  for (const e of Object.values(entries)) {
    const list = groups.get(e.summary.projectDir) ?? []
    list.push(e.summary)
    groups.set(e.summary.projectDir, list)
  }

  // Every project folder, including those whose conversations Claude's 30-day cleanup already deleted.
  const projectsDir = path.join(profile.root, 'projects')
  const dirs = (await readdir(projectsDir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name)
  const fromHistory = await pathsFromHistory(profile)

  const out: ProjectGroup[] = []
  for (const dir of new Set([...dirs, ...groups.keys()])) {
    const sessions = (groups.get(dir) ?? []).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    const known = sessions.find((s) => s.cwd)?.cwd ?? fromHistory.get(dir) ?? (await pathFromOldIndex(path.join(projectsDir, dir)))
    const lastAt = sessions[0]?.lastAt ?? (await stat(path.join(projectsDir, dir)).catch(() => null))?.mtimeMs ?? null
    out.push({
      dir,
      path: known ?? guessProjectPath(dir),
      pathGuessed: !known,
      sessions,
      memoryFiles: await countFiles(path.join(projectsDir, dir, 'memory')),
      lastAt,
    })
  }
  // Projects with conversations first, newest activity first.
  return out.sort((a, b) => Number(b.sessions.length > 0) - Number(a.sessions.length > 0) || (b.lastAt ?? 0) - (a.lastAt ?? 0))
}

/** Which sessions wrote each plan file (absolute plan path → sessions, newest first). */
export async function sessionsByPlan(profile: Profile): Promise<Map<string, SessionSummary[]>> {
  const out = new Map<string, SessionSummary[]>()
  for (const e of Object.values(await buildIndex(profile))) {
    for (const plan of e.plans ?? []) out.set(plan, [...(out.get(plan) ?? []), e.summary])
  }
  for (const list of out.values()) list.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
  return out
}

/** Token usage and tool calls of every indexed conversation, with its summary. */
export async function usageEntries(
  profile: Profile,
): Promise<{ summary: SessionSummary; usage: UsageByDay; tools: ToolsByDay; skills: CountsByDay; commands: CountsByDay }[]> {
  return Object.values(await buildIndex(profile)).map((e) => ({
    summary: e.summary,
    usage: e.usage ?? {},
    tools: e.tools ?? {},
    skills: e.skills ?? {},
    commands: e.commands ?? {},
  }))
}

/** Cost by command of every indexed conversation. */
export async function commandEntries(profile: Profile): Promise<{ summary: SessionSummary; groups: IndexedCommandGroup[] }[]> {
  return Object.values(await buildIndex(profile)).map((e) => ({ summary: e.summary, groups: e.commandGroups ?? [] }))
}

/** Cost by command of one conversation, or null when it isn't indexed. */
export async function indexedCommands(profile: Profile, projectDir: string, id: string): Promise<{ summary: SessionSummary; groups: IndexedCommandGroup[] } | null> {
  const e = (await buildIndex(profile))[`${projectDir}/${id}.jsonl`]
  return e ? { summary: e.summary, groups: e.commandGroups ?? [] } : null
}

/** The indexed summary of one conversation, or null when it isn't indexed. */
export async function indexedSession(profile: Profile, projectDir: string, id: string): Promise<SessionSummary | null> {
  return (await buildIndex(profile))[`${projectDir}/${id}.jsonl`]?.summary ?? null
}

/** Per-agent summaries of every indexed conversation that used sub-agents. */
export async function agentEntries(profile: Profile): Promise<{ summary: SessionSummary; agents: AgentIndexEntry[]; hints: AgentHint[] }[]> {
  return Object.values(await buildIndex(profile))
    .filter((e) => e.agents?.length)
    .map((e) => ({ summary: e.summary, agents: e.agents, hints: e.agentHints ?? [] }))
}

export async function searchSessions(profile: Profile, query: string, limit = 30): Promise<SearchHit[]> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const entries = await buildIndex(profile)
  const hits: SearchHit[] = []
  for (const e of Object.values(entries)) {
    if (!words.every((w) => e.search.includes(w))) continue
    const at = e.search.indexOf(words[0])
    const start = Math.max(0, at - 60)
    const snippet = (start > 0 ? '…' : '') + e.search.slice(start, at + 140).replace(/\s+/g, ' ').trim() + '…'
    hits.push({ session: e.summary, snippet })
  }
  return hits.sort((a, b) => (b.session.lastAt ?? 0) - (a.session.lastAt ?? 0)).slice(0, limit)
}

// ---------- full conversation ----------

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (${(s.length - n).toLocaleString()} more characters)` : s)

function toolInput(input: unknown): string {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>
    // Show the most telling field first for common tools.
    for (const k of ['command', 'file_path', 'pattern', 'url', 'query', 'description', 'prompt']) {
      if (typeof o[k] === 'string') {
        const rest = Object.fromEntries(Object.entries(o).filter(([key]) => key !== k))
        return Object.keys(rest).length ? `${o[k]}\n\n${JSON.stringify(rest, null, 2)}` : String(o[k])
      }
    }
  }
  return JSON.stringify(input, null, 2) ?? ''
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  return blocks(content)
    .map((b) => (b.type === 'text' ? b.text ?? '' : b.type === 'image' ? '[image]' : ''))
    .join('\n')
}

const MAX_CONTEXT_POINTS = 300

/** Keeps every n-th point (and the last) so a long conversation still draws quickly. */
export function thin<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points
  const step = points.length / max
  const out = Array.from({ length: max - 1 }, (_, i) => points[Math.floor(i * step)])
  out.push(points[points.length - 1])
  return out
}

/** Names that are skills: your personal skills plus any skill Claude has used in any conversation. */
export async function knownSkills(profile: Profile, entries: { skills?: CountsByDay }[]): Promise<Set<string>> {
  const known = new Set<string>()
  for (const s of await listSkills(profile)) {
    known.add(s.name)
    known.add(s.relPath.split('/').pop()!)
  }
  for (const e of entries) for (const byName of Object.values(e.skills ?? {})) for (const name of Object.keys(byName)) known.add(name)
  return known
}

/** A tool result whose call was in an earlier batch of lines (live view: the client patches the call it already has). */
export interface ToolResultPatch {
  id: string
  result: string
  isError: boolean
}

/**
 * Turns transcript records into the conversation view's items, masking secrets (redactText) on the way. Used for whole
 * files (readSession) and for lines arriving live from another device, so both go through the same parse + redaction.
 */
export class SessionItemBuilder {
  readonly items: SessionItem[] = []
  /** Results for tool calls not seen by this builder. */
  readonly orphanResults: ToolResultPatch[] = []
  thinkingBlocks = 0
  aiTitle: string | null = null
  firstPrompt: string | null = null
  cwd: string | null = null
  model: string | null = null
  startedAt: number | null = null
  lastAt: number | null = null
  private readonly tools = new Map<string, Extract<SessionItem, { kind: 'tool' }>>()
  /** sidechain: build a sub-agent's own transcript, whose records are all sidechain records. */
  constructor(private readonly opts: { sidechain?: boolean } = {}) {}

  /** Adds JSONL lines; lines that don't parse are skipped. */
  addLines(lines: Iterable<string>) {
    for (const line of lines) {
      if (!line) continue
      try {
        const r = JSON.parse(line)
        if (r && typeof r === 'object' && !Array.isArray(r)) this.add(r as Rec)
      } catch {
        // damaged line
      }
    }
  }

  add(r: Rec) {
    if (r.isSidechain && !this.opts.sidechain) return
    const at = ts(r)
    if (at !== null) {
      this.startedAt ??= at
      this.lastAt = at
    }
    if (typeof r.cwd === 'string') this.cwd ??= r.cwd
    if (r.type === 'ai-title' && typeof r.aiTitle === 'string') this.aiTitle = r.aiTitle
    if (r.type === 'assistant') {
      const msg = message(r)
      if (msg?.model && msg.model !== '<synthetic>') this.model = msg.model
      for (const b of blocks(msg?.content)) {
        if (b.type === 'thinking' || b.type === 'redacted_thinking') this.thinkingBlocks++
        else if (b.type === 'text' && b.text?.trim()) this.items.push({ kind: 'text', text: redactText(b.text), at, model: msg?.model ?? null })
        else if (b.type === 'tool_use') {
          const item = { kind: 'tool' as const, id: b.id ?? '', name: b.name ?? 'tool', input: redactText(clip(toolInput(b.input), TOOL_INPUT_CHARS)), result: null, isError: false, at }
          this.tools.set(item.id, item)
          this.items.push(item)
        }
      }
    } else if (r.type === 'user') {
      const u = classifyUser(r, this.opts.sidechain)
      if (u.kind === 'prompt') {
        this.firstPrompt ??= u.text
        this.items.push({ kind: 'prompt', text: redactText(u.text), at, command: u.command })
      } else if (u.kind === 'event') this.items.push({ kind: 'event', label: u.label, text: u.text ? redactText(clip(u.text, TOOL_RESULT_CHARS)) : undefined, at })
      else if (u.kind === 'tool-results') {
        for (const b of u.results) {
          const result = redactText(clip(resultText(b.content), TOOL_RESULT_CHARS))
          const t = this.tools.get(b.tool_use_id ?? '')
          if (!t) {
            if (b.tool_use_id) this.orphanResults.push({ id: b.tool_use_id, result, isError: !!b.is_error })
            continue
          }
          t.result = result
          t.isError = !!b.is_error
        }
      }
    } else if (r.type === 'system' && r.subtype === 'compact_boundary') {
      this.items.push({ kind: 'event', label: 'Conversation compacted', at })
    }
  }

  /** The title the session list would show (masked). */
  get title(): string | null {
    const t = this.aiTitle ?? (this.firstPrompt ? this.firstPrompt.replace(/\s+/g, ' ').slice(0, 120) : null)
    return t ? redactText(t) : null
  }
}

export async function readSession(profile: Profile, projectDir: string, id: string): Promise<SessionDetail | null> {
  if (!SESSION_FILE.test(`${id}.jsonl`) || projectDir.includes('/') || projectDir.includes('..')) return null
  const file = path.join(profile.root, 'projects', projectDir, `${id}.jsonl`)
  const st = await stat(file).catch(() => null)
  if (!st) return null

  const builder = new SessionItemBuilder()
  const context: ContextPoint[] = []
  const compactions: Compaction[] = []
  const seenContext = new Set<string>()
  for await (const r of records(file)) {
    const c = replyContext(r, seenContext)
    if (c) context.push({ at: ts(r), tokens: c.tokens })
    const compaction = compactionOf(r)
    if (compaction) compactions.push(compaction)
    builder.add(r)
  }
  const { items, thinkingBlocks } = builder

  const entries = await buildIndex(profile)
  const summary = entries[`${projectDir}/${id}.jsonl`]?.summary ?? (await summarize(file, projectDir, st.size, st.mtimeMs)).summary
  const entry = entries[`${projectDir}/${id}.jsonl`]
  const skills = skillTotals(entry?.skills ?? {}, entry?.commands ?? {}, await knownSkills(profile, Object.values(entries)))
  return { summary, items, thinkingBlocks, context: thin(context, MAX_CONTEXT_POINTS), compactions, tools: toolTotals(entry?.tools ?? {}), skills }
}
