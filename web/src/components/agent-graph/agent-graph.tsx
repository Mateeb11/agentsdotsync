import '@xyflow/react/dist/style.css'
import './graph.css'
import { Background, BackgroundVariant, Controls, MiniMap, ReactFlow, ReactFlowProvider, useReactFlow } from '@xyflow/react'
import { edgeTypes, type SentEdge } from './agent-edge'
import { ArrowDown, Filter, Route, Search, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTheme } from 'next-themes'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import type { AgentStatus, SessionAgents } from '@/lib/api'
import { formatTokens, modelName } from '@/lib/format'
import { useSetting } from '@/lib/settings'
import { cn } from '@/lib/utils'
import { STATUS_LABEL, costTint } from './colors'
import { nodeTypes, type AgentNode, type GroupNode } from './agent-node'
import { GROUP_H, NODE_W, layoutTree, sizeOf, type NodeKind } from './layout'
import { ancestors, costOf, tokensOf, costliestPath, groupKey, mainModel, matchesQuery, representative, visibleNodes, type AgentTree } from './tree'

interface Props {
  data: SessionAgents
  tree: AgentTree
  selected: string | null
  onSelect: (id: string | null) => void
  colorOf: (model: string | null) => string
}

export function AgentGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <Graph {...props} />
    </ReactFlowProvider>
  )
}

const ROOT_OPEN_MAX = 24
/** Half the side panel's width, so a selected node is centered in the part of the graph the panel leaves visible. */
const panelOffset = () => (window.innerWidth >= 640 ? Math.min(448, window.innerWidth) / 2 : 0)
// first view: fit, but not so small that the cards can't be read; F fits everything
const FIRST_FIT = { padding: 0.12, maxZoom: 1.1, minZoom: 0.5 }
const FIT = { padding: 0.12, maxZoom: 1.1 }
const STATUSES: AgentStatus[] = ['running', 'done', 'failed', 'stopped']
const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))

function Graph({ data, tree, selected, onSelect, colorOf }: Props) {
  const rf = useReactFlow()
  const { resolvedTheme } = useTheme()
  // Trackpad: two fingers left/right pans, up/down zooms around the pointer; pinch still zooms (React Flow).
  const canvas = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = canvas.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return // pinch (and ctrl + wheel): React Flow zooms
      e.preventDefault()
      e.stopPropagation()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1
      const dx = e.deltaX * unit
      const dy = e.deltaY * unit
      const { x, y, zoom } = rf.getViewport()
      if (Math.abs(dx) > Math.abs(dy)) {
        rf.setViewport({ x: x - dx, y, zoom })
        return
      }
      const next = Math.min(1.8, Math.max(0.04, zoom * Math.exp(-dy * 0.0025)))
      const r = el.getBoundingClientRect()
      const mx = e.clientX - r.left
      const my = e.clientY - r.top
      rf.setViewport({ x: mx - (mx - x) * (next / zoom), y: my - (my - y) * (next / zoom), zoom: next })
    }
    el.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => el.removeEventListener('wheel', onWheel, { capture: true })
  }, [rf])
  const [showCost] = useSetting('cost', 'show', true)
  const [nearLimit] = useSetting('warnings', 'contextNearLimit', 80)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  // The session's own hand-offs (main's direct children) start open unless there are very many; deeper swarms start grouped.
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    const kids = tree.children.get(tree.root) ?? []
    if (kids.length > ROOT_OPEN_MAX) return new Set()
    return new Set(kids.map((k) => groupKey(tree.root, tree.byId.get(k)!.type ?? 'agent')))
  })
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(-1)
  const [models, setModels] = useState<Set<string>>(() => new Set())
  const [statuses, setStatuses] = useState<Set<AgentStatus>>(() => new Set())
  const [showPath, setShowPath] = useState(false)
  const [ready, setReady] = useState(false)
  const centerOn = useRef<string | null>(selected) // centered once it's visible and laid out
  const fromClick = useRef(false)
  const selectedRef = useRef(selected)
  useEffect(() => {
    selectedRef.current = selected
  }, [selected])

  // ----- what's visible -----
  const visible = useMemo(() => visibleNodes(tree, collapsed, openGroups), [tree, collapsed, openGroups])
  const visibleMap = useMemo(() => new Map(visible.map((v) => [v.id, v])), [visible])
  const kindOf = useCallback((v: (typeof visible)[number]): NodeKind => (v.kind === 'group' ? 'group' : v.id === tree.root ? 'root' : 'agent'), [tree.root])
  const groupOf = useMemo(() => {
    const m = new Map<string, string>()
    for (const [parent, kids] of tree.children) {
      const byType = new Map<string, string[]>()
      for (const k of kids) {
        const t = tree.byId.get(k)!.type ?? 'agent'
        byType.set(t, [...(byType.get(t) ?? []), k])
      }
      for (const [t, list] of byType) for (const k of list) m.set(k, groupKey(parent, t))
    }
    return m
  }, [tree])

  // Layout only when the shape changes, so live refreshes don't move anything.
  const shape = visible.map((v) => `${v.id}<${v.kind === 'agent' ? v.parent : v.parent}`).join('|')
  const positions = useMemo(
    () =>
      layoutTree(
        visible.map((v) => {
          const { w, h } = sizeOf(kindOf(v))
          return { id: v.id, width: w, height: h }
        }),
        visible.filter((v) => v.parent).map((v) => ({ source: v.parent!, target: v.id })),
      ),
    [shape], // eslint-disable-line react-hooks/exhaustive-deps
  )

  // ----- search, filters, costliest path -----
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query])
  const filtering = words.length > 0 || models.size > 0 || statuses.size > 0
  const passes = useCallback(
    (id: string) => {
      const r = tree.byId.get(id)
      if (!r) return false
      return matchesQuery(r, words) && (!models.size || r.models.some((m) => models.has(m.model))) && (!statuses.size || statuses.has(r.status))
    },
    [tree, words, models, statuses],
  )
  const hits = useMemo(() => (words.length ? tree.order.filter((r) => matchesQuery(r, words)).map((r) => r.id) : []), [tree, words])
  const path = useMemo(() => {
    if (!showPath) return new Set<string>()
    const out = new Set<string>()
    for (const id of costliestPath(tree)) {
      const rep = representative(tree, visibleMap, groupOf, id)
      if (rep) out.add(rep)
    }
    return out
  }, [showPath, tree, visibleMap, groupOf])

  const toggle = useCallback((id: string) => {
    setCollapsed((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }, [])
  const openGroup = useCallback((id: string) => setOpenGroups((s) => new Set(s).add(id)), [])

  /** Opens collapsed ancestors and groups so the agent is drawn. */
  const reveal = useCallback(
    (id: string) => {
      if (!tree.byId.has(id)) return
      const chain = [id, ...ancestors(tree, id)]
      setCollapsed((s) => {
        if (!chain.some((a) => a !== id && s.has(a))) return s
        const n = new Set(s)
        for (const a of chain) if (a !== id) n.delete(a)
        return n
      })
      setOpenGroups((s) => {
        const keys = chain.map((a) => groupOf.get(a)).filter((k): k is string => !!k && !s.has(k))
        return keys.length ? new Set([...s, ...keys]) : s
      })
    },
    [tree, groupOf],
  )

  // Selection from outside the graph (URL, timeline, dashboard link): show it and center on it.
  useEffect(() => {
    if (!selected) return
    if (fromClick.current) {
      fromClick.current = false
      return
    }
    reveal(selected)
    centerOn.current = selected
  }, [selected, reveal])

  // ----- nodes & edges -----
  // Border tint follows cost, or tokens when costs are hidden.
  const maxTokens = useMemo(() => Math.max(1, ...tree.order.filter((r) => r.id !== tree.root).map(tokensOf)), [tree])
  const weight = useCallback((cost: number, tokens: number) => (tree.maxCost > 0 ? cost / tree.maxCost : tokens / maxTokens), [tree, maxTokens])
  const nodes = useMemo(() => {
    return visible.map((v): AgentNode | GroupNode => {
      const pos = positions.get(v.id) ?? { x: 0, y: 0 }
      if (v.kind === 'group') {
        const anyPass = v.members.some(passes)
        return {
          id: v.id,
          type: 'agentGroup',
          position: pos,
          width: NODE_W,
          height: GROUP_H,
          selected: false,
          data: {
            type: v.type,
            members: v.members.length,
            count: v.count,
            costUSD: v.costUSD,
            running: v.running,
            status: v.status,
            onOpen: openGroup,
            dim: (filtering && !anyPass) || (showPath && !path.has(v.id)),
            match: words.length > 0 && v.members.some((m) => hits.includes(m)),
            onPath: path.has(v.id),
            showCost,
            tint: costTint(weight(v.costUSD / v.members.length, v.members.reduce((n, m) => n + tokensOf(tree.byId.get(m)!), 0) / v.members.length)),
          },
        }
      }
      const r = v.run
      const isRoot = v.id === tree.root
      const below = tree.below.get(v.id) ?? { count: 0, costUSD: 0 }
      return {
        id: v.id,
        type: 'agent',
        position: pos,
        width: sizeOf(isRoot ? 'root' : 'agent').w,
        height: sizeOf(isRoot ? 'root' : 'agent').h,
        selected: v.id === selected,
        data: {
          run: r,
          isRoot,
          color: colorOf(mainModel(r)),
          childCount: tree.children.get(v.id)?.length ?? 0,
          collapsed: v.collapsed,
          hidden: { count: below.count, costUSD: below.costUSD },
          nearLimit,
          onToggle: toggle,
          dim: (filtering && !passes(v.id)) || (showPath && !path.has(v.id)),
          match: words.length > 0 && passes(v.id),
          onPath: path.has(v.id),
          showCost,
          tint: isRoot ? 'var(--primary)' : costTint(weight(costOf(r), tokensOf(r))),
        },
      }
    })
  }, [visible, positions, passes, filtering, showPath, path, words, hits, showCost, openGroup, weight, tree, selected, colorOf, nearLimit, toggle])

  const edges = useMemo(() => {
    const maxSent = Math.max(tree.maxSentBack, 1)
    return visible
      .filter((v) => v.parent)
      .map((v): SentEdge => {
        const sent = v.kind === 'group' ? v.sentBack : (v.run.sentBack ?? 0)
        const running = v.kind === 'group' ? v.running > 0 : v.run.status === 'running'
        const onPath = path.has(v.id) && path.has(v.parent!)
        const dim = (filtering && (v.kind === 'group' ? !v.members.some(passes) : !passes(v.id))) || (showPath && !onPath)
        return {
          id: `${v.parent}->${v.id}`,
          source: v.parent!,
          target: v.id,
          type: 'sent',
          animated: running,
          className: cn(onPath && 'on-path', dim && 'dim'),
          data: { label: sent > 0 ? `≈ ${formatTokens(sent)} sent back` : undefined },
          style: { strokeWidth: onPath ? Math.max(3, 1 + 4 * Math.sqrt(sent / maxSent)) : 1 + 4 * Math.sqrt(sent / maxSent) },
          focusable: false,
        }
      })
  }, [visible, tree, path, filtering, passes, showPath])

  // ----- viewport -----
  const centerNode = useCallback(
    (id: string, zoom?: number, besidePanel = false) => {
      const p = positions.get(id)
      if (!p) return false
      const v = visibleMap.get(id)
      const { w, h } = sizeOf(v ? kindOf(v) : 'agent')
      const z = zoom ?? Math.max(rf.getZoom(), 0.9)
      rf.setCenter(p.x + w / 2 + (besidePanel ? panelOffset() / z : 0), p.y + h / 2, { zoom: z, duration: 350 })
      return true
    },
    [positions, visibleMap, rf],
  )

  const didInit = useRef(false)
  useEffect(() => {
    if (!ready || !nodes.length) return
    const target = centerOn.current
    if (target && visibleMap.has(target)) {
      const first = !didInit.current
      centerOn.current = null
      didInit.current = true
      // after React Flow's own first fitView
      setTimeout(() => centerNode(target, first ? 1 : undefined, target === selectedRef.current), first ? 80 : 0)
    }
  }, [ready, nodes.length, visibleMap, centerNode])

  const next = () => {
    if (!hits.length) return
    const i = (hit + 1) % hits.length
    setHit(i)
    const id = hits[i]
    const rep = representative(tree, visibleMap, groupOf, id)
    if (rep === id) centerNode(id)
    else {
      reveal(id)
      centerOn.current = id
    }
  }

  // F fits the view, Esc closes the panel (when not typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault()
        rf.fitView({ ...FIT, duration: 300 })
      } else if (e.key === 'Escape' && selected) onSelect(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rf, selected, onSelect])

  const allModels = data.byModel.map((m) => m.model)
  const counts = { running: data.running, done: data.done, failed: data.failed, stopped: data.stopped }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-2">
        <div className="relative w-full max-w-64 min-w-40 flex-1 sm:flex-none">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setHit(-1)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') next()
              if (e.key === 'Escape') setQuery('')
            }}
            placeholder="Find an agent…"
            aria-label="Find an agent"
            className="h-8 pr-8 pl-8"
          />
          {query && (
            <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="absolute top-1/2 right-2 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </button>
          )}
        </div>
        {words.length > 0 && (
          <>
            <span className="text-xs text-muted-foreground tabular-nums">{hits.length ? `${hit >= 0 ? hit + 1 : 0} of ${hits.length}` : 'No matches'}</span>
            <Button size="sm" variant="outline" className="h-8" onClick={next} disabled={!hits.length} aria-label="Next match">
              <ArrowDown className="size-3.5" /> Next
            </Button>
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant={models.size || statuses.size ? 'secondary' : 'outline'} className="h-8" />}>
            <Filter className="size-3.5" />
            Filter{models.size + statuses.size ? ` · ${models.size + statuses.size}` : ''}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Model</DropdownMenuLabel>
              {allModels.map((m) => (
                <DropdownMenuCheckboxItem key={m} checked={models.has(m)} onCheckedChange={(on) => setModels((s) => toggleIn(s, m, on))}>
                  <span className="size-2.5 rounded-sm" style={{ background: colorOf(m) }} />
                  {modelName(m)}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Status</DropdownMenuLabel>
              {STATUSES.map((s) => (
                <DropdownMenuCheckboxItem key={s} checked={statuses.has(s)} onCheckedChange={(on) => setStatuses((x) => toggleIn(x, s, on))}>
                  {STATUS_LABEL[s]}
                  <span className="ml-auto text-xs text-muted-foreground tabular-nums">{counts[s]}</span>
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {(models.size > 0 || statuses.size > 0) && (
          <Button
            size="sm"
            variant="ghost"
            className="h-8 text-muted-foreground"
            onClick={() => {
              setModels(new Set())
              setStatuses(new Set())
            }}
          >
            Clear filters
          </Button>
        )}
        <Button
          size="sm"
          variant={showPath ? 'secondary' : 'outline'}
          className={cn('h-8', showPath && 'text-[color-mix(in_oklch,var(--status-idle)_70%,var(--foreground))]')}
          aria-pressed={showPath}
          onClick={() => setShowPath((v) => !v)}
        >
          <Route className="size-3.5" /> Costliest path
        </Button>
        <span className="ml-auto hidden text-xs text-muted-foreground lg:inline">
          <kbd className="rounded border px-1">F</kbd> fit · <kbd className="rounded border px-1">Esc</kbd> close
        </span>
      </div>
      <div ref={canvas} className="relative min-h-0 flex-1">
        <ReactFlow
          className="agent-flow"
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          colorMode={resolvedTheme === 'dark' ? 'dark' : 'light'}
          onInit={() => setReady(true)}
          fitView
          fitViewOptions={FIRST_FIT}
          onNodeClick={(_, n) => {
            if (n.type !== 'agent') return
            fromClick.current = true
            if (n.id === selected) return onSelect(null)
            onSelect(n.id)
            // bring it into view left of the side panel (full-width sheet on phones covers the graph anyway)
            const zoom = Math.max(rf.getZoom(), 0.75)
            rf.setCenter(n.position.x + (n.width ?? NODE_W) / 2 + panelOffset() / zoom, n.position.y + (n.height ?? GROUP_H) / 2, { zoom, duration: 350 })
          }}
          onPaneClick={() => selected && onSelect(null)}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          zoomOnScroll={false}
          zoomOnPinch
          panOnScroll={false}
          minZoom={0.04}
          maxZoom={1.8}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} />
          <Controls showInteractive={false} position="bottom-left" aria-label="Zoom controls" />
          <MiniMap
            pannable
            zoomable
            position="bottom-right"
            className="hidden sm:block"
            ariaLabel="Overview of the agent graph"
            nodeBorderRadius={6}
            nodeColor={(n) => {
              const d = (n as AgentNode | GroupNode).data
              return d.onPath ? 'var(--status-idle)' : n.id === selected ? 'var(--primary)' : d.tint
            }}
          />
        </ReactFlow>
      </div>
    </div>
  )
}

function toggleIn<T>(s: Set<T>, v: T, on: boolean): Set<T> {
  const n = new Set(s)
  if (on) n.add(v)
  else n.delete(v)
  return n
}
