import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Code2, Copy, FolderOpen, FolderTree, SquareTerminal } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { api, type Opener, type OpenTarget } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'
import { cn } from '@/lib/utils'

const GROUPS: { kind: Opener['kind']; label: string; icon: typeof FolderOpen }[] = [
  { kind: 'files', label: 'Show', icon: FolderOpen },
  { kind: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { kind: 'editor', label: 'Editor', icon: Code2 },
]

/**
 * "Open in ▾": AgentsDotSync's Explorer (when `explorerPath` is given), Finder, a terminal there, or an editor.
 * Nothing is changed. `onOpen` replaces the default request (e.g. profile folders outside the selected profile).
 */
export function OpenInMenu(props: { target: OpenTarget; path?: string; explorerPath?: string; className?: string; size?: 'sm' | 'xs'; onOpen?: (app: string) => Promise<unknown> }) {
  const { target, path, explorerPath, className, size = 'sm', onOpen } = props
  const { provider, profile } = useProfile()
  const navigate = useNavigate()
  const { data: openers = [] } = useQuery({ queryKey: ['openers'], queryFn: api.openers, staleTime: Infinity })

  const open = async (o: Opener) => {
    try {
      await (onOpen ? onOpen(o.id) : api.openIn(provider, profile!.id, o.id, target))
    } catch (e) {
      toast.error(`Couldn't open in ${o.label}: ${(e as Error).message}`)
    }
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path!)
      toast.success('Path copied')
    } catch {
      toast.error('Could not copy the path')
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size={size} className={cn('gap-1.5', className)} onClick={(e) => e.stopPropagation()} />}
      >
        Open in <ChevronDown className="size-3.5 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44" onClick={(e) => e.stopPropagation()}>
        {explorerPath && (
          <DropdownMenuGroup>
            <DropdownMenuLabel className="text-xs text-muted-foreground">AgentsDotSync</DropdownMenuLabel>
            <DropdownMenuItem onClick={() => navigate(`/explorer?path=${encodeURIComponent(explorerPath)}`)}>
              <FolderTree className="size-4" /> Explorer
            </DropdownMenuItem>
          </DropdownMenuGroup>
        )}
        {GROUPS.map((g, i) => {
          const items = openers.filter((o) => o.kind === g.kind)
          if (!items.length) return null
          return (
            <DropdownMenuGroup key={g.kind}>
              {(i > 0 || explorerPath) && <DropdownMenuSeparator />}
              <DropdownMenuLabel className="text-xs text-muted-foreground">{g.label}</DropdownMenuLabel>
              {items.map((o) => (
                <DropdownMenuItem key={o.id} onClick={() => open(o)}>
                  <g.icon className="size-4" /> {o.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          )
        })}
        {path && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={copy}>
              <Copy className="size-4" /> Copy path
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
