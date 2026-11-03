import { useQuery } from '@tanstack/react-query'
import { Cloud, CloudOff, CloudUpload, Lock, Swords } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type LiveStatus, type SessionSyncState } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'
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

const SYNC: Record<SessionSyncState['state'], { label: string; hint: (device?: string) => string; icon: typeof Cloud; className: string }> = {
  synced: { label: 'Synced', hint: () => 'In the cloud folder as of the last sync from this computer.', icon: Cloud, className: 'text-primary border-primary/30' },
  waiting: {
    label: 'Waiting',
    hint: () => 'Has changes that are not in the cloud folder yet, or is open here (it syncs once it has ended). Preview on the Sync page.',
    icon: CloudUpload,
    className: 'text-muted-foreground',
  },
  'in-use': { label: 'In use', hint: (d) => `Open on ${d ?? 'another device'}. It comes over once it has ended there.`, icon: Lock, className: 'text-muted-foreground' },
  conflict: {
    label: 'Conflict',
    hint: () => 'Continued on more than one device. Sync keeps both copies; see the Sync page.',
    icon: Swords,
    className: 'text-[var(--status-idle)] border-[color-mix(in_oklch,var(--status-idle)_35%,transparent)]',
  },
}

/** This profile's session sync states (from the last sync and the last preview); empty when sync isn't set up. */
function useSyncSessions() {
  const { profile } = useProfile()
  return useQuery({ queryKey: ['sync-sessions', profile?.id], queryFn: () => api.syncSessions(profile!.id), enabled: !!profile, staleTime: 15_000 })
}

/** Sync state of a session once cloud sync is set up; "Local only" otherwise or when it has never been synced. */
export function SyncBadge({ sessionId }: { sessionId?: string }) {
  const { data } = useSyncSessions()
  const state = sessionId && data?.setUp ? data.sessions[sessionId] : undefined
  if (state) {
    const s = SYNC[state.state]
    const Icon = s.icon
    return (
      <Tooltip>
        <TooltipTrigger render={<Badge variant="outline" className={cn('gap-1 font-normal', s.className)} />}>
          <Icon className="size-3" />
          {state.state === 'in-use' && state.device ? `In use on ${state.device}` : s.label}
        </TooltipTrigger>
        <TooltipContent>{s.hint(state.device)}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" className="gap-1 font-normal text-muted-foreground" />}>
        <CloudOff className="size-3" />
        Local only
      </TooltipTrigger>
      <TooltipContent>{data?.setUp ? 'Not synced yet. Preview and sync on the Sync page.' : 'Only on this computer. Set up cloud sync in Settings → Cloud.'}</TooltipContent>
    </Tooltip>
  )
}
