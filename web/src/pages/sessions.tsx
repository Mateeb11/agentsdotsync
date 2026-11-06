import { useQuery } from '@tanstack/react-query'
import { Brain, ChevronRight, Eye, FolderOpen, FolderX, History, Laptop, MonitorDot, Search, TerminalSquare } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ContextMeter } from '@/components/context-meter'
import { OpenInMenu } from '@/components/open-in-menu'
import { LiveBadge, SyncBadge } from '@/components/status-badges'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, type ContextInfo, type LiveSession, type ProjectGroup, type RemoteLiveSession } from '@/lib/api'
import { duration, formatBytes, formatUSD, modelName, timeAgo } from '@/lib/format'
import { useLive } from '@/lib/live'
import { useProfile } from '@/lib/profile-context'
import { useRemoteLive } from '@/lib/remote-live'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'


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
  const [showEmpty, setShowEmpty] = useSetting('ui', 'showEmptyProjects', false)

  const withSessions = useMemo(() => (data ?? []).filter((g) => g.sessions.length), [data])
  const empty = useMemo(() => (data ?? []).filter((g) => !g.sessions.length), [data])

  const { groups, emptyShown } = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
    const matches = (hay: string) => words.every((w) => hay.toLowerCase().includes(w))
    if (!words.length) return { groups: withSessions, emptyShown: empty }
    return {
      groups: withSessions
        .map((g) => ({ ...g, sessions: g.sessions.filter((s) => matches(`${s.title} ${g.path} ${s.gitBranch ?? ''} ${s.model ?? ''}`)) }))
        .filter((g) => g.sessions.length),
      emptyShown: empty.filter((g) => matches(g.path)),
    }
  }, [withSessions, empty, filter])

  const total = withSessions.reduce((n, g) => n + g.sessions.length, 0)
  const sessionDirs = new Map(withSessions.flatMap((g) => g.sessions.map((s) => [s.id, g.dir] as const)))
  const contexts = new Map(withSessions.flatMap((g) => g.sessions.map((s) => [s.id, s.context] as const)))
  const nothing = !groups.length && !(showEmpty && emptyShown.length)

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <LivePanel live={live} loading={liveLoading} sessionDirs={sessionDirs} contexts={contexts} />
      <RemotePanel sessionDirs={sessionDirs} />
      <EndedPanel groups={withSessions} stateOf={stateOf} loading={isLoading} />

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by title, project, branch…" className="pl-8" />
        </div>
        <span className="text-sm text-muted-foreground">
          {total} sessions in {withSessions.length} projects · <kbd className="rounded border px-1 text-xs">⌘K</kbd> searches inside conversations
        </span>
        {empty.length > 0 && (
          <Label className="ml-auto cursor-pointer gap-2 text-sm font-normal text-muted-foreground">
            <Switch checked={showEmpty} onCheckedChange={setShowEmpty} />
            Show empty projects ({empty.length})
          </Label>
        )}
      </div>

      {isLoading && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Reading your sessions… the first time can take a few seconds.</p>
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}
      {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
      {data && nothing && (
        <p className="py-10 text-center text-sm text-muted-foreground">{filter ? 'No sessions match this filter.' : 'No sessions yet. Start `claude` in a project folder.'}</p>
      )}
      {groups.map((g) => (
        <ProjectCard key={g.dir} group={g} stateOf={stateOf} expanded={!!filter} />
      ))}

      {showEmpty && emptyShown.length > 0 && (
        <section className="space-y-3 pt-2">
          <div>
            <h2 className="font-medium">Empty projects</h2>
            <p className="text-sm text-muted-foreground">
              You used Claude in these folders, but no conversations are left. Claude Code deletes conversations after 30 days
              (the <code className="font-mono text-xs">cleanupPeriodDays</code> setting). Memory files are kept.
            </p>
          </div>
          {emptyShown.map((g) => (
            <EmptyProjectCard key={g.dir} group={g} />
          ))}
        </section>
      )}
    </div>
  )
}

function EmptyProjectCard({ group }: { group: ProjectGroup }) {
  const name = group.path.split('/').filter(Boolean).pop() ?? group.path
  return (
    <Card className="gap-0 py-0">
      <div className="flex items-center gap-3 px-4 py-3">
        <FolderX className="size-4 text-muted-foreground" />
        <div className="min-w-0">
          <div className="font-medium text-muted-foreground">{name}</div>
          <div className="truncate text-xs text-muted-foreground">
            {group.path}
            {group.pathGuessed && ' (guessed from folder name)'}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {group.memoryFiles > 0 ? (
            <Badge variant="outline" className="gap-1 font-normal">
              <Brain className="size-3" /> {group.memoryFiles} memory file{group.memoryFiles === 1 ? '' : 's'}
            </Badge>
          ) : (
            <span>No memory</span>
          )}
          <span>· last used {timeAgo(group.lastAt)}</span>
        </div>
      </div>
    </Card>
  )
}

const ENDED_WINDOWS = [24, 48, 72] as const
const HOUR = 60 * 60 * 1000

/** Sessions not open on this machine whose last activity falls in the chosen window, newest first. */
function EndedPanel({ groups, stateOf, loading }: { groups: ProjectGroup[]; stateOf: ReturnType<typeof useLive>['stateOf']; loading: boolean }) {
  const [hours, setHours] = useSetting('ui', 'endedWindow', 24)
  const ended = useMemo(() => {
    const since = Date.now() - hours * HOUR
    return groups
      .flatMap((g) => g.sessions.map((s) => ({ s, dir: g.dir, project: g.path })))
      .filter(({ s }) => stateOf(s.id) === 'ended' && (s.lastAt ?? 0) >= since)
      .sort((a, b) => (b.s.lastAt ?? 0) - (a.s.lastAt ?? 0))
  }, [groups, stateOf, hours])

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start gap-3">
        <div className="space-y-1.5">
          <CardTitle className="flex items-center gap-2 text-base">
            <History className="size-4 text-primary" />
            Ended recently
          </CardTitle>
          <CardDescription>
            {loading
              ? 'Reading your sessions…'
              : ended.length
                ? `${ended.length} session${ended.length === 1 ? '' : 's'} closed in the last ${hours} hours`
                : `No sessions closed in the last ${hours} hours.`}
          </CardDescription>
        </div>
        <Tabs value={String(hours)} onValueChange={(v) => setHours(Number(v) as (typeof ENDED_WINDOWS)[number])} className="ml-auto">
          <TabsList>
            {ENDED_WINDOWS.map((h) => (
              <TabsTrigger key={h} value={String(h)}>
                {h}h
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </CardHeader>
      {ended.length > 0 && (
        <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {ended.map(({ s, dir, project }) => (
            <Link key={s.id} to={sessionPath(dir, s.id)}>
              <div className="h-full rounded-lg border p-3 transition-colors hover:border-primary/40 hover:bg-accent/40">
                <div className="flex items-center gap-2">
                  <LiveBadge state="ended" />
                  <span className="truncate text-sm font-medium">{s.title}</span>
                </div>
                <div className="mt-2 truncate text-xs text-muted-foreground">{project}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  last active {timeAgo(s.lastAt)} · {s.prompts} prompt{s.prompts === 1 ? '' : 's'} · {modelName(s.model)}
                </div>
              </div>
            </Link>
          ))}
        </CardContent>
      )}
    </Card>
  )
}

function LivePanel(props: { live: LiveSession[]; loading: boolean; sessionDirs: Map<string, string>; contexts: Map<string, ContextInfo | null> }) {
  const { live, loading, sessionDirs, contexts } = props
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
                {l.status !== 'stale' && contexts.get(l.sessionId) && <ContextMeter context={contexts.get(l.sessionId)!} className="mt-2" />}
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

/** Sessions open on other devices (their live tails in the cloud folder); each opens a view-only live view. */
function RemotePanel({ sessionDirs }: { sessionDirs: Map<string, string> }) {
  const { sessions, data } = useRemoteLive()
  if (!data?.setUp || !sessions.length) return null
  const to = (r: RemoteLiveSession) => `${sessionPath(sessionDirs.get(r.sessionId) ?? '_', r.sessionId)}?device=${r.device.id}`
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Laptop className="size-4 text-primary" />
          Open on other devices
        </CardTitle>
        <CardDescription>
          {sessions.length} session{sessions.length === 1 ? '' : 's'} open elsewhere, read through the cloud folder. View only; they sync here once they have ended.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {sessions.map((r) => (
          <Link key={`${r.device.id}-${r.sessionId}`} to={to(r)}>
            <div className="rounded-lg border p-3 transition-colors hover:border-primary/40 hover:bg-accent/40">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="gap-1.5 border-primary/40 font-normal text-primary">
                  <span className="size-1.5 animate-pulse rounded-full bg-primary" />
                  {r.device.name}
                </Badge>
                <span className="truncate text-sm font-medium">{r.title ?? r.sessionId.slice(0, 8)}</span>
              </div>
              <div className="mt-2 truncate text-xs text-muted-foreground">{r.projectPath ?? '—'}</div>
              <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Eye className="size-3.5" /> View only · written {timeAgo(Date.parse(r.updatedAt))} · {formatBytes(r.size)}
                {!sessionDirs.has(r.sessionId) && ' · not on this computer yet'}
              </div>
            </div>
          </Link>
        ))}
      </CardContent>
    </Card>
  )
}

function ProjectCard({ group, stateOf, expanded }: { group: ProjectGroup; stateOf: ReturnType<typeof useLive>['stateOf']; expanded: boolean }) {
  const [projectsOpen] = useSetting('sessions', 'projectsOpen', false)
  const [previewRows] = useSetting('sessions', 'previewRows', 5)
  const [showCost] = useSetting('cost', 'show', true)
  const [open, setOpen] = useState(projectsOpen)
  // Closed by default; while filtering, every project with matches opens so results are visible.
  const isOpen = open || expanded
  const [showAll, setShowAll] = useState(false)
  const navigate = useNavigate()
  const name = group.path.split('/').filter(Boolean).pop() ?? group.path
  const rows = showAll || expanded ? group.sessions : group.sessions.slice(0, previewRows)
  return (
    <Collapsible open={isOpen} onOpenChange={setOpen}>
      <Card className="gap-0 py-0">
        <div className="flex items-center gap-2 pr-4">
          <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left">
            <ChevronRight className={cn('size-4 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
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
          {!group.pathGuessed && <OpenInMenu target={{ scope: 'project', value: group.path }} path={group.path} />}
        </div>
        <CollapsibleContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Session</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last active</TableHead>
                <TableHead className="text-right">Prompts</TableHead>
                <TableHead>Context</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Agents</TableHead>
                {showCost && <TableHead className="text-right">Est. cost</TableHead>}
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
                  <TableCell>
                    <ContextMeter context={s.context} compact />
                  </TableCell>
                  <TableCell className="text-muted-foreground">{modelName(s.model)}</TableCell>
                  <TableCell className="text-right text-muted-foreground tabular-nums" title={s.agentCount ? `${s.agentCount} sub-agent${s.agentCount === 1 ? '' : 's'}` : undefined}>
                    {s.agentCount ? s.agentCount : '—'}
                  </TableCell>
                  {showCost && <TableCell className="text-right text-muted-foreground tabular-nums">{s.tokens.replies ? formatUSD(s.tokens.costUSD) : '—'}</TableCell>}
                  <TableCell className="text-right text-muted-foreground tabular-nums">{formatBytes(s.size)}</TableCell>
                  <TableCell className="pr-4">
                    <SyncBadge sessionId={s.id} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {!expanded && group.sessions.length > previewRows && (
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
