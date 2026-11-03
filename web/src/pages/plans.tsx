import { useQuery } from '@tanstack/react-query'
import { Brain, ClipboardList, FileX, FolderOpen, FolderTree, MessagesSquare } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { MarkdownDoc } from '@/components/markdown-doc'
import { OpenInMenu } from '@/components/open-in-menu'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type Plan, type PlanKind } from '@/lib/api'
import { formatBytes, formatDate, timeAgo } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { sessionPath } from '@/pages/sessions'

const projectName = (p: string | null) => p?.split('/').filter(Boolean).pop() ?? 'Unknown project'

const KIND: Record<PlanKind, { label: string; hint: string; icon: typeof ClipboardList }> = {
  'plan-mode': { label: 'Plan mode', hint: 'Saved by Claude in plan mode, in one folder for all projects.', icon: ClipboardList },
  memory: { label: 'Memory', hint: "Kept in a project's memory, so Claude reads it in later sessions.", icon: Brain },
  project: { label: 'In project', hint: 'A plan file Claude wrote into the project folder itself.', icon: FolderOpen },
}

type Filter = 'all' | PlanKind

export function PlansPage() {
  const { provider, profile } = useProfile()
  const [params, setParams] = useSearchParams()
  const [filter, setFilter] = useState<Filter>('all')
  const [showDeleted, setShowDeleted] = useState(false)
  const { data = [], isLoading, error } = useQuery({
    queryKey: ['plans', provider, profile?.id],
    queryFn: () => api.plans(provider, profile!.id),
    enabled: !!profile,
  })

  const existing = data.filter((p) => p.exists)
  const deleted = data.length - existing.length
  const shown = useMemo(() => data.filter((p) => (showDeleted || p.exists) && (filter === 'all' || p.kind === filter)), [data, filter, showDeleted])
  const count = (k: PlanKind) => (showDeleted ? data : existing).filter((p) => p.kind === k).length
  const selected = shown.find((p) => p.id === params.get('plan')) ?? shown[0]

  if (!isLoading && !error && !data.length) {
    return (
      <Card className="mx-auto max-w-xl">
        <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
          <ClipboardList className="size-8 text-primary" />
          <h2 className="font-semibold">No plans yet</h2>
          <p className="text-sm text-muted-foreground">
            Plans show up here when Claude works in plan mode (Shift+Tab), keeps a plan in a project's memory, or writes a PLAN.md into a project.
          </p>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
          <TabsList>
            <TabsTrigger value="all">All ({showDeleted ? data.length : existing.length})</TabsTrigger>
            {(Object.keys(KIND) as PlanKind[]).map((k) => (
              <TabsTrigger key={k} value={k}>
                {KIND[k].label} ({count(k)})
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {deleted > 0 && (
          <Label className="ml-auto cursor-pointer gap-2 text-sm font-normal text-muted-foreground">
            <Switch checked={showDeleted} onCheckedChange={setShowDeleted} />
            Show deleted plans ({deleted})
          </Label>
        )}
      </div>

      <div className="grid h-[calc(100vh-11rem)] gap-4 lg:grid-cols-[minmax(300px,2fr)_3fr]">
        <Card className="flex min-h-0 flex-col gap-0 py-0">
          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-1 p-2">
              {isLoading && (
                <>
                  <p className="p-2 text-xs text-muted-foreground">Looking through projects, memory and conversations…</p>
                  <Skeleton className="h-16 w-full" />
                </>
              )}
              {error && <p className="p-2 text-sm text-destructive">{(error as Error).message}</p>}
              {!isLoading && !shown.length && <p className="p-4 text-center text-sm text-muted-foreground">No plans of this kind.</p>}
              {shown.map((p) => {
                const Icon = p.exists ? KIND[p.kind].icon : FileX
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setParams({ plan: p.id })}
                    className={cn('w-full rounded-lg px-3 py-2 text-left hover:bg-accent', selected?.id === p.id && 'bg-accent text-accent-foreground')}
                  >
                    <div className="flex items-start gap-2">
                      <Icon className={cn('mt-0.5 size-4 shrink-0', p.exists ? 'text-primary' : 'text-muted-foreground')} />
                      <span className={cn('line-clamp-2 font-medium', !p.exists && 'text-muted-foreground line-through')}>{p.title}</span>
                    </div>
                    <p className="mt-0.5 truncate pl-6 text-xs text-muted-foreground">
                      {KIND[p.kind].label} · {projectName(p.project)} · {p.exists ? timeAgo(p.mtimeMs) : 'file deleted'}
                    </p>
                  </button>
                )
              })}
            </div>
          </ScrollArea>
        </Card>

        <Card className="flex min-h-0 flex-col gap-0 py-0">{selected && <PlanDetail key={selected.id} plan={selected} />}</Card>
      </div>
    </div>
  )
}

function PlanDetail({ plan }: { plan: Plan }) {
  const { provider, profile } = useProfile()
  const doc = useQuery({
    queryKey: ['plan', provider, profile?.id, plan.id],
    queryFn: () => api.plan(provider, profile!.id, plan.id),
    enabled: !!profile && plan.exists,
  })
  const kind = KIND[plan.kind]
  return (
    <>
      <CardHeader className="space-y-2 border-b py-3">
        <div className="flex items-start gap-2">
          <CardTitle className="flex-1 text-base">{plan.title}</CardTitle>
          <Tooltip>
            <TooltipTrigger render={<Badge variant="outline" className="shrink-0 gap-1 font-normal" />}>
              <kind.icon className="size-3" /> {kind.label}
            </TooltipTrigger>
            <TooltipContent>{kind.hint}</TooltipContent>
          </Tooltip>
          {plan.relPath && plan.exists && (
            <Button size="sm" variant="outline" className="gap-1.5" render={<Link to={`/explorer?path=${encodeURIComponent(plan.relPath)}`} />}>
              <FolderTree className="size-4" /> Explorer
            </Button>
          )}
          {plan.exists && <OpenInMenu target={{ scope: 'plan', value: plan.id }} path={plan.path} />}
        </div>
        <p className="truncate text-xs text-muted-foreground" title={plan.path}>
          {plan.path}
          {plan.exists && ` · ${formatBytes(plan.size)} · updated ${formatDate(plan.mtimeMs)}`}
        </p>
        <div className="flex flex-wrap gap-2">
          {plan.sessions.map((s) =>
            s.available ? (
              <Link
                key={s.id}
                to={sessionPath(s.projectDir, s.id)}
                className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs hover:border-primary/40 hover:bg-accent"
              >
                <MessagesSquare className="size-3.5 text-primary" />
                <span className="max-w-64 truncate">{s.title}</span>
                <span className="text-muted-foreground">· {projectName(s.cwd)}</span>
              </Link>
            ) : (
              <span key={s.id} className="flex items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-xs text-muted-foreground" title="Removed by Claude's 30-day cleanup">
                <MessagesSquare className="size-3.5" />
                <span className="max-w-64 truncate">{s.title}</span> · conversation removed
              </span>
            ),
          )}
          {!plan.sessions.length && <span className="text-xs text-muted-foreground">No conversation on record wrote this plan.</span>}
        </div>
      </CardHeader>
      <ScrollArea className="min-h-0 flex-1">
        <CardContent className="p-4">
          {!plan.exists && (
            <p className="rounded-lg border p-4 text-sm text-muted-foreground">
              This file no longer exists. It is listed because a conversation wrote it, so you can still find that conversation.
            </p>
          )}
          {doc.isLoading && <Skeleton className="h-48 w-full" />}
          {doc.error && <p className="text-sm text-destructive">{(doc.error as Error).message}</p>}
          {doc.data?.kind === 'markdown' && <MarkdownDoc text={doc.data.text} frontmatter={doc.data.frontmatter} truncated={doc.data.truncated} />}
        </CardContent>
      </ScrollArea>
    </>
  )
}
