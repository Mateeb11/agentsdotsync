import { useQuery } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { api, type Profile } from '@/lib/api'

interface ProfileState {
  provider: string
  profiles: Profile[]
  profile: Profile | undefined
  setProfileId: (id: string) => void
  isLoading: boolean
  error: Error | null
}

const Ctx = createContext<ProfileState | null>(null)
const STORAGE_KEY = 'ads.profile'

function readStored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

export function ProfileProvider({ children }: { children: ReactNode }) {
  const provider = 'claude' // the only provider in Phase 1
  const { data: profiles = [], isLoading, error } = useQuery({ queryKey: ['profiles', provider], queryFn: () => api.profiles(provider) })
  const [profileId, setProfileIdState] = useState<string | null>(readStored)

  useEffect(() => {
    if (profiles.length && !profiles.some((p) => p.id === profileId)) setProfileIdState(profiles[0].id)
  }, [profiles, profileId])

  const setProfileId = (id: string) => {
    setProfileIdState(id)
    try {
      localStorage.setItem(STORAGE_KEY, id)
    } catch {
      // remembering the choice is only a convenience
    }
  }

  const profile = profiles.find((p) => p.id === profileId)
  return <Ctx.Provider value={{ provider, profiles, profile, setProfileId, isLoading, error: error as Error | null }}>{children}</Ctx.Provider>
}

export function useProfile(): ProfileState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useProfile must be used inside ProfileProvider')
  return v
}
