import { useQuery } from '@tanstack/react-query'
import { File, Folder, FolderTree, Link2, Search, Sparkles, Unlink } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { MarkdownDoc } from '@/components/markdown-doc'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { api, type Skill } from '@/lib/api'
import { formatBytes, formatDate } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'

export function SkillsPage() {
  const { provider, profile } = useProfile()
  const [params, setParams] = useSearchParams()
  const [filter, setFilter] = useState('')
  const { data = [], isLoading, error } = useQuery({
    queryKey: ['skills', provider, profile?.id],
    queryFn: () => api.skills(provider, profile!.id),
    enabled: !!profile,
  })

  const shown = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
    return data.filter((s) => words.every((w) => `${s.name} ${s.description}`.toLowerCase().includes(w)))
  }, [data, filter])
  const selected = data.find((s) => s.relPath === params.get('skill')) ?? shown[0]
  const linked = data.filter((s) => s.isSymlink).length

  return (
    <div className="grid h-[calc(100vh-7rem)] gap-4 lg:grid-cols-[minmax(300px,2fr)_3fr]">
      <Card className="flex min-h-0 flex-col gap-0 py-0">
        <CardHeader className="space-y-3 border-b py-3">
          <CardTitle className="text-sm font-medium">
            {data.length} skills{linked > 0 && ` · ${linked} linked from another folder`}
          </CardTitle>
          <div className="relative">
            <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter skills…" className="pl-8" />
          </div>
        </CardHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-1 p-2">
            {isLoading && <Skeleton className="h-16 w-full" />}
            {error && <p className="p-2 text-sm text-destructive">{(error as Error).message}</p>}
            {!isLoading && !shown.length && <p className="p-4 text-center text-sm text-muted-foreground">{filter ? 'No skills match.' : 'No personal skills in this profile.'}</p>}
            {shown.map((s) => (
              <button
                key={s.relPath}
                type="button"
                onClick={() => setParams({ skill: s.relPath })}
                className={cn('w-full rounded-lg px-3 py-2 text-left hover:bg-accent', selected?.relPath === s.relPath && 'bg-accent text-accent-foreground')}
              >
                <div className="flex items-center gap-2">
                  <Sparkles className={cn('size-4 shrink-0', s.brokenLink ? 'text-destructive' : 'text-primary')} />
                  <span className={cn('truncate font-medium', s.brokenLink && 'text-muted-foreground line-through')}>{s.name}</span>
                  {s.isSymlink && <LinkBadge skill={s} />}
                </div>
                <p className="mt-0.5 line-clamp-2 pl-6 text-xs text-muted-foreground">{s.brokenLink ? `Broken link to ${s.linkTarget}` : s.description || 'No description'}</p>
              </button>
            ))}
          </div>
        </ScrollArea>
      </Card>

      <Card className="flex min-h-0 flex-col gap-0 py-0">
        {selected ? (
          <SkillDetail skill={selected} />
        ) : (
          <div className="m-auto p-8 text-sm text-muted-foreground">Pick a skill to read it.</div>
        )}
      </Card>
    </div>
  )
}

function LinkBadge({ skill }: { skill: Skill }) {
  return (
    <Badge variant="outline" className={cn('ml-auto shrink-0 gap-1 font-normal', skill.brokenLink ? 'text-destructive' : 'text-muted-foreground')}>
      {skill.brokenLink ? <Unlink className="size-3" /> : <Link2 className="size-3" />}
      {skill.brokenLink ? 'Broken link' : 'Linked'}
    </Badge>
  )
}

function SkillDetail({ skill }: { skill: Skill }) {
  const { provider, profile } = useProfile()
  const doc = useQuery({
    queryKey: ['file', provider, profile?.id, `${skill.relPath}/SKILL.md`],
    queryFn: () => api.file(provider, profile!.id, `${skill.relPath}/SKILL.md`),
    enabled: !!profile && !skill.brokenLink,
  })
  const files = useQuery({
    queryKey: ['tree', provider, profile?.id, skill.relPath],
    queryFn: () => api.tree(provider, profile!.id, skill.relPath),
    enabled: !!profile && !skill.brokenLink,
  })

  return (
    <>
      <CardHeader className="space-y-1 border-b py-3">
        <div className="flex items-center gap-2">
          <CardTitle className="text-base">{skill.name}</CardTitle>
          {skill.isSymlink && <LinkBadge skill={skill} />}
          {!skill.brokenLink && (
            <Button
              size="sm"
              variant="outline"
              className={cn('gap-1.5', !skill.isSymlink && 'ml-auto')}
              render={<Link to={`/explorer?path=${encodeURIComponent(`${skill.relPath}/SKILL.md`)}`} />}
            >
              <FolderTree className="size-4" /> Open in Explorer
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          ~/.claude/{skill.relPath}
          {skill.isSymlink && ` → ${skill.linkTarget}`} · {skill.files} files · {formatBytes(skill.size)} · changed {formatDate(skill.mtimeMs)}
        </p>
      </CardHeader>
      <ScrollArea className="min-h-0 flex-1">
        <CardContent className="space-y-6 p-4">
          {skill.brokenLink && (
            <p className="rounded-lg border p-4 text-sm text-muted-foreground">
              This skill is a link to <code className="font-mono">{skill.linkTarget}</code>, which no longer exists. Claude can't load it.
            </p>
          )}
          {doc.isLoading && <Skeleton className="h-48 w-full" />}
          {doc.data?.kind === 'markdown' && <MarkdownDoc text={doc.data.text} frontmatter={doc.data.frontmatter} truncated={doc.data.truncated} />}
          {files.data && files.data.length > 0 && (
            <div>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-medium">Files</h3>
                <Button size="sm" variant="ghost" className="gap-1.5" render={<Link to={`/explorer?path=${encodeURIComponent(`${skill.relPath}/SKILL.md`)}`} />}>
                  <FolderTree className="size-4" /> Read all files in Explorer
                </Button>
              </div>
              <ul className="divide-y rounded-lg border text-sm">
                {files.data.map((f) => (
                  <li key={f.relPath} className="flex items-center gap-2 px-3 py-1.5">
                    {f.isDir ? <Folder className="size-4 text-primary" /> : <File className="size-4 text-muted-foreground" />}
                    <span className="truncate">{f.name}</span>
                    <span className="ml-auto text-xs text-muted-foreground tabular-nums">{formatBytes(f.size)}</span>
                  </li>
                ))}
              </ul>

            </div>
          )}
        </CardContent>
      </ScrollArea>
    </>
  )
}
