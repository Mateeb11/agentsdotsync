import { useEffect, useMemo, useRef, useState } from 'react'
import type { Compaction, ContextPoint } from '@/lib/api'
import { clockOpts, formatTokens } from '@/lib/format'

const H = 160
const PAD = { top: 8, right: 8, bottom: 20, left: 44 }

const time = (ms: number | null) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...clockOpts() }) : '')

/**
 * Context size at each reply, as one line, with the window as a dashed ceiling and compactions as markers.
 * X is the reply number, so long idle gaps don't squash the conversation.
 */
export function ContextChart({ points, compactions, window }: { points: ContextPoint[]; compactions: Compaction[]; window: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(640)
  const [hover, setHover] = useState<number | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const max = Math.max(window, ...points.map((p) => p.tokens))
  const w = width - PAD.left - PAD.right
  const h = H - PAD.top - PAD.bottom
  const x = (i: number) => PAD.left + (points.length <= 1 ? 0 : (i / (points.length - 1)) * w)
  const y = (v: number) => PAD.top + h - (v / max) * h
  const path = useMemo(() => points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.tokens).toFixed(1)}`).join(''), [points, width, max]) // eslint-disable-line react-hooks/exhaustive-deps

  // Place each compaction at the first reply after it.
  const marks = compactions
    .map((c) => ({ c, i: points.findIndex((p) => c.at !== null && p.at !== null && p.at >= c.at) }))
    .filter((m) => m.i >= 0)

  if (!points.length) return <p className="text-sm text-muted-foreground">No replies with token counts yet.</p>
  const ticks = [0, 0.5, 1].map((f) => f * window)
  const hp = hover !== null ? points[hover] : null

  return (
    <div
      ref={ref}
      className="relative"
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const r = ref.current!.getBoundingClientRect()
        const i = Math.round(((e.clientX - r.left - PAD.left) / w) * (points.length - 1))
        setHover(Math.max(0, Math.min(points.length - 1, i)))
      }}
    >
      <svg width={width} height={H} role="img" aria-label="Context size over the conversation">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeDasharray={t === window ? '4 3' : undefined} />
            <text x={PAD.left - 6} y={y(t) + 3} textAnchor="end" fontSize="10" fill="var(--muted-foreground)">
              {formatTokens(t)}
            </text>
          </g>
        ))}
        {marks.map(({ c, i }) => (
          <g key={`${c.at}-${i}`}>
            <line x1={x(i)} x2={x(i)} y1={PAD.top} y2={PAD.top + h} stroke="var(--muted-foreground)" strokeDasharray="2 3" />
            <text x={x(i) + 3} y={PAD.top + 10} fontSize="10" fill="var(--muted-foreground)">
              compacted
            </text>
          </g>
        ))}
        <path d={path} fill="none" stroke="var(--primary)" strokeWidth={2} strokeLinejoin="round" />
        {hp && hover !== null && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + h} stroke="var(--muted-foreground)" strokeOpacity={0.4} />
            <circle cx={x(hover)} cy={y(hp.tokens)} r={4} fill="var(--primary)" stroke="var(--card)" strokeWidth={2} />
          </g>
        )}
        <text x={PAD.left} y={H - 4} fontSize="10" fill="var(--muted-foreground)">
          first reply
        </text>
        <text x={width - PAD.right} y={H - 4} fontSize="10" textAnchor="end" fill="var(--muted-foreground)">
          latest
        </text>
      </svg>
      {hp && hover !== null && (
        <div
          className="pointer-events-none absolute top-0 rounded-md border bg-popover px-2 py-1 text-xs shadow-sm"
          style={{ left: Math.min(Math.max(0, x(hover) - 70), width - 150) }}
        >
          <div className="font-medium tabular-nums">
            {formatTokens(hp.tokens)} ({Math.round((hp.tokens / window) * 100)}%)
          </div>
          <div className="text-muted-foreground">{time(hp.at)}</div>
        </div>
      )}
    </div>
  )
}
