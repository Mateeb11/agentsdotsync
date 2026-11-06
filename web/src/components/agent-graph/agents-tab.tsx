import { ChevronRight, GanttChart, Lightbulb, Network } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { SessionAgents } from '@/lib/api'
import { formatTokens, modelName } from '@/lib/format'
import { useSetting } from '@/lib/settings'
import { cn } from '@/lib/utils'
import { AgentGraph } from './agent-graph'
import { AgentPanel, HintList } from './agent-panel'
import { AgentTimeline } from './agent-timeline'
import { STATUS_DOT, modelColors, usd } from './colors'
import { buildTree } from './tree'

type View = 'graph' | 'timeline'

/** The session's Agents tab: summary, Graph | Timeline, and the side panel. Selection lives in the URL (?agent=). */
export function AgentsTab({ data, dir, sessionId }: { data: SessionAgents; dir: string; sessionId: string }) {
  const [params, setParams] = useSearchParams()
  const selectedParam = params.get('agent')
  const view: View = params.get('view') === 'timeline' ? 'timeline' : 'graph'
  const tree = useMemo(() => buildTree(data.runs), [data.runs])
  const colorOf = useMemo(() => modelColors(data.byModel.map((m) => m.model)), [data.byModel])
  const selected = selectedParam && tree.byId.has(selectedParam) ? selectedParam : null

  const setQuery = useCallback(
    (patch: Record<string, string | null>) =>
      setParams(
        (p) => {
          const n = new URLSearchParams(p)
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) n.delete(k)
            else n.set(k, v)
          }
          return n
        },
        { replace: true },
      ),
    [setParams],
  )
  const onSelect = useCallback((id: string | null) => setQuery({ agent: id }), [setQuery])

  return (
    <div className="space-y-3">
      <Summary data={data} colorOf={colorOf} onAgent={onSelect} view={view} setView={(v) => setQuery({ view: v === 'graph' ? null : v })} />
      <Card className="h-[max(480px,calc(100svh-15rem))] gap-0 overflow-hidden py-0">
        {view === 'graph' ? (
          <AgentGraph data={data} tree={tree} selected={selected} onSelect={onSelect} colorOf={colorOf} />
        ) : (
          <AgentTimeline tree={tree} selected={selected} onSelect={onSelect} colorOf={colorOf} />
        )}
      </Card>
      <AgentPanel run={selected ? tree.byId.get(selected)! : null} tree={tree} dir={dir} sessionId={sessionId} colorOf={colorOf} onSelect={onSelect} />
    </div>
  )
}

function Summary(props: { data: SessionAgents; colorOf: (m: string | null) => string; onAgent: (id: string) => void; view: View; setView: (v: View) => void }) {
  const { data, colorOf, onAgent, view, setView } = props
  const [showCost] = useSetting('cost', 'show', true)
  const [hintsOpen, setHintsOpen] = useState(false)
  const subs = data.runs.length - 1
  const usage = data.byModel.map((m) => ({ model: m.model, tokens: m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite + m.tokens.output, cost: m.tokens.costUSD }))
  const total = usage.reduce((n, u) => n + u.tokens, 0) || 1
  const saving = data.hints.reduce((n, h) => n + (h.savingUSD ?? 0), 0)
  const statuses = [
    ['running', data.running],
    ['done', data.done],
    ['failed', data.failed],
    ['stopped', data.stopped],
  ] as const
  return (
    <Card className="gap-3 py-4">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4">
        <div>
          <div className="text-2xl font-semibold tabular-nums">{subs}</div>
          <div className="text-xs text-muted-foreground">sub-agent{subs === 1 ? '' : 's'}</div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {statuses
            .filter(([, n]) => n > 0)
            .map(([s, n]) => (
              <span key={s} className="inline-flex items-center gap-1.5">
                <span className={cn('size-2 rounded-full', STATUS_DOT[s], s === 'running' && 'animate-pulse')} />
                <span className="tabular-nums">{n}</span>
                <span className="text-muted-foreground">{s}</span>
              </span>
            ))}
        </div>
        <div className="h-8 w-px bg-border max-sm:hidden" />
        {showCost && (
          <div>
            <div className="text-lg font-semibold tabular-nums">{usd(data.totalCostUSD)}</div>
            <div className="text-xs text-muted-foreground">session total · {usd(data.subagentsCostUSD)} in sub-agents</div>
          </div>
        )}
        <div>
          <div className="text-lg font-semibold tabular-nums">{Math.round(data.subagentsShare * 100)}%</div>
          <div className="text-xs text-muted-foreground">of tokens used by sub-agents</div>
        </div>
        <Tabs value={view} onValueChange={(v) => setView(v as View)} className="ml-auto">
          <TabsList aria-label="View">
            <TabsTrigger value="graph">
              <Network className="size-3.5" /> Graph
            </TabsTrigger>
            <TabsTrigger value="timeline">
              <GanttChart className="size-3.5" /> Timeline
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      <div className="space-y-1.5 px-4">
        <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full" role="img" aria-label="Tokens by model">
          {usage.map((u) => (
            <Tooltip key={u.model}>
              <TooltipTrigger render={<div className="h-full min-w-[3px] hover:opacity-80" style={{ flexGrow: u.tokens, background: colorOf(u.model) }} />} />
              <TooltipContent>
                {modelName(u.model)}: {formatTokens(u.tokens)} tokens ({Math.round((u.tokens / total) * 100)}%){showCost && ` · ${usd(u.cost)}`}
              </TooltipContent>
            </Tooltip>
          ))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {usage.map((u) => (
            <span key={u.model} className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm" style={{ background: colorOf(u.model) }} />
              {modelName(u.model)}
              <span className="tabular-nums">
                {Math.round((u.tokens / total) * 100)}%{showCost && ` · ${usd(u.cost)}`}
              </span>
            </span>
          ))}
        </div>
      </div>
      {data.hints.length > 0 && (
        <Collapsible open={hintsOpen} onOpenChange={setHintsOpen} className="border-t px-4 pt-3">
          <CollapsibleTrigger className="flex items-center gap-2 text-sm hover:text-primary">
            <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', hintsOpen && 'rotate-90')} />
            <Lightbulb className="size-4 text-[var(--status-idle)]" aria-hidden />
            {data.hints.length} way{data.hints.length === 1 ? '' : 's'} to spend less
            {showCost && saving > 0 && <span className="text-muted-foreground">· up to ≈ {usd(saving)}</span>}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <HintList hints={data.hints} onAgent={onAgent} className="pt-3" />
          </CollapsibleContent>
        </Collapsible>
      )}
    </Card>
  )
}
