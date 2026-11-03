import { Check, ChevronsUpDown, User } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useProfile } from '@/lib/profile-context'

export function ProfileSwitcher() {
  const { profiles, profile, setProfileId } = useProfile()
  if (!profile) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="gap-2" />}>
        <User className="size-4 text-primary" />
        <span>Claude Code · {profile.name}</span>
        <ChevronsUpDown className="size-3.5 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-64">
        {profiles.map((p) => (
          <DropdownMenuItem key={p.id} onClick={() => setProfileId(p.id)} className="flex items-start gap-2">
            <Check className={p.id === profile.id ? 'mt-0.5 size-4 text-primary' : 'mt-0.5 size-4 opacity-0'} />
            <div>
              <div>{p.name}</div>
              <div className="text-xs text-muted-foreground">{p.root}</div>
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
