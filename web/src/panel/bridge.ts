// The panel's only way out: Tauri commands/events when running inside the menu bar app (see tray/BRIDGE.md); in a
// dev server (`npm --prefix web run dev`, /panel.html) a mock with the sample snapshot. Uses the Tauri internals
// instead of @tauri-apps/api so the web package gets no new dependency.
//   commands: window.__TAURI_INTERNALS__.invoke (always injected by Tauri v2)
//   events:   the same `plugin:event|listen` / `unlisten` calls @tauri-apps/api makes, through __TAURI_INTERNALS__
// Production builds contain no mock: outside the app, there is no snapshot and every request is refused.
import type { GlanceSnapshot, PanelRequest, PanelResponse } from './types'

interface TauriInternals {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>
  transformCallback(cb: (payload: unknown) => void, once?: boolean): number
}
interface TauriEvent<T> {
  event: string
  id: number
  payload: T
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals
  }
}

export type Unlisten = () => void

const NOT_IN_APP = 'Not running inside the AgentsDotSync app'

const tauri = (): TauriInternals | null => {
  const t = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : undefined
  return typeof t?.invoke === 'function' ? t : null
}

export const isTauri = (): boolean => tauri() !== null

type Mock = typeof import('./mock')
let mockP: Promise<Mock> | null = null
/** The browser-preview mock (a separate chunk), dev server only: `import.meta.env.DEV` is false in builds, so the
 *  import and its fixture are dropped from them. */
function mock(): Promise<Mock> | null {
  if (!import.meta.env.DEV) return null
  return (mockP ??= import('./mock'))
}

/** Sync-style unlisten for a listener that is still being registered: works before and after `p` resolves. */
function deferUnlisten(p: Promise<Unlisten>): Unlisten {
  let off: Unlisten | null = null
  let done = false
  p.then(
    (u) => (done ? u() : (off = u)),
    (e) => console.error('[panel] listen failed:', e),
  )
  return () => {
    done = true
    off?.()
  }
}

async function tauriListen<T>(t: TauriInternals, event: string, cb: (payload: T) => void): Promise<Unlisten> {
  const handler = t.transformCallback((e) => cb((e as TauriEvent<T>).payload))
  const id = await t.invoke<number>('plugin:event|listen', { event, target: { kind: 'Any' }, handler })
  return () => void t.invoke('plugin:event|unlisten', { event, eventId: id }).catch(() => {})
}

/** Listens to an app event in Tauri, or to the mock's (`fromMock`) in the dev preview; a no-op elsewhere. */
function listen<T>(event: string, cb: (payload: T) => void, fromMock: (m: Mock) => Unlisten): Unlisten {
  const t = tauri()
  if (t) return deferUnlisten(tauriListen(t, event, cb))
  const m = mock()
  return m ? deferUnlisten(m.then(fromMock)) : () => {}
}

export async function getSnapshot(): Promise<GlanceSnapshot | null> {
  const t = tauri()
  if (t) return (await t.invoke<GlanceSnapshot | null>('glance_snapshot')) ?? null
  const m = mock()
  return m ? (await m).getSnapshot() : null
}

/** Never throws for service errors (they come back as `{ok:false}`); a failed invoke is turned into `{ok:false}` too. */
export async function request(req: PanelRequest): Promise<PanelResponse> {
  try {
    const t = tauri()
    if (t) return await t.invoke<PanelResponse>('glance_request', { req })
    const m = mock()
    return m ? await (await m).request(req) : { ok: false, error: NOT_IN_APP }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function hidePanel(): Promise<void> {
  const t = tauri()
  if (t) await t.invoke('panel_hide').catch((e) => console.error('[panel] panel_hide failed:', e))
  else (await mock())?.hidePanel()
}

/** Tells the app the card's height so the window fits it (the app clamps it to 120–640). No-op in the browser. */
export async function resizePanel(height: number): Promise<void> {
  const t = tauri()
  if (!t) return
  await t.invoke('panel_resize', { height: Math.ceil(height) }).catch((e) => console.error('[panel] panel_resize failed:', e))
}

export function onSnapshot(cb: (s: GlanceSnapshot | null) => void): Unlisten {
  return listen<GlanceSnapshot | null>('glance://snapshot', (p) => cb(p ?? null), (m) => m.onSnapshot(cb))
}

export function onShown(cb: () => void): Unlisten {
  return listen<unknown>('panel://shown', () => cb(), (m) => m.onShown(cb))
}

export function onHidden(cb: () => void): Unlisten {
  return listen<unknown>('panel://hidden', () => cb(), (m) => m.onHidden(cb))
}
