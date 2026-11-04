import { useQuery } from '@tanstack/react-query'
import { ArrowDownWideNarrow, ArrowLeft, ArrowUpNarrowWide, Brain, ChevronRight, Copy, Eye, Info, Search, User, Wrench, XCircle } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { ContextChart } from '@/components/context-chart'
import { ContextMeter } from '@/components/context-meter'
import { Markdown } from '@/components/markdown'
import { SessionTools } from '@/components/tool-usage'
import { OpenInMenu } from '@/components/open-in-menu'
import { LiveBadge, SyncBadge } from '@/components/status-badges'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type SessionItem } from '@/lib/api'
import { formatBytes, formatDate, formatTokens, formatUSD, modelName, timeAgo } from '@/lib/format'
import { useLive } from '@/lib/live'
import { useProfile } from '@/lib/profile-context'
import { useLiveStream, useRemoteLive } from '@/lib/remote-live'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export function SessionPage() {
  const { dir = '', id = '' } = useParams()
  const [params] = useSearchParams()
  const deviceParam = params.get('device') ?? undefined
  const { provider, profile } = useProfile()
  const { stateOf } = useLive()
  // open on another device: the conversation comes live from its tail file in the cloud folder, view only
  const remote = useRemoteLive()
  const entry = remote.sessions.find((r) => r.sessionId === id && (!deviceParam || r.device.id === deviceParam))
  const liveMode = !!entry || !!deviceParam
  const stream = useLiveStream(id, entry?.device.id ?? deviceParam, liveMode)
  const [query, setQuery] = useState('')
  const [order, setOrder] = useSetting('ui', 'messageOrder', 'newest')
  const [showCost] = useSetting('cost', 'show', true)
  const { data, isLoading, error } = useQuery({
    queryKey: ['session', provider, profile?.id, dir, id],
    queryFn: () => api.session(provider, profile!.id, dir, id),
    enabled: !!profile && dir !== '_',
    refetchInterval: stateOf(id) === 'working' ? 5000 : false,
  })

  // Keep each item's position in the conversation as its key, so reordering doesn't remount items.
  const items = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const all = (liveMode ? stream.items : (data?.items ?? [])).map((item, pos) => ({ item, pos }))
    const matched = words.length
      ? all.filter(({ item: it }) => {
          const hay = (it.kind === 'tool' ? `${it.name} ${it.input} ${it.result ?? ''}` : it.kind === 'event' ? `${it.label} ${it.text ?? ''}` : it.text).toLowerCase()
          return words.every((w) => hay.includes(w))
        })
      : all
    return order === 'newest' ? matched.reverse() : matched
  }, [data, query, order, liveMode, stream.items])

  if (!profile || (isLoading && !liveMode)) return <Skeleton className="mx-auto h-64 max-w-4xl" />
  if (!data && liveMode) return <RemoteOnly stream={stream} order={order} setOrder={setOrder} query={query} setQuery={setQuery} items={items} />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message ?? 'Session not found'}</p>
  const itemCount = liveMode ? stream.items.length : data.items.length
  const thinking = liveMode ? stream.thinkingBlocks : data.thinkingBlocks

  const s = data.summary
  const projectPath = s.cwd ?? ''
  const resume = [
    projectPath && `cd ${shellQuote(projectPath)} &&`,
    !profile.isDefault && `CLAUDE_CONFIG_DIR=${shellQuote(profile.root)}`,
    `claude --resume ${s.id}`,
  ]
    .filter(Boolean)
    .join(' ')

  const copyResume = async () => {
    try {
      await navigator.clipboard.writeText(resume)
      toast.success('Resume command copied')
    } catch {
      toast.error('Could not copy. Select the command and copy it by hand.')
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Button variant="ghost" size="sm" render={<Link to="/sessions" />}>
        <ArrowLeft className="size-4" /> All sessions
      </Button>

      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold">{s.title}</h2>
              <p className="truncate text-sm text-muted-foreground">{projectPath || s.projectDir}</p>
            </div>
            {liveMode ? <RemoteBadge device={stream.device?.name ?? entry?.device.name ?? 'another device'} live={stream.live || !!entry} /> : <LiveBadge state={stateOf(s.id)} />}
            <SyncBadge sessionId={s.id} />
            {s.cwd && <OpenInMenu target={{ scope: 'project', value: s.cwd }} path={s.cwd} />}
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
            <span>Started {s.startedAt ? formatDate(s.startedAt) : '—'}</span>
            <span>Last active {s.lastAt ? formatDate(s.lastAt) : '—'}</span>
            <span>{s.prompts} prompts · {s.replies} replies</span>
            <span>{modelName(s.model)}</span>
            {showCost && s.tokens.replies > 0 && <span>{formatUSD(s.tokens.costUSD)} est.</span>}
            {s.gitBranch && s.gitBranch !== 'HEAD' && <span>Branch {s.gitBranch}</span>}
            <span>{formatBytes(s.size)}</span>
          </div>
          {liveMode && <RemoteHint stream={stream} />}
          <div className="flex items-center gap-2 rounded-lg bg-muted/60 p-2 pl-3">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{resume}</code>
            <Button size="sm" variant="secondary" onClick={copyResume}>
              <Copy className="size-3.5" /> Copy
            </Button>
          </div>
        </CardContent>
      </Card>

      {s.context && !liveMode && (
        <Card>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <h3 className="font-medium">Context</h3>
              <ContextMeter context={s.context} className="max-w-sm flex-1" />
              <span className="text-xs text-muted-foreground">
                peak {formatTokens(s.context.peak)}
                {data.compactions.length > 0 &&
                  ` · compacted ${data.compactions.length}× (${data.compactions.map((c) => `${c.trigger ?? '?'}${c.before ? ` at ${formatTokens(c.before)}` : ''}`).join(', ')})`}
              </span>
            </div>
            <ContextChart points={data.context} compactions={data.compactions} window={s.context.window} />
            <p className="text-xs text-muted-foreground">
              What Claude received with each reply: the whole conversation so far, including what was read from cache. Sub-agents have their own
              context and aren't included. The window comes from the model ({modelName(s.context.model)}); settings can make Claude Code compact earlier.
            </p>
          </CardContent>
        </Card>
      )}

      {!liveMode && <SessionTools tools={data.tools} skills={data.skills} />}

      <Conversation items={items} total={itemCount} thinking={thinking} query={query} setQuery={setQuery} order={order} setOrder={setOrder} loading={liveMode && stream.loading} />
    </div>
  )
}

type Order = 'newest' | 'oldest'

function Conversation(props: {
  items: { item: SessionItem; pos: number }[]
  total: number
  thinking: number
  query: string
  setQuery: (q: string) => void
  order: Order
  setOrder: (o: Order) => void
  loading?: boolean
}) {
  const { items, total, thinking, query, setQuery, order, setOrder, loading } = props
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search in this conversation…" className="pl-8" />
        </div>
        <span className="text-sm text-muted-foreground">
          {query ? `${items.length} matches` : `${total} items`}
          {thinking > 0 && ` · ${thinking} thinking blocks hidden`}
        </span>
        <Tabs value={order} onValueChange={(v) => setOrder(v as Order)} className="ml-auto">
          <TabsList>
            <TabsTrigger value="newest">
              <ArrowDownWideNarrow className="size-3.5" /> Newest first
            </TabsTrigger>
            <TabsTrigger value="oldest">
              <ArrowUpNarrowWide className="size-3.5" /> Oldest first
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="space-y-3">
        {items.map(({ item, pos }) => (
          <Item key={pos} item={item} open={!!query} />
        ))}
        {loading && !items.length && <Skeleton className="h-24" />}
        {!loading && !items.length && <p className="py-8 text-center text-sm text-muted-foreground">{query ? 'Nothing matches.' : 'This conversation is empty.'}</p>}
      </div>
    </>
  )
}

/** "Live from <device> · view only" (or "Ended on <device>" once it has closed there). */
function RemoteBadge({ device, live }: { device: string; live: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant="outline"
            className={cn('gap-1.5 font-normal', live ? 'border-primary/40 text-primary' : 'text-muted-foreground')}
          />
        }
      >
        {live ? <span className="size-1.5 animate-pulse rounded-full bg-primary" /> : <Eye className="size-3" />}
        {live ? `Live from ${device} · view only` : `Ended on ${device} · view only`}
      </TooltipTrigger>
      <TooltipContent>
        Open on {device}. New messages appear here as your cloud app syncs them (usually 10–60 s). You can't type into it from here.
      </TooltipContent>
    </Tooltip>
  )
}

function RemoteHint({ stream }: { stream: ReturnType<typeof useLiveStream> }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground">
      <Eye className="size-3.5 text-primary" />
      <span>
        Showing the conversation as {stream.device?.name ?? 'the other device'} last wrote it to the cloud folder
        {stream.updatedAt ? ` (${timeAgo(Date.parse(stream.updatedAt))})` : ''}. Use Claude Remote Control to type into it.
      </span>
      {stream.error && <span className="text-destructive">{stream.error}</span>}
    </p>
  )
}

/** A session that exists only in the cloud folder (open on another device, never synced here): live view only. */
function RemoteOnly(props: {
  stream: ReturnType<typeof useLiveStream>
  items: { item: SessionItem; pos: number }[]
  query: string
  setQuery: (q: string) => void
  order: Order
  setOrder: (o: Order) => void
}) {
  const { stream } = props
  const where = stream.projectPath ?? stream.info.cwd
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Button variant="ghost" size="sm" render={<Link to="/sessions" />}>
        <ArrowLeft className="size-4" /> All sessions
      </Button>
      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold">{stream.info.title ?? (stream.loading ? 'Loading…' : 'Untitled session')}</h2>
              <p className="truncate text-sm text-muted-foreground">{where ?? '—'}</p>
            </div>
            <RemoteBadge device={stream.device?.name ?? 'another device'} live={stream.live} />
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
            <span>Started {stream.info.startedAt ? formatDate(stream.info.startedAt) : '—'}</span>
            <span>Last message {stream.info.lastAt ? formatDate(stream.info.lastAt) : '—'}</span>
            {stream.info.model && <span>{modelName(stream.info.model)}</span>}
            <span>Not on this computer yet: it syncs here once it has ended on {stream.device?.name ?? 'the other device'}.</span>
          </div>
          <RemoteHint stream={stream} />
        </CardContent>
      </Card>
      <Conversation {...props} total={stream.items.length} thinking={stream.thinkingBlocks} loading={stream.loading} />
    </div>
  )
}

function Item({ item, open }: { item: SessionItem; open: boolean }) {
  switch (item.kind) {
    case 'prompt':
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl rounded-br-md bg-primary/10 px-4 py-2.5">
            <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <User className="size-3" /> You {item.at && `· ${formatDate(item.at)}`}
            </div>
            {item.command ? <code className="font-mono text-sm">{item.text}</code> : <p className="text-sm whitespace-pre-wrap break-words">{item.text}</p>}
          </div>
        </div>
      )
    case 'text':
      return (
        <div className="max-w-[92%] rounded-2xl rounded-bl-md border bg-card px-4 py-3">
          <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Brain className="size-3 text-primary" /> Claude {item.model && `· ${modelName(item.model)}`}
          </div>
          <Markdown>{item.text}</Markdown>
        </div>
      )
    case 'tool':
      return <ToolItem item={item} open={open} />
    case 'event':
      return (
        <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
          <div className="h-px flex-1 bg-border" />
          <Info className="size-3" />
          <span>{item.label}</span>
          {item.text && <span className="max-w-[50%] truncate">· {item.text}</span>}
          <div className="h-px flex-1 bg-border" />
        </div>
      )
  }
}

function ToolItem({ item, open }: { item: Extract<SessionItem, { kind: 'tool' }>; open: boolean }) {
  const [isOpen, setOpen] = useState(open)
  // JSON inputs start with "{"; show them squashed onto one line instead.
  const firstLine = item.input.startsWith('{') ? item.input.replace(/\s+/g, ' ').slice(0, 300) : item.input.split('\n')[0]
  return (
    <Collapsible open={isOpen || open} onOpenChange={setOpen} className="ml-4">
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent">
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', (isOpen || open) && 'rotate-90')} />
        <Wrench className="size-3.5 shrink-0 text-primary" />
        <Badge variant="secondary" className="shrink-0 font-mono font-normal">
          {item.name}
        </Badge>
        <span className="truncate font-mono text-muted-foreground">{firstLine}</span>
        {item.isError && <XCircle className="ml-auto size-3.5 shrink-0 text-destructive" />}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 py-2 pl-8">
        <pre className="max-h-80 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs whitespace-pre-wrap break-words">{item.input}</pre>
        {item.result != null && (
          <pre className={cn('max-h-80 overflow-auto rounded-lg border p-3 font-mono text-xs whitespace-pre-wrap break-words', item.isError && 'border-destructive/40 text-destructive')}>
            {item.result || '(no output)'}
          </pre>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
