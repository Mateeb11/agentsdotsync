import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { getSnapshot, hidePanel, onHidden, onShown, onSnapshot, request, resizePanel } from './bridge'
import {
  HOME_CWD,
  accountLabel,
  attentionAction,
  errorText,
  isCancelled,
  openBadge,
  profileInitial,
  profileShares,
  spanLabel,
  syncLine,
  terminalLabel,
  todayHeadline,
  type SyncTone,
} from './model'
import type { GlanceAttention, GlanceProfile, GlanceSnapshot, PanelRequest, TerminalId } from './types'

const ERROR_MS = 6000
/** How often the footer's relative time ("Synced 5 min ago") is refreshed while the panel is visible. */
const CLOCK_MS = 30_000
const TILE_COLORS = 4

type Run = (key: string, req: PanelRequest, opts?: { hideOnOk?: boolean; onOk?: () => void }) => void

interface Ctx {
  pending: string | null
  errors: Record<string, string>
  run: Run
}

export function Panel() {
  // undefined = loading, null = service not running
  const [snap, setSnap] = useState<GlanceSnapshot | null | undefined>(undefined)
  const [expanded, setExpanded] = useState<string | null>(() => new URLSearchParams(location.search).get('expand'))
  const [pending, setPending] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const scroller = useRef<HTMLDivElement>(null)
  const busy = useRef(false)

  const load = useCallback(async () => {
    try {
      setSnap(await getSnapshot())
    } catch (e) {
      console.error('[panel] glance_snapshot failed:', e)
      setSnap(null)
    }
  }, [])

  useEffect(() => {
    void load()
    const offSnap = onSnapshot(setSnap)
    const offShown = onShown(() => {
      setExpanded(null)
      scroller.current?.scrollTo({ top: 0 })
      void load()
    })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void hidePanel()
      }
    }
    window.addEventListener('keydown', onKey)
    const t = timers.current
    return () => {
      offSnap()
      offShown()
      window.removeEventListener('keydown', onKey)
      t.forEach(clearTimeout)
    }
  }, [load])

  const showError = useCallback((key: string, msg: string) => {
    setErrors((e) => ({ ...e, [key]: msg }))
    const old = timers.current.get(key)
    if (old) clearTimeout(old)
    timers.current.set(
      key,
      setTimeout(() => {
        timers.current.delete(key)
        setErrors(({ [key]: _gone, ...rest }) => rest)
      }, ERROR_MS),
    )
  }, [])

  const run: Run = useCallback(
    (key, req, opts = {}) => {
      if (busy.current) return
      busy.current = true
      setPending(key)
      void (async () => {
        try {
          const r = await request(req)
          if (!r.ok) return showError(key, errorText(r.error))
          opts.onOk?.()
          if (opts.hideOnOk && !isCancelled(r.result)) {
            setExpanded(null)
            await hidePanel()
          }
        } catch (e) {
          showError(key, errorText(e))
        } finally {
          busy.current = false
          setPending(null)
        }
      })()
    },
    [showError],
  )

  const ctx: Ctx = { pending, errors, run }

  // The window follows the card: its natural height (max 640, then the middle scrolls) is sent to the app, only when
  // the whole-pixel height changes.
  const card = useRef<HTMLDivElement>(null)
  const sentHeight = useRef<number | null>(null)
  useEffect(() => {
    const el = card.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const h = Math.ceil(entry?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height)
      if (h === sentHeight.current) return
      sentHeight.current = h
      void resizePanel(h)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return (
    <div ref={card} className="flex max-h-[640px] w-[360px] flex-col overflow-hidden rounded-[var(--p-r-card)] border border-p-line bg-p-card text-p-fg">
      <Header snap={snap} ctx={ctx} />
      {snap === undefined ? (
        <p className="px-3.5 pb-4 text-xs text-p-muted">Loading…</p>
      ) : snap === null ? (
        <NotRunning onRetry={() => void load()} />
      ) : (
        <>
          <div ref={scroller} className="thin-scroll min-h-0 flex-1 overflow-y-auto pb-3">
            <TodayCard snap={snap} />
            <ProfilesSection snap={snap} ctx={ctx} expanded={expanded} setExpanded={setExpanded} setSnap={setSnap} />
            <Attention items={snap.attention} ctx={ctx} />
          </div>
          <Footer snap={snap} ctx={ctx} />
        </>
      )}
    </div>
  )
}

// ---- pieces ----

const btnBase = 'focus-ring inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap text-xs transition-colors duration-100 disabled:cursor-default disabled:opacity-55'

function busyProps(ctx: Ctx, key: string) {
  return { disabled: ctx.pending !== null, 'aria-busy': ctx.pending === key ? true : undefined } as const
}

function InlineError({ msg, className = '' }: { msg?: string; className?: string }) {
  if (!msg) return null
  return (
    <p role="alert" className={`text-[11px] leading-4 text-p-err ${className}`}>
      {msg}
    </p>
  )
}

function Logo() {
  return (
    // The app's mark: a squared dot (same shape as the menu bar icon).
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <rect x="5" y="5" width="14" height="14" rx="3.5" fill="var(--p-accent)" />
    </svg>
  )
}

function Header({ snap, ctx }: { snap: GlanceSnapshot | null | undefined; ctx: Ctx }) {
  return (
    <header className="px-3.5 pt-3.5 pb-3">
      <div className="flex items-center gap-2.5">
        <Logo />
        <div className="min-w-0 flex-1">
          <h1 className="text-sm font-semibold">AgentsDotSync</h1>
          {snap ? <div className="truncate text-xs text-p-muted">{snap.device}</div> : null}
        </div>
        {snap ? (
          <button
            type="button"
            aria-label="Open AgentsDotSync"
            className={`${btnBase} rounded-[var(--p-r-btn)] border border-p-btn-line bg-p-btn px-2.5 font-medium hover:border-p-btn-line-hover hover:bg-p-btn-hover`}
            onClick={() => ctx.run('open', { op: 'openUi' }, { hideOnOk: true })}
            {...busyProps(ctx, 'open')}
          >
            Open app
          </button>
        ) : null}
      </div>
      <InlineError msg={ctx.errors.open} className="mt-1 text-right" />
    </header>
  )
}

function NotRunning({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mx-3.5 mb-3.5 flex flex-col items-center gap-2 rounded-[var(--p-r-box)] border border-p-surface-line bg-p-surface px-4 py-6 text-center">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--p-muted)" strokeWidth="2" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M9 9l6 6M15 9l-6 6" />
      </svg>
      <p className="text-[13px] font-semibold">AgentsDotSync service not running</p>
      <p className="text-xs text-p-muted">
        Run: <code className="rounded bg-p-idle-bg px-1.5 py-0.5 font-mono text-[11px] text-p-fg select-text">ads tray</code>
      </p>
      <button type="button" onClick={onRetry} className={`${btnBase} mt-1 rounded-[var(--p-r-btn)] border border-p-btn-line bg-p-btn px-2.5 font-medium hover:border-p-btn-line-hover hover:bg-p-btn-hover`}>
        Try again
      </button>
    </div>
  )
}

function TodayCard({ snap }: { snap: GlanceSnapshot }) {
  const h = todayHeadline(snap.usage)
  const { by, shares } = profileShares(snap)
  return (
    <section aria-label="Usage" className="mx-3.5 rounded-[var(--p-r-box)] border border-p-surface-line bg-p-surface p-3">
      <div className="flex items-baseline justify-between text-xs text-p-muted">
        <span>Today</span>
        <span>{h.week}</span>
      </div>
      <div className="mt-0.5 flex items-baseline gap-2">
        <span className="text-[26px] leading-8 font-bold tracking-[-0.5px] tabular-nums">{h.big}</span>
        <span className="text-[13px] text-p-muted">{h.sub}</span>
      </div>
      {shares.length > 0 ? (
        <>
          <div
            role="img"
            aria-label={`Share of the last 7 days (${by}) by profile: ${shares.map((s) => `${s.name} ${s.label}`).join(', ')}`}
            className="mt-2.5 flex h-2 gap-0.5 overflow-hidden rounded-full"
          >
            {shares.map((s) => (
              <div key={s.name} className="h-full min-w-[3px] rounded-[2px]" style={{ flexGrow: s.share, flexBasis: 0, background: `var(--p-t${s.index % TILE_COLORS}-bar)` }} />
            ))}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-p-muted" aria-hidden="true">
            <span>7-day share</span>
            {shares.map((s) => (
              <span key={s.name} className="inline-flex items-center gap-1">
                <span className="size-1.5 rounded-full" style={{ background: `var(--p-t${s.index % TILE_COLORS}-bar)` }} />
                {s.name} {s.label}
              </span>
            ))}
          </div>
        </>
      ) : null}
    </section>
  )
}

function TerminalSwitch({ snap, ctx, setSnap }: { snap: GlanceSnapshot; ctx: Ctx; setSnap: (f: (s: GlanceSnapshot | null | undefined) => GlanceSnapshot | null | undefined) => void }) {
  const { available, chosen } = snap.terminals
  if (available.length === 0) return null
  const pick = (t: TerminalId) => {
    if (t === chosen) return
    ctx.run(
      'terminal',
      { op: 'setTerminal', terminal: t },
      // The service rewrites glance.json (→ glance://snapshot); show the choice right away meanwhile.
      { onOk: () => setSnap((s) => (s ? { ...s, terminals: { ...s.terminals, chosen: t } } : s)) },
    )
  }
  return (
    <div role="group" aria-label="Start Claude in" className="flex gap-0.5 rounded-[var(--p-r-btn)] bg-p-seg p-0.5">
      {available.map((t) => {
        const on = t === chosen
        return (
          <button
            key={t}
            type="button"
            aria-pressed={on}
            onClick={() => pick(t)}
            {...busyProps(ctx, 'terminal')}
            className={`${btnBase} h-7 rounded-[calc(var(--p-r-btn)-2px)] px-2 text-[11px] font-medium ${on ? 'seg-shadow bg-p-seg-on text-p-fg' : 'text-p-muted hover:bg-p-hover hover:text-p-fg'}`}
          >
            {terminalLabel(t)}
          </button>
        )
      })}
    </div>
  )
}

function ProfilesSection(props: {
  snap: GlanceSnapshot
  ctx: Ctx
  expanded: string | null
  setExpanded: (f: (cur: string | null) => string | null) => void
  setSnap: (f: (s: GlanceSnapshot | null | undefined) => GlanceSnapshot | null | undefined) => void
}) {
  const { snap, ctx } = props
  return (
    <section aria-labelledby="profiles-h">
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3.5 pb-1.5">
        <h2 id="profiles-h" className="text-xs font-semibold tracking-[0.4px] text-p-muted uppercase">
          Profiles
        </h2>
        <TerminalSwitch snap={snap} ctx={ctx} setSnap={props.setSnap} />
      </div>
      <InlineError msg={ctx.errors.terminal} className="px-3.5 pb-1 text-right" />
      {snap.profiles.length === 0 ? (
        <p className="px-3.5 text-xs text-p-muted">No Claude profiles found.</p>
      ) : (
        <ul className="flex flex-col gap-1.5 px-3.5">
          {snap.profiles.map((p, i) => (
            <li key={p.name}>
              <ProfileCard
                p={p}
                index={i}
                showCost={snap.usage.showCost}
                ctx={ctx}
                open={props.expanded === p.name}
                toggle={() => props.setExpanded((cur) => (cur === p.name ? null : p.name))}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ProfileCard({ p, index, showCost, ctx, open, toggle }: { p: GlanceProfile; index: number; showCost: boolean; ctx: Ctx; open: boolean; toggle: () => void }) {
  const tile = index % TILE_COLORS
  const badge = openBadge(p.openSessions)
  const key = `start:${p.name}`
  const chipsId = `chips-${index}`
  const start = (cwd: string) => ctx.run(key, { op: 'startClaude', profile: p.name, cwd }, { hideOnOk: true })
  const chip = `${btnBase} rounded-[var(--p-r-chip)] px-2.5`
  return (
    <div className="overflow-hidden rounded-[var(--p-r-box)] border border-p-surface-line bg-p-surface">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <div
          aria-hidden="true"
          className="flex size-[30px] shrink-0 items-center justify-center rounded-[var(--p-r-btn)] text-[13px] font-bold"
          style={{ background: `var(--p-t${tile}-bg)`, color: `var(--p-t${tile}-fg)` } as CSSProperties}
        >
          {profileInitial(p.name)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="truncate text-sm font-semibold">{p.name}</span>
            <span className="truncate text-[11px] text-p-muted">{p.command}</span>
          </div>
          <div className="flex min-w-0 text-xs whitespace-nowrap text-p-muted">
            {/* The account keeps priority; the 7-day figure (also in the Today card's share legend) gives way first. */}
            <span className="max-w-full shrink-0 truncate">{accountLabel(p.account)}</span>
            <span className="min-w-0 truncate">&nbsp;· 7d {spanLabel(p.week, showCost)}</span>
          </div>
        </div>
        <span
          className={`flex shrink-0 items-center gap-[5px] rounded-full px-1.5 py-[3px] text-xs font-medium ${badge.active ? 'bg-p-ok-bg text-p-ok-fg' : 'bg-p-idle-bg text-p-muted'}`}
          title={p.openProjects.length ? p.openProjects.join(', ') : undefined}
        >
          <span className={`size-1.5 rounded-full ${badge.active ? 'bg-p-ok-dot' : 'bg-p-off-dot'}`} />
          {badge.text}
        </span>
        <button
          type="button"
          aria-label={`Start ${p.name}: choose a folder`}
          aria-haspopup="true"
          aria-expanded={open}
          aria-controls={chipsId}
          onClick={toggle}
          disabled={ctx.pending !== null}
          className={`${btnBase} gap-1 rounded-[var(--p-r-btn)] pr-1.5 pl-2.5 font-semibold text-white ${open ? 'bg-p-accent-hover shadow-[inset_0_1px_2px_rgba(0,0,0,0.25)]' : 'bg-p-accent hover:bg-p-accent-hover'}`}
        >
          Start
          {/* A dropdown, not an action: the chevron shows it opens the folder list (and flips while open). */}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`transition-transform duration-150 ${open ? 'rotate-180' : ''}`}>
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      {open ? (
        <div id={chipsId} role="group" aria-label={`Start ${p.name} in`} className="flex flex-wrap gap-1.5 pr-3 pb-3 pl-[50px]">
          {p.recentProjects.map((pr) => (
            <button
              key={pr.path}
              type="button"
              title={pr.path}
              onClick={() => start(pr.path)}
              {...busyProps(ctx, key)}
              className={`${chip} max-w-full border border-p-btn-line bg-p-chip hover:border-p-btn-line-hover hover:bg-p-btn-hover`}
            >
              <span className="truncate">{pr.name}</span>
            </button>
          ))}
          <button type="button" title="Start in your home folder" onClick={() => start(HOME_CWD)} {...busyProps(ctx, key)} className={`${chip} border border-p-btn-line bg-p-chip hover:border-p-btn-line-hover hover:bg-p-btn-hover`}>
            Home folder
          </button>
          <button
            type="button"
            onClick={() => ctx.run(key, { op: 'chooseFolderAndStart', profile: p.name }, { hideOnOk: true })}
            {...busyProps(ctx, key)}
            className={`${chip} border border-dashed border-p-dash text-p-muted hover:bg-p-hover hover:text-p-fg`}
          >
            Choose folder…
          </button>
          <InlineError msg={ctx.errors[key]} className="w-full" />
        </div>
      ) : (
        <InlineError msg={ctx.errors[key]} className="px-3 pb-2" />
      )}
    </div>
  )
}

function AlertIcon({ level }: { level: GlanceAttention['level'] }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={level === 'error' ? 'var(--p-err-icon)' : 'var(--p-warn-icon)'} strokeWidth="2" aria-hidden="true" className="shrink-0">
      <path d="M12 8v5M12 16.5h.01" />
      <circle cx="12" cy="12" r="9" />
    </svg>
  )
}

function Attention({ items, ctx }: { items: GlanceAttention[]; ctx: Ctx }) {
  if (items.length === 0) return null
  return (
    <section aria-label="Needs attention" className="mx-3.5 mt-3 flex flex-col gap-1.5">
      {items.map((a, i) => {
        const key = `attention:${i}`
        const act = attentionAction(a)
        const err = a.level === 'error'
        return (
          <div key={`${a.kind}:${i}`}>
            <div className={`flex items-center gap-2.5 rounded-[var(--p-r-box)] border py-1 pr-1.5 pl-3 ${err ? 'border-p-err-line bg-p-err-bg' : 'border-p-warn-line bg-p-warn-bg'}`}>
              <AlertIcon level={a.level} />
              <p className={`min-w-0 flex-1 py-1.5 text-xs ${err ? 'text-p-err-fg' : 'text-p-warn-fg'}`}>{a.message}</p>
              <button
                type="button"
                onClick={() => ctx.run(key, act.req, { hideOnOk: true })}
                {...busyProps(ctx, key)}
                className={`${btnBase} rounded-[var(--p-r-btn)] px-2 font-semibold hover:bg-p-hover ${err ? 'text-p-err-act' : 'text-p-warn-act'}`}
              >
                {act.label}
              </button>
            </div>
            <InlineError msg={ctx.errors[key]} className="mt-0.5 px-3" />
          </div>
        )
      })}
    </section>
  )
}

const DOT: Record<SyncTone, string> = { off: 'bg-p-off-dot', ok: 'bg-p-ok-dot', busy: 'bg-p-accent animate-pulse', warn: 'bg-p-warn-dot', error: 'bg-p-err' }

/** The current time, refreshed every CLOCK_MS while the panel is visible: stopped on panel://hidden, restarted (and
 *  refreshed at once) on panel://shown. */
function useClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let tick: ReturnType<typeof setInterval> | null = null
    const stop = () => {
      if (tick !== null) clearInterval(tick)
      tick = null
    }
    const start = () => {
      stop()
      setNow(Date.now())
      tick = setInterval(() => setNow(Date.now()), CLOCK_MS)
    }
    start()
    const offShown = onShown(start)
    const offHidden = onHidden(stop)
    return () => {
      stop()
      offShown()
      offHidden()
    }
  }, [])
  return now
}

function Footer({ snap, ctx }: { snap: GlanceSnapshot; ctx: Ctx }) {
  const now = useClock()
  const line = syncLine(snap.sync, now)
  const linkCls = `${btnBase} -mx-1 rounded px-1 font-medium text-p-link underline-offset-2 hover:underline`
  let extra: ReactNode = null
  if (line.link) {
    const page = line.link.page
    extra = (
      <button type="button" className={linkCls} onClick={() => ctx.run('sync-link', { op: 'openUi', page }, { hideOnOk: true })} {...busyProps(ctx, 'sync-link')}>
        {line.link.label}
      </button>
    )
  } else if (line.action) {
    const req = line.action.req
    extra = (
      <button type="button" className={linkCls} onClick={() => ctx.run('sync-link', req)} {...busyProps(ctx, 'sync-link')}>
        {line.action.label}
      </button>
    )
  }
  return (
    <footer className="border-t border-p-line px-3.5 py-1.5 text-xs text-p-muted">
      <div className="flex min-h-8 items-center gap-2.5">
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${DOT[line.tone]}`} />
        <span className="flex min-w-0 flex-1 items-center gap-1" role="status">
          <span className={`truncate ${line.tone === 'error' ? 'font-medium text-p-err' : ''}`} title={line.text}>
            {line.text}
          </span>
          {extra ? (
            <>
              <span aria-hidden="true">·</span>
              {extra}
            </>
          ) : null}
        </span>
        {line.syncNow ? (
          <button
            type="button"
            onClick={() => ctx.run('sync', { op: 'syncNow' })}
            {...busyProps(ctx, 'sync')}
            disabled={ctx.pending !== null || snap.sync.state === 'syncing'}
            className={`${btnBase} rounded-[var(--p-r-btn)] border border-p-btn-line bg-p-btn px-2.5 font-medium text-p-fg hover:border-p-btn-line-hover hover:bg-p-btn-hover`}
          >
            {ctx.pending === 'sync' ? 'Syncing…' : 'Sync now'}
          </button>
        ) : null}
      </div>
      <InlineError msg={ctx.errors.sync ?? ctx.errors['sync-link']} className="pb-1" />
    </footer>
  )
}
