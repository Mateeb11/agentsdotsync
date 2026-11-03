import { CloudOff } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { LiveStatus } from '@/lib/api'
import { cn } from '@/lib/utils'

export type SessionState = LiveStatus | 'ended'

const LIVE: Record<SessionState, { label: string; hint: string; dot: string; className: string }> = {
  working: { label: 'Working', hint: 'Claude is answering or running tools right now.', dot: 'bg-[var(--status-working)] animate-pulse', className: 'text-[var(--status-working)] border-[color-mix(in_oklch,var(--status-working)_30%,transparent)]' },
  idle: { label: 'Idle', hint: 'Open and waiting for you.', dot: 'bg-[var(--status-idle)]', className: 'text-[color-mix(in_oklch,var(--status-idle)_80%,var(--foreground))] border-[color-mix(in_oklch,var(--status-idle)_35%,transparent)]' },
  ended: { label: 'Ended', hint: 'Closed. Nothing is writing to it.', dot: 'bg-muted-foreground/40', className: 'text-muted-foreground' },
  stale: { label: 'Stale', hint: 'A status file was left behind, but the Claude process is gone (it probably crashed).', dot: 'bg-[var(--status-stale)]', className: 'text-[var(--status-stale)] border-[color-mix(in_oklch,var(--status-stale)_30%,transparent)]' },
}

export function LiveBadge({ state, className }: { state: SessionState; className?: string }) {
  const s = LIVE[state]
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" className={cn('gap-1.5 font-normal', s.className, className)} />}>
        <span className={cn('size-1.5 rounded-full', s.dot)} />
        {s.label}
      </TooltipTrigger>
      <TooltipContent>{s.hint}</TooltipContent>
    </Tooltip>
  )
}

/** Phase 2 fills this in; until then every session lives only on this machine. */
export function SyncBadge() {
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" className="gap-1 font-normal text-muted-foreground" />}>
        <CloudOff className="size-3" />
        Local only
      </TooltipTrigger>
      <TooltipContent>Cloud sync arrives in Phase 2.</TooltipContent>
    </Tooltip>
  )
}
