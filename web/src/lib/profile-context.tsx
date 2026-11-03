import { useQuery } from '@tanstack/react-query'
import { createContext, useContext, type ReactNode } from 'react'
import { api, type Profile } from '@/lib/api'
import { useSetting } from '@/lib/settings'

interface ProfileState {
  provider: string
  profiles: Profile[]
  profile: Profile | undefined
  setProfileId: (id: string) => void
  isLoading: boolean
  error: Error | null
}

const Ctx = createContext<ProfileState | null>(null)

export function ProfileProvider({ children }: { children: ReactNode }) {
  const provider = 'claude' // the only provider in Phase 1
  const { data: profiles = [], isLoading, error } = useQuery({ queryKey: ['profiles', provider], queryFn: () => api.profiles(provider) })
  // The last profile is remembered in the settings file (this machine only).
  const [profileId, setProfileId] = useSetting('ui', 'lastProfile', null)
  const profile = profiles.find((p) => p.id === profileId) ?? profiles[0]
  return <Ctx.Provider value={{ provider, profiles, profile, setProfileId, isLoading, error: error as Error | null }}>{children}</Ctx.Provider>
}

export function useProfile(): ProfileState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useProfile must be used inside ProfileProvider')
  return v
}
