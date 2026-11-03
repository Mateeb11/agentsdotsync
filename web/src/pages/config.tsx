import { useQuery } from '@tanstack/react-query'
import { Bot, FileText, FolderTree, KeyRound, Link2, Plug, Search, ServerCog, ShieldCheck, SquareTerminal, Webhook } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { MarkdownDoc } from '@/components/markdown-doc'
import { SourceBadge } from '@/components/source-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, type ConfigView } from '@/lib/api'
import { formatDate } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'
import { AccountCard } from '@/pages/usage'

const explorerLink = (rel: string) => `/explorer?path=${encodeURIComponent(rel)}`

export function ConfigPage() {
  const { provider, profile } = useProfile()
  const { data, isLoading, error } = useQuery({
    queryKey: ['config', provider, profile?.id],
    queryFn: () => api.config(provider, profile!.id),
    enabled: !!profile,
  })
  const usage = useQuery({ queryKey: ['usage', provider, profile?.id], queryFn: () => api.usage(provider, profile!.id), enabled: !!profile })
  if (isLoading) return <Skeleton className="mx-auto h-64 max-w-5xl" />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message ?? 'Could not read the settings'}</p>

  const allow = data.permissions.rules.filter((r) => r.kind === 'allow').length
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      {usage.data && <AccountCard account={usage.data.account} />}
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        Read from
        {data.files.map((f) => (
          <Link key={f.relPath} to={explorerLink(f.relPath)} className={cn('flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs hover:bg-accent', !f.exists && 'line-through opacity-60')}>
            {f.relPath}
            {f.isSymlink && (
              <>
                <Link2 className="size-3" /> {f.linkTarget}
              </>
            )}
          </Link>
        ))}
        <span>· settings.local.json wins when both set the same thing.</span>
      </div>

      <Tabs defaultValue="general">
        <TabsList className="flex-wrap">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="permissions">Permissions ({allow})</TabsTrigger>
          <TabsTrigger value="hooks">Hooks ({data.hooks.length})</TabsTrigger>
          <TabsTrigger value="plugins">Plugins ({data.plugins.length})</TabsTrigger>
          <TabsTrigger value="mcp">MCP servers ({data.mcpServers.length})</TabsTrigger>
          <TabsTrigger value="instructions">Instructions & agents</TabsTrigger>
        </TabsList>
        <TabsContent value="general" className="mt-4 space-y-4">
          <General data={data} />
        </TabsContent>
        <TabsContent value="permissions" className="mt-4">
          <Permissions data={data} />
        </TabsContent>
        <TabsContent value="hooks" className="mt-4">
          <Hooks data={data} />
        </TabsContent>
        <TabsContent value="plugins" className="mt-4 space-y-4">
          <Plugins data={data} />
        </TabsContent>
        <TabsContent value="mcp" className="mt-4 space-y-4">
          <McpServers data={data} />
        </TabsContent>
        <TabsContent value="instructions" className="mt-4 space-y-4">
          <Instructions data={data} />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Section({ icon, title, description, children }: { icon: ReactNode; title: string; description?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {icon}
          {title}
        </CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">{children}</p>
}

function Value({ value }: { value: unknown }) {
  if (typeof value === 'object' && value !== null) {
    return <pre className="max-w-full overflow-x-auto rounded bg-muted/60 p-2 font-mono text-xs">{JSON.stringify(value, null, 2)}</pre>
  }
  return <code className="font-mono text-xs break-all">{String(value)}</code>
}

function General({ data }: { data: ConfigView }) {
  return (
    <>
      <Section icon={<ShieldCheck className="size-4 text-primary" />} title="Settings">
        {data.settings.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Setting</TableHead>
                <TableHead>Value</TableHead>
                <TableHead className="text-right">From</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.settings.map((s) => (
                <TableRow key={`${s.key}-${s.source}`} className={cn(s.overridden && 'opacity-50')}>
                  <TableCell className="align-top font-medium">
                    {s.key}
                    {s.overridden && <div className="text-xs font-normal text-muted-foreground">overridden by settings.local.json</div>}
                  </TableCell>
                  <TableCell className="max-w-md whitespace-normal">
                    <Value value={s.value} />
                  </TableCell>
                  <TableCell className="text-right align-top">
                    <SourceBadge source={s.source} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <Empty>No settings yet. Claude Code is using its defaults.</Empty>
        )}
      </Section>

      <div className="grid gap-4 md:grid-cols-2">
        <Section icon={<KeyRound className="size-4 text-primary" />} title="Environment variables" description="Names only. Values are never shown, because they often hold keys.">
          {data.env.length ? (
            <ul className="space-y-1.5">
              {data.env.map((e) => (
                <li key={`${e.name}-${e.source}`} className="flex items-center gap-2 text-sm">
                  <code className="font-mono text-xs">{e.name}</code>
                  <span className="text-muted-foreground">= ••••••</span>
                  <SourceBadge source={e.source} className="ml-auto" />
                </li>
              ))}
            </ul>
          ) : (
            <Empty>None set.</Empty>
          )}
        </Section>
        <Section icon={<SquareTerminal className="size-4 text-primary" />} title="Status line" description="The command Claude Code runs to draw the bottom line of the terminal.">
          {data.statusLine ? (
            <div className="space-y-2">
              <code className="block rounded bg-muted/60 p-2 font-mono text-xs break-all">{data.statusLine.command}</code>
              <SourceBadge source={data.statusLine.source} />
            </div>
          ) : (
            <Empty>Default status line.</Empty>
          )}
        </Section>
      </div>
    </>
  )
}

function Permissions({ data }: { data: ConfigView }) {
  const [filter, setFilter] = useState('')
  const rules = useMemo(() => data.permissions.rules.filter((r) => r.rule.toLowerCase().includes(filter.toLowerCase())), [data, filter])
  const mode = data.permissions.defaultMode
  return (
    <Section
      icon={<ShieldCheck className="size-4 text-primary" />}
      title="Permissions"
      description="What Claude may do without asking (allow), must never do (deny) or must always ask about (ask)."
    >
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <span className="text-sm">
          Default mode: <Badge className="ml-1">{mode?.value ?? 'default'}</Badge>
        </span>
        {mode && <SourceBadge source={mode.source} />}
        <div className="relative ml-auto w-full max-w-xs">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter rules…" className="pl-8" />
        </div>
      </div>
      <div className="space-y-5">
        {(['allow', 'deny', 'ask'] as const).map((kind) => {
          const list = rules.filter((r) => r.kind === kind)
          return (
            <div key={kind}>
              <h3 className="mb-2 text-sm font-medium capitalize">
                {kind} <span className="text-muted-foreground">({list.length})</span>
              </h3>
              {list.length ? (
                <ul className="divide-y rounded-lg border">
                  {list.map((r, i) => (
                    <li key={`${r.rule}-${r.source}-${i}`} className="flex items-center gap-2 px-3 py-1.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs" title={r.rule}>
                        {r.rule}
                      </code>
                      <SourceBadge source={r.source} />
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>No {kind} rules{filter && ' match'}.</Empty>
              )}
            </div>
          )
        })}
      </div>
    </Section>
  )
}

function Hooks({ data }: { data: ConfigView }) {
  return (
    <Section icon={<Webhook className="size-4 text-primary" />} title="Hooks" description="Your own commands that Claude Code runs at certain moments, for example before a tool runs or when a session ends.">
      {data.hooks.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>For</TableHead>
              <TableHead>Runs</TableHead>
              <TableHead className="text-right">From</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.hooks.map((h, i) => (
              <TableRow key={i}>
                <TableCell className="font-medium">{h.event}</TableCell>
                <TableCell>
                  <code className="font-mono text-xs">{h.matcher}</code>
                </TableCell>
                <TableCell className="max-w-md whitespace-normal">
                  <code className="font-mono text-xs break-all">{h.command}</code>
                </TableCell>
                <TableCell className="text-right">
                  <SourceBadge source={h.source} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <Empty>No hooks set up in this profile.</Empty>
      )}
    </Section>
  )
}

function Plugins({ data }: { data: ConfigView }) {
  return (
    <>
      <Section icon={<Plug className="size-4 text-primary" />} title="Plugins" description="Installed plugins and whether your settings turn them on.">
        {data.plugins.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Plugin</TableHead>
                <TableHead>Marketplace</TableHead>
                <TableHead>Version</TableHead>
                <TableHead>Installed</TableHead>
                <TableHead className="text-right">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.plugins.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="font-medium">{p.name}</TableCell>
                  <TableCell className="text-muted-foreground">{p.marketplace}</TableCell>
                  <TableCell className="text-muted-foreground">{p.version ?? '—'}</TableCell>
                  <TableCell className="text-muted-foreground">{p.installedAt ? formatDate(Date.parse(p.installedAt)) : 'not installed'}</TableCell>
                  <TableCell className="text-right">
                    <Badge variant={p.enabled ? 'default' : 'outline'} className="font-normal">
                      {p.enabled ? 'On' : p.enabled === false ? 'Off' : 'Not set'}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <Empty>No plugins installed.</Empty>
        )}
      </Section>
      <Section icon={<Plug className="size-4 text-primary" />} title="Marketplaces" description="Where plugins can be installed from.">
        {data.marketplaces.length ? (
          <ul className="divide-y rounded-lg border">
            {data.marketplaces.map((m) => (
              <li key={m.name} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                <span className="font-medium">{m.name}</span>
                <code className="font-mono text-xs text-muted-foreground">{m.source}</code>
                {m.lastUpdated && <span className="ml-auto text-xs text-muted-foreground">updated {formatDate(Date.parse(m.lastUpdated))}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No marketplaces added.</Empty>
        )}
      </Section>
    </>
  )
}

function McpServers({ data }: { data: ConfigView }) {
  const groups = useMemo(() => {
    const m = new Map<string, ConfigView['mcpServers']>()
    for (const s of data.mcpServers) {
      const k = s.scope === 'user' ? '' : s.project ?? ''
      m.set(k, [...(m.get(k) ?? []), s])
    }
    return [...m.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
  }, [data])
  if (!groups.length) return <Empty>No MCP servers configured.</Empty>
  return (
    <>
      {groups.map(([project, servers]) => (
        <Section
          key={project || 'user'}
          icon={<ServerCog className="size-4 text-primary" />}
          title={project ? project.split('/').filter(Boolean).pop() ?? project : 'All projects'}
          description={project ? `Only in ${project}` : 'Available in every project (user scope).'}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Server</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Runs / connects to</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {servers.map((s, i) => (
                <TableRow key={`${s.name}-${i}`}>
                  <TableCell className="font-medium">{s.name}</TableCell>
                  <TableCell>
                    <Badge variant="secondary" className="font-normal">
                      {s.type}
                    </Badge>
                  </TableCell>
                  <TableCell className="max-w-lg whitespace-normal">
                    <code className="font-mono text-xs break-all">{s.target}</code>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      ))}
    </>
  )
}

function Instructions({ data }: { data: ConfigView }) {
  const { provider, profile } = useProfile()
  const doc = useQuery({
    queryKey: ['file', provider, profile?.id, data.instructions.relPath],
    queryFn: () => api.file(provider, profile!.id, data.instructions.relPath),
    enabled: !!profile && data.instructions.exists,
  })
  return (
    <>
      <Section icon={<FileText className="size-4 text-primary" />} title="CLAUDE.md" description="Instructions Claude reads at the start of every session, in every project.">
        {data.instructions.exists ? (
          doc.data?.kind === 'markdown' ? (
            <MarkdownDoc text={doc.data.text} frontmatter={doc.data.frontmatter} truncated={doc.data.truncated} />
          ) : (
            <Skeleton className="h-24 w-full" />
          )
        ) : (
          <Empty>
            No global CLAUDE.md. Projects can still have their own <code className="font-mono">CLAUDE.md</code> in their folder.
          </Empty>
        )}
      </Section>
      <div className="grid gap-4 md:grid-cols-2">
        <MdList icon={<Bot className="size-4 text-primary" />} title="Agents" description="Your own sub-agents (agents/*.md)." items={data.agents} empty="No custom agents." />
        <MdList icon={<SquareTerminal className="size-4 text-primary" />} title="Commands" description="Your own slash commands (commands/*.md)." items={data.commands} empty="No custom commands." />
      </div>
    </>
  )
}

function MdList(props: { icon: ReactNode; title: string; description: string; items: ConfigView['agents']; empty: string }) {
  return (
    <Section icon={props.icon} title={props.title} description={props.description}>
      {props.items.length ? (
        <ul className="divide-y rounded-lg border">
          {props.items.map((a) => (
            <li key={a.relPath} className="flex items-center gap-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{a.name}</div>
                {a.description && <div className="line-clamp-2 text-xs text-muted-foreground">{a.description}</div>}
              </div>
              <Button size="sm" variant="ghost" render={<Link to={explorerLink(a.relPath)} />}>
                <FolderTree className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>{props.empty}</Empty>
      )}
    </Section>
  )
}
