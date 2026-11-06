import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { ChevronDown, ChevronUp, Layers } from 'lucide-react'
import { memo } from 'react'
import type { AgentRun, AgentStatus } from '@/lib/api'
import { clockOpts, formatTokens, modelName } from '@/lib/format'
import { cn } from '@/lib/utils'
import { STATUS_DOT, STATUS_LABEL, STATUS_TEXT, usd } from './colors'
import { GROUP_H, NODE_H, NODE_W, SUB_H, SUB_W } from './layout'
import { mainModel } from './tree'

type Common = {
  dim: boolean
  match: boolean
  onPath: boolean
  showCost: boolean
  tint: string
}

export type AgentNodeData = Common & {
  run: AgentRun
  isRoot: boolean
  color: string
  childCount: number
  collapsed: boolean
  hidden: { count: number; costUSD: number }
  nearLimit: number
  onToggle: (id: string) => void
}

export type GroupNodeData = Common & {
  type: string
  members: number
  count: number
  costUSD: number
  running: number
  status: AgentStatus
  onOpen: (id: string) => void
}

export type AgentNode = Node<AgentNodeData, 'agent'>
export type GroupNode = Node<GroupNodeData, 'agentGroup'>

/** Finish time today, else the day (the panel has both). */
const hhmm = (ms: number) =>
  new Date(ms).toDateString() === new Date().toDateString()
    ? new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', ...clockOpts() })
    : new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

export function runningFor(ms: number | null) {
  if (ms == null) return ''
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

function statusText(run: AgentRun): string {
  if (run.status === 'running') return `Running · ${runningFor(run.startedAt)}`
  if (run.status === 'done' && run.endedAt) return `Done ${hhmm(run.endedAt)}`
  return STATUS_LABEL[run.status]
}

export function StatusLine({ run, className }: { run: AgentRun; className?: string }) {
  const s = run.status
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs', STATUS_TEXT[s], className)}>
      <span className="relative flex size-2 shrink-0">
        {s === 'running' && <span className="absolute inset-0 animate-ping rounded-full bg-[var(--status-working)] opacity-60" />}
        <span className={cn('relative size-2 rounded-full', STATUS_DOT[s])} />
      </span>
      {statusText(run)}
    </span>
  )
}

const handle = '!size-1.5 !min-w-0 !border-0 !bg-transparent'

function frame(d: Common, selected: boolean | undefined) {
  return {
    className: cn(
      'rounded-xl border-2 bg-card text-card-foreground shadow-xs transition-[opacity,box-shadow] duration-200',
      d.dim && 'opacity-35',
      selected && 'ring-[3px] ring-primary/60',
      d.match && !selected && 'ring-2 ring-[var(--status-idle)]/70',
      d.onPath && 'shadow-[0_0_0_4px_color-mix(in_oklch,var(--status-idle)_30%,transparent)]',
    ),
    style: { borderColor: d.tint },
  }
}

export const AgentNodeCard = memo(function AgentNodeCard(props: NodeProps<AgentNode>) {
  return props.data.isRoot ? <MainCard {...props} /> : <SubCard {...props} />
})

function CollapseButton({ d }: { d: AgentNodeData }) {
  if (d.childCount === 0) return null
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        d.onToggle(d.run.id)
      }}
      aria-label={d.collapsed ? `Expand ${d.hidden.count} agents below` : `Collapse ${d.hidden.count} agents below`}
      className={cn(
        'nodrag absolute -bottom-3 left-1/2 flex h-6 -translate-x-1/2 items-center gap-1 rounded-full border bg-background px-2 text-[11px] font-medium whitespace-nowrap text-muted-foreground shadow-xs transition-colors hover:border-primary/50 hover:text-foreground',
        d.collapsed && 'border-primary/40 text-primary',
      )}
    >
      {d.collapsed ? (
        <>
          <ChevronDown className="size-3" />+{d.hidden.count} agent{d.hidden.count === 1 ? '' : 's'}
          {d.showCost && ` · ${usd(d.hidden.costUSD)}`}
        </>
      ) : (
        <>
          <ChevronUp className="size-3" />+{d.childCount}
        </>
      )}
    </button>
  )
}

/** Sub-agent: just the model and the tokens it used (the task, status and the rest are in the side panel). */
function SubCard({ data: d, selected }: NodeProps<AgentNode>) {
  const r = d.run
  const f = frame(d, selected)
  const used = r.totals.input + r.totals.cacheRead + r.totals.cacheWrite + r.totals.output
  const s = r.status
  return (
    <div
      className={cn(f.className, 'relative flex flex-col justify-center gap-0.5 px-3', s === 'stopped' && 'bg-muted/40')}
      style={{ ...f.style, width: SUB_W, height: SUB_H }}
      title={`${r.description || 'Untitled task'} · ${STATUS_LABEL[s]}`}
    >
      <Handle type="target" position={Position.Top} className={handle} isConnectable={false} />
      <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium">
        <span className="size-2.5 shrink-0 rounded-sm" style={{ background: d.color }} />
        <span className="truncate">{modelName(mainModel(r))}</span>
        {s !== 'done' && (
          <span className="relative ml-auto flex size-2 shrink-0" aria-label={STATUS_LABEL[s]}>
            {s === 'running' && <span className="absolute inset-0 animate-ping rounded-full bg-[var(--status-working)] opacity-60" />}
            <span className={cn('relative size-2 rounded-full', STATUS_DOT[s])} />
          </span>
        )}
      </div>
      <div className="text-xs text-muted-foreground tabular-nums">{formatTokens(used)} tokens</div>
      <CollapseButton d={d} />
      <Handle type="source" position={Position.Bottom} className={handle} isConnectable={false} />
    </div>
  )
}

function MainCard({ data: d, selected }: NodeProps<AgentNode>) {
  const r = d.run
  const f = frame(d, selected)
  const inTok = r.totals.input + r.totals.cacheRead + r.totals.cacheWrite
  const share = r.context.window ? Math.min(1, r.context.peak / r.context.window) : 0
  const near = share * 100 >= d.nearLimit
  return (
    <div className={cn(f.className, 'relative flex flex-col gap-1.5 px-3 py-2.5', r.status === 'stopped' && 'bg-muted/40')} style={{ ...f.style, width: NODE_W, height: NODE_H }}>
      <Handle type="target" position={Position.Top} className={handle} isConnectable={false} />
      <div className="flex items-center gap-1.5">
        <StatusLine run={r} className="min-w-0 truncate" />
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <span className="max-w-24 truncate rounded-full bg-secondary px-1.5 text-[10px] leading-4 font-medium text-secondary-foreground">
            {d.isRoot ? 'Main' : (r.type ?? 'agent')}
          </span>
        </span>
      </div>
      <p className="line-clamp-2 text-[13px] leading-snug font-medium" title={r.description}>
        {r.description || 'Untitled task'}
      </p>
      <div className="mt-auto flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
        <span className="flex min-w-0 items-center gap-1 truncate">
          <span className="size-2 shrink-0 rounded-sm" style={{ background: d.color }} />
          {modelName(mainModel(r))}
        </span>
        <span className="ml-auto shrink-0" title="Tokens in / out">
          {formatTokens(inTok)} / {formatTokens(r.totals.output)}
        </span>
        {d.showCost && <span className="shrink-0 font-medium text-foreground">{usd(r.totals.costUSD)}</span>}
      </div>
      <div className="flex items-center gap-1.5" title={`Context peak ${formatTokens(r.context.peak)} of ${formatTokens(r.context.window)}`}>
        <div className="h-1 flex-1 rounded-full bg-muted">
          <div className={cn('h-full rounded-full', near ? 'bg-[var(--status-idle)]' : 'bg-primary/70')} style={{ width: `${Math.max(2, share * 100)}%` }} />
        </div>
        <span className={cn('text-[10px] tabular-nums', near ? 'text-foreground' : 'text-muted-foreground')}>{Math.round(share * 100)}%</span>
        {r.background && <span className="rounded-full border px-1.5 text-[10px] leading-4 text-muted-foreground">background</span>}
      </div>
      <CollapseButton d={d} />
      <Handle type="source" position={Position.Bottom} className={handle} isConnectable={false} />
    </div>
  )
}

export const GroupNodeCard = memo(function GroupNodeCard({ id, data: d, selected }: NodeProps<GroupNode>) {
  const f = frame(d, selected)
  return (
    <button
      type="button"
      onClick={() => d.onOpen(id)}
      aria-label={`Show the ${d.members} ${d.type} agents`}
      className={cn(f.className, 'group flex flex-col gap-1.5 px-3 py-2.5 text-left hover:bg-accent/40')}
      style={{ ...f.style, width: NODE_W, height: GROUP_H }}
    >
      <Handle type="target" position={Position.Top} className={handle} isConnectable={false} />
      <div className="flex items-center gap-2">
        <span className="relative grid size-7 place-items-center rounded-lg bg-primary/10 text-primary">
          <Layers className="size-4" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold">
            {d.members} × {d.type}
          </div>
          <div className="text-[11px] text-muted-foreground">
            {d.count} agent{d.count === 1 ? '' : 's'}
            {d.showCost && ` · ${usd(d.costUSD)}`}
            {d.running > 0 && <span className="text-[var(--status-working)]"> · {d.running} running</span>}
          </div>
        </div>
      </div>
      <span className="mt-auto text-[11px] text-muted-foreground group-hover:text-primary">Click to show each one</span>
      <Handle type="source" position={Position.Bottom} className={handle} isConnectable={false} />
    </button>
  )
})

export const nodeTypes = { agent: AgentNodeCard, agentGroup: GroupNodeCard }
