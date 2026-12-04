import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, Copy, Eye, MessagesSquare, Network } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { SessionCommandsCard } from '@/components/command-costs'
import { ContextChart } from '@/components/context-chart'
import { ContextMeter } from '@/components/context-meter'
import { AgentLinks, Conversation, useConversationItems, type Order } from '@/components/conversation'
import { AgentsTab } from '@/components/agent-graph/agents-tab'
import { useAgentLinks, useSessionAgents } from '@/components/agent-graph/use-agents'
import { SessionTools } from '@/components/tool-usage'
import { OpenInMenu } from '@/components/open-in-menu'
import { CopyToProfileButton } from '@/components/profiles/copy-to-profile'
import { LiveBadge, SyncBadge } from '@/components/status-badges'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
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

const EMPTY: SessionItem[] = []
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export function SessionPage() {
  const { dir = '', id = '' } = useParams()
  const [params, setParams] = useSearchParams()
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
  const agents = useSessionAgents(dir, id, !liveMode, stateOf(id) === 'working')
  const hasAgents = (agents.data?.runs.length ?? 0) > 1
  const tab = hasAgents && params.get('tab') === 'agents' ? 'agents' : 'conversation'
  const agentLinks = useAgentLinks(agents.data, dir, id)

  // Keep each item's position in the conversation as its key, so reordering doesn't remount items.
  const items = useConversationItems(liveMode ? stream.items : (data?.items ?? EMPTY), query, order)

  if (!profile || (isLoading && !liveMode)) return <Skeleton className="mx-auto h-64 max-w-4xl" />
  if (!data && liveMode) return <RemoteOnly stream={stream} order={order} setOrder={setOrder} query={query} setQuery={setQuery} items={items} />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message ?? 'Session not found'}</p>
  const setTab = (t: 'conversation' | 'agents') =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        if (t === 'agents') n.set('tab', 'agents')
        else for (const k of ['tab', 'agent', 'view']) n.delete(k)
        return n
      },
      { replace: true },
    )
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
    <div className={cn('mx-auto space-y-4', tab === 'agents' ? 'max-w-7xl' : 'max-w-4xl')}>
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
            {!liveMode && <CopyToProfileButton dir={dir} id={s.id} root={profile.root} />}
          </div>
        </CardContent>
      </Card>

      {hasAgents && (
        <Tabs value={tab} onValueChange={(v) => setTab(v as 'conversation' | 'agents')}>
          <TabsList>
            <TabsTrigger value="conversation">
              <MessagesSquare className="size-3.5" /> Conversation
            </TabsTrigger>
            <TabsTrigger value="agents">
              <Network className="size-3.5" /> Agents
              <span className="rounded-full bg-muted px-1.5 text-[11px] text-muted-foreground tabular-nums">{agents.data!.runs.length - 1}</span>
              {agents.data!.running > 0 && <span className="size-1.5 animate-pulse rounded-full bg-[var(--status-working)]" aria-label="running" />}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      )}

      {tab === 'agents' && agents.data ? (
        <AgentsTab data={agents.data} dir={dir} sessionId={id} />
      ) : (
        <AgentLinks.Provider value={agentLinks}>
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

          {!liveMode && <SessionCommandsCard dir={dir} id={id} working={stateOf(id) === 'working'} />}

          {!liveMode && <SessionTools tools={data.tools} skills={data.skills} />}

          <Conversation items={items} total={itemCount} thinking={thinking} query={query} setQuery={setQuery} order={order} setOrder={setOrder} loading={liveMode && stream.loading} />
        </AgentLinks.Provider>
      )}
    </div>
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
