// Shared shapes for "cost by command": what each slash command, /loop, /goal check-in and plain prompt cost.
// The server returns these as JSON; web/src/lib/api.ts mirrors them.

import type { TokenCounts } from './provider.js'

export type CommandKind = 'command' | 'loop' | 'goal-checkin' | 'agent-finished' | 'typed' | 'other'

/** One row of a session's cost by command. tokens and cost include the sub-agents its turns launched. */
export interface CommandGroup {
  key: string // stable within a session: "cmd:/goal", "loop:<prompt>", "goal-checkin", "typed", "other:peer"…
  kind: CommandKind
  label: string // "/goal", "/loop 5m check the build", "Typed prompts"… (redacted, short)
  command?: string // "/goal", "/loop"
  args?: string // the last invocation's arguments (redacted, short)
  turns: number // turns of Claude's work, continuations included
  uses: number // times the command was given (loops: runs)
  runs?: number // loops: scheduled runs
  tokens: TokenCounts // main conversation + sub-agents
  agentsCostUSD: number // the part of tokens.costUSD spent in sub-agents
  avgCostPerRunUSD?: number // loops: cost per run
  firstAt: number | null
  lastAt: number | null
  intervalMs?: number // loops: from the cron schedule, else the typical gap between runs
  schedule?: string // loops: "Every 5 minutes" when Claude Code recorded it
  followUpTurns?: number // commands: turns it set off without new input (agents finishing, check-ins, loop runs)…
  followUpCostUSD?: number // …and their cost, which is counted in those turns' own rows, not in tokens above
}

/** What the session index keeps per group: the group plus its numbers per local day (for the Usage page periods). */
export interface IndexedCommandGroup extends CommandGroup {
  days: Record<string, { turns: number; uses: number; tokens: TokenCounts; agentsCostUSD: number; followUpTurns?: number; followUpCostUSD?: number }>
}

export type CommandHintKind = 'loop-interval'

export interface CommandHint {
  kind: CommandHintKind
  message: string // no amounts in it, so costs can be hidden or adjusted from the numbers below
  savingUSD: number | null
  avgCostPerRunUSD: number | null
  runs: number
  key: string // the group it is about
  sessionId?: string
  dir?: string
}

export interface SessionCommands {
  sessionId: string
  dir: string
  groups: CommandGroup[] // most cost first
  totalCostUSD: number // sum of the groups = the session's estimated cost
  hints: CommandHint[]
}

export interface CommandUsageRow {
  key: string // "cmd:/goal", "loop:<prompt>", "goal-checkin", "agent-finished", "typed", "other:<origin>"
  kind: CommandKind
  label: string
  sessions: number
  turns: number
  uses: number
  runs?: number
  tokens: TokenCounts
  agentsCostUSD: number
  followUpTurns?: number
  followUpCostUSD?: number
  avgCostPerRunUSD: number | null // per run (loops) or per use
  share: number // 0..1 of the period's cost (of tokens when nothing is priced)
  topSessions: { sessionId: string; dir: string; title: string; costUSD: number; turns: number; runs?: number }[]
}

export interface CommandUsage {
  rows: CommandUsageRow[] // most cost first
  totalCostUSD: number
  hints: CommandHint[]
}
