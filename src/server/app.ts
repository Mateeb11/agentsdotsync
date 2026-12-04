// Thin HTTP layer over core/. Agent folders are read-only here, except for "Sync now" (cloud-routes.ts) and profile
// changes (profiles-routes.ts, always previewed first, backed up, undoable). "Sync now" writes
// only after a preview, backs up every file it changes and never deletes anything. The settings routes only write
// AgentsDotSync's own settings file.

import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { listDir, safeJoin } from '../core/fs-readonly.js'
import { cacheDir } from '../core/index-cache.js'
import { getProvider, listProviders, registerProvider, type Profile, type Provider } from '../core/provider.js'
import { claudeProvider } from '../core/providers/claude/index.js'
import { profileFromDir } from '../core/providers/claude/profiles.js'
import { AGENT_ID, parsePeriod } from '../core/providers/claude/agents.js'
import { viewFile } from '../core/viewer.js'
import { allOpeners, listOpeners, openIn, type Runner } from '../core/open-in.js'
import { configureSecretFiles } from '../core/providers/claude/classify.js'
import { configureRedaction } from '../core/redact.js'
import { detectCloudFolders } from '../core/sync/folders.js'
import { ROOT_NAME } from '../core/sync/folder-storage.js'
import { registerCloudRoutes, type SyncOptions } from './cloud-routes.js'
import { registerDaemonRoutes } from './daemon-routes.js'
import { registerProfilesRoutes } from './profiles-routes.js'
import type { ProfilesEnv } from '../core/profiles/paths.js'
import type { DaemonEnv } from '../core/sync/daemon-install.js'
import { DEFAULTS, DETECTED_FOLDER_ONLY, FILE_ONLY, forgetSettings, loadSettings, MACHINE_ONLY, resetSettings, settingsFile, SettingsError, updateSettings, type Settings } from '../core/settings.js'

registerProvider(claudeProvider)

export interface ServerOptions {
  port: number
  key?: string
  /** Use these folders instead of detecting profiles (for --profile and tests). */
  profileDirs?: string[]
  /** Folder with the built UI; omitted in dev, where Vite serves it. */
  webDir?: string
  /** Runs "Open in…" commands; replaced in tests so nothing is actually opened. */
  runner?: Runner
  /** Home folder searched for cloud folders (Google Drive, Dropbox…); replaced in tests. */
  home?: string
  /** Cloud sync engine options (key store, cache folder, storage); replaced in tests. */
  sync?: SyncOptions
  /** Background sync service paths and command runner; replaced in tests so launchd / systemd are never touched. */
  daemon?: Partial<DaemonEnv>
  /** Profiles (Phase 3): fake home, PATH, exec and cache folder for tests and dev; the real machine when omitted. */
  profiles?: Partial<ProfilesEnv>
}

// Cookies are shared by every port on a host, so each port gets its own name (two instances can run side by side).
const cookieName = (port: number) => `ads_key_${port}`
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60 // remembered across browser restarts
const APP_STATE_REL = '.claude.json'
// costUSD, totalCostUSD, agentsCostUSD, followUpCostUSD, avgCostPerRunUSD, savingUSD…
const COST_KEY = /^(costUSD|savingUSD|[a-z][A-Za-z]*CostUSD|avgCostPerRunUSD)$/

function sameKey(a: string | undefined, b: string): boolean {
  if (!a) return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function createApp(opts: ServerOptions & { key: string }) {
  const app = new Hono()
  const allowedHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`])

  // Blocks DNS-rebinding: a page on evil.com resolving to 127.0.0.1 still sends Host: evil.com.
  app.use('*', async (c, next) => {
    if (!allowedHosts.has(c.req.header('host') ?? '')) return c.text('Forbidden host', 403)
    await next()
  })

  // The CLI opens the UI with ?key=…; the UI trades it for a cookie here.
  app.post('/api/session', (c) => {
    if (!sameKey(c.req.query('key'), opts.key)) return c.json({ error: 'Invalid key' }, 401)
    setCookie(c, cookieName(opts.port), opts.key, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: COOKIE_MAX_AGE })
    return c.json({ ok: true })
  })

  app.use('/api/*', async (c, next) => {
    if (!sameKey(getCookie(c, cookieName(opts.port)), opts.key)) return c.json({ error: 'Open AgentsDotSync from the link printed in your terminal.' }, 401)
    await next()
  })

  // The cookie is sent by pages on any localhost port (cookies ignore the port), so writes must come from this
  // page itself: a request from another origin (Origin / Sec-Fetch-Site) is refused before it reaches a route.
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`))
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin')
      const site = c.req.header('sec-fetch-site')
      if ((origin && !allowedOrigins.has(origin)) || (site && site !== 'same-origin' && site !== 'none')) return c.json({ error: 'Cross-site request refused.' }, 403)
    }
    await next()
  })

  // Settings change masking, profiles, costs and Open in; apply them before every request (they're cached in memory).
  let settings: Settings = DEFAULTS
  app.use('/api/*', async (_c, next) => {
    settings = await loadSettings()
    configureRedaction({ textPatterns: settings.privacy.secretTextPatterns, safeEnvNames: settings.privacy.safeEnvNames })
    configureSecretFiles(settings.privacy.secretFilePatterns)
    await next()
  })

  // Profiles (Phase 3) before the generic /api/:provider/:profile/… routes, so e.g. /api/profiles/check/open isn't taken.
  registerProfilesRoutes(app, { settings: () => settings, env: opts.profiles, runner: opts.runner })

  /** Detected profiles plus extra folders from settings, with the user's names; hidden ones only when asked. */
  async function profilesFor(provider: Provider, includeHidden = true): Promise<Profile[]> {
    const base = opts.profileDirs?.length ? opts.profileDirs.map((d) => profileFromDir(d)) : await provider.detectProfiles()
    const roots = new Set(base.map((p) => p.root))
    const extra = settings.profiles.extraFolders.filter((d) => existsSync(d) && !roots.has(path.resolve(d))).map((d) => profileFromDir(d))
    return [...base, ...extra]
      .filter((p) => includeHidden || !settings.profiles.hidden.includes(p.id))
      .map((p) => (settings.profiles.names[p.id] ? { ...p, name: settings.profiles.names[p.id] } : p))
  }

  /** Estimated costs follow the price adjustment in settings (e.g. +10% regional Vertex); applied when sending. */
  function adjustCosts<T>(data: T): T {
    const factor = 1 + settings.cost.adjustmentPercent / 100
    if (factor === 1) return data
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk)
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, COST_KEY.test(k) && typeof x === 'number' ? x * factor : walk(x)]))
      return v
    }
    return walk(data) as T
  }

  /** Agent graph and dashboard: costs and savings adjusted, or null when costs are hidden in settings. */
  function agentCosts<T>(data: T): T {
    if (settings.cost.show) return adjustCosts(data)
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk)
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, COST_KEY.test(k) && typeof x === 'number' ? null : walk(x)]))
      return v
    }
    return walk(data) as T
  }

  async function resolve(providerId: string, profileId: string) {
    const provider = getProvider(providerId)
    if (!provider) return null
    const profile = (await profilesFor(provider)).find((p) => p.id === profileId)
    return profile ? { provider, profile } : null
  }

  app.get('/api/providers', (c) => c.json(listProviders().map((p) => ({ id: p.id, displayName: p.displayName }))))

  app.get('/api/:provider/profiles', async (c) => {
    const provider = getProvider(c.req.param('provider'))
    if (!provider) return c.json({ error: 'Unknown provider' }, 404)
    // ?all=1 includes profiles hidden in settings (the Settings page lists them to unhide).
    return c.json(await profilesFor(provider, c.req.query('all') === '1'))
  })

  app.get('/api/:provider/:profile/tree', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    const rel = c.req.query('path') ?? ''
    try {
      const entries = (await listDir(r.profile.root, rel)).map((e) => ({ ...e, category: r.provider.classify(e.relPath, e.isDir) }))
      // The default profile's app state lives next to the folder; show it at the top level anyway.
      if (!rel && r.profile.appStateFile && path.dirname(r.profile.appStateFile) !== r.profile.root) {
        const st = await stat(r.profile.appStateFile)
        entries.push({ name: APP_STATE_REL, relPath: APP_STATE_REL, isDir: false, isSymlink: false, linkTarget: null, brokenLink: false, size: st.size, mtimeMs: st.mtimeMs, category: 'config' })
      }
      return c.json(entries)
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.get('/api/:provider/:profile/file', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    const rel = c.req.query('path') ?? ''
    try {
      const full = rel === APP_STATE_REL && r.profile.appStateFile ? r.profile.appStateFile : safeJoin(r.profile.root, rel)
      const view = await viewFile(full, r.provider.isSecretPath(rel))
      return c.json({ ...view, category: r.provider.classify(rel, false) })
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.get('/api/:provider/:profile/sessions', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(adjustCosts(await r.provider.listSessions(r.profile)))
  })

  app.get('/api/:provider/:profile/sessions/:dir/:id', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    const detail = await r.provider.readSession(r.profile, c.req.param('dir'), c.req.param('id'))
    return detail ? c.json(adjustCosts(detail)) : c.json({ error: 'Session not found' }, 404)
  })

  // Agent graph of one session, one sub-agent's conversation, and the Agents dashboard.
  app.get('/api/:provider/:profile/sessions/:dir/:id/agents', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r?.provider.readSessionAgents) return c.json({ error: 'Unknown profile' }, 404)
    const agents = await r.provider.readSessionAgents(r.profile, c.req.param('dir'), c.req.param('id'))
    return agents ? c.json(agentCosts(agents)) : c.json({ error: 'Session not found' }, 404)
  })

  app.get('/api/:provider/:profile/sessions/:dir/:id/agents/:agentId', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r?.provider.readAgentConversation) return c.json({ error: 'Unknown profile' }, 404)
    if (!AGENT_ID.test(c.req.param('agentId'))) return c.json({ error: 'Invalid agent id' }, 400)
    const conv = await r.provider.readAgentConversation(r.profile, c.req.param('dir'), c.req.param('id'), c.req.param('agentId'))
    return conv ? c.json(agentCosts(conv)) : c.json({ error: 'Agent not found' }, 404)
  })

  // Cost by command of one session: costs adjusted, or null when costs are hidden in settings.
  app.get('/api/:provider/:profile/sessions/:dir/:id/commands', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r?.provider.sessionCommands) return c.json({ error: 'Unknown profile' }, 404)
    const commands = await r.provider.sessionCommands(r.profile, c.req.param('dir'), c.req.param('id'))
    return commands ? c.json(agentCosts(commands)) : c.json({ error: 'Session not found' }, 404)
  })

  app.get('/api/:provider/:profile/agents', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r?.provider.agentsDashboard) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(agentCosts(await r.provider.agentsDashboard(r.profile, parsePeriod(c.req.query('period')))))
  })

  app.get('/api/:provider/:profile/search', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(adjustCosts(await r.provider.searchSessions(r.profile, c.req.query('q') ?? '')))
  })

  app.get('/api/:provider/:profile/live', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(await r.provider.liveSessions(r.profile))
  })

  app.get('/api/:provider/:profile/skills', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(await r.provider.listSkills(r.profile))
  })

  app.get('/api/:provider/:profile/plans', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(await r.provider.listPlans(r.profile))
  })

  // Plan files can live in project folders; only files on the plans list can be read here.
  app.get('/api/:provider/:profile/plans/:id', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    const found = await r.provider.readPlan(r.profile, c.req.param('id'))
    if (!found) return c.json({ error: 'Plan not found' }, 404)
    return c.json({ ...(await viewFile(found.path, false)), category: 'sessions' })
  })

  app.get('/api/:provider/:profile/config', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(await r.provider.readConfig(r.profile))
  })

  app.get('/api/:provider/:profile/appstate', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(await r.provider.readAppState(r.profile))
  })

  app.get('/api/:provider/:profile/history', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    const num = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : undefined)
    return c.json(
      await r.provider.readHistory(r.profile, { q: c.req.query('q'), project: c.req.query('project') || undefined, offset: num(c.req.query('offset')), limit: num(c.req.query('limit')) }),
    )
  })

  app.get('/api/:provider/:profile/memory', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(await r.provider.listMemory(r.profile))
  })

  app.get('/api/:provider/:profile/usage', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    return c.json(adjustCosts(await r.provider.readUsage(r.profile)))
  })

  app.get('/api/openers', (c) => c.json(listOpeners(settings.openIn)))

  // AgentsDotSync's own settings. PATCH takes { section: { key: value } }; file-only settings are refused.
  const settingsResponse = (s: Settings) => ({
    settings: s,
    defaults: DEFAULTS,
    file: settingsFile(),
    fileOnly: FILE_ONLY,
    machineOnly: MACHINE_ONLY,
    detectedFolderOnly: DETECTED_FOLDER_ONLY,
    openers: allOpeners(s.openIn),
  })
  const cloudFolders = () => detectCloudFolders(opts.home)
  app.get('/api/settings', (c) => c.json(settingsResponse(settings)))
  app.patch('/api/settings', async (c) => {
    try {
      // cloud.folder may only be set to a detected cloud folder here; any other folder is set in the file
      settings = await updateSettings(await c.req.json().catch(() => null), { cloudFolders: cloudFolders().map((f) => f.path) })
      return c.json(settingsResponse(settings))
    } catch (e) {
      return c.json({ error: (e as Error).message }, e instanceof SettingsError ? 400 : 500)
    }
  })
  app.post('/api/settings/reset', async (c) => {
    try {
      const body = (await c.req.json().catch(() => null)) as { sections?: unknown } | null
      const sections = Array.isArray(body?.sections) ? body.sections.filter((x): x is string => typeof x === 'string') : []
      settings = await resetSettings(sections)
      return c.json(settingsResponse(settings))
    } catch (e) {
      return c.json({ error: (e as Error).message }, e instanceof SettingsError ? 400 : 500)
    }
  })
  // Cloud folders found on this machine, the current choice, and whether each already holds AgentsDotSync data.
  app.get('/api/cloud/folders', (c) => {
    const hasData = (folder: string) => !!folder && existsSync(path.join(folder, ROOT_NAME, 'meta.json'))
    const folders = cloudFolders().map((f) => ({ ...f, hasData: hasData(f.path) }))
    const { mode, folder } = settings.cloud
    return c.json({
      folders,
      current: { mode, folder, detected: folders.some((f) => f.path === folder), hasData: hasData(folder) },
      rootName: ROOT_NAME,
    })
  })

  registerCloudRoutes(app, {
    settings: () => settings,
    setSettings: (s) => (settings = s),
    profiles: async () => {
      const provider = getProvider('claude')
      return provider ? profilesFor(provider, false) : []
    },
    home: opts.home,
    sync: opts.sync,
  })
  registerDaemonRoutes(app, { settings: () => settings, setSettings: (s) => (settings = s), env: opts.daemon, runner: opts.runner })

  // Re-read the file, e.g. after editing file-only settings by hand.
  app.post('/api/settings/reload', async (c) => {
    forgetSettings()
    settings = await loadSettings()
    return c.json(settingsResponse(settings))
  })

  // "Open in…" Finder, a terminal or an editor. Only for paths the tool already lists: a file or folder in the
  // profile, a listed plan, or a known project folder. POST, so a plain link from another site can't trigger it.
  app.post('/api/:provider/:profile/open', async (c) => {
    const r = await resolve(c.req.param('provider'), c.req.param('profile'))
    if (!r) return c.json({ error: 'Unknown profile' }, 404)
    const body = (await c.req.json().catch(() => null)) as { app?: unknown; scope?: unknown; value?: unknown } | null
    const appId = typeof body?.app === 'string' ? body.app : ''
    const value = typeof body?.value === 'string' ? body.value : ''
    let target: string | null = null
    try {
      switch (body?.scope) {
        case 'root':
          target = r.profile.root
          break
        case 'settings':
          // AgentsDotSync's own settings file (or its folder before the first save).
          target = existsSync(settingsFile()) ? settingsFile() : path.dirname(settingsFile())
          break
        case 'file':
          target = value === APP_STATE_REL && r.profile.appStateFile ? r.profile.appStateFile : safeJoin(r.profile.root, value)
          break
        case 'plan':
          target = (await r.provider.readPlan(r.profile, value))?.path ?? null
          break
        case 'project': {
          const known = new Set([
            ...(await r.provider.listSessions(r.profile)).filter((g) => !g.pathGuessed).map((g) => g.path),
            ...(await r.provider.readHistory(r.profile, { limit: 1 })).projects.map((p) => p.path),
          ])
          target = known.has(value) ? value : null
          break
        }
      }
      if (!target) return c.json({ error: 'Not something AgentsDotSync can open' }, 404)
      await openIn(appId, target, opts.runner, settings.openIn)
      return c.json({ ok: true })
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

  if (opts.webDir && existsSync(opts.webDir)) {
    const root = path.relative(process.cwd(), opts.webDir)
    app.use('/*', serveStatic({ root }))
    app.get('*', serveStatic({ root, path: 'index.html' }))
  }

  return app
}

/** One key per machine, kept private in the cache folder, so the link and the browser cookie survive restarts. */
function persistentKey(): string {
  const file = path.join(cacheDir(), 'key')
  try {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing.length >= 32) return existing
  } catch {
    // first run
  }
  const key = randomBytes(24).toString('base64url')
  try {
    mkdirSync(cacheDir(), { recursive: true })
    writeFileSync(file, key, { mode: 0o600 })
  } catch {
    // can't save it: this run still works, the next one gets a new key
  }
  return key
}

export function startServer(opts: ServerOptions) {
  const key = opts.key ?? persistentKey()
  const app = createApp({ ...opts, key })
  const server = serve({ fetch: app.fetch, port: opts.port, hostname: '127.0.0.1' })
  return { server, key, url: `http://127.0.0.1:${opts.port}/?key=${key}` }
}
