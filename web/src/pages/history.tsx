import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Brain, FileText, FolderOpen, MessagesSquare, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { MarkdownDoc } from '@/components/markdown-doc'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, type HistoryPrompt, type MemoryProject } from '@/lib/api'
import { clockOpts, formatBytes, formatDate } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { sessionPath, useSessions } from '@/pages/sessions'

const PAGE = 100
const nameOf = (p: string | null) => p?.split('/').filter(Boolean).pop() ?? '—'

export function HistoryPage() {
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'memory' ? 'memory' : 'prompts'
  return (
    <Tabs value={tab} onValueChange={(v) => setParams(v === 'memory' ? { tab: 'memory' } : {})} className="mx-auto max-w-5xl">
      <TabsList>
        <TabsTrigger value="prompts">
          <MessagesSquare className="size-3.5" /> Prompts
        </TabsTrigger>
        <TabsTrigger value="memory">
          <Brain className="size-3.5" /> Memory
        </TabsTrigger>
      </TabsList>
      <TabsContent value="prompts" className="mt-4">
        <Prompts />
      </TabsContent>
      <TabsContent value="memory" className="mt-4">
        <Memory />
      </TabsContent>
    </Tabs>
  )
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

function Prompts() {
  const { provider, profile } = useProfile()
  const [text, setText] = useState('')
  const [project, setProject] = useState('')
  const q = useDebounced(text.trim(), 250)
  const sessions = useSessions()
  // Conversations that still exist, so a prompt can link to the one it was typed in.
  const sessionDirs = useMemo(() => new Map(sessions.data?.flatMap((g) => g.sessions.map((s) => [s.id, g.dir] as const)) ?? []), [sessions.data])

  const query = useInfiniteQuery({
    queryKey: ['history', provider, profile?.id, q, project],
    queryFn: ({ pageParam }) => api.history(provider, profile!.id, { q, project, offset: pageParam, limit: PAGE }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.prompts.length, 0)
      return loaded < last.total ? loaded : undefined
    },
    enabled: !!profile,
  })
  const first = query.data?.pages[0]
  const prompts = query.data?.pages.flatMap((p) => p.prompts) ?? []

  // Group by day, newest first.
  const days = useMemo(() => {
    const out: { day: string; items: HistoryPrompt[] }[] = []
    for (const p of prompts) {
      const day = p.at ? new Date(p.at).toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) : 'Unknown date'
      if (out.at(-1)?.day !== day) out.push({ day, items: [] })
      out.at(-1)!.items.push(p)
    }
    return out
  }, [prompts])

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">Everything you typed into Claude Code in this profile, newest first. This is what the up-arrow shows.</p>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Search your prompts…" className="pl-8" />
        </div>
        <select
          value={project}
          onChange={(e) => setProject(e.target.value)}
          className="h-8 max-w-xs rounded-md border bg-background px-2 text-sm"
          aria-label="Filter by project"
        >
          <option value="">All projects</option>
          {first?.projects.map((p) => (
            <option key={p.path} value={p.path}>
              {nameOf(p.path)} ({p.count})
            </option>
          ))}
        </select>
        {first && <span className="text-sm text-muted-foreground">{first.total.toLocaleString()} prompts</span>}
      </div>

      {query.isLoading && <Skeleton className="h-64 w-full" />}
      {query.error && <p className="text-sm text-destructive">{(query.error as Error).message}</p>}
      {first && !prompts.length && <p className="py-10 text-center text-sm text-muted-foreground">No prompts match.</p>}

      {days.map(({ day, items }) => (
        <section key={day} className="space-y-2">
          <h3 className="sticky top-14 z-[1] bg-background/90 py-1 text-sm font-medium backdrop-blur">{day}</h3>
          <Card className="gap-0 py-0">
            <ul className="divide-y">
              {items.map((p, i) => {
                const dir = p.sessionId ? sessionDirs.get(p.sessionId) : undefined
                return (
                  <li key={`${p.at}-${i}`} className="flex gap-3 px-4 py-2.5">
                    <span className="w-16 shrink-0 pt-0.5 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                      {p.at ? new Date(p.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', ...clockOpts() }) : ''}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="line-clamp-4 text-sm break-words whitespace-pre-wrap">{p.text}</p>
                      <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                        <FolderOpen className="size-3" />
                        <span className="truncate" title={p.project ?? ''}>
                          {nameOf(p.project)}
                        </span>
                        {dir && (
                          <Link to={sessionPath(dir, p.sessionId!)} className="flex items-center gap-1 text-primary hover:underline">
                            <MessagesSquare className="size-3" /> Open conversation
                          </Link>
                        )}
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
          </Card>
        </section>
      ))}

      {query.hasNextPage && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            {query.isFetchingNextPage ? 'Loading…' : 'Load older prompts'}
          </Button>
        </div>
      )}
    </div>
  )
}

function Memory() {
  const { provider, profile } = useProfile()
  const [selected, setSelected] = useState<{ project: MemoryProject; file: MemoryProject['files'][number] } | null>(null)
  const { data = [], isLoading } = useQuery({
    queryKey: ['memory', provider, profile?.id],
    queryFn: () => api.memory(provider, profile!.id),
    enabled: !!profile,
  })
  const current = selected ?? (data[0] ? { project: data[0], file: data[0].files[0] } : null)
  const doc = useQuery({
    queryKey: ['file', provider, profile?.id, current?.file.relPath],
    queryFn: () => api.file(provider, profile!.id, current!.file.relPath),
    enabled: !!profile && !!current,
  })

  if (isLoading) return <Skeleton className="h-64 w-full" />
  if (!data.length) return <p className="py-10 text-center text-sm text-muted-foreground">No project has memory files yet.</p>

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        What Claude remembers per project (<code className="font-mono text-xs">projects/…/memory/</code>). MEMORY.md is the index Claude reads first.
        Memory stays after the 30-day cleanup removes the conversations.
      </p>
      <div className="grid h-[calc(100vh-14rem)] gap-4 lg:grid-cols-[minmax(260px,2fr)_3fr]">
        <Card className="flex min-h-0 flex-col gap-0 py-0">
          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-3 p-2">
              {data.map((p) => (
                <div key={p.dir}>
                  <div className="flex items-center gap-1.5 px-2 py-1 text-sm font-medium">
                    <FolderOpen className="size-4 text-primary" />
                    <span className="truncate" title={p.path}>
                      {nameOf(p.path)}
                    </span>
                    <span className="ml-auto text-xs font-normal text-muted-foreground">{p.files.length}</span>
                  </div>
                  <ul>
                    {p.files.map((f) => (
                      <li key={f.relPath}>
                        <button
                          type="button"
                          onClick={() => setSelected({ project: p, file: f })}
                          className={cn(
                            'flex w-full items-center gap-2 rounded-md py-1 pr-2 pl-7 text-left text-sm hover:bg-accent',
                            current?.file.relPath === f.relPath && 'bg-accent text-accent-foreground',
                          )}
                        >
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{f.name}</span>
                          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatBytes(f.size)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </ScrollArea>
        </Card>
        <Card className="flex min-h-0 flex-col gap-0 py-0">
          {current && (
            <>
              <CardHeader className="border-b py-3">
                <CardTitle className="text-sm font-medium">{current.file.name}</CardTitle>
                <p className="truncate text-xs text-muted-foreground">
                  {current.project.path} · changed {formatDate(current.file.mtimeMs)}
                </p>
              </CardHeader>
              <ScrollArea className="min-h-0 flex-1">
                <CardContent className="p-4">
                  {doc.isLoading && <Skeleton className="h-40 w-full" />}
                  {doc.data?.kind === 'markdown' && <MarkdownDoc text={doc.data.text} frontmatter={doc.data.frontmatter} truncated={doc.data.truncated} />}
                  {doc.data?.kind === 'text' && <pre className="font-mono text-xs whitespace-pre-wrap">{doc.data.text}</pre>}
                </CardContent>
              </ScrollArea>
            </>
          )}
        </Card>
      </div>
    </div>
  )
}
