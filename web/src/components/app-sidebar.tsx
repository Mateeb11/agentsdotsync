import { Braces, UserCog, Network, ClipboardList, FolderTree, Gauge, History, LayoutDashboard, MessagesSquare, RefreshCw, Settings, SlidersHorizontal, Sparkles } from 'lucide-react'
import { NavLink, useLocation } from 'react-router-dom'
import { Logo } from '@/components/logo'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar'

export const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard },
  { to: '/usage', label: 'Usage', icon: Gauge },
  { to: '/sessions', label: 'Sessions', icon: MessagesSquare },
  { to: '/sync', label: 'Sync', icon: RefreshCw },
  { to: '/agents', label: 'Agents', icon: Network },
  { to: '/profiles', label: 'Profiles', icon: UserCog },
  { to: '/skills', label: 'Skills', icon: Sparkles },
  { to: '/plans', label: 'Plans', icon: ClipboardList },
  { to: '/config', label: 'Config', icon: SlidersHorizontal },
  { to: '/app-state', label: 'App state', icon: Braces },
  { to: '/history', label: 'History', icon: History },
  { to: '/explorer', label: 'Explorer', icon: FolderTree },
]

export function AppSidebar() {
  const { pathname } = useLocation()
  return (
    <Sidebar>
      <SidebarHeader className="px-4 py-4">
        <Logo />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {NAV.map(({ to, label, icon: Icon }) => (
                <SidebarMenuItem key={to}>
                  <SidebarMenuButton
                    isActive={to === '/' ? pathname === '/' : pathname.startsWith(to)}
                    render={<NavLink to={to} />}
                  >
                    <Icon />
                    <span>{label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="gap-2 px-2 py-3">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton isActive={pathname.startsWith('/settings')} render={<NavLink to="/settings" />}>
              <Settings />
              <span>Settings</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        <p className="px-2 text-xs text-muted-foreground">Read-only, except when you sync or change profiles</p>
      </SidebarFooter>
    </Sidebar>
  )
}
