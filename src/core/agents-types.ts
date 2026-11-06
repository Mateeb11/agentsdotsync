// Shared shapes for the agent graph (per session) and the Agents dashboard. The server returns these as JSON;
// web/src/lib/api.ts mirrors them. Plan: ~/.claude/plans/agent-graph.md

import type { ContextInfo, ContextPoint, TokenCounts } from './provider.js'

export type AgentStatus = 'running' | 'done' | 'failed' | 'stopped'

export interface AgentModelUsage {
  model: string
  tokens: TokenCounts
}

export interface AgentRun {
  id: string // 'main' for the conversation itself, else the sub-agent id (e.g. "a25b64d460ebf75a2")
  parentId: string | null // null for main; 'main' or another agent id
  toolUseId?: string | null // the parent's Agent / Task tool call that started it
  depth: number // 0 = main
  type: string | null // agentType from meta ("general-purpose", "Explore", custom…)
  description: string // task title (redacted); main = session title
  background: boolean
  status: AgentStatus
  startedAt: number | null // ms
  endedAt: number | null // ms; null while running
  durationMs: number | null
  models: AgentModelUsage[] // most used first
  totals: TokenCounts // all models together
  sentBack: number | null // ≈ tokens of the result returned to the parent (chars / 4); null for main / no result
  context: ContextInfo // its own thread
  contextSeries: ContextPoint[] // ≤ 120 points
  tools: number // tool calls
  toolTop: { name: string; count: number }[] // top 5
  children: number // direct sub-agents
  promptPreview: string // first ~600 chars of the task prompt (redacted)
  hints: AgentHint[]
}

export type HintKind = 'expensive-model' | 'large-result' | 'context-limit' | 'duplicate-prompts'

export interface AgentHint {
  kind: HintKind
  message: string // plain sentence for the UI
  savingUSD: number | null // rough estimate, when it can be computed
  agentIds: string[]
}

export interface SessionAgents {
  sessionId: string
  dir: string
  runs: AgentRun[] // main first, then sub-agents in start order
  running: number
  done: number
  failed: number
  stopped: number
  totalCostUSD: number // main + all sub-agents
  subagentsCostUSD: number
  subagentsShare: number // 0..1 of total tokens (input+cacheRead+cacheWrite+output) used by sub-agents
  byModel: AgentModelUsage[] // whole session, most cost first
  hints: AgentHint[] // session-level (includes every agent's hints)
}

export interface AgentConversation {
  run: AgentRun
  items: unknown[] // SessionItem[] from the same builder as the conversation view
}

export type AgentsPeriod = 'today' | '7d' | '30d' | 'all'

export interface AgentListEntry {
  sessionId: string
  dir: string
  sessionTitle: string
  agentId: string
  description: string
  type: string | null
  model: string | null // main model
  costUSD: number
  tokens: number // input + cacheRead + cacheWrite + output
  sentBack: number | null
  startedAt: number | null
}

export interface AgentsDashboard {
  period: AgentsPeriod
  runs: number
  sessions: number // sessions that used sub-agents
  costUSD: number
  avgTokens: number
  avgCostUSD: number
  avgSentBack: number | null
  models: { model: string; runs: number; costUSD: number; tokens: number }[]
  types: { type: string; runs: number; avgTokens: number; avgCostUSD: number; models: string[] }[]
  heaviest: AgentListEntry[] // top 10 by cost
  sessionsByCost: { sessionId: string; dir: string; title: string; runs: number; subagentsCostUSD: number; share: number }[] // top 10
  hints: AgentHint[] // dashboard-level, with savings, most saving first
  daily: { date: string; runs: number; costUSD: number }[]
}
