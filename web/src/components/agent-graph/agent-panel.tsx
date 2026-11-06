import { ArrowUpRight, ChevronRight, CornerLeftUp, Lightbulb, Wrench } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ContextChart } from '@/components/context-chart'
import { ContextMeter } from '@/components/context-meter'
import { toolLabel } from '@/components/tool-usage'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import type { AgentHint, AgentRun } from '@/lib/api'
import { formatDate, formatTokens, modelName } from '@/lib/format'
import { useSetting } from '@/lib/settings'
import { cn } from '@/lib/utils'
import { StatusLine } from './agent-node'
import { usd } from './colors'
import { sessionAgentPath } from './paths'
import type { AgentTree } from './tree'

/** "45 s", "3 min 20 s", "1 h 5 min" */
export function formatDuration(ms: number | null): string {
  if (ms == null) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

interface Props {
  run: AgentRun | null
  tree: AgentTree
  dir: string
  sessionId: string
  colorOf: (model: string | null) => string
  onSelect: (id: string | null) => void
}

/** Right-hand panel with everything about one agent; the graph stays usable beside it. */
export function AgentPanel({ run, tree, dir, sessionId, colorOf, onSelect }: Props) {
  return (
    <Sheet open={!!run} onOpenChange={(o) => !o && onSelect(null)} modal={false} disablePointerDismissal>
      <SheetContent side="right" overlay={false} className="w-full gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        {run && <PanelBody run={run} tree={tree} dir={dir} sessionId={sessionId} colorOf={colorOf} onSelect={onSelect} />}
      </SheetContent>
    </Sheet>
  )
}

function PanelBody({ run, tree, dir, sessionId, colorOf, onSelect }: Props & { run: AgentRun }) {
  const [showCost] = useSetting('cost', 'show', true)
  const isRoot = run.id === tree.root
  const t = run.totals
  const parent = run.parentId && tree.byId.has(run.parentId) ? run.parentId : isRoot ? null : tree.root
  const below = tree.below.get(run.id)
  return (
    <>
      <SheetHeader className="gap-2 border-b pr-12">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{isRoot ? 'Main conversation' : (run.type ?? 'agent')}</Badge>
          {run.background && <Badge variant="outline">background</Badge>}
          <StatusLine run={run} className="ml-1" />
        </div>
        <SheetTitle className="text-base leading-snug">{run.description || 'Untitled task'}</SheetTitle>
        <SheetDescription className="flex flex-wrap gap-1.5">
          {run.models.map((m) => (
            <span key={m.model} className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs text-foreground">
              <span className="size-2 rounded-sm" style={{ background: colorOf(m.model) }} />
              {modelName(m.model)}
              {showCost && run.models.length > 1 && <span className="text-muted-foreground tabular-nums">{usd(m.tokens.costUSD)}</span>}
            </span>
          ))}
        </SheetDescription>
      </SheetHeader>

      <div className="space-y-5 p-4">
        <div className="flex flex-wrap gap-2">
          {isRoot ? (
            <Button size="sm" render={<Link to={`/sessions/${encodeURIComponent(dir)}/${sessionId}`} />}>
              Open conversation <ArrowUpRight className="size-3.5" />
            </Button>
          ) : (
            <Button size="sm" render={<Link to={sessionAgentPath(dir, sessionId, run.id)} />}>
              Open conversation <ArrowUpRight className="size-3.5" />
            </Button>
          )}
          {parent && (
            <Button size="sm" variant="outline" onClick={() => onSelect(parent)}>
              <CornerLeftUp className="size-3.5" /> Select parent
            </Button>
          )}
        </div>

        <Section title="Time">
          <Grid
            single
            rows={[
              ['Started', run.startedAt ? formatDate(run.startedAt) : '—'],
              ['Ended', run.status === 'running' ? 'still running' : run.endedAt ? formatDate(run.endedAt) : '—'],
              ['Duration', run.status === 'running' && run.startedAt ? formatDuration(Date.now() - run.startedAt) : formatDuration(run.durationMs)],
              ...(below?.count ? ([['Agents below', `${below.count}${showCost ? ` · ${usd(below.costUSD)}` : ''}`]] as [string, string][]) : []),
            ]}
          />
        </Section>

        <Section title="Tokens">
          <Grid
            rows={[
              ['Input', formatTokens(t.input)],
              ['Cache read', formatTokens(t.cacheRead)],
              ['Cache write', formatTokens(t.cacheWrite)],
              ['Output', formatTokens(t.output)],
              ...(showCost ? ([['Est. cost', t.unpriced && !t.costUSD ? '—' : usd(t.costUSD)]] as [string, string][]) : []),
              ['Sent back', run.sentBack == null ? '—' : `≈ ${formatTokens(run.sentBack)} tokens`],
              ['Replies', String(t.replies)],
            ]}
          />
        </Section>

        <Section title="Context">
          <ContextMeter context={run.context} />
          <p className="text-xs text-muted-foreground">
            Peak {formatTokens(run.context.peak)} · last {formatTokens(run.context.tokens)} · window {formatTokens(run.context.window)}
            {run.context.compactions > 0 && ` · compacted ${run.context.compactions}×`}
          </p>
          {run.contextSeries.length > 1 && <ContextChart points={run.contextSeries} compactions={[]} window={run.context.window} />}
        </Section>

        {run.toolTop.length > 0 && (
          <Section title={`Tools · ${run.tools} call${run.tools === 1 ? '' : 's'}`}>
            <ToolBars tools={run.toolTop} />
          </Section>
        )}

        {run.hints.length > 0 && (
          <Section title="Ways to spend less">
            <HintList hints={run.hints} />
          </Section>
        )}

        {run.promptPreview && <PromptPreview text={run.promptPreview} />}
      </div>
    </>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </section>
  )
}

function Grid({ rows, single }: { rows: [string, string][]; single?: boolean }) {
  return (
    <dl className={cn('grid gap-x-4 gap-y-1.5 text-sm', single ? 'grid-cols-1' : 'grid-cols-2')}>
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-baseline justify-between gap-2 border-b border-dashed pb-1">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="truncate text-right tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function ToolBars({ tools }: { tools: { name: string; count: number }[] }) {
  const max = tools[0]?.count || 1
  return (
    <ul className="space-y-1.5">
      {tools.map((t) => (
        <li key={t.name} className="space-y-1">
          <div className="flex items-baseline gap-2 text-xs">
            <Wrench className="size-3 shrink-0 text-muted-foreground" />
            <span className="truncate font-mono">{toolLabel(t.name)}</span>
            <span className="ml-auto tabular-nums">{t.count}</span>
          </div>
          <div className="h-1 rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary/70" style={{ width: `${(t.count / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  )
}

export function HintList({ hints, className, onAgent }: { hints: AgentHint[]; className?: string; onAgent?: (id: string) => void }) {
  const [showCost] = useSetting('cost', 'show', true)
  return (
    <ul className={cn('space-y-2', className)}>
      {hints.map((h, i) => (
        <li key={`${h.kind}-${i}`} className="flex gap-2.5 rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_30%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_6%,transparent)] p-2.5 text-sm">
          <Lightbulb className="mt-0.5 size-4 shrink-0 text-[var(--status-idle)]" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1">
            <p>{h.message}</p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {showCost && h.savingUSD != null && h.savingUSD > 0 && <span className="font-medium text-foreground">Save ≈ {usd(h.savingUSD)}</span>}
              {onAgent && h.agentIds.length > 0 && (
                <button type="button" className="text-primary hover:underline" onClick={() => onAgent(h.agentIds[0])}>
                  Show {h.agentIds.length > 1 ? `${h.agentIds.length} agents` : 'agent'}
                </button>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  )
}

function PromptPreview({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase hover:text-foreground">
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        Task prompt
        <span className="font-normal tracking-normal normal-case">(secrets removed)</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs whitespace-pre-wrap break-words">{text}</pre>
      </CollapsibleContent>
    </Collapsible>
  )
}
