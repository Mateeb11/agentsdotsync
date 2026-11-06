import { useEffect, useMemo, useRef, useState } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatTokens, modelName } from '@/lib/format'
import { useSetting } from '@/lib/settings'
import { cn } from '@/lib/utils'
import { STATUS_DOT, STATUS_LABEL, usd } from './colors'
import { formatDuration } from './agent-panel'
import { timeScale } from './time-scale'
import { mainModel, type AgentTree } from './tree'

function useNow(live: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [live])
  return now
}

/** One bar per agent on a shared clock, indented by depth in tree order. */
export function AgentTimeline({ tree, selected, onSelect, colorOf }: { tree: AgentTree; selected: string | null; onSelect: (id: string | null) => void; colorOf: (m: string | null) => string }) {
  const [showCost] = useSetting('cost', 'show', true)
  const running = tree.order.some((r) => r.status === 'running')
  const now = useNow(running)
  const rows = tree.order
  const scale = useMemo(() => {
    const starts = rows.map((r) => r.startedAt).filter((x): x is number => x != null)
    const ends = rows.map((r) => (r.status === 'running' ? now : (r.endedAt ?? r.startedAt))).filter((x): x is number => x != null)
    const t0 = starts.length ? Math.min(...starts) : now
    const t1 = Math.max(t0 + 1000, ...ends)
    // the main conversation spans everything; only sub-agents decide where the quiet stretches are
    const busy = rows
      .filter((r) => r.id !== tree.root && r.startedAt != null)
      .map((r): [number, number] => [r.startedAt!, r.status === 'running' ? now : (r.endedAt ?? r.startedAt!)])
    return timeScale(busy, t0, t1)
  }, [rows, now, tree.root])
  const pct = scale.pct

  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!selected) return
    listRef.current?.querySelector(`[data-agent="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])

  return (
    <div className="h-full overflow-auto" ref={listRef}>
      <div className="min-w-[720px]">
        <div className="sticky top-0 z-10 grid grid-cols-[260px_1fr] border-b bg-card/95 backdrop-blur">
          <div className="px-3 py-2 text-xs font-medium text-muted-foreground">Agent</div>
          <div className="relative mr-6 ml-2 h-8">
            {scale.ticks.map((t) => (
              <span key={t.t} className={cn("absolute top-2 text-[10px] whitespace-nowrap text-muted-foreground tabular-nums")} style={{ left: `${t.pct}%` }}>
                {t.label}
              </span>
            ))}
          </div>
        </div>
        <div className="relative">
          {/* tick lines and "now" behind the rows */}
          <div className="pointer-events-none absolute inset-y-0 right-6 left-[268px]" aria-hidden>
            {scale.ticks.map((t) => (
              <div key={t.t} className="absolute inset-y-0 w-px bg-border" style={{ left: `${t.pct}%` }} />
            ))}
            {scale.gaps.map((g) => (
              <div
                key={g.from}
                title={`${formatDuration(g.ms)} with no sub-agents, shortened`}
                className="absolute inset-y-0 border-x border-dashed bg-muted/50"
                style={{ left: `${g.from}%`, width: `${g.to - g.from}%` }}
              />
            ))}
            {running && <div className="absolute inset-y-0 w-px bg-[var(--status-working)]" style={{ left: `${pct(now)}%` }} />}
          </div>
          <ul role="listbox" aria-label="Agents over time">
            {rows.map((r) => {
              const d = tree.depth.get(r.id) ?? 0
              const start = r.startedAt ?? now
              const end = r.status === 'running' ? now : (r.endedAt ?? start)
              const isSel = r.id === selected
              return (
                <li
                  key={r.id}
                  data-agent={r.id}
                  role="option"
                  aria-selected={isSel}
                  className={cn('grid cursor-pointer grid-cols-[260px_1fr] items-center hover:bg-accent/40', isSel && 'bg-accent/60')}
                  onClick={() => onSelect(isSel ? null : r.id)}
                >
                  <div className="flex min-w-0 items-center gap-1.5 py-1 pr-2 text-xs" style={{ paddingLeft: 12 + Math.min(d, 6) * 14 }}>
                    <span className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT[r.status])} />
                    <span className={cn('truncate', isSel && 'font-medium', r.status === 'stopped' && 'text-muted-foreground')}>{r.description || 'Untitled task'}</span>
                  </div>
                  <div className="relative mr-6 ml-2 h-7">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={`${r.description}: ${STATUS_LABEL[r.status]}`}
                            className={cn(
                              'absolute top-1.5 h-4 min-w-1 rounded-[4px] transition-[box-shadow,opacity] focus-visible:outline-2 focus-visible:outline-ring',
                              r.status === 'running' && 'agent-running-bar',
                              r.status === 'stopped' && 'opacity-45',
                              r.status === 'failed' && 'ring-2 ring-destructive ring-offset-1 ring-offset-card',
                              isSel && 'ring-2 ring-primary ring-offset-1 ring-offset-card',
                            )}
                            style={{ left: `${pct(start)}%`, width: `${Math.max(0.4, pct(end) - pct(start))}%`, backgroundColor: colorOf(mainModel(r)) }}
                          />
                        }
                      />
                      <TooltipContent className="max-w-72">
                        <div className="font-medium">{r.description || 'Untitled task'}</div>
                        <div>
                          {r.type ?? (r.id === tree.root ? 'Main' : 'agent')} · {modelName(mainModel(r))} · {STATUS_LABEL[r.status]}
                        </div>
                        <div className="tabular-nums">
                          {formatDuration(end - start)} · {formatTokens(r.totals.input + r.totals.cacheRead + r.totals.cacheWrite)} in / {formatTokens(r.totals.output)} out
                          {showCost && ` · ${usd(r.totals.costUSD)}`}
                        </div>
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </div>
  )
}
