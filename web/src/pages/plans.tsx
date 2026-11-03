import { useQuery } from '@tanstack/react-query'
import { ClipboardList, FolderOpen, MessagesSquare } from 'lucide-react'
import { useSearchParams, Link } from 'react-router-dom'
import { MarkdownDoc } from '@/components/markdown-doc'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { api, type Plan } from '@/lib/api'
import { formatBytes, formatDate, timeAgo } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { sessionPath } from '@/pages/sessions'

const projectName = (p: string | null) => p?.split('/').filter(Boolean).pop() ?? 'Unknown project'

export function PlansPage() {
  const { provider, profile } = useProfile()
  const [params, setParams] = useSearchParams()
  const { data = [], isLoading, error } = useQuery({
    queryKey: ['plans', provider, profile?.id],
    queryFn: () => api.plans(provider, profile!.id),
    enabled: !!profile,
  })
  const selected = data.find((p) => p.name === params.get('plan')) ?? data[0]

  if (!isLoading && !error && !data.length) {
    return (
      <Card className="mx-auto max-w-xl">
        <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
          <ClipboardList className="size-8 text-primary" />
          <h2 className="font-semibold">No plans yet</h2>
          <p className="text-sm text-muted-foreground">
            Claude saves a plan here each time it works in plan mode (Shift+Tab in Claude Code). Plans from every project land in one folder:{' '}
            <code className="font-mono text-xs">{profile?.root}/plans</code>.
          </p>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="grid h-[calc(100vh-7rem)] gap-4 lg:grid-cols-[minmax(300px,2fr)_3fr]">
      <Card className="flex min-h-0 flex-col gap-0 py-0">
        <CardHeader className="border-b py-3">
          <CardTitle className="text-sm font-medium">{data.length} plan{data.length === 1 ? '' : 's'} · newest first</CardTitle>
        </CardHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-1 p-2">
            {isLoading && <Skeleton className="h-16 w-full" />}
            {error && <p className="p-2 text-sm text-destructive">{(error as Error).message}</p>}
            {data.map((p) => (
              <button
                key={p.name}
                type="button"
                onClick={() => setParams({ plan: p.name })}
                className={cn('w-full rounded-lg px-3 py-2 text-left hover:bg-accent', selected?.name === p.name && 'bg-accent text-accent-foreground')}
              >
                <div className="flex items-start gap-2">
                  <ClipboardList className="mt-0.5 size-4 shrink-0 text-primary" />
                  <span className="line-clamp-2 font-medium">{p.title}</span>
                </div>
                <p className="mt-0.5 pl-6 text-xs text-muted-foreground">
                  {p.sessions[0] ? projectName(p.sessions[0].cwd) : 'Conversation no longer available'} · {timeAgo(p.mtimeMs)}
                </p>
              </button>
            ))}
          </div>
        </ScrollArea>
      </Card>

      <Card className="flex min-h-0 flex-col gap-0 py-0">{selected && <PlanDetail plan={selected} />}</Card>
    </div>
  )
}

function PlanDetail({ plan }: { plan: Plan }) {
  const { provider, profile } = useProfile()
  const doc = useQuery({
    queryKey: ['file', provider, profile?.id, plan.relPath],
    queryFn: () => api.file(provider, profile!.id, plan.relPath),
    enabled: !!profile,
  })
  return (
    <>
      <CardHeader className="space-y-2 border-b py-3">
        <CardTitle className="text-base">{plan.title}</CardTitle>
        <p className="text-xs text-muted-foreground">
          {plan.relPath} · {formatBytes(plan.size)} · updated {formatDate(plan.mtimeMs)}
        </p>
        <div className="flex flex-wrap gap-2">
          {plan.sessions.length ? (
            plan.sessions.map((s) => (
              <Link
                key={s.id}
                to={sessionPath(s.projectDir, s.id)}
                className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs hover:border-primary/40 hover:bg-accent"
              >
                <MessagesSquare className="size-3.5 text-primary" />
                <span className="max-w-64 truncate">{s.title}</span>
                <span className="text-muted-foreground">·</span>
                <FolderOpen className="size-3.5 text-muted-foreground" />
                <span className="text-muted-foreground">{projectName(s.cwd)}</span>
              </Link>
            ))
          ) : (
            <span className="text-xs text-muted-foreground">The conversation that wrote this plan was removed by Claude's 30-day cleanup.</span>
          )}
        </div>
      </CardHeader>
      <ScrollArea className="min-h-0 flex-1">
        <CardContent className="p-4">
          {doc.isLoading && <Skeleton className="h-48 w-full" />}
          {doc.data?.kind === 'markdown' && <MarkdownDoc text={doc.data.text} frontmatter={doc.data.frontmatter} truncated={doc.data.truncated} />}
        </CardContent>
      </ScrollArea>
    </>
  )
}
