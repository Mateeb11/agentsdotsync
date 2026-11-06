// Cost by command: splits a session's cost into what each slash command (/goal, /review, skills…), each /loop,
// /goal check-ins, finished background agents and plain typed prompts cost, sub-agents included.
//
// Newer transcripts mark where each turn starts (turnOrigin, turnPosition { promptIndex, turnIndex }, promptId);
// several turns can share a promptIndex (a /goal keeps working without new input), and those continuations belong to
// the command of their promptIndex. Older transcripts don't have these fields: there a prompt you typed (or a slash
// command, or a task notification) starts a turn. Every reply is counted once (per message id) in the turn it
// belongs to, and every sub-agent is added to the turn whose Agent call launched it, so the groups add up to the
// session's cost.

import type { AgentRun } from '../../agents-types.js'
import type { CommandGroup, CommandHint, CommandKind, CommandUsage, CommandUsageRow, IndexedCommandGroup, SessionCommands } from '../../commands-types.js'
import type { Profile, TokenCounts, UsageByDay } from '../../provider.js'
import { redactText } from '../../redact.js'
import { addTokens, addUsage, blocks, blockText, classifyUser, commandEntries, emptyTokens, indexedCommands, localDay, message, SESSION_FILE, sumUsage, tag, ts, type Rec } from './sessions.js'

const LABEL_CHARS = 80
const ARGS_CHARS = 120
const KEY_CHARS = 120
/** Loops that ran at least this often get a hint. */
export const LOOP_HINT_RUNS = 5
const TOP_SESSIONS = 5

type Origin = 'human' | 'scheduled' | 'task_notification' | string

interface Turn {
  kind: CommandKind
  key: string
  label: string
  command?: string
  args?: string
  isUse: boolean // a new command / prompt, not a continuation of one
  pending: boolean // started from a record without turn fields; the next record with the same promptId fills them in
  promptId: string | null
  promptIndex: number | null
  turnIndex: number | null
  at: number | null
  usage: UsageByDay // main-conversation replies
  side: UsageByDay // sub-agent replies written into the main file (older versions)
  agents: { tokens: TokenCounts; at: number | null }[]
  taskId?: string // loops
  agentId?: string // agent-finished: the agent that finished
  prompt?: string // loops: the scheduled prompt
}

interface Task {
  cron?: string
  prompt?: string
  schedule?: string
  recurring?: boolean
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)
const short = (s: string, n: number) => clip(redactText(oneLine(s)), n)
const normalize = (s: string) => oneLine(s).toLowerCase()
const allTokens = (t: TokenCounts) => t.input + t.output + t.cacheRead + t.cacheWrite
const round = (n: number) => Math.round(n * 1e6) / 1e6

/** "*\/5 * * * *" → 5 min, "0 *\/2 * * *" → 2 h, "15 * * * *" → 1 h; anything else → null (then the runs tell). */
export function cronIntervalMs(cron: string | undefined): number | null {
  const f = cron?.trim().split(/\s+/)
  if (!f || f.length !== 5 || f.slice(2).some((x) => x !== '*')) return null
  const [min, hour] = f
  const every = (x: string) => (x === '*' ? 1 : Number(x.match(/^\*\/(\d+)$/)?.[1] ?? NaN))
  if (hour === '*') {
    if (/^\d+$/.test(min)) return 60 * 60_000
    const n = every(min)
    return n > 0 ? n * 60_000 : null
  }
  const n = every(hour)
  return /^\d+$/.test(min) && n > 0 ? n * 60 * 60_000 : null
}

/** "5m", "2h", "1d" for a label. */
function intervalText(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  if (m % (24 * 60) === 0) return `${m / (24 * 60)}d`
  return m % 60 === 0 ? `${m / 60}h` : `${m}m`
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

/** Feeds on a session's records in order (main file, sidechain records included), then groups its turns. */
export class CommandTally {
  private turns: Turn[] = []
  private cur: Turn | null = null
  private seen = new Set<string>()
  private commandOf = new Map<string, { name: string; args: string }>() // promptId → slash command
  private promptGroups = new Map<number, Pick<Turn, 'kind' | 'key' | 'label' | 'command' | 'args'>>() // promptIndex → its command
  private toolTurn = new Map<string, Turn>() // Agent / Task tool call id → the turn that made it
  private cronCalls = new Map<string, Task>() // CronCreate tool call id → its input
  private tasks = new Map<string, Task>() // scheduled task id → what it runs
  private loops: { args: string; at: number | null }[] = [] // /loop commands
  private goals: { args: string; at: number | null }[] = [] // /goal commands

  add(r: Rec) {
    if (r.type === 'assistant') return this.assistant(r)
    if (r.type === 'system' && r.subtype === 'scheduled_task_fire') {
      const id = str(r.taskId)
      if (!id) return
      const known = this.tasks.get(id)
      this.tasks.set(id, { ...known, cron: known?.cron ?? str(r.cron) ?? undefined, prompt: known?.prompt ?? str(r.prompt) ?? undefined })
      return
    }
    if (r.type === 'user' && !r.isSidechain) this.user(r)
  }

  private assistant(r: Rec) {
    const turn = this.cur ?? this.start(r, { kind: 'other', key: 'other:none', label: 'Other (before the first prompt)', isUse: false }, false)
    addUsage(r, r.isSidechain ? turn.side : turn.usage, this.seen)
    if (r.isSidechain) return
    for (const b of blocks(message(r)?.content)) {
      if (b.type !== 'tool_use' || !b.id) continue
      if (b.name === 'Agent' || b.name === 'Task') this.toolTurn.set(b.id, turn)
      if (b.name === 'CronCreate') {
        const input = (b.input ?? {}) as Record<string, unknown>
        this.cronCalls.set(b.id, { cron: str(input.cron) ?? undefined, prompt: str(input.prompt) ?? undefined, recurring: input.recurring !== false })
      }
    }
  }

  private user(r: Rec) {
    const content = message(r)?.content
    const bs = blocks(content)
    if (bs.some((b) => b.type === 'tool_result')) {
      // a CronCreate result names the task it scheduled
      const tur = (r.toolUseResult && typeof r.toolUseResult === 'object' ? r.toolUseResult : {}) as Record<string, unknown>
      const id = str(tur.id)
      for (const b of bs) {
        const call = b.type === 'tool_result' && b.tool_use_id ? this.cronCalls.get(b.tool_use_id) : undefined
        if (call && id) this.tasks.set(id, { ...call, ...this.tasks.get(id), schedule: str(tur.humanSchedule) ?? undefined, recurring: tur.recurring !== false })
      }
      return
    }
    const text = blockText(content).trim()
    const promptId = str(r.promptId)
    const at = ts(r)
    const name = tag(text, 'command-name')
    if (name) {
      const cmd = { name: name.startsWith('/') ? name : `/${name}`, args: tag(text, 'command-args') ?? '' }
      if (promptId) this.commandOf.set(promptId, cmd)
      if (cmd.name === '/loop') this.loops.push({ args: cmd.args, at })
      if (cmd.name === '/goal' && cmd.args) this.goals.push({ args: cmd.args, at })
    }

    const origin = str(r.turnOrigin)
    const pos = (r.turnPosition && typeof r.turnPosition === 'object' ? r.turnPosition : null) as { promptIndex?: unknown; turnIndex?: unknown } | null
    const promptIndex = typeof pos?.promptIndex === 'number' ? pos.promptIndex : null
    const turnIndex = typeof pos?.turnIndex === 'number' ? pos.turnIndex : null
    const cur = this.cur

    // Something new (a prompt, a slash command, a scheduled run, a notification) or more of the current turn?
    // promptId alone can't tell: some versions keep one promptId across many prompts.
    const fresh = (origin && origin !== 'human') || !!name || classifyUser(r).kind === 'prompt'
    if (origin || pos) {
      if (cur && turnIndex !== null && cur.turnIndex === turnIndex) return
      if (cur && promptId && cur.promptId === promptId && !fresh && (turnIndex === null || cur.turnIndex === null)) {
        // a slash command's output, a compaction summary…: fill in what the command's own record lacked
        if (cur.pending) {
          cur.pending = false
          cur.promptIndex = promptIndex
          cur.turnIndex = turnIndex
          if (promptIndex !== null && cur.isUse) this.promptGroups.set(promptIndex, cur)
        }
        return
      }
      const t = this.start(r, this.classify(r, origin ?? 'human', text, promptIndex, fresh), false)
      t.promptIndex = promptIndex
      t.turnIndex = turnIndex
      if (t.isUse && promptIndex !== null && (t.kind === 'command' || t.kind === 'typed')) this.promptGroups.set(promptIndex, t)
      return
    }

    // Older transcripts (and a slash command's own record, which has no turn fields): decide from the text.
    if (r.isMeta || !text) return
    const notification = text.startsWith('<task-notification>') || (r.origin as { kind?: string } | undefined)?.kind === 'task-notification'
    if (!name && !notification && !fresh) return
    this.start(r, this.classify(r, notification && !name ? 'task_notification' : 'human', text, null, true), true)
  }

  /** What a turn is, from where it came from. */
  private classify(r: Rec, origin: Origin, text: string, promptIndex: number | null, fresh: boolean): Omit<Turn, 'pending' | 'promptId' | 'promptIndex' | 'turnIndex' | 'at' | 'usage' | 'side' | 'agents'> {
    if (origin === 'human') {
      const name = tag(text, 'command-name')
      // a command's own record, or (for its output record) the command given with the same promptId
      const cmd = name ? { name: `/${name.replace(/^\//, '')}`, args: tag(text, 'command-args') ?? '' } : !fresh && str(r.promptId) ? this.commandOf.get(str(r.promptId)!) : undefined
      if (cmd) return { kind: 'command', key: `cmd:${cmd.name}`, label: short(cmd.name, LABEL_CHARS), command: cmd.name, args: cmd.args ? short(cmd.args, ARGS_CHARS) : undefined, isUse: true }
      const parent = promptIndex !== null ? this.promptGroups.get(promptIndex) : undefined
      if (parent) return { ...parent, isUse: false } // a continuation of an earlier prompt
      return { kind: 'typed', key: 'typed', label: 'Typed prompts', isUse: true }
    }
    if (origin === 'scheduled') {
      const taskId = str(r.scheduledTaskId) ?? undefined
      const prompt = text || (taskId ? this.tasks.get(taskId)?.prompt : undefined) || ''
      const key = `loop:${normalize(prompt).slice(0, KEY_CHARS) || taskId || 'scheduled'}`
      return { kind: 'loop', key, label: '', isUse: true, taskId, prompt }
    }
    if (origin === 'task_notification') {
      const q = r.queueOrigin as { source?: unknown } | undefined
      if (q?.source === 'goal-checkin' || /Goal check-in/.test(tag(text, 'summary') ?? text.slice(0, 300))) {
        return { kind: 'goal-checkin', key: 'goal-checkin', label: '/goal check-ins', command: '/goal', isUse: true }
      }
      const task = tag(text, 'task-id') ?? ''
      if (/^a[0-9a-z-]{8,}$/i.test(task) || !task) return { kind: 'agent-finished', key: 'agent-finished', label: 'Agent finished', isUse: true, agentId: task || undefined }
      return { kind: 'other', key: 'other:background-task', label: 'Background task finished', isUse: true }
    }
    const o = oneLine(origin).slice(0, 40)
    return { kind: 'other', key: `other:${o}`, label: `Other (${o.replace(/_/g, ' ')})`, isUse: true }
  }

  private start(r: Rec, c: ReturnType<CommandTally['classify']>, pending: boolean): Turn {
    const t: Turn = { ...c, pending, promptId: str(r.promptId), promptIndex: null, turnIndex: null, at: ts(r), usage: {}, side: {}, agents: [] }
    this.turns.push(t)
    this.cur = t
    return t
  }

  /** The groups, with each sub-agent (nested ones included) added to the turn that launched it. */
  finish(runs: AgentRun[] = []): IndexedCommandGroup[] {
    const byId = new Map(runs.map((r) => [r.id, r]))
    const launchedBy = new Map<string, Turn>() // agent id → the turn whose Agent call started it (or its top parent)
    const turnAt = (at: number | null): Turn | null => {
      if (!this.turns.length) return null
      if (at === null) return this.turns[0]
      let best: Turn | null = null
      for (const t of this.turns) if (t.at !== null && t.at <= at) best = t
      return best ?? this.turns[0]
    }
    for (const run of runs) {
      if (run.id === 'main') continue
      let top = run
      const visited = new Set<string>()
      while (top.parentId && top.parentId !== 'main' && byId.has(top.parentId) && !visited.has(top.id)) {
        visited.add(top.id)
        top = byId.get(top.parentId)!
      }
      const turn = (top.toolUseId && this.toolTurn.get(top.toolUseId)) || turnAt(top.startedAt ?? run.startedAt) || this.start({}, { kind: 'other', key: 'other:none', label: 'Other (before the first prompt)', isUse: false }, false)
      turn.agents.push({ tokens: run.totals, at: run.startedAt })
      launchedBy.set(run.id, turn)
    }

    const groups = new Map<string, IndexedCommandGroup>()
    const loops = new Map<string, { starts: number[]; taskId?: string; prompt?: string }>()
    const goalBefore = (at: number | null) => [...this.goals].reverse().find((g) => at === null || g.at === null || g.at <= at)
    for (const t of this.turns) {
      let g = groups.get(t.key)
      if (!g) {
        g = { key: t.key, kind: t.kind, label: t.label, turns: 0, uses: 0, tokens: emptyTokens(), agentsCostUSD: 0, firstAt: null, lastAt: null, days: {} }
        if (t.command) g.command = t.command
        groups.set(t.key, g)
      }
      const days = g.days
      const day = (d: string) => (days[d] ??= { turns: 0, uses: 0, tokens: emptyTokens(), agentsCostUSD: 0 })
      const startDay = localDay(t.at ?? 0)
      g.turns++
      day(startDay).turns++
      if (t.isUse) {
        g.uses++
        day(startDay).uses++
        if (t.args) g.args = t.args
      }
      if (t.kind === 'goal-checkin') {
        const goal = goalBefore(t.at)
        if (goal) g.args = short(goal.args, ARGS_CHARS)
      }
      if (t.kind === 'loop') {
        const l = loops.get(t.key) ?? loops.set(t.key, { starts: [] }).get(t.key)!
        if (t.at !== null) l.starts.push(t.at)
        l.taskId ??= t.taskId
        l.prompt ||= t.prompt
      }
      if (t.at !== null) {
        g.firstAt = g.firstAt === null ? t.at : Math.min(g.firstAt, t.at)
        g.lastAt = g.lastAt === null ? t.at : Math.max(g.lastAt, t.at)
      }
      const add = (d: string, tok: TokenCounts, sub: boolean) => {
        addTokens(g.tokens, tok)
        addTokens(day(d).tokens, tok)
        if (!sub) return
        g.agentsCostUSD += tok.costUSD
        day(d).agentsCostUSD += tok.costUSD
      }
      for (const [d, models] of Object.entries(t.usage)) for (const tok of Object.values(models)) add(d, tok, false)
      for (const [d, models] of Object.entries(t.side)) for (const tok of Object.values(models)) add(d, tok, true)
      for (const a of t.agents) add(a.at !== null ? localDay(a.at) : startDay, a.tokens, true)
    }

    // Turns a command set off without new input (its agents finishing, /goal check-ins, loop runs) stay in their own
    // rows, but the command shows what they cost too.
    const ownerOf = (t: Turn, depth = 0): string | null => {
      if (t.kind === 'command') return t.key
      if (t.kind === 'typed' || depth > 20) return null
      if (t.kind === 'goal-checkin' && groups.has('cmd:/goal')) return 'cmd:/goal'
      if (t.kind === 'loop' && groups.has('cmd:/loop') && this.loopCommand(t.prompt ?? '')) return 'cmd:/loop'
      const by = t.kind === 'agent-finished' && t.agentId ? launchedBy.get(t.agentId) : undefined
      if (by && by !== t) return ownerOf(by, depth + 1)
      const p = t.promptIndex !== null ? this.promptGroups.get(t.promptIndex) : undefined
      return p?.kind === 'command' ? p.key : null
    }
    for (const t of this.turns) {
      if (t.kind !== 'loop' && t.kind !== 'goal-checkin' && t.kind !== 'agent-finished' && t.key !== 'other:background-task') continue
      const owner = ownerOf(t)
      const g = owner ? groups.get(owner) : undefined
      if (!g) continue
      let cost = t.agents.reduce((n, a) => n + a.tokens.costUSD, 0)
      for (const usage of [t.usage, t.side]) for (const models of Object.values(usage)) for (const tok of Object.values(models)) cost += tok.costUSD
      g.followUpTurns = (g.followUpTurns ?? 0) + 1
      g.followUpCostUSD = (g.followUpCostUSD ?? 0) + cost
      const d = (g.days[localDay(t.at ?? 0)] ??= { turns: 0, uses: 0, tokens: emptyTokens(), agentsCostUSD: 0 })
      d.followUpTurns = (d.followUpTurns ?? 0) + 1
      d.followUpCostUSD = (d.followUpCostUSD ?? 0) + cost
    }

    const out: IndexedCommandGroup[] = []
    for (const g of groups.values()) {
      if (!allTokens(g.tokens) && !g.agentsCostUSD) continue // e.g. /clear: no reply
      const l = loops.get(g.key)
      if (l) this.describeLoop(g, l.starts, l.taskId, l.prompt ?? '')
      out.push(g)
    }
    return out.sort((a, b) => b.tokens.costUSD - a.tokens.costUSD || allTokens(b.tokens) - allTokens(a.tokens))
  }

  /** The /loop command that set up a scheduled prompt, if you typed one. */
  private loopCommand(prompt: string): { args: string; at: number | null } | undefined {
    const head = normalize(prompt).slice(0, 40)
    return head ? [...this.loops].reverse().find((l) => normalize(l.args).includes(head)) : undefined
  }

  private describeLoop(g: IndexedCommandGroup, starts: number[], taskId: string | undefined, prompt: string) {
    const task = taskId ? this.tasks.get(taskId) : undefined
    const text = prompt || task?.prompt || ''
    const loop = this.loopCommand(text)
    starts.sort((a, b) => a - b)
    const gaps = starts.slice(1).map((s, i) => s - starts[i])
    const interval = cronIntervalMs(task?.cron) ?? median(gaps)
    g.runs = g.turns
    g.uses = g.turns
    g.command = '/loop'
    g.args = short(loop ? loop.args : text, ARGS_CHARS)
    if (interval) g.intervalMs = interval
    if (task?.schedule) g.schedule = task.schedule
    g.avgCostPerRunUSD = g.runs ? g.tokens.costUSD / g.runs : 0
    // "/loop 5m check the build": the args you typed, or the scheduled prompt with its cron interval
    const cron = cronIntervalMs(task?.cron)
    const args = loop ? loop.args : `${cron ? `${intervalText(cron)} ` : ''}${text}`
    g.label = clip(`/loop ${short(args, LABEL_CHARS)}`, LABEL_CHARS)
  }
}

/** "Your /loop … ran N times": halving how often it runs roughly halves what it costs. */
export function loopHints(groups: Pick<CommandGroup, 'key' | 'kind' | 'label' | 'runs' | 'tokens'>[], where?: { sessionId: string; dir: string }): CommandHint[] {
  return groups
    .filter((g) => g.kind === 'loop' && (g.runs ?? 0) >= LOOP_HINT_RUNS && g.tokens.costUSD > 0)
    .map((g) => ({
      kind: 'loop-interval' as const,
      message: `Your ${g.label} ran ${g.runs} times. Doubling its interval would halve the runs and about half the cost.`,
      savingUSD: round(g.tokens.costUSD / 2),
      avgCostPerRunUSD: round(g.tokens.costUSD / g.runs!),
      runs: g.runs!,
      key: g.key,
      ...where,
    }))
    .sort((a, b) => (b.savingUSD ?? 0) - (a.savingUSD ?? 0))
}

const strip = ({ days: _days, ...g }: IndexedCommandGroup): CommandGroup => g

/** One session's cost by command, from the session index. */
export async function sessionCommandCosts(profile: Profile, dir: string, sessionId: string): Promise<SessionCommands | null> {
  if (!SESSION_FILE.test(`${sessionId}.jsonl`) || !dir || dir.includes('/') || dir.includes('\\') || dir.includes('..')) return null
  const e = await indexedCommands(profile, dir, sessionId)
  if (!e) return null
  const groups = e.groups.map(strip)
  return { sessionId, dir, groups, totalCostUSD: groups.reduce((s, g) => s + g.tokens.costUSD, 0), hints: loopHints(groups, { sessionId, dir }) }
}

export type CommandPeriod = 'today' | 'week' | 'month'
const DAY_MS = 24 * 60 * 60 * 1000

/** Local days of a Usage page period, like readUsage counts them. */
export function usageDays(period: CommandPeriod, now = Date.now()): Set<string> {
  const n = period === 'today' ? 1 : period === 'week' ? 7 : 30
  return new Set(Array.from({ length: n }, (_, i) => localDay(now - i * DAY_MS)))
}

/** Cost by command across every session, for the days given. */
export function aggregateCommands(entries: { summary: { id: string; projectDir: string; title: string }; groups: IndexedCommandGroup[] }[], days: Set<string>): CommandUsage {
  const rows = new Map<string, CommandUsageRow & { perSession: CommandUsageRow['topSessions'] }>()
  for (const e of entries) {
    for (const g of e.groups) {
      let turns = 0
      let uses = 0
      let followUpTurns = 0
      let followUpCostUSD = 0
      const tokens = emptyTokens()
      let agentsCostUSD = 0
      for (const [day, d] of Object.entries(g.days ?? {})) {
        if (!days.has(day)) continue
        turns += d.turns
        uses += d.uses
        addTokens(tokens, d.tokens)
        agentsCostUSD += d.agentsCostUSD
        followUpTurns += d.followUpTurns ?? 0
        followUpCostUSD += d.followUpCostUSD ?? 0
      }
      if (!turns && !allTokens(tokens)) continue
      const row =
        rows.get(g.key) ??
        rows.set(g.key, { key: g.key, kind: g.kind, label: g.label, sessions: 0, turns: 0, uses: 0, tokens: emptyTokens(), agentsCostUSD: 0, avgCostPerRunUSD: null, share: 0, topSessions: [], perSession: [] }).get(g.key)!
      row.sessions++
      row.turns += turns
      row.uses += uses
      if (g.kind === 'loop') row.runs = (row.runs ?? 0) + turns
      addTokens(row.tokens, tokens)
      row.agentsCostUSD += agentsCostUSD
      if (followUpTurns) {
        row.followUpTurns = (row.followUpTurns ?? 0) + followUpTurns
        row.followUpCostUSD = (row.followUpCostUSD ?? 0) + followUpCostUSD
      }
      row.perSession.push({ sessionId: e.summary.id, dir: e.summary.projectDir, title: e.summary.title, costUSD: tokens.costUSD, turns, ...(g.kind === 'loop' ? { runs: turns } : {}) })
    }
  }
  const list = [...rows.values()]
  const totalCostUSD = list.reduce((s, r) => s + r.tokens.costUSD, 0)
  const totalTokens = list.reduce((s, r) => s + allTokens(r.tokens), 0)
  const out: CommandUsageRow[] = list
    .map(({ perSession, ...r }) => ({
      ...r,
      avgCostPerRunUSD: r.uses ? r.tokens.costUSD / r.uses : null,
      share: totalCostUSD ? r.tokens.costUSD / totalCostUSD : totalTokens ? allTokens(r.tokens) / totalTokens : 0,
      topSessions: perSession.sort((a, b) => b.costUSD - a.costUSD || b.turns - a.turns).slice(0, TOP_SESSIONS),
    }))
    .sort((a, b) => b.tokens.costUSD - a.tokens.costUSD || allTokens(b.tokens) - allTokens(a.tokens))
  const hints = out.flatMap((r) => {
    const top = r.topSessions[0]
    return loopHints([r], top ? { sessionId: top.sessionId, dir: top.dir } : undefined)
  })
  return { rows: out, totalCostUSD, hints: hints.sort((a, b) => (b.savingUSD ?? 0) - (a.savingUSD ?? 0)) }
}

/** The Usage page's "By command" card for one period. */
export async function commandCostsUsage(profile: Profile, period: CommandPeriod, now = Date.now()): Promise<CommandUsage> {
  return aggregateCommands(await commandEntries(profile), usageDays(period, now))
}
