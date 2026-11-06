import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Check, Copy, Gauge, History, MessagesSquare, Server, SquareSlash, UserCheck } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { CommandHints, CommandTable, DetailLines, followUpLine, SessionLinks, type CommandRow } from '@/components/command-costs'
import { ToolsSection } from '@/components/tool-usage'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type AccountView, type UsagePeriod, type UsageView } from '@/lib/api'
import { clockOpts, formatDate, formatTokens, formatUSD, modelName, timeAgo, timeUntil } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'
import { sessionPath } from '@/pages/sessions'

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)', 'var(--series-5)', 'var(--series-6)']
const STALE_MIN = 30 // the status line refreshes every few minutes; older than this is worth a note

export function UsagePage() {
  const { provider, profile } = useProfile()
  const { data, isLoading, error } = useQuery({
    queryKey: ['usage', provider, profile?.id],
    queryFn: () => api.usage(provider, profile!.id),
    enabled: !!profile,
    refetchInterval: 60_000,
  })
  if (isLoading)
    return (
      <div className="mx-auto max-w-6xl space-y-4">
        <p className="text-sm text-muted-foreground">Counting tokens in your conversations… the first time can take a few seconds.</p>
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message ?? 'Could not read usage'}</p>

  // Colors follow the model, in a fixed order by 30-day output, so a model keeps its color on every chart.
  const colorOf = new Map(data.models.map((m, i) => [m.model, SERIES[i] ?? 'var(--muted-foreground)']))
  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <AccountCard account={data.account} />
      <Limits limits={data.limits} account={data.account} />
      <Periods data={data} />
      <div className="grid gap-4 lg:grid-cols-5">
        <TokensChart data={data} colorOf={colorOf} />
        <ModelTable data={data} colorOf={colorOf} />
      </div>
      <ByCommand data={data} />
      <div className="grid gap-4 lg:grid-cols-2">
        <PromptsChart data={data} />
        <HoursChart hours={data.hours} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <TopSessions data={data} />
        <TopProjects data={data} />
      </div>
      <ToolsSection data={data} />
      <LongTerm data={data} />
    </div>
  )
}

// ---------- account ----------

const pct = (n: number, total: number) => `${Math.round((n / total) * 100)}%`

/** Who this profile is signed in as, where its requests go, and who actually answered in the last 30 days. */
export function AccountCard({ account }: { account: AccountView }) {
  const v = account.via30d
  const total = v.anthropic + v.vertex + v.other
  // Leave out anything that rounds to 0% (e.g. a couple of moved sessions) rather than show "0% Google Vertex AI".
  const parts = [
    [v.anthropic, 'Anthropic'],
    [v.vertex, 'Google Vertex AI'],
    [v.other, 'other'],
  ]
    .filter(([n]) => Math.round(((n as number) / total) * 100) > 0)
    .map(([n, label]) => `${pct(n as number, total)} ${label}`)
  return (
    <Card className="gap-0 py-4">
      <CardContent className="grid gap-4 text-sm sm:grid-cols-3">
        <div className="flex items-start gap-2">
          <UserCheck className="mt-0.5 size-4 shrink-0 text-primary" />
          <div>
            <div className="text-muted-foreground">Signed in</div>
            <div className="font-medium">
              {account.signedIn ? [account.plan ?? 'Claude account', account.role].filter(Boolean).join(' · ') : 'No Claude account'}
            </div>
          </div>
        </div>
        <div className="flex items-start gap-2">
          <Server className="mt-0.5 size-4 shrink-0 text-primary" />
          <div>
            <div className="text-muted-foreground">Requests go to</div>
            <div className="font-medium">
              {account.provider === 'subscription' ? 'Anthropic (subscription)' : account.providerLabel}
              {account.region && <span className="font-normal text-muted-foreground"> · region {account.region}</span>}
            </div>
            {account.signedIn && !account.hasPlanLimits && account.provider !== 'unknown' && (
              <div className="text-xs text-muted-foreground">The Claude login isn't used for requests in this profile.</div>
            )}
          </div>
        </div>
        <div className="flex items-start gap-2">
          <History className="mt-0.5 size-4 shrink-0 text-primary" />
          <div>
            <div className="text-muted-foreground">Answered by, last 30 days</div>
            <div className="font-medium">{total ? parts.join(' · ') : 'No replies yet'}</div>
            {total > 0 && <div className="text-xs text-muted-foreground">{total.toLocaleString()} replies, from their request ids</div>}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

// ---------- plan limits ----------

function statusPrompt(root: string) {
  return `Set up my Claude Code status line so it shows my plan usage, and keep a small cache file that other tools can read.

1. Write a script ${root}/usage-refresh.sh that:
   - reads this profile's Claude Code login token: on macOS from the Keychain item whose name starts with "Claude Code-credentials" (profiles with their own config folder can have a suffix; check which one this profile uses), a JSON value with the field claudeAiOauth.accessToken; on Linux from ${root}/.credentials.json (same field). Never print the token or write it to disk.
   - calls GET https://api.anthropic.com/api/oauth/usage with the headers "Authorization: Bearer <token>" and "anthropic-beta: oauth-2025-04-20".
   - writes ${root}/usage-cache.env atomically (temp file + mv) with exactly these lines:
       five_pct=<% used of the 5-hour window>
       five_reset=<when it resets, epoch seconds>
       seven_pct=<% used of the weekly limit, all models>
       seven_reset=<epoch seconds>
       scoped_pct=<% used of the weekly per-model limit, if there is one>
       scoped_reset=<epoch seconds>
       scoped_name=<that model's display name>
       fetched_at=<now, epoch seconds>
   - runs one refresh at a time (a lock) and exits quietly on any error.
2. Update my status line script to read the cache, show something like "5h 53% · 7d 34%" with the reset times, and start usage-refresh.sh in the background when the cache is older than 5 minutes.
3. This endpoint is not an official API and may change: first look at its real response and map the fields to the lines above.`
}

/**
 * Plan limit meters. `compact` (Overview) links to the Usage page for setup instead of showing the whole prompt,
 * and links its title there.
 */
export function Limits({ limits, account, compact = false }: { limits: UsageView['limits']; account: AccountView; compact?: boolean }) {
  const { profile } = useProfile()
  const [copied, setCopied] = useState(false)
  const [planLimit] = useSetting('warnings', 'planLimit', 80)
  // Only Claude subscriptions have 5-hour and weekly limits; API keys and cloud platforms are billed per use.
  if (!account.hasPlanLimits && account.provider !== 'unknown') {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Gauge className="size-4 text-primary" />
          <span className="text-sm">
            <span className="font-medium">No plan limits</span>
            <span className="text-muted-foreground">
              {' '}
              · This profile uses {account.providerLabel}, which is billed per use. There are no 5-hour or weekly session limits.
              {compact ? ' See the estimated cost on the Usage page.' : ' The costs below estimate what it is billed.'}
            </span>
          </span>
        </CardContent>
      </Card>
    )
  }
  if (!limits && compact) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Gauge className="size-4 text-primary" />
          <span className="text-sm">
            <span className="font-medium">Plan limits</span>
            <span className="text-muted-foreground"> · Not set up for this profile. Your status line can save your 5-hour and weekly usage for AgentsDotSync to show.</span>
          </span>
          <Button size="sm" variant="outline" className="ml-auto" render={<Link to="/usage" />}>
            Set it up
          </Button>
        </CardContent>
      </Card>
    )
  }
  if (!limits) {
    const prompt = statusPrompt(profile?.root ?? '~/.claude')
    const copy = async () => {
      try {
        await navigator.clipboard.writeText(prompt)
        setCopied(true)
        toast.success('Prompt copied. Paste it into Claude Code.')
        setTimeout(() => setCopied(false), 2000)
      } catch {
        toast.error('Could not copy. Select the text and copy it by hand.')
      }
    }
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Gauge className="size-4 text-primary" /> Plan limits
          </CardTitle>
          <CardDescription>
            Your 5-hour and weekly limits come from your Claude login, which AgentsDotSync never reads. Instead, it shows what your Claude Code status
            line saves in <code className="font-mono text-xs">usage-cache.env</code>. This profile doesn't have one yet. Copy this prompt into Claude Code
            (in this profile) and it will set one up. Plan limits only apply to Pro and Max plans, not to API keys, Vertex or Bedrock.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <pre className="max-h-64 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs whitespace-pre-wrap">{prompt}</pre>
          <Button onClick={copy} className="gap-1.5">
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />} Copy prompt
          </Button>
        </CardContent>
      </Card>
    )
  }
  const stale = limits.fetchedAt !== null && Date.now() - limits.fetchedAt > STALE_MIN * 60_000
  const empty = limits.windows.every((w) => w.pct === null)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Gauge className="size-4 text-primary" />
          {compact ? (
            <Link to="/usage" className="hover:text-primary">
              Plan limits
            </Link>
          ) : (
            'Plan limits'
          )}
        </CardTitle>
        <CardDescription>
          From your status line, updated {timeAgo(limits.fetchedAt)}.
          {stale && ' It refreshes while Claude Code is open, so this may be out of date.'}
        </CardDescription>
      </CardHeader>
      {empty && (
        <CardContent>
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            The file <code className="font-mono text-xs">{limits.file}</code> exists but has no numbers yet. Your status line fills it in while Claude
            Code is open.
          </p>
        </CardContent>
      )}
      <CardContent className={cn('grid gap-6 sm:grid-cols-3', empty && 'hidden')}>
        {limits.windows.map((w) => {
          // A window whose reset time has passed has started over; the saved % is from before the reset.
          const reset = w.resetsAt !== null && w.resetsAt <= Date.now()
          const pct = reset ? 0 : (w.pct ?? 0)
          const high = !reset && pct >= planLimit
          return (
            <div key={w.id} className="space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm text-muted-foreground">{w.label}</span>
                <span className={cn('text-2xl font-semibold tabular-nums', reset && 'text-muted-foreground')}>
                  {w.pct === null || reset ? '—' : `${Math.round(pct)}%`}
                </span>
              </div>
              <div className="h-2 rounded-full bg-muted" role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={w.label}>
                <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, Math.max(pct > 0 ? 1 : 0, pct))}%` }} />
              </div>
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {high && (
                  <span className="flex items-center gap-1 text-foreground">
                    <AlertTriangle className="size-3.5 text-[var(--status-idle)]" /> Close to the limit ·
                  </span>
                )}
                {reset ? (
                  <span>Reset {timeAgo(w.resetsAt)}, waiting for a fresh reading from your status line</span>
                ) : w.resetsAt ? (
                  <>
                    resets {timeUntil(w.resetsAt)}
                    <span>({new Date(w.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', ...clockOpts() })})</span>
                  </>
                ) : (
                  <span>No reset time</span>
                )}
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

// ---------- totals ----------

function Periods({ data }: { data: UsageView }) {
  const [p, setP] = useSetting('ui', 'usagePeriod', 'today')
  const [showCost] = useSetting('cost', 'show', true)
  const v: UsagePeriod = data[p]
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={p} onValueChange={(x) => setP(x as typeof p)}>
          <TabsList>
            <TabsTrigger value="today">Today</TabsTrigger>
            <TabsTrigger value="week">7 days</TabsTrigger>
            <TabsTrigger value="month">30 days</TabsTrigger>
          </TabsList>
        </Tabs>
        <span className="text-xs text-muted-foreground">Tokens include sub-agents. Prompts are what you typed.</span>
      </div>
      <div className={cn('grid gap-4 sm:grid-cols-2 lg:grid-cols-3', showCost ? 'xl:grid-cols-6' : 'xl:grid-cols-5')}>
        {showCost && <Stat label="Estimated cost" value={formatUSD(v.tokens.costUSD)} note={v.tokens.unpriced ? `${v.tokens.unpriced} replies not priced` : 'at API list prices'} />}
        <Stat label="Prompts" value={v.prompts.toLocaleString()} />
        <Stat label="Sessions" value={String(v.sessions)} note="with activity" />
        <Stat label="Output tokens" value={formatTokens(v.tokens.output)} note={`${v.tokens.replies.toLocaleString()} replies`} />
        <Stat label="Input tokens" value={formatTokens(v.tokens.input + v.tokens.cacheRead + v.tokens.cacheWrite)} note={`${formatTokens(v.tokens.cacheRead)} read from cache`} />
        <Stat label="Most used model" value={modelName(v.topModel)} note="by output tokens" />
      </div>
      {showCost && <CostNote account={data.account} checked={data.pricesChecked} />}
    </section>
  )
}

/** The small print under every cost on the page. */
export function CostNote({ account, checked }: { account: AccountView; checked: string }) {
  const when = new Date(`${checked}T12:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })
  return (
    <p className="text-xs text-muted-foreground">
      Costs are estimates: tokens × Anthropic's list prices (checked {when}).{' '}
      {account.provider === 'subscription'
        ? 'Your subscription is a flat fee, so this is what the same use would cost on the API, not what you pay.'
        : account.provider === 'vertex' || account.provider === 'bedrock'
          ? `${account.providerLabel} sets its own prices; regional endpoints cost about 10% more than global ones.`
          : ''}{' '}
      Discounts and taxes aren't included.
    </p>
  )
}

export function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <Card className="gap-1 py-4">
      <CardContent className="space-y-1">
        <div className="text-sm text-muted-foreground">{label}</div>
        <div className="text-2xl font-semibold tabular-nums">{value}</div>
        {note && <div className="text-xs text-muted-foreground">{note}</div>}
      </CardContent>
    </Card>
  )
}

// ---------- charts ----------

export function ChartCard({ title, description, children, className }: { title: string; description?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

const localDate = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
export const shortDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** Bars along the bottom: each column is one day (or hour); a tooltip shows the exact numbers. */
export function Columns(props: { items: { key: string; total: number; segments: { color: string; value: number }[]; tooltip: ReactNode }[]; labels: (i: number) => string | null; height?: number }) {
  const max = Math.max(1, ...props.items.map((i) => i.total))
  const h = props.height ?? 160
  const empty = props.items.every((i) => i.total === 0)
  return (
    <div className="relative">
      {empty && <div className="absolute inset-x-0 top-0 flex items-center justify-center text-sm text-muted-foreground" style={{ height: h }}>No data yet</div>}
      <div className="flex items-end gap-[3px] border-b" style={{ height: h }}>
        {props.items.map((it) => (
          <Tooltip key={it.key}>
            <TooltipTrigger render={<div className="group flex h-full min-w-0 flex-1 flex-col justify-end" />}>
              {/* Segments stack from the bottom with a 2px gap; the top end is rounded. */}
              <div className="flex flex-col-reverse gap-[2px] overflow-hidden rounded-t-[4px] group-hover:opacity-80" style={{ height: `${(it.total / max) * 100}%` }}>
                {it.segments
                  .filter((s) => s.value > 0)
                  .map((s, i) => (
                    <div key={i} style={{ background: s.color, flexGrow: s.value, minHeight: 1 }} />
                  ))}
              </div>
            </TooltipTrigger>
            <TooltipContent>{it.tooltip}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <div className="mt-1 flex gap-[3px] text-[10px] text-muted-foreground">
        {props.items.map((it, i) => (
          <div key={it.key} className="min-w-0 flex-1 overflow-visible text-center whitespace-nowrap">
            {props.labels(i)}
          </div>
        ))}
      </div>
    </div>
  )
}

export function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {items.map((i) => (
        <span key={i.label} className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: i.color }} />
          {i.label}
        </span>
      ))}
    </div>
  )
}

function TokensChart({ data, colorOf }: { data: UsageView; colorOf: Map<string, string> }) {
  const [showCost] = useSetting('cost', 'show', true)
  const models = data.models.map((m) => m.model)
  const items = data.daily.map((d) => ({
    key: d.date,
    total: Object.values(d.output).reduce((a, b) => a + b, 0),
    segments: models.map((m) => ({ color: colorOf.get(m)!, value: d.output[m] ?? 0 })),
    tooltip: (
      <div className="space-y-0.5">
        <div className="font-medium">{shortDate(d.date)}</div>
        {models.filter((m) => d.output[m]).map((m) => (
          <div key={m}>
            {modelName(m)}: {formatTokens(d.output[m])}
          </div>
        ))}
        {!Object.keys(d.output).length && <div>No replies</div>}
        {showCost && d.costUSD > 0 && <div className="pt-0.5">Est. cost {formatUSD(d.costUSD)}</div>}
      </div>
    ),
  }))
  return (
    <ChartCard className="lg:col-span-3" title="Output tokens per day, by model" description="Last 30 days, including sub-agents">
      {models.length > 1 && <Legend items={models.map((m) => ({ label: modelName(m), color: colorOf.get(m)! }))} />}
      <Columns items={items} labels={(i) => (i % 5 === 4 || i === items.length - 1 ? shortDate(data.daily[i].date) : null)} />
    </ChartCard>
  )
}

function ModelTable({ data, colorOf }: { data: UsageView; colorOf: Map<string, string> }) {
  const [showCost] = useSetting('cost', 'show', true)
  const total = data.models.reduce((n, m) => n + m.output, 0) || 1
  return (
    <ChartCard className="lg:col-span-2" title="Models" description="Last 30 days, by output tokens">
      {data.models.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Model</TableHead>
              <TableHead className="text-right">Output</TableHead>
              <TableHead className="text-right">Input + cache</TableHead>
              {showCost && <TableHead className="text-right">Est. cost</TableHead>}
              <TableHead className="text-right">Share</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.models.map((m) => (
              <TableRow key={m.model}>
                <TableCell>
                  <span className="flex items-center gap-2">
                    <span className="size-2.5 shrink-0 rounded-sm" style={{ background: colorOf.get(m.model) }} />
                    {modelName(m.model)}
                  </span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatTokens(m.output)}</TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">{formatTokens(m.input + m.cacheRead + m.cacheWrite)}</TableCell>
                {showCost && <TableCell className="text-right tabular-nums">{m.unpriced && !m.costUSD ? '—' : formatUSD(m.costUSD)}</TableCell>}
                <TableCell className="text-right tabular-nums">{Math.round((m.output / total) * 100)}%</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <p className="text-sm text-muted-foreground">No replies in the last 30 days.</p>
      )}
    </ChartCard>
  )
}

const PERIOD_TEXT = { today: 'Today', week: 'Last 7 days', month: 'Last 30 days' } as const

/** What each slash command, /loop, check-in and plain prompt cost, across sessions, for the chosen period. */
function ByCommand({ data }: { data: UsageView }) {
  const [p] = useSetting('ui', 'usagePeriod', 'today')
  const [showCost] = useSetting('cost', 'show', true)
  const c = data.commands?.[p]
  if (!c) return null
  const rows: CommandRow[] = c.rows.map((r) => ({
    key: r.key,
    kind: r.kind,
    label: r.label,
    sessions: r.sessions,
    turns: r.turns,
    uses: r.uses,
    runs: r.runs,
    tokensIn: r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite,
    tokensOut: r.tokens.output,
    costUSD: r.tokens.costUSD,
    agentsCostUSD: r.agentsCostUSD,
    avgCostUSD: r.avgCostPerRunUSD,
    share: r.share,
    details: (
      <div className="space-y-2">
        <DetailLines lines={[followUpLine(r.followUpTurns, r.followUpCostUSD, showCost)]} />
        <div className="text-xs font-medium text-muted-foreground">{r.sessions > r.topSessions.length ? `Top ${r.topSessions.length} of ${r.sessions} sessions` : r.sessions === 1 ? 'Session' : 'Sessions'}</div>
        <SessionLinks sessions={r.topSessions} showCost={showCost} />
      </div>
    ),
  }))
  return (
    <ChartCard
      title="By command"
      description={
        <>
          {PERIOD_TEXT[p]}, all sessions. Each turn of work is counted under what started it: a slash command (with the turns it kept going on its own),
          a <code className="font-mono text-xs">/loop</code> run, a <code className="font-mono text-xs">/goal</code> check-in, an agent finishing, or a
          prompt you typed. Sub-agents count toward the turn that launched them.{showCost && c.totalCostUSD > 0 && ` ${formatUSD(c.totalCostUSD)} in all.`}
        </>
      }
    >
      {rows.length ? (
        <div className="space-y-4">
          <CommandTable rows={rows} showSessions label="Cost by command" />
          <CommandHints hints={c.hints} linkSessions />
        </div>
      ) : (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <SquareSlash className="size-4" aria-hidden /> No turns in this period.
        </p>
      )}
    </ChartCard>
  )
}

function PromptsChart({ data }: { data: UsageView }) {
  const items = data.daily.map((d) => ({
    key: d.date,
    total: d.prompts,
    segments: [{ color: 'var(--primary)', value: d.prompts }],
    tooltip: `${shortDate(d.date)}: ${d.prompts} prompt${d.prompts === 1 ? '' : 's'}, ${d.sessions} session${d.sessions === 1 ? '' : 's'}`,
  }))
  return (
    <ChartCard title="Prompts per day" description="What you typed, last 30 days">
      <Columns items={items} height={120} labels={(i) => (i % 5 === 4 || i === items.length - 1 ? shortDate(data.daily[i].date) : null)} />
    </ChartCard>
  )
}

function HoursChart({ hours }: { hours: number[] }) {
  const peak = hours.some((n) => n > 0) ? hours.indexOf(Math.max(...hours)) : null
  const label = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric', ...clockOpts() })
  const items = hours.map((n, h) => ({
    key: String(h),
    total: n,
    segments: [{ color: 'var(--primary)', value: n }],
    tooltip: `${label(h)}: ${n.toLocaleString()} prompts`,
  }))
  return (
    <ChartCard title="When you work" description={`Prompts by hour of day, all history${peak === null ? '' : ` · busiest around ${label(peak)}`}`}>
      <Columns items={items} height={120} labels={(h) => (h % 6 === 0 ? label(h) : null)} />
    </ChartCard>
  )
}

function TopSessions({ data }: { data: UsageView }) {
  const [showCost] = useSetting('cost', 'show', true)
  return (
    <ChartCard title="Heaviest sessions" description={`Last 30 days, by output tokens${showCost ? ', with estimated cost' : ''}`}>
      <ul className="divide-y">
        {data.topSessions.map((s) => (
          <li key={s.id}>
            <Link to={sessionPath(s.projectDir, s.id)} className="flex items-center gap-3 py-2 hover:text-primary">
              <MessagesSquare className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm">{s.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {showCost && `${formatUSD(s.tokens.costUSD)} · `}{formatTokens(s.tokens.output)} out · {s.cwd?.split('/').filter(Boolean).pop()} · {s.lastAt ? shortDate(localDate(s.lastAt)) : ''}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {!data.topSessions.length && <p className="text-sm text-muted-foreground">No sessions in the last 30 days.</p>}
    </ChartCard>
  )
}

function TopProjects({ data }: { data: UsageView }) {
  const max = data.projects[0]?.prompts || 1
  return (
    <ChartCard title="Busiest projects" description="Prompts in the last 30 days">
      <ul className="space-y-2.5">
        {data.projects.map((p) => (
          <li key={p.path} className="space-y-1">
            <div className="flex items-baseline gap-2 text-sm">
              <span className="truncate" title={p.path}>
                {p.path.split('/').filter(Boolean).pop()}
              </span>
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">{p.prompts}</span>
            </div>
            <div className="h-1.5 rounded-full bg-muted">
              <div className="h-full rounded-full bg-primary" style={{ width: `${(p.prompts / max) * 100}%` }} />
            </div>
          </li>
        ))}
      </ul>
      {!data.projects.length && <p className="text-sm text-muted-foreground">No prompts in the last 30 days.</p>}
    </ChartCard>
  )
}

function LongTerm({ data }: { data: UsageView }) {
  const [showCost] = useSetting('cost', 'show', true)
  const lt = data.longTerm
  const total = useMemo(() => lt?.models.reduce((n, m) => n + m.output, 0) || 1, [lt])
  return (
    <ChartCard
      title="Before that"
      description={
        <>
          <History className="mr-1 inline size-3.5" />
          Conversations are kept about 30 days{data.tokensSince && ` (token data here starts ${shortDate(data.tokensSince)})`}. For older months, Claude
          Code keeps its own totals, refreshed when you run <code className="font-mono text-xs">/stats</code>.
        </>
      }
    >
      {lt ? (
        <div className="space-y-3">
          <p className="text-sm">
            Since {lt.firstSessionDate ? formatDate(Date.parse(lt.firstSessionDate)) : '—'}: {lt.totalSessions?.toLocaleString() ?? '—'} sessions,{' '}
            {lt.totalMessages?.toLocaleString() ?? '—'} messages{showCost && `, about ${formatUSD(lt.models.reduce((n, m) => n + m.costUSD, 0))} at API list prices`}.{' '}
            <span className={cn('text-muted-foreground')}>Last updated {lt.lastComputed ?? 'never'}.</span>
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Output</TableHead>
                <TableHead className="text-right">Input + cache</TableHead>
                {showCost && <TableHead className="text-right">Est. cost</TableHead>}
                <TableHead className="text-right">Share</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lt.models.map((m) => (
                <TableRow key={m.model}>
                  <TableCell>{modelName(m.model)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatTokens(m.output)}</TableCell>
                  <TableCell className="text-right text-muted-foreground tabular-nums">{formatTokens(m.input + m.cacheRead + m.cacheWrite)}</TableCell>
                  {showCost && <TableCell className="text-right tabular-nums">{m.unpriced ? '—' : formatUSD(m.costUSD)}</TableCell>}
                  <TableCell className="text-right tabular-nums">{Math.round((m.output / total) * 100)}%</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {showCost && (
            <p className="text-xs text-muted-foreground">Estimated the same way as above. Claude's totals don't say how long cache entries were kept, so all cache writes are priced as 5-minute writes.</p>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No Claude stats in this profile yet. Run <code className="font-mono text-xs">/stats</code> in Claude Code to create them.
        </p>
      )}
    </ChartCard>
  )
}
