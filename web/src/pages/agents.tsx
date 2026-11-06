import { useQuery } from '@tanstack/react-query'
import { Bot, Lightbulb, MessagesSquare, Network } from 'lucide-react'
import { useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { modelColors, usd } from '@/components/agent-graph/colors'
import { sessionAgentsTab } from '@/components/agent-graph/paths'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type AgentsDashboard, type AgentsPeriod } from '@/lib/api'
import { formatTokens, modelName } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { useSetting } from '@/lib/settings'
import { cn } from '@/lib/utils'
import { ChartCard, Columns, Stat, shortDate } from '@/pages/usage'

const PERIODS: { id: AgentsPeriod; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: 'all', label: 'All' },
]
const PERIOD_KEY = 'ads.agentsPeriod'
const isPeriod = (v: string | null): v is AgentsPeriod => PERIODS.some((p) => p.id === v)

/** The period from the address bar, else the last one picked in this browser (settings has no key for it). */
function usePeriod(): [AgentsPeriod, (p: AgentsPeriod) => void] {
  const [params, setParams] = useSearchParams()
  const fromUrl = params.get('period')
  let stored: string | null = null
  try {
    stored = localStorage.getItem(PERIOD_KEY)
  } catch {
    // no browser storage
  }
  const period = isPeriod(fromUrl) ? fromUrl : isPeriod(stored) ? stored : '7d'
  const set = (p: AgentsPeriod) => {
    try {
      localStorage.setItem(PERIOD_KEY, p)
    } catch {
      // no browser storage
    }
    setParams({ period: p }, { replace: true })
  }
  return [period, set]
}

export function AgentsPage() {
  const { provider, profile } = useProfile()
  const [period, setPeriod] = usePeriod()
  const [showCost] = useSetting('cost', 'show', true)
  const { data, isLoading, error, isPlaceholderData } = useQuery({
    queryKey: ['agents-dashboard', provider, profile?.id, period],
    queryFn: () => api.agentsDashboard(provider, profile!.id, period),
    enabled: !!profile,
    placeholderData: (prev) => prev,
    refetchInterval: 60_000,
  })
  const colorOf = useMemo(() => modelColors(data?.models.map((m) => m.model) ?? []), [data])

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={period} onValueChange={(v) => setPeriod(v as AgentsPeriod)}>
          <TabsList aria-label="Period">
            {PERIODS.map((p) => (
              <TabsTrigger key={p.id} value={p.id}>
                {p.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <span className="text-xs text-muted-foreground">Sub-agents your sessions started (the Agent / Task tool), at every depth.</span>
      </div>

      {isLoading && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">Reading sub-agent transcripts… the first time can take a few seconds.</p>
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      )}
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && data.runs === 0 && <Empty period={period} />}
      {data && data.runs > 0 && (
        <div className={cn('space-y-6 transition-opacity', isPlaceholderData && 'opacity-60')}>
          {data.hints.length > 0 && <Hints data={data} />}
          <div className={cn('grid gap-4 sm:grid-cols-2 lg:grid-cols-3', showCost ? 'xl:grid-cols-5' : 'xl:grid-cols-3')}>
            <Stat label="Sub-agents run" value={data.runs.toLocaleString()} note={`in ${data.sessions} session${data.sessions === 1 ? '' : 's'}`} />
            {showCost && <Stat label="Total cost" value={usd(data.costUSD)} note="estimated, at API list prices" />}
            <Stat label="Avg tokens" value={formatTokens(Math.round(data.avgTokens))} note="per sub-agent, incl. cache" />
            {showCost && <Stat label="Avg cost" value={usd(data.avgCostUSD)} note="per sub-agent" />}
            <Stat label="Avg sent back" value={data.avgSentBack == null ? '—' : `≈ ${formatTokens(Math.round(data.avgSentBack))}`} note="tokens returned to the caller" />
          </div>
          <div className="grid gap-4 lg:grid-cols-5">
            <Daily data={data} />
            <Models data={data} colorOf={colorOf} />
          </div>
          <Types data={data} />
          <div className="grid gap-4 lg:grid-cols-2">
            <Heaviest data={data} colorOf={colorOf} />
            <SessionsByCost data={data} />
          </div>
        </div>
      )}
    </div>
  )
}

function Empty({ period }: { period: AgentsPeriod }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
        <span className="grid size-12 place-items-center rounded-2xl bg-primary/10 text-primary">
          <Network className="size-6" />
        </span>
        <div className="font-medium">No sub-agents {period === 'all' ? 'yet' : 'in this period'}</div>
        <p className="max-w-md text-sm text-muted-foreground">
          When Claude hands work to a sub-agent (the Agent or Task tool, e.g. Explore or general-purpose), each run shows up here with what it cost and
          what it sent back. Open a session's Agents tab to see its graph.
        </p>
      </CardContent>
    </Card>
  )
}

function Hints({ data }: { data: AgentsDashboard }) {
  const [showCost] = useSetting('cost', 'show', true)
  const total = data.hints.reduce((n, h) => n + (h.savingUSD ?? 0), 0)
  return (
    <Card className="gap-3 border-[color-mix(in_oklch,var(--status-idle)_35%,var(--border))] py-4">
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <Lightbulb className="size-4 self-center text-[var(--status-idle)]" aria-hidden />
          <h2 className="font-medium">Ways to spend less</h2>
          {showCost && total > 0 && <span className="text-sm text-muted-foreground">up to ≈ {usd(total)} in this period</span>}
        </div>
        <ul className="divide-y">
          {data.hints.map((h, i) => (
            <li key={`${h.kind}-${i}`} className="flex items-start gap-3 py-2 text-sm">
              <span className="min-w-0 flex-1">{h.message}</span>
              {showCost && h.savingUSD != null && h.savingUSD > 0 && <span className="shrink-0 font-medium tabular-nums">≈ {usd(h.savingUSD)}</span>}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

function Daily({ data }: { data: AgentsDashboard }) {
  const [showCost] = useSetting('cost', 'show', true)
  const every = Math.max(1, Math.ceil(data.daily.length / 6))
  const items = data.daily.map((d) => ({
    key: d.date,
    total: d.runs,
    segments: [{ color: 'var(--primary)', value: d.runs }],
    tooltip: `${shortDate(d.date)}: ${d.runs} sub-agent${d.runs === 1 ? '' : 's'}${showCost && (d.costUSD ?? 0) > 0 ? ` · ${usd(d.costUSD)}` : ''}`,
  }))
  return (
    <ChartCard className="lg:col-span-3" title="Sub-agents per day" description={showCost ? 'Hover a day for its cost' : undefined}>
      {items.length ? (
        <Columns items={items} height={140} labels={(i) => (i % every === every - 1 || i === items.length - 1 ? shortDate(data.daily[i].date) : null)} />
      ) : (
        <p className="text-sm text-muted-foreground">No days to show.</p>
      )}
    </ChartCard>
  )
}

function Models({ data, colorOf }: { data: AgentsDashboard; colorOf: (m: string | null) => string }) {
  const [showCost] = useSetting('cost', 'show', true)
  const totalCost = data.models.reduce((n, m) => n + (m.costUSD ?? 0), 0) || 1
  const totalRuns = data.models.reduce((n, m) => n + m.runs, 0) || 1
  const by = (m: AgentsDashboard['models'][number]) => (showCost && m.costUSD != null ? m.costUSD / totalCost : m.runs / totalRuns)
  return (
    <ChartCard className="lg:col-span-2" title="Models used by sub-agents" description={showCost ? 'Share of sub-agent cost' : 'Share of runs'}>
      <div className="mb-4 flex h-3 gap-[2px] overflow-hidden rounded-full" role="img" aria-label="Share by model">
        {data.models.map((m) => (
          <Tooltip key={m.model}>
            <TooltipTrigger render={<div className="h-full min-w-[3px] hover:opacity-80" style={{ flexGrow: by(m), background: colorOf(m.model) }} />} />
            <TooltipContent>
              {modelName(m.model)}: {Math.round(by(m) * 100)}%
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Model</TableHead>
            <TableHead className="text-right">Runs</TableHead>
            <TableHead className="text-right">Tokens</TableHead>
            {showCost && <TableHead className="text-right">Cost</TableHead>}
            <TableHead className="text-right">Share</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.models.map((m) => (
            <TableRow key={m.model}>
              <TableCell>
                <span className="flex items-center gap-2">
                  <span className="size-2.5 shrink-0 rounded-sm" style={{ background: colorOf(m.model) }} />
                  {modelName(m.model)}
                </span>
              </TableCell>
              <TableCell className="text-right tabular-nums">{m.runs}</TableCell>
              <TableCell className="text-right text-muted-foreground tabular-nums">{formatTokens(m.tokens)}</TableCell>
              {showCost && <TableCell className="text-right tabular-nums">{usd(m.costUSD)}</TableCell>}
              <TableCell className="text-right tabular-nums">{Math.round(by(m) * 100)}%</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </ChartCard>
  )
}

function Types({ data }: { data: AgentsDashboard }) {
  const [showCost] = useSetting('cost', 'show', true)
  return (
    <ChartCard title="By agent type" description="How each kind of sub-agent behaves on average">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Type</TableHead>
            <TableHead className="text-right">Runs</TableHead>
            <TableHead className="text-right">Avg tokens</TableHead>
            {showCost && <TableHead className="text-right">Avg cost</TableHead>}
            <TableHead>Models</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.types.map((t) => (
            <TableRow key={t.type}>
              <TableCell className="font-medium">{t.type}</TableCell>
              <TableCell className="text-right tabular-nums">{t.runs}</TableCell>
              <TableCell className="text-right tabular-nums">{formatTokens(Math.round(t.avgTokens))}</TableCell>
              {showCost && <TableCell className="text-right tabular-nums">{usd(t.avgCostUSD)}</TableCell>}
              <TableCell className="text-muted-foreground">{t.models.map(modelName).join(', ')}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </ChartCard>
  )
}

function Heaviest({ data, colorOf }: { data: AgentsDashboard; colorOf: (m: string | null) => string }) {
  const [showCost] = useSetting('cost', 'show', true)
  return (
    <ChartCard title="Heaviest sub-agents" description={showCost ? 'Top 10 by cost · opens it in its session graph' : 'Top 10 · opens it in its session graph'}>
      <ul className="divide-y">
        {data.heaviest.map((a) => (
          <li key={`${a.sessionId}-${a.agentId}`}>
            <Link to={sessionAgentsTab(a.dir, a.sessionId, a.agentId)} className="group flex items-center gap-3 py-2">
              <Bot className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm group-hover:text-primary">{a.description || 'Untitled task'}</div>
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="size-2 shrink-0 rounded-sm" style={{ background: colorOf(a.model) }} />
                  <span className="shrink-0">
                    {a.type ?? 'agent'} · {modelName(a.model)}
                  </span>
                  <span className="truncate">· {a.sessionTitle}</span>
                </div>
              </div>
              <div className="shrink-0 text-right text-xs tabular-nums">
                {showCost && <div className="text-sm font-medium">{usd(a.costUSD)}</div>}
                <div className="text-muted-foreground">
                  {formatTokens(a.tokens)} tok{a.sentBack != null && ` · ≈ ${formatTokens(a.sentBack)} back`}
                </div>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </ChartCard>
  )
}

function SessionsByCost({ data }: { data: AgentsDashboard }) {
  const [showCost] = useSetting('cost', 'show', true)
  return (
    <ChartCard title={showCost ? 'Sessions where sub-agents cost most' : 'Sessions with the most sub-agent use'} description="Bar: sub-agents' share of the session's tokens">
      <ul className="divide-y">
        {data.sessionsByCost.map((s) => (
          <li key={s.sessionId}>
            <Link to={sessionAgentsTab(s.dir, s.sessionId)} className="group flex items-center gap-3 py-2">
              <MessagesSquare className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="truncate text-sm group-hover:text-primary">{s.title}</div>
                <div className="flex items-center gap-2">
                  <div className="h-1.5 flex-1 rounded-full bg-muted" role="meter" aria-valuenow={Math.round(s.share * 100)} aria-valuemin={0} aria-valuemax={100} aria-label="Sub-agents' share">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(1, s.share * 100)}%` }} />
                  </div>
                  <span className="w-9 text-right text-xs text-muted-foreground tabular-nums">{Math.round(s.share * 100)}%</span>
                </div>
              </div>
              <div className="shrink-0 text-right text-xs tabular-nums">
                {showCost && <div className="text-sm font-medium">{usd(s.subagentsCostUSD)}</div>}
                <div className="text-muted-foreground">
                  {s.runs} agent{s.runs === 1 ? '' : 's'}
                </div>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </ChartCard>
  )
}
