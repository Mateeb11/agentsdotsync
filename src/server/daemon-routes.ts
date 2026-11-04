// Background sync routes: status, install / uninstall (which also turn cloud.autoSync on / off), and showing the log.
// The key and Host checks are app.ts's middleware; state changes are POST only. The daemon and "Sync now" never run
// at the same time: both take the engine's sync lock.

import type { Context, Hono } from 'hono'
import { type Runner, openIn } from '../core/open-in.js'
import { type Settings, updateSettings } from '../core/settings.js'
import { DaemonUnsupportedError, type DaemonEnv, daemonEnv, daemonStatus, installDaemon, uninstallDaemon } from '../core/sync/daemon-install.js'

export interface DaemonRouteContext {
  settings: () => Settings
  setSettings: (s: Settings) => void
  /** Service paths and command runner (tests inject these so launchd / systemd are never touched). */
  env?: Partial<DaemonEnv>
  runner?: Runner
}

export function registerDaemonRoutes(app: Hono, ctx: DaemonRouteContext) {
  const env = () => daemonEnv(ctx.env)
  const fail = (c: Context, e: unknown) => c.json({ error: e instanceof Error ? e.message : String(e), ...(e instanceof DaemonUnsupportedError ? { code: 'unsupported' } : {}) }, e instanceof DaemonUnsupportedError ? 400 : 500)
  const info = async () => {
    const s = await daemonStatus({ env: env() })
    return { ...s, autoSync: ctx.settings().cloud.autoSync }
  }

  app.get('/api/sync/daemon', async (c) => {
    try {
      return c.json(await info())
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/sync/daemon/install', async (c) => {
    try {
      await installDaemon({ env: env() })
      if (!ctx.settings().cloud.autoSync) ctx.setSettings(await updateSettings({ cloud: { autoSync: true } }))
      return c.json(await info())
    } catch (e) {
      return fail(c, e)
    }
  })

  app.post('/api/sync/daemon/uninstall', async (c) => {
    try {
      await uninstallDaemon({ env: env() })
      if (ctx.settings().cloud.autoSync) ctx.setSettings(await updateSettings({ cloud: { autoSync: false } }))
      return c.json(await info())
    } catch (e) {
      return fail(c, e)
    }
  })

  // Shows the daemon's log (its fixed path only) in Finder / an editor.
  app.post('/api/sync/daemon/open-log', async (c) => {
    try {
      const b = (await c.req.json().catch(() => null)) as { app?: unknown } | null
      if (typeof b?.app !== 'string') return c.json({ error: 'Choose an app.' }, 400)
      await openIn(b.app, (await daemonStatus({ env: env() })).logFile, ctx.runner, ctx.settings().openIn)
      return c.json({ ok: true })
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })
}
