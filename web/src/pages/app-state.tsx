import { useQuery } from '@tanstack/react-query'
import { Braces, FolderX, Search, ShieldCheck, UserCheck, UserX } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, type AppStateView, type UsageRow } from '@/lib/api'
import { formatBytes, timeAgo } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'

export function AppStatePage() {
  const { provider, profile } = useProfile()
  const { data, isLoading, error } = useQuery({
    queryKey: ['appstate', provider, profile?.id],
    queryFn: () => api.appState(provider, profile!.id),
    enabled: !!profile,
  })
  if (isLoading) return <Skeleton className="mx-auto h-64 max-w-5xl" />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message ?? 'Could not read .claude.json'}</p>
  if (!data.file) return <p className="text-sm text-muted-foreground">This profile has no .claude.json yet.</p>

  const missing = data.projects.filter((p) => !p.exists).length
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <p className="text-sm text-muted-foreground">
        <code className="font-mono text-xs">{data.file}</code> · {formatBytes(data.size)}. Claude Code keeps its own state here: per-project settings,
        usage counters, caches and flags. Account details are never shown.
      </p>
      <div className="grid gap-4 sm:grid-cols-3">
        <Stat icon={data.signedIn ? <UserCheck className="size-4 text-primary" /> : <UserX className="size-4" />} label="Account" value={data.signedIn ? 'Signed in' : 'Not signed in'} />
        <Stat icon={<ShieldCheck className="size-4 text-primary" />} label="Projects remembered" value={String(data.projects.length)} note={missing ? `${missing} folders no longer exist` : undefined} />
        <Stat icon={<Braces className="size-4 text-primary" />} label="Other entries" value={String(data.other.length)} note="caches, flags and counters" />
      </div>

      <Tabs defaultValue="projects">
        <TabsList>
          <TabsTrigger value="projects">Projects</TabsTrigger>
          <TabsTrigger value="usage">Usage</TabsTrigger>
          <TabsTrigger value="other">Other entries</TabsTrigger>
          <TabsTrigger value="raw">Raw file</TabsTrigger>
        </TabsList>
        <TabsContent value="projects" className="mt-4">
          <Projects data={data} />
        </TabsContent>
        <TabsContent value="usage" className="mt-4 grid gap-4 md:grid-cols-3">
          <Usage title="Skills" rows={data.skillUsage} />
          <Usage title="Tools" rows={data.toolUsage} />
          <Usage title="Plugins" rows={data.pluginUsage} />
        </TabsContent>
        <TabsContent value="other" className="mt-4">
          <Card>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Key</TableHead>
                    <TableHead>Holds</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.other.map((o) => (
                    <TableRow key={o.key}>
                      <TableCell className="font-mono text-xs">{o.key}</TableCell>
                      <TableCell className="text-muted-foreground">{o.summary}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="raw" className="mt-4">
          <Card>
            <CardContent>
              <p className="mb-2 text-xs text-muted-foreground">Secrets and account details are replaced with ••••••.</p>
              <pre className="max-h-[70vh] overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs">{JSON.stringify(data.raw, null, 2)}</pre>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Stat({ icon, label, value, note }: { icon: ReactNode; label: string; value: string; note?: string }) {
  return (
    <Card className="gap-1 py-4">
      <CardContent className="space-y-1">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {icon}
          {label}
        </div>
        <div className="text-xl font-semibold">{value}</div>
        {note && <div className="text-xs text-muted-foreground">{note}</div>}
      </CardContent>
    </Card>
  )
}

function Projects({ data }: { data: AppStateView }) {
  const [filter, setFilter] = useState('')
  const [onlyExisting, setOnlyExisting] = useSetting('ui', 'hideMissingFolders', false)
  const rows = useMemo(
    () => data.projects.filter((p) => (!onlyExisting || p.exists) && p.path.toLowerCase().includes(filter.toLowerCase())),
    [data, filter, onlyExisting],
  )
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Projects Claude remembers</CardTitle>
        <CardDescription>Every folder you opened Claude in, whether you trusted it, and its own allowed tools and MCP servers.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full max-w-xs">
            <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by path…" className="pl-8" />
          </div>
          <Label className="ml-auto cursor-pointer gap-2 font-normal text-muted-foreground">
            <Switch checked={onlyExisting} onCheckedChange={setOnlyExisting} />
            Hide folders that no longer exist
          </Label>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Folder</TableHead>
              <TableHead>Trusted</TableHead>
              <TableHead className="text-right">Allowed tools</TableHead>
              <TableHead className="text-right">MCP servers</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((p) => (
              <TableRow key={p.path} className={cn(!p.exists && 'text-muted-foreground')}>
                <TableCell className="max-w-lg">
                  <div className="flex items-center gap-2">
                    {!p.exists && <FolderX className="size-4 shrink-0" />}
                    <span className="truncate" title={p.path}>
                      {p.path}
                    </span>
                    {!p.exists && (
                      <Badge variant="outline" className="shrink-0 font-normal">
                        folder gone
                      </Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell>{p.trusted ? 'Yes' : 'No'}</TableCell>
                <TableCell className="text-right tabular-nums">{p.allowedTools || '—'}</TableCell>
                <TableCell className="text-right tabular-nums">{p.mcpServers || '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}

function Usage({ title, rows }: { title: string; rows: UsageRow[] }) {
  const [all, setAll] = useState(false)
  const max = rows[0]?.count || 1
  const shown = all ? rows : rows.slice(0, 12)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <CardDescription>{rows.length} used, most used first</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {shown.map((r) => (
          <div key={r.name} className="space-y-1">
            <div className="flex items-baseline gap-2 text-sm">
              <span className="truncate" title={r.name}>
                {r.name}
              </span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                {r.count} · {timeAgo(r.lastUsedAt)}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-muted">
              <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(2, (r.count / max) * 100)}%` }} />
            </div>
          </div>
        ))}
        {!rows.length && <p className="text-sm text-muted-foreground">Nothing recorded.</p>}
        {rows.length > 12 && (
          <button type="button" className="text-xs text-primary hover:underline" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${rows.length}`}
          </button>
        )}
      </CardContent>
    </Card>
  )
}
