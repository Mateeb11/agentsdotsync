import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api, type SessionAgents } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'
import { sessionAgentPath } from './paths'

/** A session's agent runs; refreshed every 4 s while any of them runs. */
export function useSessionAgents(dir: string, id: string, enabled = true, sessionWorking = false) {
  const { provider, profile } = useProfile()
  return useQuery({
    queryKey: ['session-agents', provider, profile?.id, dir, id],
    queryFn: () => api.sessionAgents(provider, profile!.id, dir, id),
    enabled: enabled && !!profile && dir !== '_',
    refetchInterval: (q) => (q.state.data?.running ? 4000 : sessionWorking ? 8000 : false),
  })
}

/** Agent tool call id → that agent's conversation page, for "Open agent" links in a conversation. */
export function useAgentLinks(data: SessionAgents | undefined, dir: string, id: string): Map<string, string> | null {
  return useMemo(() => {
    if (!data) return null
    const m = new Map<string, string>()
    for (const r of data.runs) if (r.toolUseId) m.set(r.toolUseId, sessionAgentPath(dir, id, r.id))
    return m.size ? m : null
  }, [data, dir, id])
}
