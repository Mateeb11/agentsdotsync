import { formatUSD } from '@/lib/format'
import type { AgentStatus } from '@/lib/api'

export const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)', 'var(--series-5)', 'var(--series-6)']

/** A model keeps its color everywhere on the page: colors follow the given order (most cost first). */
export function modelColors(models: string[]): (model: string | null) => string {
  const map = new Map(models.map((m, i) => [m, SERIES[i] ?? 'var(--muted-foreground)']))
  return (m) => (m && map.get(m)) || 'var(--muted-foreground)'
}

/** Border tint for a node's cost relative to the most expensive one: faint purple → strong purple → amber at the top. */
export function costTint(ratio: number): string {
  const r = Math.max(0, Math.min(1, ratio))
  if (r >= 0.75) return `color-mix(in oklch, var(--status-idle) ${Math.round(55 + (r - 0.75) * 180)}%, var(--primary))`
  return `color-mix(in oklch, var(--primary) ${Math.round(12 + r * 75)}%, var(--border))`
}

export const STATUS_LABEL: Record<AgentStatus, string> = { running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' }

export const STATUS_TEXT: Record<AgentStatus, string> = {
  running: 'text-[var(--status-working)]',
  done: 'text-muted-foreground',
  failed: 'text-destructive',
  stopped: 'text-muted-foreground/70',
}

export const STATUS_DOT: Record<AgentStatus, string> = {
  running: 'bg-[var(--status-working)]',
  done: 'bg-primary/60',
  failed: 'bg-destructive',
  stopped: 'bg-muted-foreground/40',
}

/** Costs come back as null when they're hidden in settings; never crash on that. */
export const usd = (n: number | null | undefined) => (n == null ? '—' : formatUSD(n))
