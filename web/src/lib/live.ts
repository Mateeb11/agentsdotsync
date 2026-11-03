import { useQuery } from '@tanstack/react-query'
import { api, type LiveSession } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'
import { useSetting } from '@/lib/settings'
import type { SessionState } from '@/components/status-badges'

/** Sessions open right now, refreshed every few seconds. */
export function useLive() {
  const { provider, profile } = useProfile()
  const [refreshSeconds] = useSetting('sessions', 'liveRefreshSeconds', 3)
  const q = useQuery({
    queryKey: ['live', provider, profile?.id],
    queryFn: () => api.live(provider, profile!.id),
    enabled: !!profile,
    refetchInterval: refreshSeconds * 1000,
    refetchOnWindowFocus: true,
    staleTime: 0,
  })
  const byId = new Map<string, LiveSession>()
  // A session can appear twice (e.g. a stale file and a running one); the running one wins.
  for (const l of q.data ?? []) {
    const prev = byId.get(l.sessionId)
    if (!prev || prev.status === 'stale') byId.set(l.sessionId, l)
  }
  const stateOf = (sessionId: string): SessionState => byId.get(sessionId)?.status ?? 'ended'
  return { ...q, live: q.data ?? [], stateOf }
}
