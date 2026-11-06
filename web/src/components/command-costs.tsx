import { Bot, ChevronRight, CircleDashed, Goal, Keyboard, Lightbulb, MessagesSquare, Repeat, SquareSlash, type LucideIcon } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { Fragment, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Card, CardContent } from '@/components/ui/card'
import { api, type CommandGroup, type CommandHint, type CommandKind } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'
import { formatDate, formatTokens, formatUSD } from '@/lib/format'
import { useSetting } from '@/lib/settings'
import { cn } from '@/lib/utils'
import { sessionPath } from '@/pages/sessions'

/** One row of either table: a session's group or a command across sessions. Costs are null when hidden. */
export interface CommandRow {
  key: string
  kind: CommandKind
  label: string
  args?: string
  sessions?: number
  turns: number
  uses: number
  runs?: number
  tokensIn: number
  tokensOut: number
  costUSD: number | null
  agentsCostUSD: number | null
  avgCostUSD: number | null
  share: number
  details: ReactNode
}

const ICON: Record<CommandKind, LucideIcon> = {
  command: SquareSlash,
  loop: Repeat,
  'goal-checkin': Goal,
  'agent-finished': Bot,
  typed: Keyboard,
  other: CircleDashed,
}

const usd = (n: number | null | undefined) => (n == null ? '—' : formatUSD(n))
const plural = (n: number, w: string) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`

/** "Every 5 min", "Every 2 h" */
function every(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 60) return `Every ${m} min`
  const h = Math.round((m / 60) * 10) / 10
  return h < 24 ? `Every ${h} h` : `Every ${Math.round(h / 24)} days`
}

/** What a row counts: runs for loops, turns (and uses for commands) otherwise. */
function countText(r: CommandRow): string {
  if (r.kind === 'loop') return plural(r.runs ?? r.turns, 'run')
  const turns = plural(r.turns, 'turn')
  return r.kind === 'command' && r.uses > 1 ? `${turns} · ${r.uses} uses` : turns
}

const avgLabel = (kind: CommandKind) => (kind === 'loop' ? 'per run' : kind === 'command' ? 'per use' : 'per turn')

/**
 * Cost by command: label, (sessions,) turns or runs, tokens, estimated cost, cost per run, share of the total.
 * Each row opens to show its details. With costs hidden, money columns go and tokens stay.
 */
export function CommandTable({ rows, showSessions = false, label }: { rows: CommandRow[]; showSessions?: boolean; label: string }) {
  const [showCost] = useSetting('cost', 'show', true)
  const [open, setOpen] = useState<string | null>(null)
  const cols = 4 + (showSessions ? 1 : 0) + (showCost ? 2 : 0)
  return (
    <Table aria-label={label}>
      <TableHeader>
        <TableRow>
          <TableHead>Command</TableHead>
          {showSessions && <TableHead className="hidden text-right sm:table-cell">Sessions</TableHead>}
          <TableHead className="text-right">Turns</TableHead>
          <TableHead className="hidden text-right md:table-cell">Tokens in / out</TableHead>
          {showCost && <TableHead className="text-right">Est. cost</TableHead>}
          {showCost && <TableHead className="hidden text-right sm:table-cell">Average</TableHead>}
          <TableHead className="hidden w-28 text-right sm:table-cell">Share</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => {
          const Icon = ICON[r.kind]
          const isOpen = open === r.key
          const toggle = () => setOpen(isOpen ? null : r.key)
          return (
            <Fragment key={r.key}>
              <TableRow className={cn('cursor-pointer', isOpen && 'border-b-0 bg-muted/40')} onClick={toggle} data-state={isOpen ? 'open' : undefined}>
                <TableCell className="max-w-0 min-w-36 sm:min-w-56">
                  <button
                    type="button"
                    className="flex w-full min-w-0 items-start gap-2 text-left focus-visible:outline-none"
                    aria-expanded={isOpen}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggle()
                    }}
                  >
                    <ChevronRight className={cn('mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform duration-150', isOpen && 'rotate-90')} aria-hidden />
                    <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0">
                      <span className={cn('block truncate', r.label.startsWith('/') && 'font-mono text-[13px]')} title={r.label}>
                        {r.label}
                      </span>
                      {r.args && r.kind !== 'loop' && (
                        <span className="block truncate text-xs text-muted-foreground" title={r.args}>
                          {r.args}
                        </span>
                      )}
                    </span>
                  </button>
                </TableCell>
                {showSessions && <TableCell className="hidden text-right tabular-nums sm:table-cell">{r.sessions}</TableCell>}
                <TableCell className="text-right whitespace-nowrap tabular-nums">{countText(r)}</TableCell>
                <TableCell className="hidden text-right whitespace-nowrap text-muted-foreground tabular-nums md:table-cell">
                  {formatTokens(r.tokensIn)} / {formatTokens(r.tokensOut)}
                </TableCell>
                {showCost && (
                  <TableCell className="text-right whitespace-nowrap tabular-nums">
                    <div>{usd(r.costUSD)}</div>
                    {(r.agentsCostUSD ?? 0) >= 0.005 && <div className="hidden text-xs text-muted-foreground sm:block">incl. {usd(r.agentsCostUSD)} sub-agents</div>}
                  </TableCell>
                )}
                {showCost && (
                  <TableCell className="hidden text-right whitespace-nowrap tabular-nums sm:table-cell">
                    {r.avgCostUSD == null ? '—' : usd(r.avgCostUSD)}
                    <div className="text-xs text-muted-foreground">{avgLabel(r.kind)}</div>
                  </TableCell>
                )}
                <TableCell className="hidden sm:table-cell">
                  <div className="flex items-center justify-end gap-2">
                    <div className="h-1.5 w-14 rounded-full bg-muted" aria-hidden>
                      <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, Math.max(r.share > 0 ? 2 : 0, r.share * 100))}%` }} />
                    </div>
                    <span className="w-9 text-right text-xs tabular-nums">{r.share > 0 && r.share < 0.005 ? '<1%' : `${Math.round(r.share * 100)}%`}</span>
                  </div>
                </TableCell>
              </TableRow>
              {isOpen && (
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableCell colSpan={cols} className="pt-0 pb-3 pl-11 whitespace-normal">
                    {r.details}
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          )
        })}
      </TableBody>
    </Table>
  )
}

/** The rows' small print: when, how often, what it set off later. */
export function DetailLines({ lines }: { lines: (ReactNode | false | null | undefined)[] }) {
  const shown = lines.filter(Boolean)
  if (!shown.length) return null
  return (
    <ul className="space-y-1 text-xs text-muted-foreground">
      {shown.map((l, i) => (
        <li key={i}>{l}</li>
      ))}
    </ul>
  )
}

export function followUpLine(turns: number | undefined, costUSD: number | null | undefined, showCost: boolean): ReactNode {
  if (!turns) return null
  return (
    <>
      It also set off {plural(turns, 'later turn')} (agents finishing, check-ins, loop runs){showCost && costUSD != null ? <> costing ≈ <span className="text-foreground tabular-nums">{usd(costUSD)}</span></> : null}. Those are counted in their own rows.
    </>
  )
}

export function whenLine(firstAt: number | null, lastAt: number | null): ReactNode {
  if (firstAt === null) return null
  return firstAt === lastAt || lastAt === null ? `At ${formatDate(firstAt)}` : `From ${formatDate(firstAt)} to ${formatDate(lastAt)}`
}

/** Top sessions of a command across sessions, as links. */
export function SessionLinks({ sessions, showCost }: { sessions: { sessionId: string; dir: string; title: string; costUSD: number; turns: number; runs?: number }[]; showCost: boolean }) {
  return (
    <ul className="divide-y divide-border/60">
      {sessions.map((s) => (
        <li key={s.sessionId}>
          <Link to={sessionPath(s.dir, s.sessionId)} className="flex items-center gap-2 py-1.5 text-sm hover:text-primary">
            <MessagesSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{s.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {s.runs !== undefined ? plural(s.runs, 'run') : plural(s.turns, 'turn')}
              {showCost && ` · ${usd(s.costUSD)}`}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** Loop hints, in the same style as the agent hints. Amounts come from the numbers, so hidden costs stay hidden. */
export function CommandHints({ hints, className, linkSessions = false }: { hints: CommandHint[]; className?: string; linkSessions?: boolean }) {
  const [showCost] = useSetting('cost', 'show', true)
  if (!hints.length) return null
  return (
    <ul className={cn('space-y-2', className)}>
      {hints.map((h) => (
        <li key={`${h.key}-${h.sessionId ?? ''}`} className="flex gap-2.5 rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_30%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_6%,transparent)] p-2.5 text-sm">
          <Lightbulb className="mt-0.5 size-4 shrink-0 text-[var(--status-idle)]" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="break-words">{h.message}</p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {showCost && h.avgCostPerRunUSD != null && <span className="tabular-nums">≈ {usd(h.avgCostPerRunUSD)} per run</span>}
              {showCost && h.savingUSD != null && h.savingUSD > 0 && <span className="font-medium text-foreground tabular-nums">Save ≈ {usd(h.savingUSD)}</span>}
              {linkSessions && h.sessionId && h.dir && (
                <Link to={sessionPath(h.dir, h.sessionId)} className="text-primary hover:underline">
                  Open session
                </Link>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  )
}

/** Cost per run (loops), per use (commands) or per turn; null when costs are hidden. */
function averageCost(g: CommandGroup): number | null {
  if (g.kind === 'loop') return g.avgCostPerRunUSD ?? null
  if (g.tokens.costUSD == null) return null
  return g.tokens.costUSD / Math.max(1, g.kind === 'command' ? g.uses : g.turns)
}

/** Session page: what each command, loop and prompt of this conversation cost, sub-agents included. */
export function SessionCommandsCard({ dir, id, working }: { dir: string; id: string; working: boolean }) {
  const { provider, profile } = useProfile()
  const [showCost] = useSetting('cost', 'show', true)
  const { data } = useQuery({
    queryKey: ['session-commands', provider, profile?.id, dir, id],
    queryFn: () => api.sessionCommands(provider, profile!.id, dir, id),
    enabled: !!profile && dir !== '_',
    refetchInterval: working ? 8000 : false,
  })
  // Only typed prompts: the session's own totals already say it all.
  if (!data || !data.groups.some((g) => g.kind !== 'typed')) return null
  const total = data.groups.reduce((n, g) => n + (g.tokens.costUSD ?? 0), 0)
  const totalTokens = data.groups.reduce((n, g) => n + g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite + g.tokens.output, 0)
  const rows: CommandRow[] = data.groups.map((g) => {
    const tokensIn = g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite
    return {
      key: g.key,
      kind: g.kind,
      label: g.label,
      args: g.args,
      turns: g.turns,
      uses: g.uses,
      runs: g.runs,
      tokensIn,
      tokensOut: g.tokens.output,
      costUSD: g.tokens.costUSD,
      agentsCostUSD: g.agentsCostUSD,
      avgCostUSD: averageCost(g),
      share: total > 0 ? (g.tokens.costUSD ?? 0) / total : totalTokens ? (tokensIn + g.tokens.output) / totalTokens : 0,
      details: (
        <DetailLines
          lines={[
            g.args && g.kind !== 'loop' && <span className="break-words text-foreground/80">{g.label} {g.args}</span>,
            g.kind === 'loop' && g.args && <span className="break-words text-foreground/80">Runs: {g.args}</span>,
            g.kind === 'loop' && (g.schedule ?? (g.intervalMs ? every(g.intervalMs) : null)),
            whenLine(g.firstAt, g.lastAt),
            g.kind === 'command' && g.turns > g.uses && `${plural(g.turns - g.uses, 'turn')} kept going without new input.`,
            showCost && (g.agentsCostUSD ?? 0) > 0 && `Sub-agents it launched: ${usd(g.agentsCostUSD)} of ${usd(g.tokens.costUSD)}.`,
            followUpLine(g.followUpTurns, g.followUpCostUSD, showCost),
          ]}
        />
      ),
    }
  })
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="font-medium">Cost by command</h3>
          <span className="text-xs text-muted-foreground">
            Each turn counted under what started it; sub-agents count toward the turn that launched them.
            {showCost && data.totalCostUSD != null && ` ${usd(data.totalCostUSD)} in all.`}
          </span>
        </div>
        <CommandTable rows={rows} label="Cost by command in this session" />
        <CommandHints hints={data.hints} />
      </CardContent>
    </Card>
  )
}
