// Sub-agents of a session: projects/<dir>/<sessionId>/subagents/agent-<id>.jsonl (+ agent-<id>.meta.json).
// Builds the agent tree (who spawned whom), each agent's tokens, cost, context, result size and status, and the
// compact per-agent summaries the session index keeps for the Agents dashboard. Read-only, like everything here.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AgentConversation, AgentHint, AgentListEntry, AgentModelUsage, AgentRun, AgentsDashboard, AgentsPeriod, AgentStatus, SessionAgents } from '../../agents-types.js'
import { contextWindow } from '../../pricing.js'
import type { ContextPoint, Profile, TokenCounts, UsageByDay } from '../../provider.js'
import { redactText } from '../../redact.js'
import { mergeHints, sessionHints, type HintSubject } from './agent-hints.js'
import {
  addTokens,
  addUsage,
  agentEntries,
  blocks,
  blockText,
  classifyUser,
  compactionOf,
  emptyTokens,
  indexedSession,
  localDay,
  message,
  records,
  type Rec,
  replyContext,
  resultText,
  SESSION_FILE,
  SessionItemBuilder,
  tag,
  thin,
  ToolTally,
  toolTotals,
  ts,
} from './sessions.js'
import { cloneWith, JsonlScanner } from './jsonl-scan.js'

/** Sub-agent ids: "a" + 16 hex digits, or "a" + a slug for forks ("ai-want-you-dabb5ac7ad593875"). Never a path. */
export const AGENT_ID = /^a[a-z0-9-]{1,100}$/i
const RUNNING_MS = 60_000
const MAX_SERIES = 120
const PROMPT_PREVIEW = 600
const SPAWN_TOOLS = new Set(['Agent', 'Task'])

// ---------- one transcript ----------

interface Spawn {
  name: string
  description: string | null
  prompt: string | null
  type: string | null
  background: boolean
}

interface ToolResult {
  text: string
  isError: boolean
  status: string | null // toolUseResult.status
  agentId: string | null // toolUseResult.agentId
  async: boolean // only says the agent was launched; the real result comes later
}

interface Notification {
  status: string | null
  result: string | null
  toolUseId: string | null
}

interface Scan {
  mtimeMs: number
  usage: UsageByDay
  tools: ToolTally
  toolCalls: number
  series: ContextPoint[]
  ctxModel: string | null
  compactions: number
  startedAt: number | null
  lastAt: number | null
  firstPrompt: string | null
  lastText: string | null // last thing it said: what a sub-agent returns
  lastStop: string | null
  spawns: Map<string, Spawn> // Agent / Task tool calls by tool_use id
  results: Map<string, ToolResult> // tool results by tool_use id
  notes: Map<string, Notification> // background task notifications by agent id (last one wins)
}

const FORK_BOILERPLATE = /^<fork-boilerplate>[\s\S]*?<\/fork-boilerplate>\s*/

function launchedOnly(text: string, status: string | null, isAsync: unknown): boolean {
  return status === 'async_launched' || status === 'forked' || isAsync === true || /^Async agent launched/.test(text) || /launched \(forked execution/.test(text)
}

function parseNotifications(text: string, into: Map<string, Notification>) {
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g)) {
    const body = m[1]
    const id = tag(body, 'task-id')
    if (!id) continue
    into.set(id, { status: tag(body, 'status') ?? null, result: body.match(/<result>([\s\S]*?)(?:<\/result>|$)/)?.[1]?.trim() ?? null, toolUseId: tag(body, 'tool-use-id') ?? null })
  }
}

/** A transcript being read, with what it needs to read on where it stopped. */
interface ScanState {
  main: boolean
  scan: Scan
  seenUsage: Set<string>
  seenContext: Set<string>
  seenCalls: Set<string>
}

function newScan(main: boolean): ScanState {
  return {
    main,
    scan: {
      mtimeMs: 0,
      usage: {},
      tools: new ToolTally(),
      toolCalls: 0,
      series: [],
      ctxModel: null,
      compactions: 0,
      startedAt: null,
      lastAt: null,
      firstPrompt: null,
      lastText: null,
      lastStop: null,
      spawns: new Map(),
      results: new Map(),
      notes: new Map(),
    },
    seenUsage: new Set(),
    seenContext: new Set(),
    seenCalls: new Set(),
  }
}

/** One line of a transcript. main: the session file, whose sidechain records (older versions) are skipped. */
function scanLine(st: ScanState, line: string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return // a half-written last line, or a damaged line
  }
  if (!parsed || typeof parsed !== 'object') return
  const r = parsed as Rec
  const { main, scan: s, seenUsage, seenContext, seenCalls } = st
  if (main && r.isSidechain) return
  const at = ts(r)
  if (at !== null) {
    s.startedAt ??= at
    s.lastAt = at
  }
  addUsage(r, s.usage, seenUsage)
  s.tools.add(r)
  const c = replyContext(r, seenContext, !main)
  if (c) {
    s.series.push({ at, tokens: c.tokens })
    s.ctxModel = c.model
  }
  if (compactionOf(r)) s.compactions++
  const msg = message(r) as { content?: unknown; stop_reason?: unknown; model?: string } | null
  if (r.type === 'assistant') {
    for (const b of blocks(msg?.content)) {
      if (b.type === 'text' && b.text?.trim()) s.lastText = b.text
      if (b.type !== 'tool_use' || !b.id || seenCalls.has(b.id)) continue
      seenCalls.add(b.id)
      s.toolCalls++
      if (!SPAWN_TOOLS.has(b.name ?? '')) continue
      const input = (b.input ?? {}) as Record<string, unknown>
      const str = (v: unknown) => (typeof v === 'string' ? v : null)
      s.spawns.set(b.id, { name: b.name ?? '', description: str(input.description), prompt: str(input.prompt), type: str(input.subagent_type), background: input.run_in_background === true })
    }
    if (typeof msg?.stop_reason === 'string') s.lastStop = msg.stop_reason
  } else if (r.type === 'user') {
    const tur = (r.toolUseResult && typeof r.toolUseResult === 'object' ? r.toolUseResult : {}) as Record<string, unknown>
    let hasResult = false
    for (const b of blocks(msg?.content)) {
      if (b.type !== 'tool_result' || !b.tool_use_id) continue
      hasResult = true
      const text = resultText(b.content)
      const status = typeof tur.status === 'string' ? tur.status : null
      s.results.set(b.tool_use_id, { text, isError: !!b.is_error, status, agentId: typeof tur.agentId === 'string' ? tur.agentId : null, async: launchedOnly(text, status, tur.isAsync) })
    }
    if (hasResult) return
    const text = blockText(msg?.content)
    if (text.includes('<task-notification>')) parseNotifications(text, s.notes)
    else if (!main) {
      if (s.firstPrompt === null && text.trim()) s.firstPrompt = text.replace(FORK_BOILERPLATE, '').trim() || null // its task
    } else if (!s.firstPrompt || s.firstPrompt.startsWith('/')) {
      // the first thing you typed, preferring a real prompt over a slash command
      const u = classifyUser(r)
      if (u.kind === 'prompt' && (!u.command || !s.firstPrompt)) s.firstPrompt = u.command ? `/${u.text.replace(/^\//, '')}` : u.text
    }
  }
}

// Parse state of recently changed transcripts: a transcript that grows is read only where it grew.
const scanners = [true, false].map(
  (main) =>
    new JsonlScanner<ScanState>({
      create: () => newScan(main),
      clone: (st) => cloneWith(st, [[(c) => c.scan.tools, ToolTally.prototype]]),
      line: scanLine,
      max: 128,
      recentMs: 24 * 60 * 60 * 1000,
    }),
)

async function scanTranscript(file: string, main: boolean, mtimeMs: number): Promise<Scan | null> {
  const st = (await scanners[main ? 0 : 1].scan(file))?.state
  if (!st) return null
  return { ...st.scan, mtimeMs }
}

// Scans keyed by file, reused while the file's size and mtime don't change (the graph refreshes every few seconds).
const scans = new Map<string, { size: number; mtimeMs: number; scan: Promise<Scan | null> }>()
const MAX_SCANS = 3000

async function scanCached(file: string, main: boolean): Promise<Scan | null> {
  const st = await stat(file).catch(() => null)
  if (!st) return null
  const key = `${main ? 'm' : 's'}:${file}`
  const hit = scans.get(key)
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.scan
  const scan = scanTranscript(file, main, st.mtimeMs)
  if (scans.size >= MAX_SCANS) scans.delete(scans.keys().next().value!)
  scans.set(key, { size: st.size, mtimeMs: st.mtimeMs, scan })
  return scan
}

/** Drops cached scans and kept parse state, so the next reads parse whole files (tests compare both ways). */
export function forgetAgentScans() {
  scans.clear()
  for (const s of scanners) s.clear()
}

interface Meta {
  agentType?: unknown
  description?: unknown
  toolUseId?: unknown
  parentAgentId?: unknown
  spawnDepth?: unknown
  requestShape?: unknown
}

async function readMeta(file: string): Promise<Meta> {
  try {
    const m = JSON.parse(await readFile(file, 'utf8'))
    return m && typeof m === 'object' ? (m as Meta) : {}
  } catch {
    return {} // older agents have no meta file
  }
}

// ---------- the tree ----------

interface Built {
  run: AgentRun
  subject: HintSubject & { costUSD: number }
}

function modelUsage(usage: UsageByDay): { models: AgentModelUsage[]; totals: TokenCounts } {
  const byModel = new Map<string, TokenCounts>()
  const totals = emptyTokens()
  for (const models of Object.values(usage)) {
    for (const [model, t] of Object.entries(models)) {
      const m = byModel.get(model) ?? emptyTokens()
      addTokens(m, t)
      byModel.set(model, m)
      addTokens(totals, t)
    }
  }
  const models = [...byModel.entries()].map(([model, tokens]) => ({ model, tokens })).sort((a, b) => allTokens(b.tokens) - allTokens(a.tokens))
  return { models, totals }
}

export const allTokens = (t: TokenCounts) => t.input + t.cacheRead + t.cacheWrite + t.output

function baseRun(id: string, s: Scan | null): Omit<AgentRun, 'parentId' | 'depth' | 'type' | 'description' | 'background' | 'status' | 'endedAt' | 'durationMs' | 'sentBack' | 'children' | 'promptPreview' | 'hints'> {
  const { models, totals } = modelUsage(s?.usage ?? {})
  const tokens = s?.series.at(-1)?.tokens ?? 0
  const peak = Math.max(0, ...(s?.series.map((p) => p.tokens) ?? []))
  const ctxModel = s?.ctxModel ?? models[0]?.model ?? null
  return {
    id,
    startedAt: s?.startedAt ?? null,
    models,
    totals,
    context: { tokens, peak, window: contextWindow(ctxModel), model: ctxModel, compactions: s?.compactions ?? 0 },
    contextSeries: thin(s?.series ?? [], MAX_SERIES),
    tools: s?.toolCalls ?? 0,
    toolTop: toolTotals(s?.tools.byDay ?? {})
      .slice(0, 5)
      .map((t) => ({ name: t.name, count: t.calls })),
  }
}

const preview = (text: string | null) => (text ? redactText(text.slice(0, PROMPT_PREVIEW)) : '')

/**
 * Builds every run of a session from its transcript files. The main file may be gone (Claude's cleanup) while
 * sub-agents remain; then the main run has no numbers. Returns null when neither exists.
 */
async function buildRuns(sessionFile: string, title: string, now: number): Promise<Built[] | null> {
  const subDir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents')
  const names = await readdir(subDir).catch(() => [] as string[])
  const ids = names.map((n) => n.match(/^agent-(.+)\.jsonl$/)?.[1]).filter((id): id is string => !!id && AGENT_ID.test(id))
  const main = await scanCached(sessionFile, true)
  if (!main && !ids.length) return null

  // In folder order (not in the order the reads finish), so agents that tie when sorted keep a stable order.
  const read = await Promise.all(
    ids.map(async (id) => {
      const scan = await scanCached(path.join(subDir, `agent-${id}.jsonl`), false)
      return scan ? ([id, { scan, meta: await readMeta(path.join(subDir, `agent-${id}.meta.json`)) }] as const) : null
    }),
  )
  const agents = new Map<string, { scan: Scan; meta: Meta }>(read.filter((a) => a !== null))

  // Where each Agent call was made, and which agent each launch result names.
  const transcripts: [string, Scan][] = [...(main ? [['main', main] as [string, Scan]] : []), ...[...agents].map(([id, a]) => [id, a.scan] as [string, Scan])]
  const spawnOwner = new Map<string, string>()
  const launchOf = new Map<string, { owner: string; toolUseId: string }>()
  for (const [owner, s] of transcripts) {
    for (const id of s.spawns.keys()) spawnOwner.set(id, owner)
    for (const [toolUseId, r] of s.results) if (r.agentId) launchOf.set(r.agentId, { owner, toolUseId })
  }
  /** An agent's notification: its parent's copy when the parent has one, otherwise the last one seen anywhere. */
  function noteOf(agentId: string, parentId: string): Notification | null {
    let found: Notification | null = null
    for (const [owner, s] of transcripts) {
      const note = s.notes.get(agentId)
      if (note && owner === parentId) return note
      found = note ?? found
    }
    return found
  }
  const resultOf = (toolUseId: string) => {
    for (const [, s] of transcripts) {
      const r = s.results.get(toolUseId)
      if (r) return r
    }
    return null
  }
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

  // Agents without a meta toolUseId or launch result: match their task text to an Agent call's prompt.
  const claimed = new Set<string>([...agents.values()].map((a) => str(a.meta.toolUseId)).filter((x): x is string => !!x))
  for (const l of launchOf.values()) claimed.add(l.toolUseId)
  const byPrompt = (text: string | null): string | null => {
    if (!text) return null
    const head = text.trim().slice(0, 200)
    for (const [, s] of transcripts) {
      for (const [id, sp] of s.spawns) {
        if (claimed.has(id) || !sp.prompt || sp.prompt.trim().slice(0, 200) !== head) continue
        claimed.add(id)
        return id
      }
    }
    return null
  }

  const links = new Map<string, { parent: string | null; toolUseId: string | null; spawnDepth: number | null }>()
  for (const [id, { scan, meta }] of agents) {
    const toolUseId = str(meta.toolUseId) ?? launchOf.get(id)?.toolUseId ?? byPrompt(scan.firstPrompt)
    let parent = str(meta.parentAgentId)
    if (parent && !agents.has(parent)) parent = null
    parent ??= (toolUseId && spawnOwner.get(toolUseId)) || launchOf.get(id)?.owner || null
    if (parent === id) parent = null
    links.set(id, { parent, toolUseId, spawnDepth: typeof meta.spawnDepth === 'number' ? meta.spawnDepth : null })
  }

  const depthOf = new Map<string, number>()
  function depth(id: string, visiting: Set<string>): number {
    const known = depthOf.get(id)
    if (known !== undefined) return known
    const l = links.get(id)!
    let d: number
    if (!l.parent) d = l.spawnDepth ?? 1
    else if (l.parent === 'main') d = 1
    else if (visiting.has(id)) d = l.spawnDepth ?? 1 // a loop in broken data
    else {
      visiting.add(id)
      d = depth(l.parent, visiting) + 1
    }
    depthOf.set(id, d)
    return d
  }
  const topModel = new Map<Scan, string | null>()
  function modelOf(s: Scan): string | null {
    if (!topModel.has(s)) topModel.set(s, modelUsage(s.usage).models[0]?.model ?? null)
    return topModel.get(s)!
  }

  const mainModel = main ? modelOf(main) : null
  const built: Built[] = []
  const mainRun = baseRun('main', main)
  const mainStatus: AgentStatus = main && now - main.mtimeMs < RUNNING_MS ? 'running' : 'done'
  built.push({
    run: {
      ...mainRun,
      parentId: null,
      depth: 0,
      type: null,
      description: redactText(title),
      background: false,
      status: mainStatus,
      endedAt: mainStatus === 'running' ? null : (main?.lastAt ?? null),
      durationMs: mainStatus === 'running' || mainRun.startedAt === null ? null : (main?.lastAt ?? mainRun.startedAt) - mainRun.startedAt,
      sentBack: null,
      children: 0,
      promptPreview: preview(main?.firstPrompt ?? null),
      hints: [],
    },
    subject: { id: 'main', type: null, description: '', prompt: '', models: [], sentBack: null, context: { peak: 0, window: 0 }, toolNames: [], parentModel: null, costUSD: 0 },
  })

  for (const [id, { scan, meta }] of agents) {
    const link = links.get(id)!
    const parentId = link.parent ?? 'main'
    const spawn = link.toolUseId ? transcripts.map(([, s]) => s.spawns.get(link.toolUseId!)).find(Boolean) : undefined
    const res = link.toolUseId ? resultOf(link.toolUseId) : null
    const note = noteOf(id, parentId)
    const noteStatus = note?.status?.toLowerCase() ?? null

    const immediate = res && !res.async ? res : null // a foreground agent's result
    const finalText = immediate ? immediate.text : (note?.result ?? null)
    const failed = (immediate && (immediate.isError || /fail|error/i.test(immediate.status ?? ''))) || noteStatus === 'failed' || noteStatus === 'error'
    const hasFinal = !!immediate || noteStatus === 'completed' || (!!note && note.result !== null)
    let status: AgentStatus
    if (failed) status = 'failed'
    else if (noteStatus === 'killed' || noteStatus === 'stopped') status = 'stopped'
    else if (hasFinal) status = 'done'
    else if (now - scan.mtimeMs < RUNNING_MS) status = 'running'
    else if (scan.lastStop === 'end_turn') status = 'done'
    else status = 'stopped'

    const sentText = finalText ?? (status === 'running' ? null : scan.lastText)
    const base = baseRun(id, scan)
    const type = str(meta.agentType) ?? spawn?.type ?? null
    const description = str(meta.description) ?? spawn?.description ?? (scan.firstPrompt ? scan.firstPrompt.replace(/\s+/g, ' ').slice(0, 80) : id)
    const prompt = spawn?.prompt ?? scan.firstPrompt
    const parentScan = parentId === 'main' ? main : agents.get(parentId)?.scan
    const run: AgentRun = {
      ...base,
      parentId,
      toolUseId: link.toolUseId ?? null,
      depth: link.parent ? depth(id, new Set()) : (link.spawnDepth ?? 1),
      type,
      description: redactText(description),
      background: meta.requestShape === 'background' || !!res?.async || !!spawn?.background,
      status,
      endedAt: status === 'running' ? null : scan.lastAt,
      durationMs: status === 'running' || scan.startedAt === null || scan.lastAt === null ? null : scan.lastAt - scan.startedAt,
      sentBack: sentText === null ? null : Math.round(sentText.length / 4),
      children: 0,
      promptPreview: preview(prompt),
      hints: [],
    }
    built.push({
      run,
      subject: {
        id,
        type,
        description,
        prompt: prompt ?? '',
        models: run.models,
        sentBack: run.sentBack,
        context: { peak: run.context.peak, window: run.context.window },
        toolNames: toolTotals(scan.tools.byDay).map((t) => t.name),
        parentModel: (parentScan ? modelOf(parentScan) : null) ?? mainModel,
        costUSD: run.totals.costUSD,
      },
    })
  }

  const byId = new Map(built.map((b) => [b.run.id, b.run]))
  for (const b of built) if (b.run.parentId) byId.get(b.run.parentId)!.children++
  built.sort((a, b) => (a.run.id === 'main' ? -1 : b.run.id === 'main' ? 1 : (a.run.startedAt ?? Infinity) - (b.run.startedAt ?? Infinity)))
  return built
}

function sessionFileOf(profile: Profile, dir: string, sessionId: string): string | null {
  if (!SESSION_FILE.test(`${sessionId}.jsonl`) || !dir || dir.includes('/') || dir.includes('\\') || dir.includes('..')) return null
  return path.join(profile.root, 'projects', dir, `${sessionId}.jsonl`)
}

async function titleOf(profile: Profile, dir: string, sessionId: string): Promise<string> {
  return (await indexedSession(profile, dir, sessionId))?.title ?? 'Untitled session'
}

function assemble(sessionId: string, dir: string, built: Built[]): SessionAgents {
  const subs = built.filter((b) => b.run.id !== 'main')
  const hints = sessionHints(subs.map((b) => b.subject))
  for (const b of built) b.run.hints = hints.filter((h) => h.agentIds.includes(b.run.id))
  const count = (s: AgentStatus) => subs.filter((b) => b.run.status === s).length
  const total = built.reduce((s, b) => s + allTokens(b.run.totals), 0)
  const subTokens = subs.reduce((s, b) => s + allTokens(b.run.totals), 0)
  const byModel = new Map<string, TokenCounts>()
  for (const b of built) {
    for (const m of b.run.models) {
      const t = byModel.get(m.model) ?? emptyTokens()
      addTokens(t, m.tokens)
      byModel.set(m.model, t)
    }
  }
  return {
    sessionId,
    dir,
    runs: built.map((b) => b.run),
    running: count('running'),
    done: count('done'),
    failed: count('failed'),
    stopped: count('stopped'),
    totalCostUSD: built.reduce((s, b) => s + b.run.totals.costUSD, 0),
    subagentsCostUSD: subs.reduce((s, b) => s + b.run.totals.costUSD, 0),
    subagentsShare: total ? subTokens / total : 0,
    byModel: [...byModel.entries()].map(([model, tokens]) => ({ model, tokens })).sort((a, b) => b.tokens.costUSD - a.tokens.costUSD),
    hints,
  }
}

export async function readSessionAgents(profile: Profile, dir: string, sessionId: string, now = Date.now()): Promise<SessionAgents | null> {
  const file = sessionFileOf(profile, dir, sessionId)
  if (!file) return null
  const built = await buildRuns(file, await titleOf(profile, dir, sessionId), now)
  return built ? assemble(sessionId, dir, built) : null
}

export async function readAgentConversation(profile: Profile, dir: string, sessionId: string, agentId: string, now = Date.now()): Promise<AgentConversation | null> {
  if (!AGENT_ID.test(agentId)) return null
  const file = sessionFileOf(profile, dir, sessionId)
  if (!file) return null
  const agentFile = path.join(file.replace(/\.jsonl$/, ''), 'subagents', `agent-${agentId}.jsonl`)
  if (!(await stat(agentFile).catch(() => null))) return null
  const built = await buildRuns(file, await titleOf(profile, dir, sessionId), now)
  const run = built && assemble(sessionId, dir, built).runs.find((r) => r.id === agentId)
  if (!run) return null
  const builder = new SessionItemBuilder({ sidechain: true })
  for await (const r of records(agentFile)) builder.add(r)
  return { run, items: builder.items }
}

// ---------- session index + dashboard ----------

/** What the session index keeps per sub-agent (no status: that changes with time, not with the file). */
export interface AgentIndexEntry {
  id: string
  type: string | null
  description: string
  model: string | null
  costUSD: number
  tokens: number
  sentBack: number | null
  startedAt: number | null
  models: { model: string; costUSD: number; tokens: number }[]
}

/** Per-agent summaries and hints of one session, for the index (called while summarizing a transcript). */
export async function indexSessionAgents(sessionFile: string, title: string): Promise<{ agents: AgentIndexEntry[]; hints: AgentHint[]; runs: AgentRun[] }> {
  const built = await buildRuns(sessionFile, title, Date.now())
  if (!built) return { agents: [], hints: [], runs: [] }
  const s = assemble('', '', built)
  const agents = s.runs
    .filter((r) => r.id !== 'main')
    .map((r) => ({
      id: r.id,
      type: r.type,
      description: r.description,
      model: r.models[0]?.model ?? null,
      costUSD: r.totals.costUSD,
      tokens: allTokens(r.totals),
      sentBack: r.sentBack,
      startedAt: r.startedAt,
      models: r.models.map((m) => ({ model: m.model, costUSD: m.tokens.costUSD, tokens: allTokens(m.tokens) })),
    }))
  return { agents, hints: s.hints, runs: s.runs }
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Local days in the period, newest last; null for all time. */
function periodDays(period: AgentsPeriod, now: number): string[] | null {
  const n = period === 'today' ? 1 : period === '7d' ? 7 : period === '30d' ? 30 : 0
  if (!n) return null
  const out: string[] = []
  // step from noon to avoid daylight-saving edges
  const noon = new Date(now)
  noon.setHours(12, 0, 0, 0)
  for (let i = n - 1; i >= 0; i--) out.push(localDay(noon.getTime() - i * DAY_MS))
  return out
}

export function parsePeriod(v: string | undefined): AgentsPeriod {
  return v === 'today' || v === '7d' || v === '30d' || v === 'all' ? v : '30d'
}

export async function agentsDashboard(profile: Profile, period: AgentsPeriod, now = Date.now()): Promise<AgentsDashboard> {
  const days = periodDays(period, now)
  const inPeriod = (at: number | null) => (days ? at !== null && days.includes(localDay(at)) : true)
  const all: AgentListEntry[] = []
  const models = new Map<string, { model: string; runs: number; costUSD: number; tokens: number }>()
  const types = new Map<string, { runs: number; tokens: number; costUSD: number; models: Set<string> }>()
  const daily = new Map<string, { date: string; runs: number; costUSD: number }>((days ?? []).map((d) => [d, { date: d, runs: 0, costUSD: 0 }]))
  const sessions: AgentsDashboard['sessionsByCost'] = []
  const hints: AgentHint[] = []
  const typeOf = new Map<string, string | null>()

  for (const e of await agentEntries(profile)) {
    const picked = e.agents.filter((a) => inPeriod(a.startedAt))
    if (!picked.length) continue
    const ids = new Set(picked.map((a) => a.id))
    let cost = 0
    let tokens = 0
    for (const a of picked) {
      typeOf.set(a.id, a.type)
      cost += a.costUSD
      tokens += a.tokens
      all.push({ sessionId: e.summary.id, dir: e.summary.projectDir, sessionTitle: e.summary.title, agentId: a.id, description: a.description, type: a.type, model: a.model, costUSD: a.costUSD, tokens: a.tokens, sentBack: a.sentBack, startedAt: a.startedAt })
      for (const m of a.models) {
        const row = models.get(m.model) ?? { model: m.model, runs: 0, costUSD: 0, tokens: 0 }
        row.runs++
        row.costUSD += m.costUSD
        row.tokens += m.tokens
        models.set(m.model, row)
      }
      const type = a.type ?? 'unknown'
      const t = types.get(type) ?? { runs: 0, tokens: 0, costUSD: 0, models: new Set<string>() }
      t.runs++
      t.tokens += a.tokens
      t.costUSD += a.costUSD
      for (const m of a.models) t.models.add(m.model)
      types.set(type, t)
      if (a.startedAt !== null) {
        const d = localDay(a.startedAt)
        const row = daily.get(d) ?? { date: d, runs: 0, costUSD: 0 }
        row.runs++
        row.costUSD += a.costUSD
        daily.set(d, row)
      }
    }
    const sessionTokens = allTokens(e.summary.tokens)
    sessions.push({ sessionId: e.summary.id, dir: e.summary.projectDir, title: e.summary.title, runs: picked.length, subagentsCostUSD: cost, share: sessionTokens ? Math.min(1, tokens / sessionTokens) : 0 })
    for (const h of e.hints) {
      const agentIds = h.agentIds.filter((id) => ids.has(id))
      if (h.kind === 'duplicate-prompts' ? agentIds.length < 3 : !agentIds.length) continue
      hints.push({ ...h, agentIds })
    }
  }

  const runs = all.length
  const costUSD = all.reduce((s, a) => s + a.costUSD, 0)
  const sent = all.map((a) => a.sentBack).filter((x): x is number => x !== null)
  return {
    period,
    runs,
    sessions: sessions.length,
    costUSD,
    avgTokens: runs ? all.reduce((s, a) => s + a.tokens, 0) / runs : 0,
    avgCostUSD: runs ? costUSD / runs : 0,
    avgSentBack: sent.length ? sent.reduce((s, x) => s + x, 0) / sent.length : null,
    models: [...models.values()].sort((a, b) => b.costUSD - a.costUSD),
    types: [...types.entries()]
      .map(([type, t]) => ({ type, runs: t.runs, avgTokens: t.tokens / t.runs, avgCostUSD: t.costUSD / t.runs, models: [...t.models] }))
      .sort((a, b) => b.runs - a.runs),
    heaviest: [...all].sort((a, b) => b.costUSD - a.costUSD).slice(0, 10),
    sessionsByCost: sessions.sort((a, b) => b.subagentsCostUSD - a.subagentsCostUSD).slice(0, 10),
    hints: mergeHints(hints, (id) => typeOf.get(id) ?? null),
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
  }
}
