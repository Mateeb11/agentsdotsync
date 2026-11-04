// Sessions open on other devices (their tail files in the cloud folder) and a view-only live stream of one of them.

import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, type DeviceInfo, type LiveRead, type SessionItem } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'

/** Other devices' open sessions in this profile; empty when sync isn't set up. Refreshed every 10 s. */
export function useRemoteLive() {
  const { profile } = useProfile()
  const q = useQuery({
    queryKey: ['sync-live', profile?.id],
    queryFn: () => api.remoteLive(profile!.id),
    enabled: !!profile,
    refetchInterval: 10_000,
    staleTime: 5_000,
  })
  return { ...q, sessions: q.data?.sessions ?? [] }
}

export interface LiveStream {
  items: SessionItem[]
  thinkingBlocks: number
  info: LiveRead['info']
  device: DeviceInfo | null
  live: boolean
  updatedAt: string | null
  projectPath: string | null
  error: string | null
  loading: boolean
}

const EMPTY: LiveStream = {
  items: [],
  thinkingBlocks: 0,
  info: { title: null, cwd: null, model: null, startedAt: null, lastAt: null },
  device: null,
  live: false,
  updatedAt: null,
  projectPath: null,
  error: null,
  loading: true,
}

/**
 * Reads a session from another device from the start, then polls for new lines every few seconds and appends them.
 * Tool results that arrive after their call patch the call already on screen.
 */
export function useLiveStream(sessionId: string, device: string | undefined, enabled: boolean, everyMs = 5000): LiveStream {
  const { profile } = useProfile()
  const [state, setState] = useState<LiveStream>(EMPTY)
  const pos = useRef(0)

  useEffect(() => {
    if (!enabled || !profile) return
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    pos.current = 0
    setState(EMPTY)
    const tick = async () => {
      try {
        const r = await api.liveRead(profile.id, sessionId, device, pos.current)
        if (stop) return
        pos.current = r.nextPos
        setState((prev) => {
          const base = r.reset ? EMPTY : prev
          const patches = new Map(r.toolResults.map((t) => [t.id, t]))
          const items = patches.size
            ? base.items.map((it) => {
                const p = it.kind === 'tool' ? patches.get(it.id) : undefined
                return p && it.kind === 'tool' ? { ...it, result: p.result, isError: p.isError } : it
              })
            : base.items
          const pick = <T,>(a: T | null, b: T | null) => b ?? a
          return {
            items: r.items.length ? [...items, ...r.items] : items,
            thinkingBlocks: base.thinkingBlocks + r.thinkingBlocks,
            info: {
              title: base.info.title ?? r.info.title,
              cwd: base.info.cwd ?? r.info.cwd,
              model: pick(base.info.model, r.info.model),
              startedAt: base.info.startedAt ?? r.info.startedAt,
              lastAt: pick(base.info.lastAt, r.info.lastAt),
            },
            device: r.device,
            live: r.live,
            updatedAt: r.updatedAt,
            projectPath: r.projectPath,
            error: null,
            loading: false,
          }
        })
      } catch (e) {
        if (!stop) setState((prev) => ({ ...prev, error: (e as Error).message, loading: false }))
      }
      if (!stop) timer = setTimeout(tick, everyMs)
    }
    tick()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [enabled, profile, sessionId, device, everyMs])

  return state
}
