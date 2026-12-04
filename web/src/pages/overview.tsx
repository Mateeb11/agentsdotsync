import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, CircleDollarSign, ClipboardList, FolderX, HardDrive, MessagesSquare, MonitorDot, ServerCog, Sparkles, Unlink, HelpCircle, Clock, Undo2, UserCog, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { LiveBadge } from '@/components/status-badges'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type Category } from '@/lib/api'
import { formatBytes, formatUSD, timeAgo } from '@/lib/format'
import { useLive } from '@/lib/live'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'
import { sessionPath, useSessions } from '@/pages/sessions'
import { Limits } from '@/pages/usage'
import { useProfileAttention } from '@/lib/profiles'

const DAY = 24 * 60 * 60 * 1000
const DEFAULT_CLEANUP_DAYS = 30

const CATEGORY_LABEL: Record<Category, string> = {
  sessions: 'Sessions & history',
  config: 'Your setup',
  rebuildable: 'Rebuildable caches',
  machine: 'This machine only',
  secret: 'Secrets',
  unknown: 'Not recognized',
}

export function OverviewPage() {
  const { provider, profile } = useProfile()
  const enabled = !!profile
  const id = profile?.id ?? ''
  const sessions = useSessions()
  const [warnDays] = useSetting('warnings', 'cleanupWarningDays', 5)
  const [dismissed, setDismissed] = useSetting('dismissed', 'attention', [])
  const [showDismissed, setShowDismissed] = useState(false)
  const [showCost] = useSetting('cost', 'show', true)
  const { live } = useLive()
  const tree = useQuery({ queryKey: ['tree', provider, id, ''], queryFn: () => api.tree(provider, id), enabled })
  const skills = useQuery({ queryKey: ['skills', provider, id], queryFn: () => api.skills(provider, id), enabled })
  const plans = useQuery({ queryKey: ['plans', provider, id], queryFn: () => api.plans(provider, id), enabled })
  const config = useQuery({ queryKey: ['config', provider, id], queryFn: () => api.config(provider, id), enabled })
  const appState = useQuery({ queryKey: ['appstate', provider, id], queryFn: () => api.appState(provider, id), enabled })
  const usage = useQuery({ queryKey: ['usage', provider, id], queryFn: () => api.usage(provider, id), enabled, refetchInterval: 60_000 })
  const profileHealth = useProfileAttention()

  const groups = (sessions.data ?? []).filter((g) => g.sessions.length)
  const allSessions = groups.flatMap((g) => g.sessions).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
  const open = live.filter((l) => l.status !== 'stale')
  const working = open.filter((l) => l.status === 'working').length
  const stale = live.length - open.length

  // Disk use by category, from the top level of the profile folder.
  const byCategory = new Map<Category, number>()
  for (const e of tree.data ?? []) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.size)
  const disk = [...byCategory.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  const diskTotal = disk.reduce((n, [, b]) => n + b, 0)
  const unknownFiles = (tree.data ?? []).filter((e) => e.category === 'unknown').length

  // Claude Code removes sessions that have been inactive longer than cleanupPeriodDays.
  const cleanupSetting = config.data?.settings.find((s) => s.key === 'cleanupPeriodDays' && !s.overridden)?.value
  const cleanupDays = typeof cleanupSetting === 'number' ? cleanupSetting : DEFAULT_CLEANUP_DAYS
  const expiring = allSessions.filter((s) => s.lastAt && Date.now() - s.lastAt > (cleanupDays - warnDays) * DAY)
  const brokenSkills = (skills.data ?? []).filter((s) => s.brokenLink)
  const missingProjects = (appState.data?.projects ?? []).filter((p) => !p.exists).length
  const existingPlans = (plans.data ?? []).filter((p) => p.exists)

  // Each item has an id that changes when something new appears, so a dismissed item comes back if it gets worse.
  const warnings: { id: string; icon: ReactNode; text: ReactNode; to: string }[] = []
  if (expiring.length)
    warnings.push({
      id: `cleanup:${expiring.length}`,
      icon: <Clock className="size-4" />,
      text: `${expiring.length} session${expiring.length === 1 ? ' is' : 's are'} close to Claude's ${cleanupDays}-day cleanup and may be removed within ${warnDays} days. Sync (Phase 2) will keep a copy.`,
      to: '/sessions',
    })
  if (brokenSkills.length)
    warnings.push({
      id: `broken-skills:${brokenSkills.map((s) => s.name).join(',')}`,
      icon: <Unlink className="size-4" />,
      text: `${brokenSkills.length} skill link${brokenSkills.length === 1 ? ' is' : 's are'} broken: ${brokenSkills.map((s) => s.name).join(', ')}. Claude can't load ${brokenSkills.length === 1 ? 'it' : 'them'}.`,
      to: `/skills?skill=${encodeURIComponent(brokenSkills[0]?.relPath ?? '')}`,
    })
  if (stale)
    warnings.push({
      id: `stale:${stale}`,
      icon: <MonitorDot className="size-4" />,
      text: `${stale} session status file${stale === 1 ? ' was' : 's were'} left behind by a Claude that closed or crashed.`,
      to: '/sessions',
    })
  if (missingProjects)
    warnings.push({
      id: `missing-projects:${missingProjects}`,
      icon: <FolderX className="size-4" />,
      text: `${missingProjects} project${missingProjects === 1 ? '' : 's'} in .claude.json point to folders that no longer exist.`,
      to: '/app-state',
    })
  if (unknownFiles)
    warnings.push({
      id: `unknown-files:${unknownFiles}`,
      icon: <HelpCircle className="size-4" />,
      text: `${unknownFiles} item${unknownFiles === 1 ? '' : 's'} in the profile folder ${unknownFiles === 1 ? "isn't" : "aren't"} recognized yet.`,
      to: '/explorer',
    })

  for (const h of (profileHealth.data?.health ?? []).filter((x) => x.level !== 'ok'))
    warnings.push({ id: `profile:${h.profile ?? '-'}:${h.code}:${h.message}`, icon: <UserCog className="size-4" />, text: `${h.profile ? `Profile ${h.profile}: ` : 'Profiles: '}${h.message}`, to: '/profiles' })
  if (profileHealth.data?.adoptable)
    warnings.push({
      id: `profiles-adoptable:${profileHealth.data.adoptable}`,
      icon: <UserCog className="size-4" />,
      text: `${profileHealth.data.adoptable} hand-written Claude launcher${profileHealth.data.adoptable === 1 ? '' : 's'} in your shell can be managed on the Profiles page.`,
      to: '/profiles',
    })

  const shownWarnings = warnings.filter((w) => !dismissed.includes(w.id))
  const hiddenCount = warnings.length - shownWarnings.length

  const loading = sessions.isLoading || tree.isLoading
  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {usage.isLoading ? <Skeleton className="h-36 w-full" /> : usage.data && <Limits limits={usage.data.limits} account={usage.data.account} compact />}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <Stat to="/sessions" icon={<MessagesSquare />} label="Sessions" value={allSessions.length} note={`in ${groups.length} projects`} loading={sessions.isLoading} />
        <Stat to="/sessions" icon={<MonitorDot />} label="Open now" value={open.length} note={`${working} working`} />
        <Stat to="/skills" icon={<Sparkles />} label="Skills" value={skills.data?.length} note={`${(skills.data ?? []).filter((s) => s.isSymlink).length} linked`} loading={skills.isLoading} />
        <Stat to="/plans" icon={<ClipboardList />} label="Plans" value={existingPlans.length} note={`${(plans.data?.length ?? 0) - existingPlans.length} deleted`} loading={plans.isLoading} />
        <Stat to="/config" icon={<ServerCog />} label="MCP servers" value={config.data?.mcpServers.length} note={`${config.data?.plugins.length ?? 0} plugin${config.data?.plugins.length === 1 ? '' : 's'}`} loading={config.isLoading} />
        {/* With costs turned off in settings, the last tile shows disk use instead. */}
        {showCost ? (
          <Stat
            to="/usage"
            icon={<CircleDollarSign />}
            label="Est. cost, 30d"
            value={usage.data ? formatUSD(usage.data.month.tokens.costUSD) : undefined}
            note={usage.data ? `today ${formatUSD(usage.data.today.tokens.costUSD)} · estimate` : undefined}
            loading={usage.isLoading}
          />
        ) : (
          <Stat to="/explorer" icon={<HardDrive />} label="Disk used" value={formatBytes(diskTotal)} note={profile?.root.replace(/^\/Users\/[^/]+/, '~')} loading={tree.isLoading} />
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        <Card className="lg:col-span-3">
          <CardHeader>
            <CardTitle className="text-base">Disk use by category</CardTitle>
            <CardDescription>What the {formatBytes(diskTotal)} in this profile is made of. Phase 2 syncs "Your setup" and "Sessions".</CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <ul className="space-y-3" aria-label="Disk use by category">
                {disk.map(([cat, bytes]) => (
                  <li key={cat}>
                    <Tooltip>
                      <TooltipTrigger render={<div className="group space-y-1 rounded-md py-0.5" />}>
                        <div className="flex items-baseline gap-2 text-sm">
                          <span>{CATEGORY_LABEL[cat]}</span>
                          <span className="ml-auto text-muted-foreground tabular-nums">{formatBytes(bytes)}</span>
                        </div>
                        <div className="h-2 rounded-full bg-muted">
                          <div className="h-full rounded-full bg-primary group-hover:opacity-80" style={{ width: `${Math.max(1, (bytes / diskTotal) * 100)}%` }} />
                        </div>
                      </TooltipTrigger>
                      <TooltipContent>
                        {CATEGORY_LABEL[cat]}: {formatBytes(bytes)} ({((bytes / diskTotal) * 100).toFixed(1)}%)
                      </TooltipContent>
                    </Tooltip>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-[var(--status-idle)]" />
              Needs attention
            </CardTitle>
            <CardDescription>
              {shownWarnings.length ? `${shownWarnings.length} thing${shownWarnings.length === 1 ? '' : 's'} worth a look` : 'Nothing right now.'}
              {hiddenCount > 0 && (
                <>
                  {' · '}
                  <button type="button" className="text-primary hover:underline" onClick={() => setShowDismissed(!showDismissed)}>
                    {showDismissed ? 'hide dismissed' : `${hiddenCount} dismissed`}
                  </button>
                </>
              )}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2">
              {(showDismissed ? warnings : shownWarnings).map((w) => {
                const isDismissed = dismissed.includes(w.id)
                return (
                  <li key={w.id} className={cn('group relative', isDismissed && 'opacity-60')}>
                    <Link to={w.to} className="flex gap-2.5 rounded-lg border p-2.5 pr-9 text-sm hover:border-primary/40 hover:bg-accent/40">
                      <span className="mt-0.5 text-muted-foreground">{w.icon}</span>
                      <span>{w.text}</span>
                    </Link>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="absolute top-2 right-2 text-muted-foreground"
                      aria-label={isDismissed ? 'Show this again' : 'Dismiss'}
                      title={isDismissed ? 'Show this again' : 'Dismiss'}
                      onClick={() => setDismissed(isDismissed ? dismissed.filter((d) => d !== w.id) : [...dismissed, w.id])}
                    >
                      {isDismissed ? <Undo2 /> : <X />}
                    </Button>
                  </li>
                )
              })}
            </ul>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Open now</CardTitle>
            <CardDescription>{open.length ? `${open.length} Claude sessions running on this machine` : 'No Claude sessions are open.'}</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {open.slice(0, 6).map((l) => {
                const dir = groups.find((g) => g.sessions.some((s) => s.id === l.sessionId))?.dir
                const row = (
                  <div className="flex items-center gap-3 py-2">
                    <LiveBadge state={l.status} />
                    <span className="min-w-0 flex-1 truncate text-sm">{l.name ?? l.sessionId.slice(0, 8)}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">active {timeAgo(l.statusUpdatedAt)}</span>
                  </div>
                )
                return <li key={`${l.pid}-${l.sessionId}`}>{dir ? <Link to={sessionPath(dir, l.sessionId)} className="block hover:text-primary">{row}</Link> : row}</li>
              })}
            </ul>
            {open.length > 6 && (
              <Link to="/sessions" className="mt-2 block text-xs text-primary hover:underline">
                See all {open.length}
              </Link>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Recent sessions</CardTitle>
            <CardDescription>The conversations you touched last</CardDescription>
          </CardHeader>
          <CardContent>
            {sessions.isLoading ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <ul className="divide-y">
                {allSessions.slice(0, 6).map((s) => (
                  <li key={s.id}>
                    <Link to={sessionPath(s.projectDir, s.id)} className="flex items-center gap-3 py-2 hover:text-primary">
                      <span className="min-w-0 flex-1 truncate text-sm">{s.title}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {s.cwd?.split('/').filter(Boolean).pop()} · {timeAgo(s.lastAt)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

function Stat(props: { to: string; icon: ReactNode; label: string; value: number | string | undefined; note?: string; loading?: boolean }) {
  return (
    <Link to={props.to}>
      <Card className="h-full gap-1 py-4 transition-colors hover:border-primary/40">
        <CardContent className="space-y-1">
          <div className="flex items-center gap-2 text-sm text-muted-foreground [&_svg]:size-4 [&_svg]:text-primary">
            {props.icon}
            {props.label}
          </div>
          {props.loading ? <Skeleton className="h-7 w-16" /> : <div className="text-2xl font-semibold tabular-nums">{props.value ?? '—'}</div>}
          {props.note && <div className="truncate text-xs text-muted-foreground">{props.note}</div>}
        </CardContent>
      </Card>
    </Link>
  )
}
