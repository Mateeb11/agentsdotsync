import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { getSnapshot, hidePanel, onHidden, onShown, onSnapshot, request, resizePanel } from './bridge'
import { HOME_CWD, accountLabel, attentionAction, errorText, isCancelled, openBadge, profileShares, syncLine, syncMenu, terminalLabel, todayHeadline, type SyncTone } from './model'
import type { GlanceAttention, GlanceProfile, GlanceSnapshot, PanelRequest, TerminalId } from './types'

const ERROR_MS = 6000
/** How often the footer's relative time ("Synced 5 min ago") is refreshed while the panel is visible. */
const CLOCK_MS = 30_000

type Run = (key: string, req: PanelRequest, opts?: { hideOnOk?: boolean; onOk?: () => void }) => void
type SetSnap = (f: (s: GlanceSnapshot | null | undefined) => GlanceSnapshot | null | undefined) => void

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
    <div ref={card} className="panel" aria-busy={pending !== null || undefined}>
      <Header snap={snap} ctx={ctx} />
      {snap === undefined ? (
        <p className="loading">Loading…</p>
      ) : snap === null ? (
        <NotRunning onRetry={() => void load()} />
      ) : (
        <>
          <div ref={scroller} className="scroll">
            <UsageTile snap={snap} />
            <div className="sep" />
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

function busyProps(ctx: Ctx, key: string, extraDisabled = false) {
  return { disabled: ctx.pending !== null || extraDisabled, 'aria-busy': ctx.pending === key ? true : undefined } as const
}

function InlineError({ msg, indent = 0 }: { msg?: string; indent?: number }) {
  if (!msg) return null
  return (
    <p role="alert" className="err" style={indent ? { paddingLeft: indent } : undefined}>
      {msg}
    </p>
  )
}

/** The app's mark: a squared dot (same shape as the menu bar icon), in the text colour. */
function Mark() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="5" y="5" width="14" height="14" rx="3.5" fill="currentColor" />
    </svg>
  )
}

function Header({ snap, ctx }: { snap: GlanceSnapshot | null | undefined; ctx: Ctx }) {
  return (
    <>
      <header className="head">
        <Mark />
        <div className="titles">
          <h1>AgentsDotSync</h1>
          {snap ? <div className="device">{snap.device}</div> : null}
        </div>
        {snap ? (
          <button type="button" className="push" aria-label="Open AgentsDotSync" onClick={() => ctx.run('open', { op: 'openUi' }, { hideOnOk: true })} {...busyProps(ctx, 'open')}>
            Open App
          </button>
        ) : null}
      </header>
      <InlineError msg={ctx.errors.open} />
    </>
  )
}

function NotRunning({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="down">
      <p className="title">AgentsDotSync service not running</p>
      <p>
        Run: <code>ads tray</code>
      </p>
      <button type="button" className="push" onClick={onRetry} style={{ marginTop: 4 }}>
        Try Again
      </button>
    </div>
  )
}

/** Share colours by profile position: the accent, then greys getting lighter. */
const shareColor = (i: number) => (i === 0 ? 'var(--sel)' : i === 1 ? 'var(--seg2)' : 'var(--seg3)')

function UsageTile({ snap }: { snap: GlanceSnapshot }) {
  const h = todayHeadline(snap.usage)
  const { by, shares } = profileShares(snap)
  return (
    <section aria-label="Usage" className="tile">
      <div className="top">
        <span>Today</span>
        <span>{h.week}</span>
      </div>
      <div className="big">
        <b>{h.big}</b>
        <span>{h.sub}</span>
      </div>
      {shares.length > 0 ? (
        <>
          <div className="bar" role="img" aria-label={`Last 7 days (${by}) by profile: ${shares.map((s) => `${s.name} ${s.label}`).join(', ')}`}>
            {shares.map((s) => (
              <div key={s.name} style={{ flexGrow: s.share, flexBasis: 0, background: shareColor(s.index) }} />
            ))}
          </div>
          <div className="legend" aria-hidden="true">
            {shares.map((s) => (
              <span key={s.name}>
                <span className="dot" style={{ background: shareColor(s.index) }} />
                {s.name} {s.amount}
              </span>
            ))}
          </div>
        </>
      ) : null}
    </section>
  )
}

/** Up/down chevrons of a native pop-up button. */
function PopupChevrons() {
  return (
    <svg width="9" height="11" viewBox="0 0 9 11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 4 4.5 1.5 7.5 4M1.5 7 4.5 9.5 7.5 7" />
    </svg>
  )
}

/** Native-looking pop-up button with a small menu of the available terminals. */
function TerminalPopup({ snap, ctx, setSnap }: { snap: GlanceSnapshot; ctx: Ctx; setSnap: SetSnap }) {
  const { available, chosen } = snap.terminals
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)

  const menuItems = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])]

  // A hidden panel closes its menu (so it doesn't reappear open on the next show).
  useEffect(() => {
    if (!open) return
    return onHidden(() => setOpen(false))
  }, [open])

  // Close on a click anywhere else.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // Focus the chosen (or first) item when the menu opens.
  useEffect(() => {
    if (!open) return
    const items = menuItems()
    ;(items.find((b) => b.getAttribute('aria-checked') === 'true') ?? items[0])?.focus()
  }, [open])

  if (available.length === 0) return null
  const current = chosen ?? available[0]

  const close = (refocus: boolean) => {
    setOpen(false)
    if (refocus) button.current?.focus()
  }
  const pick = (t: TerminalId) => {
    close(true)
    if (t === chosen) return
    ctx.run(
      'terminal',
      { op: 'setTerminal', terminal: t },
      // The service rewrites glance.json (→ glance://snapshot); show the choice right away meanwhile.
      { onOk: () => setSnap((s) => (s ? { ...s, terminals: { ...s.terminals, chosen: t } } : s)) },
    )
  }
  const onMenuKey = (e: ReactKeyboardEvent) => {
    const items = menuItems()
    const i = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'Escape') {
      // Close the menu, not the panel.
      e.preventDefault()
      e.stopPropagation()
      close(true)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = items.length
      items[(i + (e.key === 'ArrowDown' ? 1 : n - 1) + n) % n]?.focus()
    } else if (e.key === 'Tab') {
      close(false)
    }
  }

  return (
    <div
      ref={wrap}
      onBlur={(e) => {
        if (open && !wrap.current?.contains(e.relatedTarget as Node | null)) setOpen(false)
      }}
    >
      <button
        ref={button}
        type="button"
        className="push small"
        aria-label={`Start Claude in ${terminalLabel(current)}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            setOpen(true)
          }
        }}
        {...busyProps(ctx, 'terminal')}
      >
        {terminalLabel(current)}
        <PopupChevrons />
      </button>
      {open ? (
        <div ref={menu} className="menu" role="menu" aria-label="Start Claude in" onKeyDown={onMenuKey}>
          {available.map((t) => (
            <button key={t} type="button" role="menuitemradio" aria-checked={t === current} className="row" onClick={() => pick(t)}>
              <span className="check" aria-hidden="true">
                {t === current ? (
                  <svg className="keep" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M1.5 5.2 4 7.6 8.5 2.4" />
                  </svg>
                ) : null}
              </span>
              <span className="label">{terminalLabel(t)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function ProfilesSection(props: { snap: GlanceSnapshot; ctx: Ctx; expanded: string | null; setExpanded: (f: (cur: string | null) => string | null) => void; setSnap: SetSnap }) {
  const { snap, ctx } = props
  return (
    <section aria-labelledby="profiles-h">
      <div className="section-h">
        <h2 id="profiles-h">Profiles</h2>
        <TerminalPopup snap={snap} ctx={ctx} setSnap={props.setSnap} />
      </div>
      <InlineError msg={ctx.errors.terminal} />
      {snap.profiles.length === 0 ? (
        <p className="empty">No Claude profiles found.</p>
      ) : (
        <ul>
          {snap.profiles.map((p, i) => (
            <li key={p.name}>
              <ProfileRow p={p} index={i} ctx={ctx} open={props.expanded === p.name} toggle={() => props.setExpanded((cur) => (cur === p.name ? null : p.name))} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const PersonIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--fg2)" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" style={{ flexShrink: 0 }}>
    <circle cx="12" cy="8" r="3.5" />
    <path d="M5 20c1.2-3.6 3.8-5.5 7-5.5s5.8 1.9 7 5.5" />
  </svg>
)
const FolderIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
)
const HomeIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" />
  </svg>
)

function ProfileRow({ p, index, ctx, open, toggle }: { p: GlanceProfile; index: number; ctx: Ctx; open: boolean; toggle: () => void }) {
  const badge = openBadge(p.openSessions)
  const key = `start:${p.name}`
  const listId = `folders-${index}`
  const start = (cwd: string) => ctx.run(key, { op: 'startClaude', profile: p.name, cwd }, { hideOnOk: true })
  return (
    <div>
      <div className="profile">
        <PersonIcon />
        <div className="who">
          <div className="name">{p.name}</div>
          <div className="meta" title={p.openProjects.length ? p.openProjects.join(', ') : undefined}>
            <span className={`dot${badge.active ? ' green' : ''}`} aria-hidden="true" />
            <span>
              {accountLabel(p.account)} · {badge.text}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="push"
          aria-label={`Start ${p.name}: choose a folder`}
          aria-haspopup="true"
          aria-expanded={open}
          aria-controls={listId}
          onClick={toggle}
          disabled={ctx.pending !== null}
        >
          Start
          {/* A dropdown, not an action: the chevron shows it opens the folder list (and flips while open). */}
          <svg className={`chev${open ? ' up' : ''}`} width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
      </div>
      {open ? (
        <div id={listId} role="group" aria-label={`Start ${p.name} in`} className="folders">
          {p.recentProjects.map((pr) => (
            <button key={pr.path} type="button" className="row" title={pr.path} onClick={() => start(pr.path)} {...busyProps(ctx, key)}>
              <FolderIcon />
              <span className="label">{pr.name}</span>
            </button>
          ))}
          <button type="button" className="row" title="Start in your home folder" onClick={() => start(HOME_CWD)} {...busyProps(ctx, key)}>
            <HomeIcon />
            <span className="label">Home</span>
          </button>
          <div className="sep tight" />
          <button type="button" className="row" onClick={() => ctx.run(key, { op: 'chooseFolderAndStart', profile: p.name }, { hideOnOk: true })} {...busyProps(ctx, key)}>
            <span className="label">Choose Folder…</span>
          </button>
        </div>
      ) : null}
      <InlineError msg={ctx.errors[key]} indent={34} />
    </div>
  )
}

function AlertIcon({ level }: { level: GlanceAttention['level'] }) {
  return (
    <svg className={level === 'error' ? 'alert-error' : 'alert-warn'} width="15" height="15" viewBox="0 0 24 24" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3 2 20h20z" />
      <path d="M12 10v4M12 17h.01" />
    </svg>
  )
}

function Attention({ items, ctx }: { items: GlanceAttention[]; ctx: Ctx }) {
  if (items.length === 0) return null
  return (
    <section aria-label="Needs attention">
      <div className="sep" />
      {items.map((a, i) => {
        const key = `attention:${i}`
        const act = attentionAction(a)
        return (
          <div key={`${a.kind}:${i}`}>
            <button type="button" className="row alert" onClick={() => ctx.run(key, act.req, { hideOnOk: true })} {...busyProps(ctx, key)}>
              <AlertIcon level={a.level} />
              <span className="label">{a.message}</span>
              <span className="trail">{act.label}</span>
            </button>
            <InlineError msg={ctx.errors[key]} indent={31} />
          </div>
        )
      })}
    </section>
  )
}

const DOT: Record<SyncTone, string> = { off: '', ok: ' green', busy: ' accent pulse', warn: ' yellow', error: ' red' }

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
  return (
    <footer className="foot">
      <div className="sep" />
      <div className={`status${line.tone === 'error' ? ' error' : ''}`} role="status">
        <span className={`dot${DOT[line.tone]}`} aria-hidden="true" />
        <span title={line.text}>{line.text}</span>
      </div>
      {syncMenu(snap.sync).map((item) => (
        <div key={item.key}>
          <button
            type="button"
            className="row"
            onClick={() => ctx.run(item.key, item.req, { hideOnOk: item.hideOnOk })}
            {...busyProps(ctx, item.key, !!item.disabled)}
          >
            <span className="label">{item.key === 'sync' && ctx.pending === 'sync' ? 'Syncing…' : item.label}</span>
          </button>
          <InlineError msg={ctx.errors[item.key]} />
        </div>
      ))}
      <button type="button" className="row" onClick={() => ctx.run('open-app', { op: 'openUi' }, { hideOnOk: true })} {...busyProps(ctx, 'open-app')}>
        <span className="label">Open AgentsDotSync…</span>
      </button>
      <InlineError msg={ctx.errors['open-app']} />
    </footer>
  )
}
