// Browser-preview bridge (no Tauri): serves tray/fixtures/glance-sample.json, logs requests and answers them ok after
// 400 ms. Loaded lazily by bridge.ts in the dev server only (`import.meta.env.DEV`); builds don't contain it.
//
// URL knobs for development and screenshots (…/panel.html?state=paused&fail=1):
//   state = null | off | paused | syncing | error | conflicts | nocost | empty   (variants of the sample)
//   fail  = 1                                                                     (every request answers {ok:false})
//   expand = <profile>                                                            (handled by Panel.tsx)
// From the console: __panelMock.shown(), __panelMock.hidden(), __panelMock.set(snapshot|null).
import sampleText from '../../../tray/fixtures/glance-sample.json?raw'
import type { GlanceSnapshot, PanelRequest, PanelResponse } from './types'

const params = new URLSearchParams(location.search)

function variant(base: GlanceSnapshot, state: string | null): GlanceSnapshot | null {
  const s: GlanceSnapshot = structuredClone(base)
  const now = Date.now()
  // Keep relative times meaningful in the preview: the sample's last sync was 5 minutes before it was written.
  s.generatedAt = new Date(now).toISOString()
  s.sync.lastRunAt = s.sync.lastAppliedAt = new Date(now - 5 * 60_000).toISOString()
  switch (state) {
    case 'null':
      return null
    case 'off':
      s.sync = { ...s.sync, configured: false, state: 'off', lastRunAt: null, lastAppliedAt: null, lastOutcome: null, conflicts: 0 }
      s.attention = s.attention.filter((a) => !a.kind.startsWith('sync-'))
      break
    case 'paused':
    case 'syncing':
      s.sync.state = state
      break
    case 'error':
      s.sync = { ...s.sync, state: 'error', errors: ['Cloud storage unreachable (timeout)'] }
      s.attention = [{ level: 'error', kind: 'sync-error', message: 'Last sync failed: cloud storage unreachable.', page: '/sync' }, ...s.attention.filter((a) => !a.kind.startsWith('sync-'))]
      break
    case 'conflicts':
      s.sync = { ...s.sync, state: 'conflicts', conflicts: 2 }
      break
    case 'nocost':
      s.usage = { ...s.usage, showCost: false, today: { ...s.usage.today, costUSD: null }, week: { ...s.usage.week, costUSD: null } }
      s.profiles = s.profiles.map((p) => ({ ...p, today: { ...p.today, costUSD: null }, week: { ...p.week, costUSD: null } }))
      break
    case 'empty':
      s.attention = []
      break
  }
  return s
}

let current: GlanceSnapshot | null = variant(JSON.parse(sampleText) as GlanceSnapshot, params.get('state'))
const snapshotListeners = new Set<(s: GlanceSnapshot | null) => void>()
const shownListeners = new Set<() => void>()
const hiddenListeners = new Set<() => void>()
const fail = params.get('fail') === '1'

function emit(s: GlanceSnapshot | null) {
  current = s
  for (const cb of snapshotListeners) cb(structuredClone(s))
}

export async function getSnapshot(): Promise<GlanceSnapshot | null> {
  await new Promise((r) => setTimeout(r, 60))
  return structuredClone(current)
}

export async function request(req: PanelRequest): Promise<PanelResponse> {
  console.info('[panel mock] request', req)
  await new Promise((r) => setTimeout(r, 400))
  if (fail) return { ok: false, error: `Mock failure for ${req.op} (preview with ?fail=1)` }
  if (current && req.op === 'setTerminal') emit({ ...current, terminals: { ...current.terminals, chosen: req.terminal } })
  if (current && req.op === 'resumeSync') emit({ ...current, sync: { ...current.sync, state: 'idle' } })
  if (current && req.op === 'pauseSync') emit({ ...current, sync: { ...current.sync, state: 'paused' } })
  return { ok: true }
}

export function hidePanel(): void {
  console.info('[panel mock] panel_hide')
}

export function onSnapshot(cb: (s: GlanceSnapshot | null) => void): () => void {
  snapshotListeners.add(cb)
  return () => snapshotListeners.delete(cb)
}

export function onShown(cb: () => void): () => void {
  shownListeners.add(cb)
  return () => shownListeners.delete(cb)
}

export function onHidden(cb: () => void): () => void {
  hiddenListeners.add(cb)
  return () => hiddenListeners.delete(cb)
}

;(window as unknown as { __panelMock: unknown }).__panelMock = {
  shown: () => shownListeners.forEach((cb) => cb()),
  hidden: () => hiddenListeners.forEach((cb) => cb()),
  set: (s: GlanceSnapshot | null) => emit(s),
  get: () => structuredClone(current),
}
