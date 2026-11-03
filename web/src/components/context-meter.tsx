import { AlertTriangle } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { ContextInfo } from '@/lib/api'
import { formatTokens } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useSetting } from '@/lib/settings'

export const contextShare = (c: ContextInfo) => Math.min(1, c.tokens / c.window)

/** "700K / 1M · 70%" with a thin bar; flags conversations close to the limit with an icon and words, not color alone. */
export function ContextMeter({ context, compact = false, className }: { context: ContextInfo | null; compact?: boolean; className?: string }) {
  // Above this share of the window (settings, default 80%), Claude Code will soon compact the conversation.
  const [nearLimit] = useSetting('warnings', 'contextNearLimit', 80)
  if (!context) return <span className="text-xs text-muted-foreground">—</span>
  const share = contextShare(context)
  const near = share * 100 >= nearLimit
  return (
    <Tooltip>
      <TooltipTrigger render={<div className={cn('min-w-0 space-y-1', compact ? 'w-24' : 'w-full', className)} />}>
        <div className="flex items-center gap-1 text-xs tabular-nums">
          {near && <AlertTriangle className="size-3 shrink-0 text-[var(--status-idle)]" aria-hidden />}
          <span className={cn(near ? 'text-foreground' : 'text-muted-foreground')}>
            {compact ? `${Math.round(share * 100)}%` : `${formatTokens(context.tokens)} / ${formatTokens(context.window)} · ${Math.round(share * 100)}%`}
          </span>
          {near && !compact && <span className="text-foreground">· near the limit</span>}
        </div>
        <div className="h-1.5 rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(1, share * 100)}%` }} />
        </div>
      </TooltipTrigger>
      <TooltipContent>
        <div>
          Context: {formatTokens(context.tokens)} of {formatTokens(context.window)} tokens ({Math.round(share * 100)}%)
        </div>
        <div>Peak {formatTokens(context.peak)}{context.compactions ? ` · compacted ${context.compactions}×` : ''}</div>
        {near && <div>Claude Code will compact it soon. Starting a fresh session keeps more detail.</div>}
      </TooltipContent>
    </Tooltip>
  )
}
