import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { Category } from '@/lib/api'
import { cn } from '@/lib/utils'

const INFO: Record<Category, { label: string; hint: string; className: string }> = {
  config: { label: 'Config', hint: 'Your setup: settings, skills, instructions. Will sync.', className: 'bg-primary/10 text-primary border-primary/20' },
  sessions: { label: 'Sessions', hint: 'Conversations, history, plans and memory. Will sync when a session ends.', className: 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/20' },
  rebuildable: { label: 'Rebuildable', hint: 'Caches Claude can download again. Not synced.', className: 'bg-muted text-muted-foreground' },
  machine: { label: 'This machine', hint: 'Temporary or machine-specific files. Never synced.', className: 'bg-muted text-muted-foreground' },
  secret: { label: 'Secret', hint: 'Login or key material. Never read, never synced.', className: 'bg-destructive/10 text-destructive border-destructive/20' },
  unknown: { label: 'Unknown', hint: 'Not recognized yet. Shown so you can see new files.', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20' },
}

export function CategoryBadge({ category, className }: { category: Category; className?: string }) {
  const info = INFO[category]
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" className={cn('font-normal', info.className, className)} />}>{info.label}</TooltipTrigger>
      <TooltipContent>{info.hint}</TooltipContent>
    </Tooltip>
  )
}
