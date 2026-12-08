// Pure helpers for the menu bar panel: labels, number/time formatting and the sync line. No DOM, no React, so the
// root vitest can test them (test/panel-model.test.ts). Imports use `.js` so this file also type-checks under the
// root tsconfig (nodenext). Number/time formats are the web UI's (src/lib/format.ts).
import { formatTokens, formatUSD, timeAgo } from '../lib/format.js'
import type { GlanceAttention, GlanceProfile, GlanceSnapshot, GlanceSync, GlanceUsageSpan, PanelRequest, TerminalId } from './types.js'

/** Where "Home folder" starts Claude. The Node service resolves a leading `~` to the user's home (see BRIDGE.md). */
export const HOME_CWD = '~'

const TERMINAL_LABELS: Record<TerminalId, string> = { cmux: 'cmux', ghostty: 'Ghostty', iterm: 'iTerm', terminal: 'Terminal' }

export function terminalLabel(t: string): string {
  return (TERMINAL_LABELS as Record<string, string>)[t] ?? t
}

export function accountLabel(account: GlanceProfile['account']): string {
  switch (account.type) {
    case 'claude-ai':
      return 'Claude'
    case 'vertex':
      return account.project ? `Vertex · ${account.project}` : 'Vertex'
    case 'bedrock':
      return 'Bedrock'
    case 'api-key':
      return 'API key'
    default:
      return String((account as { type: unknown }).type ?? '')
  }
}

/** The shared `formatUSD`, but a tiny non-zero cost reads "<$0.01" instead of "$0.00". */
function usd(v: number): string {
  return v > 0 && v < 0.01 ? '<$0.01' : formatUSD(v)
}

/** Cost when the snapshot shows cost and it's known, else tokens. */
export function spanLabel(span: GlanceUsageSpan, showCost: boolean): string {
  return showCost && span.costUSD !== null ? usd(span.costUSD) : `${formatTokens(span.total)} tokens`
}

export interface TodayHeadline {
  big: string // "$3.22" or "1.26M"
  sub: string // "1.26M tokens" or "tokens"
  week: string // "7 days $21.51" or "7 days 8.51M tokens"
}

export function todayHeadline(usage: GlanceSnapshot['usage']): TodayHeadline {
  const withCost = usage.showCost && usage.today.costUSD !== null
  return {
    big: withCost ? usd(usage.today.costUSD as number) : formatTokens(usage.today.total),
    sub: withCost ? `${formatTokens(usage.today.total)} tokens` : 'tokens',
    week: `7 days ${spanLabel(usage.week, usage.showCost)}`,
  }
}

export interface ProfileShare {
  name: string
  index: number // position in snapshot.profiles (for the colour)
  value: number
  share: number // 0..1
  label: string // "99%", "<1%"
  amount: string // the profile's 7 days: "$116.58" or "8.5M tokens" (same measure as the shares)
}

/**
 * Each profile's share of the last 7 days (cost when shown and known for every profile, else tokens). Profiles with
 * nothing are left out; empty when the week is empty. The snapshot has no per-day series, so this replaces day bars.
 */
export function profileShares(s: Pick<GlanceSnapshot, 'profiles' | 'usage'>): { by: 'cost' | 'tokens'; shares: ProfileShare[] } {
  const byCost = s.usage.showCost && s.profiles.length > 0 && s.profiles.every((p) => p.week.costUSD !== null)
  const values = s.profiles.map((p) => Math.max(0, byCost ? (p.week.costUSD as number) : p.week.total))
  const sum = values.reduce((a, b) => a + b, 0)
  if (!(sum > 0)) return { by: byCost ? 'cost' : 'tokens', shares: [] }
  const shares = s.profiles
    .map((p, index) => ({ name: p.name, index, value: values[index], share: values[index] / sum }))
    .filter((x) => x.value > 0)
    .map((x) => ({ ...x, label: percent(x.share), amount: byCost ? usd(x.value) : `${formatTokens(x.value)} tokens` }))
  return { by: byCost ? 'cost' : 'tokens', shares }
}

function percent(share: number): string {
  if (share > 0 && share < 0.01) return '<1%'
  if (share < 1 && share > 0.99) return '>99%'
  return `${Math.round(share * 100)}%`
}

export function openBadge(n: number): { text: string; active: boolean } {
  return { text: `${Math.max(0, n)} open`, active: n > 0 }
}

/** The shared `timeAgo` for an ISO time from the snapshot; "" for a missing/invalid time. */
function agoISO(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? timeAgo(t, now) : ''
}

export type SyncTone = 'off' | 'ok' | 'busy' | 'warn' | 'error'

/** The footer's status line ("Sync off", "Synced 5 min ago", "Sync paused", …). */
export interface SyncLine {
  tone: SyncTone
  text: string
}

export function syncConfigured(sync: GlanceSync): boolean {
  return sync.configured && sync.state !== 'off'
}

export function syncLine(sync: GlanceSync, now: number): SyncLine {
  if (!syncConfigured(sync)) return { tone: 'off', text: 'Sync off' }
  switch (sync.state) {
    case 'syncing':
      return { tone: 'busy', text: 'Syncing…' }
    case 'paused':
      return { tone: 'warn', text: 'Sync paused' }
    case 'conflicts': {
      const n = Math.max(1, sync.conflicts)
      return { tone: 'error', text: `${n} sync conflict${n === 1 ? '' : 's'}` }
    }
    case 'error':
      return { tone: 'error', text: sync.errors[0] ? `Sync error: ${sync.errors[0]}` : 'Sync error' }
    default: {
      const ago = agoISO(sync.lastAppliedAt ?? sync.lastRunAt, now)
      return { tone: 'ok', text: ago ? `Synced ${ago}` : 'Synced' }
    }
  }
}

export interface SyncMenuItem {
  key: string
  label: string
  req: PanelRequest
  /** Hide the panel when the request succeeds (it opened the app). */
  hideOnOk: boolean
  disabled?: boolean
}

/** The footer's sync menu rows: "Set Up Cloud Sync…" when sync isn't configured, else "Sync Now" and Pause/Resume. */
export function syncMenu(sync: GlanceSync): SyncMenuItem[] {
  if (!syncConfigured(sync)) return [{ key: 'sync-setup', label: 'Set Up Cloud Sync…', req: { op: 'openUi', page: '/sync' }, hideOnOk: true }]
  const paused = sync.state === 'paused'
  return [
    { key: 'sync', label: 'Sync Now', req: { op: 'syncNow' }, hideOnOk: false, disabled: sync.state === 'syncing' },
    paused
      ? { key: 'sync-toggle', label: 'Resume Sync', req: { op: 'resumeSync' }, hideOnOk: false }
      : { key: 'sync-toggle', label: 'Pause Sync', req: { op: 'pauseSync' }, hideOnOk: false },
  ]
}

/** Trailing label and request of an attention row. */
export function attentionAction(a: GlanceAttention): { label: string; req: PanelRequest } {
  const label = a.kind === 'sync-conflicts' ? 'Resolve…' : a.kind === 'login-missing' ? 'Log In…' : 'Open…'
  // Same fallback as the tray menu (tray/src-tauri/src/model.rs attention_page): sync problems → /sync, the rest are
  // profile problems → /profiles.
  const page = a.page ?? (a.kind.startsWith('sync') ? '/sync' : '/profiles')
  return { label, req: { op: 'openUi', page } }
}

/** Error text from a rejected invoke or a `{ok:false}` response, one line, capped. */
export function errorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === 'string' ? e : (e as { error?: unknown; message?: unknown } | null)?.error ?? (e as { message?: unknown } | null)?.message ?? 'Something went wrong'
  const one = String(raw).replace(/\s+/g, ' ').trim() || 'Something went wrong'
  return one.length > 160 ? `${one.slice(0, 157)}…` : one
}

/** True when a successful response means the user backed out (folder picker cancelled). */
export function isCancelled(result: unknown): boolean {
  return !!result && typeof result === 'object' && (result as { cancelled?: unknown }).cancelled === true
}
