import { AlertTriangle, Plug, Sparkles, Undo2, Wrench, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { McpServerUsage, SkillUsage, ToolUsage, UsageView } from '@/lib/api'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'


const rate = (t: ToolUsage) => (t.calls ? t.errors / t.calls : 0)
const shortDay = (d: string | null) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—')
/** mcp__playwright__browser_click → playwright · browser_click */
export const toolLabel = (name: string) => name.replace(/^mcp__(.+?)__(.+)$/, '$1 · $2')

function Failures({ t }: { t: ToolUsage }) {
  if (!t.errors) return <span className="text-muted-foreground">—</span>
  // A failure share worth pointing out (settings, default 5%), with an icon and words, not color alone.
  const [flagAt] = useSetting('warnings', 'toolFailure', 5)
  const high = rate(t) * 100 >= flagAt
  return (
    <span className={cn('inline-flex items-center gap-1 tabular-nums', high ? 'text-foreground' : 'text-muted-foreground')}>
      {high && <AlertTriangle className="size-3 text-[var(--status-idle)]" aria-hidden />}
      {t.errors.toLocaleString()} ({Math.max(1, Math.round(rate(t) * 100))}%)
    </span>
  )
}

/** Usage page: tools Claude used in the last 30 days, MCP servers by calls, and configured servers that weren't used. */
export function ToolsSection({ data }: { data: UsageView }) {
  const max = data.tools[0]?.calls || 1
  const shown = data.tools.slice(0, 15)
  return (
    <>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Wrench className="size-4 text-primary" /> Tools
            </CardTitle>
            <CardDescription>Calls in the last 30 days, including sub-agents. "Failed" counts results marked as errors: a command that exited with an error, a tool that failed, or a call you declined (for example a plan you sent back).</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2.5" aria-label="Tool calls">
              {shown.map((t) => (
                <li key={t.name} className="space-y-1">
                  <div className="flex items-baseline gap-2 text-sm">
                    <span className="truncate font-mono text-xs">{t.name}</span>
                    <span className="ml-auto shrink-0 text-xs tabular-nums">{t.calls.toLocaleString()}</span>
                    <span className="w-24 shrink-0 text-right text-xs">
                      <Failures t={t} />
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(1, (t.calls / max) * 100)}%` }} />
                  </div>
                </li>
              ))}
            </ul>
            {!shown.length && <p className="text-sm text-muted-foreground">No tool calls in the last 30 days.</p>}
            {data.tools.length > shown.length && <p className="mt-3 text-xs text-muted-foreground">And {data.tools.length - shown.length} more tools.</p>}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Plug className="size-4 text-primary" /> MCP servers
            </CardTitle>
            <CardDescription>Calls in the last 30 days, by server.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {data.mcp.length ? <McpTable servers={data.mcp} /> : <p className="text-sm text-muted-foreground">No MCP tools were called in the last 30 days.</p>}
            <DismissableList
              title="Configured, not used in 30 days"
              setting="mcpServers"
              items={data.mcpUnused.map((m) => ({
                key: `${m.scope}:${m.project ?? ''}:${m.name}`,
                label: (
                  <>
                    {m.name}
                    <span className="text-muted-foreground">· {m.scope === 'user' ? 'all projects' : m.project?.split('/').filter(Boolean).pop()}</span>
                  </>
                ),
                hint: m.scope === 'user' ? 'Loaded in every project.' : `Only loaded in ${m.project}.`,
              }))}
              note="Servers that are loaded but never called still add their tool descriptions to every conversation. Project servers only load in their project, so they also show here when you haven't worked there lately."
            />
          </CardContent>
        </Card>
      </div>
      <SkillsCard skills={data.skills} unused={data.skillsUnused} />
    </>
  )
}

function SkillsCard({ skills, unused }: { skills: SkillUsage[]; unused: string[] }) {
  const max = Math.max(1, ...skills.map((s) => s.byClaude + s.byYou))
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="size-4 text-primary" /> Skills
        </CardTitle>
        <CardDescription>
          Last 30 days. "By Claude": Claude chose the skill (sub-agents included). "By you": you started it with <code className="font-mono">/name</code>.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6 lg:grid-cols-2">
        {skills.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Skill</TableHead>
                <TableHead className="w-28" />
                <TableHead className="text-right">By Claude</TableHead>
                <TableHead className="text-right">By you</TableHead>
                <TableHead className="text-right">Last used</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {skills.map((s) => (
                <TableRow key={s.name}>
                  <TableCell className="max-w-48 truncate font-medium" title={s.name}>
                    {s.name}
                  </TableCell>
                  <TableCell>
                    <div className="h-1.5 rounded-full bg-muted">
                      <div className="h-full rounded-full bg-primary" style={{ width: `${((s.byClaude + s.byYou) / max) * 100}%` }} />
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{s.byClaude || '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">{s.byYou || '—'}</TableCell>
                  <TableCell className="text-right text-muted-foreground">{shortDay(s.lastDay)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">No skills were used in the last 30 days.</p>
        )}
        <DismissableList
          title="Your skills not used in 30 days"
          setting="skills"
          items={unused.map((name) => ({ key: name, label: name, href: `/skills?skill=${encodeURIComponent(`skills/${name}`)}` }))}
          note="Every installed skill adds its name and description to each conversation, so Claude can pick it. Skills you never use only take up room."
        />
      </CardContent>
    </Card>
  )
}

function McpTable({ servers }: { servers: McpServerUsage[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Server</TableHead>
          <TableHead className="text-right">Calls</TableHead>
          <TableHead className="text-right">Failed</TableHead>
          <TableHead className="text-right">Tools used</TableHead>
          <TableHead className="text-right">Last used</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {servers.map((s) => (
          <TableRow key={s.name}>
            <TableCell className="font-medium">{s.name}</TableCell>
            <TableCell className="text-right tabular-nums">{s.calls.toLocaleString()}</TableCell>
            <TableCell className="text-right">
              <Failures t={s} />
            </TableCell>
            <TableCell className="text-right tabular-nums">{s.tools}</TableCell>
            <TableCell className="text-right text-muted-foreground">{shortDay(s.lastDay)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** Conversation page: the skills and tools this conversation used, as compact chips. */
export function SessionTools({ tools, skills }: { tools: ToolUsage[]; skills: SkillUsage[] }) {
  const [flagAt] = useSetting('warnings', 'toolFailure', 5)
  if (!tools.length && !skills.length) return null
  const calls = tools.reduce((n, t) => n + t.calls, 0)
  const errors = tools.reduce((n, t) => n + t.errors, 0)
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h3 className="font-medium">Skills & tools used</h3>
          <span className="text-xs text-muted-foreground">
            {calls.toLocaleString()} calls{errors ? `, ${errors.toLocaleString()} failed` : ''}, including sub-agents
          </span>
        </div>
        {skills.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">Skills:</span>
            {skills.map((sk) => (
              <Badge key={sk.name} variant="outline" className="gap-1 font-normal">
                <Sparkles className="size-3 text-primary" />
                {sk.name}
                <span className="text-muted-foreground">
                  {[sk.byClaude && `${sk.byClaude}× by Claude`, sk.byYou && `${sk.byYou}× by you`].filter(Boolean).join(', ')}
                </span>
              </Badge>
            ))}
          </div>
        )}
        <ul className="flex flex-wrap gap-1.5">
          {tools.map((t) => (
            <li key={t.name}>
              <Badge variant="secondary" className="gap-1 font-normal">
                <span className="font-mono">{toolLabel(t.name)}</span>
                <span className="tabular-nums">{t.calls}</span>
                {t.errors > 0 && (
                  <span className="flex items-center gap-0.5 text-muted-foreground">
                    · {rate(t) * 100 >= flagAt && <AlertTriangle className="size-3 text-[var(--status-idle)]" aria-hidden />}
                    {t.errors} failed
                  </span>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

/** Chips that can be dismissed (×) into settings, with a "hidden · show" toggle to bring them back. */
function DismissableList(props: {
  title: string
  setting: 'mcpServers' | 'skills'
  items: { key: string; label: ReactNode; hint?: string; href?: string }[]
  note: string
}) {
  const [dismissed, setDismissed] = useSetting('dismissed', props.setting, [])
  const [showHidden, setShowHidden] = useState(false)
  const hidden = props.items.filter((i) => dismissed.includes(i.key)).length
  const items = showHidden ? props.items : props.items.filter((i) => !dismissed.includes(i.key))
  if (!props.items.length) return null
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">
        {props.title} ({props.items.length - hidden})
        {hidden > 0 && (
          <button type="button" className="ml-2 text-xs font-normal text-primary hover:underline" onClick={() => setShowHidden(!showHidden)}>
            {showHidden ? 'hide dismissed' : `${hidden} dismissed`}
          </button>
        )}
      </h3>
      <ul className="flex flex-wrap gap-1.5">
        {items.map((i) => {
          const isHidden = dismissed.includes(i.key)
          const chip = (
            <Badge variant="outline" className={cn('gap-1 pr-0.5 font-normal', isHidden && 'opacity-60')}>
              {i.href ? (
                <Link to={i.href} className="hover:underline">
                  {i.label}
                </Link>
              ) : (
                i.label
              )}
              <button
                type="button"
                className="ml-0.5 rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={isHidden ? 'Show again' : 'Dismiss'}
                title={isHidden ? 'Show again' : 'Dismiss'}
                onClick={() => setDismissed(isHidden ? dismissed.filter((d) => d !== i.key) : [...dismissed, i.key])}
              >
                {isHidden ? <Undo2 className="size-3" /> : <X className="size-3" />}
              </button>
            </Badge>
          )
          return (
            <li key={i.key}>
              {i.hint ? (
                <Tooltip>
                  <TooltipTrigger render={<span />}>{chip}</TooltipTrigger>
                  <TooltipContent>{i.hint}</TooltipContent>
                </Tooltip>
              ) : (
                chip
              )}
            </li>
          )
        })}
      </ul>
      {items.length > 0 && <p className="text-xs text-muted-foreground">{props.note}</p>}
    </div>
  )
}
