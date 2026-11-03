import { useQuery } from '@tanstack/react-query'
import { ChevronRight, File, Folder, Link2, Lock, Unlink } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { CategoryBadge } from '@/components/category-badge'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { MarkdownDoc } from '@/components/markdown-doc'
import { OpenInMenu } from '@/components/open-in-menu'
import { api, type Entry, type FileView } from '@/lib/api'
import { formatBytes, formatDate } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'

export function ExplorerPage() {
  const { provider, profile } = useProfile()
  const [selected, setSelected] = useState<Entry | null>(null)
  // ?path=skills/x/SKILL.md opens the folders on the way and selects that file (links from other pages).
  const [params] = useSearchParams()
  const target = params.get('path') ?? undefined
  if (!profile) return null
  return (
    <div className="grid h-[calc(100vh-7rem)] gap-4 lg:grid-cols-[minmax(320px,2fr)_3fr]">
      <Card className="flex min-h-0 flex-col gap-0 py-0">
        <CardHeader className="border-b py-3">
          <div className="flex items-center gap-2">
            <CardTitle className="min-w-0 flex-1 truncate text-sm font-medium">{profile.root}</CardTitle>
            <OpenInMenu target={{ scope: 'root' }} path={profile.root} />
          </div>
        </CardHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="p-2">
            <TreeLevel key={target} provider={provider} profile={profile.id} path="" depth={0} selected={selected} onSelect={setSelected} target={target} />
          </div>
        </ScrollArea>
      </Card>
      <Card className="flex min-h-0 flex-col gap-0 py-0">
        {selected ? (
          <FilePanel provider={provider} profile={profile.id} entry={selected} />
        ) : (
          <div className="m-auto max-w-sm p-8 text-center text-sm text-muted-foreground">
            Pick a file on the left to see what's inside. Secrets are hidden and nothing is ever changed.
          </div>
        )}
      </Card>
    </div>
  )
}

type TreeProps = { provider: string; profile: string; depth: number; selected: Entry | null; onSelect: (e: Entry) => void; target?: string }

function TreeLevel(props: TreeProps & { path: string }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['tree', props.provider, props.profile, props.path],
    queryFn: () => api.tree(props.provider, props.profile, props.path),
  })
  if (isLoading) return <Skeleton className="m-2 h-4 w-40" />
  if (error) return <div className="px-2 py-1 text-xs text-destructive">{(error as Error).message}</div>
  if (!data?.length) return <div className="px-2 py-1 text-xs text-muted-foreground" style={{ paddingLeft: props.depth * 16 + 28 }}>Empty folder</div>
  return (
    <ul>
      {data.map((e) => (
        <TreeRow key={e.relPath} {...props} entry={e} />
      ))}
    </ul>
  )
}

function TreeRow(props: TreeProps & { entry: Entry }) {
  const { entry: e, depth, target, onSelect } = props
  const [open, setOpen] = useState(() => !!target && target.startsWith(`${e.relPath}/`))
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!target || e.relPath !== target) return
    if (e.isDir) setOpen(true)
    else onSelect(e)
    ref.current?.scrollIntoView({ block: 'center' })
    // Only when the target or this row's path changes, not on every refetch of the folder.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, e.relPath])
  const active = props.selected?.relPath === e.relPath
  const Icon = e.brokenLink ? Unlink : e.category === 'secret' ? Lock : e.isDir ? Folder : File
  return (
    <li>
      <button
        ref={ref}
        type="button"
        onClick={() => (e.isDir ? setOpen(!open) : props.onSelect(e))}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-sm hover:bg-accent',
          active && 'bg-accent text-accent-foreground',
        )}
        style={{ paddingLeft: depth * 16 + 6 }}
      >
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', !e.isDir && 'invisible', open && 'rotate-90')} />
        <Icon className={cn('size-4 shrink-0', e.brokenLink ? 'text-destructive' : e.isDir ? 'text-primary' : 'text-muted-foreground')} />
        <span className={cn('truncate', e.brokenLink && 'text-muted-foreground line-through')}>{e.name}</span>
        {e.isSymlink && (
          <Tooltip>
            <TooltipTrigger render={<span className="flex min-w-0 shrink items-center gap-1 text-xs text-muted-foreground" />}>
              <Link2 className="size-3.5 shrink-0" />
              <span className="truncate">{e.brokenLink ? 'broken link' : e.linkTarget}</span>
            </TooltipTrigger>
            <TooltipContent>
              {e.brokenLink ? `Points to ${e.linkTarget}, which doesn't exist` : `Linked to ${e.linkTarget}`}
            </TooltipContent>
          </Tooltip>
        )}
        <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground tabular-nums">{formatBytes(e.size)}</span>
        <CategoryBadge category={e.category} className="shrink-0" />
      </button>
      {open && <TreeLevel {...props} path={e.relPath} depth={depth + 1} />}
    </li>
  )
}

function FilePanel({ provider, profile, entry }: { provider: string; profile: string; entry: Entry }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['file', provider, profile, entry.relPath],
    queryFn: () => api.file(provider, profile, entry.relPath),
    enabled: !entry.brokenLink,
  })
  return (
    <>
      <CardHeader className="border-b py-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="truncate text-sm font-medium">{entry.relPath}</CardTitle>
          <CategoryBadge category={entry.category} />
          <span className="ml-auto text-xs text-muted-foreground">
            {formatBytes(entry.size)} · changed {formatDate(entry.mtimeMs)}
          </span>
          {!entry.brokenLink && <OpenInMenu target={{ scope: 'file', value: entry.relPath }} />}
        </div>
      </CardHeader>
      <ScrollArea className="min-h-0 flex-1">
        <CardContent className="p-4">
          {entry.isSymlink && (
            <p className="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Link2 className="size-3.5" /> Linked to <code className="font-mono">{entry.linkTarget}</code>
            </p>
          )}
          {isLoading && <Skeleton className="h-40 w-full" />}
          {error && <p className="text-sm text-destructive">{(error as Error).message}</p>}
          {entry.brokenLink && <Notice icon={<Unlink className="size-5 text-destructive" />} text="This link points to something that no longer exists, so there is nothing to show." />}
          {data && <FileBody view={data} />}
        </CardContent>
      </ScrollArea>
    </>
  )
}

const pre = 'whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-3 font-mono text-xs leading-relaxed'

function FileBody({ view }: { view: FileView }) {
  switch (view.kind) {
    case 'secret':
      return <Notice icon={<Lock className="size-5 text-destructive" />} text="This file holds login or key material. AgentsDotSync never reads it." />
    case 'binary':
      return <Notice icon={<File className="size-5" />} text="Binary file. Only its size and date are shown." />
    case 'json':
      return <pre className={pre}>{JSON.stringify(view.data, null, 2)}</pre>
    case 'markdown':
      return <MarkdownDoc text={view.text} frontmatter={view.frontmatter} truncated={view.truncated} />
    case 'text':
      return (
        <>
          <pre className={pre}>{view.text}</pre>
          {view.truncated && <p className="mt-2 text-xs text-muted-foreground">Showing the first 512 KB.</p>}
        </>
      )
    case 'jsonl':
      return (
        <div className="space-y-4">
          <p className="text-sm">
            {view.lines.toLocaleString()} records. Record types:
          </p>
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(view.types)
              .sort((a, b) => b[1] - a[1])
              .map(([t, n]) => (
                <Badge key={t} variant="secondary" className="font-normal">
                  {t} · {n}
                </Badge>
              ))}
          </div>
          <p className="text-xs text-muted-foreground">First {view.preview.length} records (secrets hidden):</p>
          <pre className={pre}>{view.preview.map((r) => (typeof r === 'string' ? r : JSON.stringify(r, null, 2))).join('\n\n')}</pre>
        </div>
      )
  }
}

function Notice({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border p-4 text-sm text-muted-foreground">
      {icon}
      {text}
    </div>
  )
}
