export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

// 12/24-hour clock from settings; undefined follows the browser's language.
let hour12: boolean | undefined

export function setClock(clock: 'auto' | '12h' | '24h') {
  hour12 = clock === 'auto' ? undefined : clock === '12h'
}

/** Add to any toLocale…String options that show a time. */
export const clockOpts = (): { hour12?: boolean } => (hour12 === undefined ? {} : { hour12 })

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', ...clockOpts() })
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", then a date. */
export function timeAgo(ms: number | null, now = Date.now()): string {
  if (ms == null) return '—'
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  if (d < 14) return `${d} day${d === 1 ? '' : 's'} ago`
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' })
}

/** Running time like "2 h 5 min" or "3 days". */
export function duration(fromMs: number | null, now = Date.now()): string {
  if (fromMs == null) return '—'
  const m = Math.max(0, Math.round((now - fromMs) / 60000))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ${m % 60} min`
  const d = Math.floor(h / 24)
  return `${d} day${d === 1 ? '' : 's'} ${h % 24} h`
}

export function formatCost(usd: number | null): string {
  return usd == null ? '—' : `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(0)}`
}

/** "claude-opus-5-5" → "Opus 5.5" */
export function modelName(model: string | null): string {
  if (!model) return '—'
  const m = model.match(/claude-([a-z]+)-(\d+)(?:-(\d+))?/)
  if (!m) return model
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] && m[3].length <= 2 ? `.${m[3]}` : ''}`
}

/** 1234 → "1.2k", 3_916_000_000 → "3.9B" */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  const units = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'k'],
  ] as const
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size
      return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)}${unit}`
    }
  }
  return String(n)
}

/** "in 2 h 5 min" / "in 3 days" for a future time. */
export function timeUntil(ms: number | null, now = Date.now()): string {
  if (ms == null) return '—'
  const m = Math.round((ms - now) / 60000)
  if (m <= 0) return 'now'
  if (m < 60) return `in ${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return `in ${h} h ${m % 60} min`
  const d = Math.floor(h / 24)
  return `in ${d} day${d === 1 ? '' : 's'} ${h % 24} h`
}

/** $0.42, $137.29, $1,271 */
export function formatUSD(n: number): string {
  if (n >= 1000) return `$${Math.round(n).toLocaleString()}`
  return `$${n.toFixed(2)}`
}
