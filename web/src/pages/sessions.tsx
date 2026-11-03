import { useQuery } from '@tanstack/react-query'
import { ChevronRight, FolderOpen, MonitorDot, Search, TerminalSquare } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { LiveBadge, SyncBadge } from '@/components/status-badges'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api, type LiveSession, type ProjectGroup } from '@/lib/api'
import { duration, formatBytes, formatCost, modelName, timeAgo } from '@/lib/format'
import { useLive } from '@/lib/live'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'

const PREVIEW_ROWS = 5

export const sessionPath = (dir: string, id: string) => `/sessions/${encodeURIComponent(dir)}/${id}`

export function useSessions() {
  const { provider, profile } = useProfile()
  return useQuery({
    queryKey: ['sessions', provider, profile?.id],
    queryFn: () => api.sessions(provider, profile!.id),
    enabled: !!profile,
    refetchInterval: 30_000,
  })
}

export function SessionsPage() {
  const { data, isLoading, error } = useSessions()
  const { live, stateOf, isLoading: liveLoading } = useLive()
  const [filter, setFilter] = useState('')

  const groups = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
    if (!data || !words.length) return data ?? []
    return data
      .map((g) => ({
        ...g,
        sessions: g.sessions.filter((s) => {
          const hay = `${s.title} ${g.path} ${s.gitBranch ?? ''} ${s.model ?? ''}`.toLowerCase()
          return words.every((w) => hay.includes(w))
        }),
      }))
      .filter((g) => g.sessions.length)
  }, [data, filter])

  const total = data?.reduce((n, g) => n + g.sessions.length, 0) ?? 0
  const sessionDirs = new Map(data?.flatMap((g) => g.sessions.map((s) => [s.id, g.dir] as const)) ?? [])

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <LivePanel live={live} loading={liveLoading} sessionDirs={sessionDirs} />

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by title, project, branch…" className="pl-8" />
        </div>
        <span className="text-sm text-muted-foreground">
          {total} sessions in {data?.length ?? 0} projects · <kbd className="rounded border px-1 text-xs">⌘K</kbd> searches inside conversations
        </span>
      </div>

      {isLoading && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Reading your sessions… the first time can take a few seconds.</p>
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && !groups.length && (
        <p className="py-10 text-center text-sm text-muted-foreground">{filter ? 'No sessions match this filter.' : 'No sessions yet. Start `claude` in a project folder.'}</p>
      )}
      {groups.map((g) => (
        <ProjectCard key={g.dir} group={g} stateOf={stateOf} expanded={!!filter} />
      ))}
    </div>
  )
}

function LivePanel({ live, loading, sessionDirs }: { live: LiveSession[]; loading: boolean; sessionDirs: Map<string, string> }) {
  const open = live.filter((l) => l.status !== 'stale')
  const stale = live.length - open.length
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <MonitorDot className="size-4 text-primary" />
          Open now
        </CardTitle>
        <CardDescription>
          {loading
            ? 'Checking which sessions are open…'
            : open.length
              ? `${open.length} Claude session${open.length === 1 ? '' : 's'} running on this machine`
              : 'No Claude sessions are open on this machine.'}
          {stale > 0 && ` · ${stale} left behind by a closed or crashed Claude`}
        </CardDescription>
      </CardHeader>
      {live.length > 0 && (
        <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {live.map((l) => {
            const dir = sessionDirs.get(l.sessionId)
            const body = (
              <div className={cn('rounded-lg border p-3 transition-colors', dir && 'hover:border-primary/40 hover:bg-accent/40', l.status === 'stale' && 'opacity-70')}>
                <div className="flex items-center gap-2">
                  <LiveBadge state={l.status} />
                  <span className="truncate text-sm font-medium">{l.name ?? l.sessionId.slice(0, 8)}</span>
                </div>
                <div className="mt-2 truncate text-xs text-muted-foreground">{l.cwd ?? '—'}</div>
                <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                  {l.kind === 'bg' ? <MonitorDot className="size-3.5" /> : <TerminalSquare className="size-3.5" />}
                  {l.kind === 'bg' ? 'Background' : 'Terminal'} · open {duration(l.startedAt)} · active {timeAgo(l.statusUpdatedAt)}
                </div>
              </div>
            )
            return dir ? (
              <Link key={`${l.pid}-${l.sessionId}`} to={sessionPath(dir, l.sessionId)}>
                {body}
              </Link>
            ) : (
              <div key={`${l.pid}-${l.sessionId}`}>{body}</div>
            )
          })}
        </CardContent>
      )}
    </Card>
  )
}

function ProjectCard({ group, stateOf, expanded }: { group: ProjectGroup; stateOf: ReturnType<typeof useLive>['stateOf']; expanded: boolean }) {
  const [open, setOpen] = useState(true)
  const [showAll, setShowAll] = useState(false)
  const navigate = useNavigate()
  const name = group.path.split('/').filter(Boolean).pop() ?? group.path
  const rows = showAll || expanded ? group.sessions : group.sessions.slice(0, PREVIEW_ROWS)
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <Card className="gap-0 py-0">
        <CollapsibleTrigger className="flex w-full items-center gap-3 px-4 py-3 text-left">
          <ChevronRight className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <FolderOpen className="size-4 text-primary" />
          <div className="min-w-0">
            <div className="font-medium">{name}</div>
            <div className="truncate text-xs text-muted-foreground">
              {group.path}
              {group.pathGuessed && ' (guessed from folder name)'}
            </div>
          </div>
          <span className="ml-auto text-sm text-muted-foreground">{group.sessions.length}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Session</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last active</TableHead>
                <TableHead className="text-right">Prompts</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Size</TableHead>
                <TableHead className="pr-4">Sync</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((s) => (
                <TableRow key={s.id} className="cursor-pointer" onClick={() => navigate(sessionPath(group.dir, s.id))}>
                  <TableCell className="max-w-[22rem] pl-4">
                    <div className="truncate font-medium">{s.title}</div>
                    {s.gitBranch && s.gitBranch !== 'HEAD' && <div className="truncate text-xs text-muted-foreground">{s.gitBranch}</div>}
                  </TableCell>
                  <TableCell>
                    <LiveBadge state={stateOf(s.id)} />
                  </TableCell>
                  <TableCell className="text-muted-foreground">{timeAgo(s.lastAt)}</TableCell>
                  <TableCell className="text-right tabular-nums">{s.prompts}</TableCell>
                  <TableCell className="text-muted-foreground">{modelName(s.model)}</TableCell>
                  <TableCell className="text-right text-muted-foreground tabular-nums">{formatCost(s.costUSD)}</TableCell>
                  <TableCell className="text-right text-muted-foreground tabular-nums">{formatBytes(s.size)}</TableCell>
                  <TableCell className="pr-4">
                    <SyncBadge />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {!expanded && group.sessions.length > PREVIEW_ROWS && (
            <div className="border-t px-4 py-2">
              <Button variant="ghost" size="sm" onClick={() => setShowAll(!showAll)}>
                {showAll ? 'Show fewer' : `Show all ${group.sessions.length}`}
              </Button>
            </div>
          )}
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}
