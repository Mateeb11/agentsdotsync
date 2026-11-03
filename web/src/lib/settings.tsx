import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTheme } from 'next-themes'
import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import { toast } from 'sonner'
import { api, type Settings, type SettingsResponse, type SettingsSection } from '@/lib/api'
import { setClock } from '@/lib/format'

type Patch = Partial<{ [S in SettingsSection]: Partial<Settings[S]> }>

interface SettingsState {
  data: SettingsResponse | undefined
  settings: Settings | undefined
  update: (patch: Patch) => void
}

const Ctx = createContext<SettingsState | null>(null)
const KEY = ['settings']
const SAVE_DELAY_MS = 400

const mergePatch = (a: Patch, b: Patch): Patch => {
  const out: Record<string, Record<string, unknown>> = { ...(a as Record<string, Record<string, unknown>>) }
  for (const [section, values] of Object.entries(b)) out[section] = { ...(out[section] ?? {}), ...values }
  return out as Patch
}

/** Loads AgentsDotSync's settings file; changes show at once and are saved in the background, batched. */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: KEY, queryFn: api.settings, staleTime: Infinity })
  const pending = useRef<Patch>({})
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const flush = useCallback(async () => {
    const patch = pending.current
    pending.current = {}
    try {
      qc.setQueryData(KEY, await api.updateSettings(patch))
    } catch (e) {
      toast.error(`Couldn't save the setting: ${(e as Error).message}`)
      qc.invalidateQueries({ queryKey: KEY })
    }
  }, [qc])

  const update = useCallback(
    (patch: Patch) => {
      qc.setQueryData<SettingsResponse>(KEY, (old) => {
        if (!old) return old
        const settings = structuredClone(old.settings) as unknown as Record<string, Record<string, unknown>>
        for (const [section, values] of Object.entries(patch)) Object.assign(settings[section], values)
        return { ...old, settings: settings as unknown as Settings }
      })
      pending.current = mergePatch(pending.current, patch)
      clearTimeout(timer.current)
      timer.current = setTimeout(flush, SAVE_DELAY_MS)
    },
    [qc, flush],
  )

  useEffect(() => {
    if (data) setClock(data.settings.general.clock)
  }, [data])

  return (
    <Ctx.Provider value={{ data, settings: data?.settings, update }}>
      <ThemeSync />
      <ImportOldChoices />
      {children}
    </Ctx.Provider>
  )
}

export function useSettings(): SettingsState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useSettings must be used inside SettingsProvider')
  return v
}

/** One setting and its setter. Until the file has loaded, the built-in default is returned. */
export function useSetting<S extends SettingsSection, K extends keyof Settings[S]>(section: S, key: K, fallback: Settings[S][K]) {
  const { settings, update } = useSettings()
  const value = settings ? settings[section][key] : fallback
  const set = useCallback((v: Settings[S][K]) => update({ [section]: { [key]: v } } as Patch), [update, section, key])
  return [value, set] as const
}

/** Keeps next-themes in step with the theme saved in the settings file. */
function ThemeSync() {
  const { settings } = useSettings()
  const { setTheme } = useTheme()
  const theme = settings?.ui.theme
  useEffect(() => {
    if (theme) setTheme(theme)
  }, [theme, setTheme])
  return null
}

/** Moves the two choices that used to live in browser storage into the settings file, once. */
function ImportOldChoices() {
  const { settings, update } = useSettings()
  const done = useRef(false)
  useEffect(() => {
    if (!settings || done.current) return
    done.current = true
    try {
      if (localStorage.getItem('ads.imported')) return
      const patch: Record<string, unknown> = {}
      const theme = localStorage.getItem('ads.theme')
      const profile = localStorage.getItem('ads.profile')
      if (theme && ['light', 'dark', 'system'].includes(theme) && settings.ui.theme === 'system') patch.theme = theme
      if (profile && !settings.ui.lastProfile) patch.lastProfile = profile
      if (Object.keys(patch).length) update({ ui: patch as Partial<Settings['ui']> })
      localStorage.setItem('ads.imported', '1')
    } catch {
      // no browser storage available: nothing to import
    }
  }, [settings, update])
  return null
}
