// Pure helpers over a session's agent runs: the tree, subtree totals, the costliest path, and what the graph shows
// once subtrees are collapsed and big sibling sets are grouped.
import type { AgentRun, AgentStatus } from '@/lib/api'

export const GROUP_OVER = 8 // more siblings of one type than this become one group node

export interface AgentTree {
  byId: Map<string, AgentRun>
  children: Map<string, string[]> // in start order
  order: AgentRun[] // depth-first, children in start order (main first)
  depth: Map<string, number>
  /** Everything below a node (not the node itself). */
  below: Map<string, { count: number; costUSD: number; running: number }>
  maxCost: number // most expensive sub-agent
  maxSentBack: number
  root: string
}

export const tokensOf = (r: AgentRun) => r.totals.input + r.totals.cacheRead + r.totals.cacheWrite + r.totals.output
export const costOf = (r: AgentRun) => r.totals.costUSD ?? 0
export const mainModel = (r: AgentRun) => r.models[0]?.model ?? null

export function buildTree(runs: AgentRun[]): AgentTree {
  const byId = new Map(runs.map((r) => [r.id, r]))
  const root = runs.find((r) => r.parentId === null)?.id ?? runs[0]?.id ?? 'main'
  const children = new Map<string, string[]>()
  for (const r of runs) {
    if (r.id === root) continue
    // a parent that isn't in the list (missing transcript) hangs off the root
    const parent = r.parentId && byId.has(r.parentId) ? r.parentId : root
    const list = children.get(parent) ?? []
    list.push(r.id)
    children.set(parent, list)
  }
  const order: AgentRun[] = []
  const depth = new Map<string, number>()
  const below = new Map<string, { count: number; costUSD: number; running: number }>()
  const seen = new Set<string>()
  const walk = (id: string, d: number): { count: number; costUSD: number; running: number } => {
    const r = byId.get(id)!
    seen.add(id)
    order.push(r)
    depth.set(id, d)
    const acc = { count: 0, costUSD: 0, running: 0 }
    for (const c of children.get(id) ?? []) {
      if (seen.has(c)) continue
      const sub = walk(c, d + 1)
      const cr = byId.get(c)!
      acc.count += 1 + sub.count
      acc.costUSD += costOf(cr) + sub.costUSD
      acc.running += (cr.status === 'running' ? 1 : 0) + sub.running
    }
    below.set(id, acc)
    return acc
  }
  if (byId.has(root)) walk(root, 0)
  const subs = runs.filter((r) => r.id !== root)
  return {
    byId,
    children,
    order,
    depth,
    below,
    root,
    maxCost: Math.max(0, ...subs.map(costOf)),
    maxSentBack: Math.max(0, ...subs.map((r) => r.sentBack ?? 0)),
  }
}

export function ancestors(tree: AgentTree, id: string): string[] {
  const out: string[] = []
  let cur = tree.byId.get(id)?.parentId ?? null
  while (cur && tree.byId.has(cur) && !out.includes(cur)) {
    out.push(cur)
    cur = tree.byId.get(cur)!.parentId
  }
  if (id !== tree.root && !out.includes(tree.root)) out.push(tree.root)
  return out
}

/** Main → the leaf with the highest cumulative cost. */
export function costliestPath(tree: AgentTree): string[] {
  const best = new Map<string, number>()
  const score = (id: string): number => {
    if (best.has(id)) return best.get(id)!
    best.set(id, 0) // guards cycles
    const kids = tree.children.get(id) ?? []
    const v = (id === tree.root ? 0 : costOf(tree.byId.get(id)!)) + Math.max(0, ...kids.map(score))
    best.set(id, v)
    return v
  }
  const path = [tree.root]
  let cur = tree.root
  score(cur)
  for (;;) {
    const kids = tree.children.get(cur) ?? []
    if (!kids.length) break
    cur = kids.reduce((a, b) => (score(b) > score(a) ? b : a))
    path.push(cur)
  }
  return path
}

export const groupKey = (parent: string, type: string) => `group:${parent}:${type}`

export interface VisibleAgent {
  kind: 'agent'
  id: string
  run: AgentRun
  parent: string | null
  collapsed: boolean // has hidden children
}

export interface VisibleGroup {
  kind: 'group'
  id: string
  parent: string
  type: string
  members: string[]
  costUSD: number // members and everything below them
  count: number // members and everything below them
  running: number
  sentBack: number
  status: AgentStatus // running if any is running
}

export type VisibleNode = VisibleAgent | VisibleGroup

/**
 * What the graph draws: collapsed nodes hide their subtree; a parent with more than GROUP_OVER children of one type
 * shows them as one group node unless that group was opened.
 */
export function visibleNodes(tree: AgentTree, collapsed: Set<string>, openGroups: Set<string>): VisibleNode[] {
  const out: VisibleNode[] = []
  const visit = (id: string, parent: string | null) => {
    const run = tree.byId.get(id)
    if (!run) return
    const kids = tree.children.get(id) ?? []
    const isCollapsed = collapsed.has(id) && kids.length > 0
    out.push({ kind: 'agent', id, run, parent, collapsed: isCollapsed })
    if (isCollapsed) return
    const byType = new Map<string, string[]>()
    for (const k of kids) {
      const t = tree.byId.get(k)!.type ?? 'agent'
      byType.set(t, [...(byType.get(t) ?? []), k])
    }
    for (const k of kids) {
      const t = tree.byId.get(k)!.type ?? 'agent'
      const members = byType.get(t)!
      const key = groupKey(id, t)
      if (members.length > GROUP_OVER && !openGroups.has(key)) {
        if (members[0] !== k) continue // one group node, placed where its first member would be
        const g: VisibleGroup = { kind: 'group', id: key, parent: id, type: t, members, costUSD: 0, count: 0, running: 0, sentBack: 0, status: 'done' }
        for (const m of members) {
          const r = tree.byId.get(m)!
          const b = tree.below.get(m)!
          g.costUSD += costOf(r) + b.costUSD
          g.count += 1 + b.count
          g.running += (r.status === 'running' ? 1 : 0) + b.running
          g.sentBack += r.sentBack ?? 0
        }
        g.status = g.running ? 'running' : members.some((m) => tree.byId.get(m)!.status === 'failed') ? 'failed' : 'done'
        out.push(g)
        continue
      }
      visit(k, id)
    }
  }
  visit(tree.root, null)
  return out
}

/** The visible node standing in for an agent: itself, the group it's in, or the nearest collapsed ancestor. */
export function representative(tree: AgentTree, visible: Map<string, VisibleNode>, groupOf: Map<string, string>, id: string): string | null {
  if (visible.has(id)) return visible.get(id)!.kind === 'agent' ? id : null
  const g = groupOf.get(id)
  if (g && visible.has(g)) return g
  for (const a of ancestors(tree, id)) {
    if (visible.has(a)) return a
    const ga = groupOf.get(a)
    if (ga && visible.has(ga)) return ga
  }
  return null
}

export function matchesQuery(r: AgentRun, words: string[]): boolean {
  if (!words.length) return true
  const hay = `${r.description} ${r.type ?? ''} ${r.models.map((m) => m.model).join(' ')} ${r.id}`.toLowerCase()
  return words.every((w) => hay.includes(w))
}
