// A previewed change set, grouped the way people think about it (registry, folders, links, command files, PATH, shell
// lines, MCP, settings, sessions), with warnings and what blocks it. Nothing is written until "Apply" is pressed.

import {
  AlertTriangle,
  ArrowRightLeft,
  Ban,
  ChevronRight,
  FileCode2,
  FileJson,
  FolderPlus,
  Link2,
  MessagesSquare,
  Route,
  ServerCog,
  Settings2,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react'
import { useState } from 'react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import type { ActionGroup, ActionView, ChangeSetView } from '@/lib/profiles'
import { cn } from '@/lib/utils'

const GROUPS: { id: ActionGroup; label: string; icon: LucideIcon }[] = [
  { id: 'registry', label: 'Profiles list', icon: FileJson },
  { id: 'folders', label: 'Folders', icon: FolderPlus },
  { id: 'settings', label: 'Settings files', icon: Settings2 },
  { id: 'links', label: 'Shared items', icon: Link2 },
  { id: 'commands', label: 'Command files', icon: SquareTerminal },
  { id: 'path', label: 'PATH', icon: Route },
  { id: 'shell', label: 'Shell startup file', icon: FileCode2 },
  { id: 'mcp', label: 'MCP servers', icon: ServerCog },
  { id: 'sessions', label: 'Conversations', icon: MessagesSquare },
]

export function ChangePreview({ plan, className }: { plan: ChangeSetView; className?: string }) {
  const groups = GROUPS.map((g) => ({ ...g, actions: plan.actions.filter((a) => a.group === g.id) })).filter((g) => g.actions.length)
  return (
    <div className={cn('space-y-3', className)}>
      {plan.blockedBy.length > 0 && (
        <ul className="space-y-1.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm" aria-label="Blocked">
          {plan.blockedBy.map((b, i) => (
            <li key={i} className="flex gap-2 text-destructive">
              <Ban className="mt-0.5 size-4 shrink-0" />
              <span>
                <span className="font-medium">{b.profile}:</span> {b.reason}
              </span>
            </li>
          ))}
        </ul>
      )}
      {groups.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">Nothing to change: everything already matches.</p>
      ) : (
        <div className="divide-y rounded-lg border">
          {groups.map((g) => (
            <section key={g.id} className="space-y-1.5 p-3" aria-label={g.label}>
              <h4 className="flex items-center gap-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                <g.icon className="size-3.5 text-primary" /> {g.label}
                <span className="tabular-nums">· {g.actions.length}</span>
              </h4>
              <ul className="space-y-1">
                {g.actions.map((a, i) => (
                  <ActionRow key={i} a={a} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {plan.warnings.length > 0 && (
        <ul className="space-y-1.5 text-sm" aria-label="Warnings">
          {plan.warnings.map((w, i) => (
            <li key={i} className="flex gap-2 text-muted-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--status-idle)]" />
              <span className="min-w-0 break-words">{w}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Every file changed is backed up first in <code className="font-mono">{plan.backupDir}</code>; Undo restores it in one click.
      </p>
    </div>
  )
}

function hasDetail(a: ActionView) {
  return !!(a.lines?.length || a.content || a.line || a.pointer || a.entries?.length)
}

function ActionRow({ a }: { a: ActionView }) {
  const [open, setOpen] = useState(a.group === 'shell' || a.group === 'path')
  if (!hasDetail(a)) return <li className="pl-5 text-sm break-words">{a.text}</li>
  return (
    <li>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group flex w-full items-start gap-1 rounded-md text-left text-sm hover:text-primary">
          <ChevronRight className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-90')} />
          <span className="min-w-0 break-words">{a.text}</span>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-1.5 pl-5">
          <Detail a={a} />
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}

const pre = 'max-h-64 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-xs leading-relaxed whitespace-pre'

function Detail({ a }: { a: ActionView }) {
  if (a.lines?.length)
    return (
      <div className={cn(pre, 'whitespace-pre-wrap break-all p-0')} role="group" aria-label={`Changes in ${a.path}`}>
        {a.lines.map((l) => (
          <div key={l.n}>
            <div className="bg-destructive/10 px-2 py-0.5 text-destructive">
              <span className="mr-2 select-none opacity-60 tabular-nums">{l.n} −</span>
              {l.before}
            </div>
            <div className="bg-[color-mix(in_oklch,var(--status-working)_12%,transparent)] px-2 py-0.5 text-[var(--status-working)]">
              <span className="mr-2 select-none opacity-60 tabular-nums">{l.n} +</span>
              {l.after}
            </div>
          </div>
        ))}
      </div>
    )
  if (a.line)
    return (
      <div className={cn(pre, 'whitespace-pre-wrap break-all text-[var(--status-working)]')}>
        <span className="mr-2 select-none opacity-60">+</span>
        {a.line}
      </div>
    )
  if (a.pointer)
    return (
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <div className="mb-1 text-xs text-muted-foreground">Before</div>
          <pre className={pre}>{a.before === undefined ? '(not set)' : JSON.stringify(a.before, null, 2)}</pre>
        </div>
        <div>
          <div className="mb-1 flex items-center gap-1 text-xs text-muted-foreground">
            <ArrowRightLeft className="size-3" /> After
          </div>
          <pre className={pre}>{a.after === undefined ? '(removed)' : JSON.stringify(a.after, null, 2)}</pre>
        </div>
      </div>
    )
  if (a.entries?.length)
    return (
      <p className="text-xs text-muted-foreground">
        Only in {a.from ?? 'the profile'}, so merged into the shared copy (nothing is hidden): <span className="font-mono text-foreground">{a.entries.join(', ')}</span>
      </p>
    )
  return <pre className={pre}>{a.content}</pre>
}
