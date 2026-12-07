// macOS notifications for the menu bar app. Only sync conflicts and sync errors notify (plan: "sync conflict and sync
// error only; one per problem until resolved"). The text reaches AppleScript as an argument, never as code.

import { realExec, type ExecFn } from '../profiles/paths.js'
import type { GlanceAttention, GlanceSnapshot } from './types.js'

export const NOTIFY_TITLE = 'AgentsDotSync'

const SCRIPT = ['on run argv', `display notification (item 1 of argv) with title "${NOTIFY_TITLE}"`, 'end run']

/** Shows one notification (macOS only; elsewhere a no-op). Never throws. */
export async function sendNotification(message: string, opts: { exec?: ExecFn; platform?: NodeJS.Platform } = {}): Promise<void> {
  if ((opts.platform ?? process.platform) !== 'darwin') return
  const text = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 240)
  if (!text) return
  await (opts.exec ?? realExec)('osascript', [...SCRIPT.flatMap((l) => ['-e', l]), text]).catch(() => {})
}

/** Attention kinds (snapshot.ts) that notify. */
export const NOTIFY_KINDS = ['sync-conflicts', 'sync-error'] as const

/** A stable key per problem: conflicts are one problem whatever their count; each sync error is its own. */
function problemKey(a: GlanceAttention): string | null {
  if (a.kind === 'sync-conflicts') return 'sync-conflicts'
  if (a.kind === 'sync-error') return `sync-error:${a.message}`
  return null
}

export interface NotifierOptions {
  exec?: ExecFn
  now?: () => number
  platform?: NodeJS.Platform
  /** A problem that clears and comes back within this time does not notify again (flapping). Default 10 min. */
  quietMs?: number
}

export interface Notifier {
  /** Call with every new snapshot (service onChange). Resolves with the texts it showed (for tests/logs). */
  onSnapshot(s: GlanceSnapshot | null): Promise<string[]>
}

/**
 * One notification per distinct problem while it lasts, including problems already present in the first snapshot.
 * When a problem clears and later comes back it notifies again (unless it was shown within `quietMs`). Several new
 * problems in one snapshot are folded into one notification.
 */
export function createNotifier(opts: NotifierOptions = {}): Notifier {
  const now = opts.now ?? Date.now
  const quietMs = opts.quietMs ?? 10 * 60_000
  const active = new Set<string>() // problems present in the last snapshot (already notified or within quiet time)
  const lastShown = new Map<string, number>()

  return {
    async onSnapshot(s) {
      const current = new Map<string, string>()
      for (const a of s?.attention ?? []) {
        const key = problemKey(a)
        if (key && !current.has(key)) current.set(key, a.message)
      }
      const fresh: string[] = []
      const t = now()
      for (const [key, message] of current) {
        if (active.has(key)) continue
        active.add(key)
        const last = lastShown.get(key)
        if (last !== undefined && t - last < quietMs) continue
        lastShown.set(key, t)
        fresh.push(message)
      }
      for (const key of active) if (!current.has(key)) active.delete(key)
      if (!fresh.length) return []
      const text = fresh.length === 1 ? fresh[0]! : `${fresh[0]} (+${fresh.length - 1} more sync problem${fresh.length === 2 ? '' : 's'})`
      await sendNotification(text, { exec: opts.exec, platform: opts.platform })
      return [text]
    },
  }
}
