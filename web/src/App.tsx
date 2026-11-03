import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ThemeProvider } from 'next-themes'
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom'
import { AppSidebar, NAV } from '@/components/app-sidebar'
import { CommandSearch } from '@/components/command-search'
import { ProfileSwitcher } from '@/components/profile-switcher'
import { ThemeToggle } from '@/components/theme-toggle'
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ApiError } from '@/lib/api'
import { ProfileProvider, useProfile } from '@/lib/profile-context'
import { ComingSoonPage } from '@/pages/coming-soon'
import { ExplorerPage } from '@/pages/explorer'
import { PlansPage } from '@/pages/plans'
import { SessionPage } from '@/pages/session'
import { SessionsPage } from '@/pages/sessions'
import { SkillsPage } from '@/pages/skills'

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2 } },
})

function Header() {
  const { pathname } = useLocation()
  const title = NAV.find((n) => (n.to === '/' ? pathname === '/' : pathname.startsWith(n.to)))?.label ?? ''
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
      <Route path="/" element={<ComingSoonPage title="Overview" milestone="M4" text="Disk use by category, counts, sessions open now and warnings." />} />
      <Route path="/sessions" element={<SessionsPage />} />
      <Route path="/sessions/:dir/:id" element={<SessionPage />} />
      <Route path="/skills" element={<SkillsPage />} />
      <Route path="/plans" element={<PlansPage />} />
      <Route path="/config" element={<ComingSoonPage title="Config" milestone="M3" text="Settings, permissions, hooks, skills, plugins and MCP servers in one place." />} />
      <Route path="/app-state" element={<ComingSoonPage title="App state" milestone="M3" text="The useful parts of .claude.json, with caches tucked away." />} />
      <Route path="/explorer" element={<ExplorerPage />} />
      <Route path="/history" element={<ComingSoonPage title="History" milestone="M3" text="Every prompt you typed and each project's memory files." />} />
    </Routes>
  )
}

export default function App() {
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ads.theme" disableTransitionOnChange>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <BrowserRouter>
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
          </BrowserRouter>
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  )
}
