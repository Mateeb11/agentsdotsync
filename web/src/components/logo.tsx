import { cn } from '@/lib/utils'

/** Wordmark: the full product name, with "Dot" in the brand purple. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn('text-lg font-semibold tracking-tight select-none', className)}>
      Agents<span className="text-primary">Dot</span>Sync
    </span>
  )
}
