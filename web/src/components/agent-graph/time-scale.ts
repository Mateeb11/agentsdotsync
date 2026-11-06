import { clockOpts } from '@/lib/format'

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200].map((s) => s * 1000)
const IDLE_MS = 10 * 60_000 // quiet longer than this is drawn as a short break
const GAP_SHARE = 0.025 // width of one break, as a share of the axis

export interface TimeScale {
  pct: (t: number) => number // 0..100
  ticks: { t: number; pct: number; label: string }[]
  gaps: { from: number; to: number; ms: number }[] // in pct
}

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()
const clock = (t: number, seconds: boolean) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), ...clockOpts() })
const dayClock = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...clockOpts() })

/**
 * A time axis over [t0, t1] where long quiet stretches (no sub-agent running) shrink to a short break, so a session
 * that spans days still shows each burst of agents readably.
 */
export function timeScale(intervals: [number, number][], t0: number, t1: number): TimeScale {
  // busy stretches, merged across short pauses
  const sorted = intervals.filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0])
  const busy: [number, number][] = []
  for (const [a, b] of sorted) {
    const last = busy[busy.length - 1]
    if (last && a - last[1] <= IDLE_MS) last[1] = Math.max(last[1], b)
    else busy.push([a, b])
  }
  if (!busy.length || busy[0][0] - t0 > IDLE_MS) busy.unshift([t0, t0])
  else busy[0][0] = Math.min(busy[0][0], t0)
  const lastBusy = busy[busy.length - 1]
  if (t1 - lastBusy[1] > IDLE_MS) busy.push([t1, t1])
  else lastBusy[1] = Math.max(lastBusy[1], t1)

  const gapCount = busy.length - 1
  const busyMs = busy.reduce((n, [a, b]) => n + (b - a), 0) || 1
  const gapW = gapCount ? Math.min(GAP_SHARE, 0.3 / gapCount) : 0
  const busyW = 1 - gapW * gapCount
  // segment start positions (0..1)
  const segs: { a: number; b: number; x: number; w: number }[] = []
  let x = 0
  for (let i = 0; i < busy.length; i++) {
    const [a, b] = busy[i]
    const w = ((b - a) / busyMs) * busyW
    segs.push({ a, b, x, w })
    x += w + (i < gapCount ? gapW : 0)
  }

  const pct = (t: number) => {
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]
      if (t <= s.b || i === segs.length - 1) {
        if (t < s.a && i > 0) {
          const prev = segs[i - 1]
          const f = (t - prev.b) / (s.a - prev.b)
          return (prev.x + prev.w + f * gapW) * 100
        }
        const f = s.b === s.a ? 0 : (Math.min(t, s.b) - s.a) / (s.b - s.a)
        return (s.x + Math.max(0, f) * s.w) * 100
      }
    }
    return 100
  }

  const ticks: TimeScale['ticks'] = []
  let prevT: number | null = null
  for (const s of segs) {
    const n = Math.max(1, Math.floor(s.w * 8)) // ~8 ticks across the whole axis
    const step = STEPS.find((st) => (s.b - s.a) / st <= n) ?? 86_400_000
    const times = [s.a]
    for (let t = Math.ceil(s.a / step) * step; t <= s.b; t += step) if ((t - s.a) / (s.b - s.a || 1) > 0.12 / Math.max(s.w * 8, 1)) times.push(t)
    for (const t of times) {
      const p = pct(t)
      const withDay = prevT === null || !sameDay(prevT, t)
      const last = ticks[ticks.length - 1]
      // keep labels apart (a label with a date is wider) and off the right edge
      if (last && p - last.pct < (last.label.length > 9 ? 13 : 8)) continue
      if (p > 90) continue
      ticks.push({ t, pct: p, label: withDay ? dayClock(t) : clock(t, step < 60_000) })
      prevT = t
    }
  }
  const gaps = segs.slice(1).map((s, i) => ({ from: (segs[i].x + segs[i].w) * 100, to: s.x * 100, ms: s.a - segs[i].b }))
  return { pct, ticks, gaps }
}
