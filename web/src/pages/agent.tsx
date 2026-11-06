import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Network } from 'lucide-react'
import { Fragment, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { StatusLine } from '@/components/agent-graph/agent-node'
import { formatDuration } from '@/components/agent-graph/agent-panel'
import { modelColors, usd } from '@/components/agent-graph/colors'
import { sessionAgentPath, sessionAgentsTab } from '@/components/agent-graph/paths'
import { ancestors, buildTree } from '@/components/agent-graph/tree'
import { useAgentLinks, useSessionAgents } from '@/components/agent-graph/use-agents'
import { ContextMeter } from '@/components/context-meter'
import { AgentLinks, Conversation, useConversationItems } from '@/components/conversation'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { formatDate, formatTokens, modelName } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { useSetting } from '@/lib/settings'

/** One sub-agent's conversation, read-only, rendered like the session's. */
export function AgentPage() {
  const { dir = '', id = '', agentId = '' } = useParams()
  const { provider, profile } = useProfile()
  const [query, setQuery] = useState('')
  const [order, setOrder] = useSetting('ui', 'messageOrder', 'newest')
  const [showCost] = useSetting('cost', 'show', true)
  const agents = useSessionAgents(dir, id)
  const running = agents.data?.runs.find((r) => r.id === agentId)?.status === 'running'
  const { data, isLoading, error } = useQuery({
    queryKey: ['agent-conversation', provider, profile?.id, dir, id, agentId],
    queryFn: () => api.agentConversation(provider, profile!.id, dir, id, agentId),
    enabled: !!profile,
    refetchInterval: running ? 4000 : false,
  })
  const items = useConversationItems(data?.items ?? EMPTY, query, order)
  const links = useAgentLinks(agents.data, dir, id)
  const tree = useMemo(() => (agents.data ? buildTree(agents.data.runs) : null), [agents.data])
  const colorOf = useMemo(() => modelColors(agents.data?.byModel.map((m) => m.model) ?? []), [agents.data])

  if (!profile || isLoading) return <Skeleton className="mx-auto h-64 max-w-4xl" />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message ?? 'Agent not found'}</p>

  const r = data.run
  const chain = tree ? [...ancestors(tree, r.id)].reverse() : []
  const t = r.totals
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1 text-sm text-muted-foreground">
        <Link to="/sessions" className="hover:text-foreground">
          Sessions
        </Link>
        {chain.map((a) => {
          const run = tree!.byId.get(a)!
          const isRoot = a === tree!.root
          return (
            <Fragment key={a}>
              <ChevronRight className="size-3.5 shrink-0" />
              <Link
                to={isRoot ? `/sessions/${encodeURIComponent(dir)}/${id}` : sessionAgentPath(dir, id, a)}
                className="max-w-56 truncate hover:text-foreground"
                title={run.description}
              >
                {run.description || (isRoot ? 'Session' : 'agent')}
              </Link>
            </Fragment>
          )
        })}
        <ChevronRight className="size-3.5 shrink-0" />
        <span className="max-w-72 truncate text-foreground" aria-current="page">
          {r.description}
        </span>
      </nav>

      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary">{r.type ?? 'agent'}</Badge>
                {r.background && <Badge variant="outline">background</Badge>}
                <StatusLine run={r} className="ml-1" />
              </div>
              <h2 className="text-lg font-semibold">{r.description || 'Untitled task'}</h2>
            </div>
            <Button variant="outline" size="sm" render={<Link to={sessionAgentsTab(dir, id, r.id)} />}>
              <Network className="size-3.5" /> Back to graph
            </Button>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
            <span>Started {r.startedAt ? formatDate(r.startedAt) : '—'}</span>
            <span>{r.status === 'running' ? 'Still running' : `Took ${formatDuration(r.durationMs)}`}</span>
            <span className="flex flex-wrap items-center gap-2">
              {r.models.map((m) => (
                <span key={m.model} className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-sm" style={{ background: colorOf(m.model) }} />
                  {modelName(m.model)}
                </span>
              ))}
            </span>
            <span className="tabular-nums">
              {formatTokens(t.input + t.cacheRead + t.cacheWrite)} in · {formatTokens(t.output)} out
            </span>
            {showCost && <span className="tabular-nums">{usd(t.costUSD)} est.</span>}
            {r.sentBack != null && <span className="tabular-nums">≈ {formatTokens(r.sentBack)} sent back</span>}
            <span>
              {r.tools} tool call{r.tools === 1 ? '' : 's'}
            </span>
            {r.children > 0 && <span>{r.children} sub-agent{r.children === 1 ? '' : 's'}</span>}
          </div>
          <ContextMeter context={r.context} className="max-w-sm" />
        </CardContent>
      </Card>

      <AgentLinks.Provider value={links}>
        <Conversation items={items} total={data.items.length} thinking={0} query={query} setQuery={setQuery} order={order} setOrder={setOrder} />
      </AgentLinks.Provider>
    </div>
  )
}

const EMPTY: never[] = []
