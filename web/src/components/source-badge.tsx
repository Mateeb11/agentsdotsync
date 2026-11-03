import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { SettingsSource } from '@/lib/api'
import { cn } from '@/lib/utils'

const INFO: Record<SettingsSource, { label: string; hint: string }> = {
  user: { label: 'settings.json', hint: 'Your user settings, for every project.' },
  local: { label: 'settings.local.json', hint: 'Local overrides, usually written when you approve a permission. They win over settings.json.' },
}

export function SourceBadge({ source, className }: { source: SettingsSource; className?: string }) {
  const i = INFO[source]
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" className={cn('shrink-0 font-mono text-[11px] font-normal text-muted-foreground', className)} />}>
        {i.label}
      </TooltipTrigger>
      <TooltipContent>{i.hint}</TooltipContent>
    </Tooltip>
  )
}
