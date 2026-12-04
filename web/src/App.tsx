import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ThemeProvider } from 'next-themes'
import { useEffect, useRef } from 'react'
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { AppSidebar, NAV } from '@/components/app-sidebar'
import { CommandSearch } from '@/components/command-search'
import { ProfileSwitcher } from '@/components/profile-switcher'
import { ThemeToggle } from '@/components/theme-toggle'
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { api, ApiError } from '@/lib/api'
import { ProfileProvider, useProfile } from '@/lib/profile-context'
import { SettingsProvider, useSettings } from '@/lib/settings'
import { AgentPage } from '@/pages/agent'
import { AgentsPage } from '@/pages/agents'
import { AppStatePage } from '@/pages/app-state'
import { ConfigPage } from '@/pages/config'
import { ExplorerPage } from '@/pages/explorer'
import { HistoryPage } from '@/pages/history'
import { OverviewPage } from '@/pages/overview'
import { PlansPage } from '@/pages/plans'
import { ProfileWizardPage } from '@/pages/profile-wizard'
import { ProfilesPage } from '@/pages/profiles'
import { SessionPage } from '@/pages/session'
import { SessionsPage } from '@/pages/sessions'
import { SettingsPage } from '@/pages/settings'
import { SkillsPage } from '@/pages/skills'
import { SyncPage } from '@/pages/sync'
import { UsagePage } from '@/pages/usage'

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2 } },
})

function Header() {
  const { pathname } = useLocation()
  const title = pathname.startsWith('/settings') ? 'Settings' : (NAV.find((n) => (n.to === '/' ? pathname === '/' : pathname.startsWith(n.to)))?.label ?? '')
  return (
    <header className="sticky top-0 z-10 flex h-14 items-center gap-3 border-b bg-background/80 px-4 backdrop-blur">
      <SidebarTrigger />
      <h1 className="font-medium">{title}</h1>
      <div className="ml-auto flex items-center gap-2">
        <CommandSearch />
        <ProfileSwitcher />
        <ThemeToggle />
      </div>
    </header>
  )
}

/** Opening the app at "/" goes to the start page chosen in settings, once per visit. */
function StartPage() {
  const { settings } = useSettings()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const done = useRef(false)
  useEffect(() => {
    if (!settings || done.current) return
    done.current = true
    if (pathname === '/' && settings.general.startPage !== '/') navigate(settings.general.startPage, { replace: true })
  }, [settings, pathname, navigate])
  return null
}

/** While the UI is open (and visible), this computer's open sessions are written to the cloud folder's tails every 15 s, so
 * other devices can follow them live. The server skips it when sync isn't set up. */
function TailWriter() {
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') api.syncTails().catch(() => {})
    }
    tick()
    const t = setInterval(tick, 15_000)
    return () => clearInterval(t)
  }, [])
  return null
}

function Pages() {
  const { profile, isLoading, error } = useProfile()
  if (error) {
    const unauthorized = error instanceof ApiError && error.status === 401
    return (
      <p className="text-sm text-muted-foreground">
        {unauthorized ? 'Open AgentsDotSync from the link printed in your terminal (it includes a one-time key).' : error.message}
      </p>
    )
  }
  if (isLoading) return null
  if (!profile) return <p className="text-sm text-muted-foreground">No Claude Code folder found on this machine (looked for ~/.claude).</p>
  return (
    <Routes>
      <Route path="/" element={<OverviewPage />} />
      <Route path="/usage" element={<UsagePage />} />
      <Route path="/sessions" element={<SessionsPage />} />
      <Route path="/sessions/:dir/:id" element={<SessionPage />} />
      <Route path="/sessions/:dir/:id/agents/:agentId" element={<AgentPage />} />
      <Route path="/sync" element={<SyncPage />} />
      <Route path="/agents" element={<AgentsPage />} />
      <Route path="/profiles" element={<ProfilesPage />} />
      <Route path="/profiles/new" element={<ProfileWizardPage />} />
      <Route path="/profiles/:name/edit" element={<ProfileWizardPage />} />
      <Route path="/skills" element={<SkillsPage />} />
      <Route path="/plans" element={<PlansPage />} />
      <Route path="/config" element={<ConfigPage />} />
      <Route path="/app-state" element={<AppStatePage />} />
      <Route path="/explorer" element={<ExplorerPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/history" element={<HistoryPage />} />
    </Routes>
  )
}

export default function App() {
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ads.theme" disableTransitionOnChange>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <BrowserRouter>
            <SettingsProvider>
              <StartPage />
              <TailWriter />
              <ProfileProvider>
                <SidebarProvider>
                  <AppSidebar />
                  <SidebarInset>
                    <Header />
                    <main className="p-4">
                      <Pages />
                    </main>
                  </SidebarInset>
                </SidebarProvider>
              </ProfileProvider>
            </SettingsProvider>
          </BrowserRouter>
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  )
}
