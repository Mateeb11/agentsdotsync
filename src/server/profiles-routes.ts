// Profiles routes (Phase 3): see, create, adopt and manage Claude Code profiles. Thin: the work is in core/profiles.
// Every write goes through a preview first: a plan route returns a change set with an id, and only an apply with that
// id (within 15 minutes) changes anything. Secrets never leave the server: change sets are sent as display views
// (file contents and JSON values masked), launch specs mask secret-looking values, export carries no secrets.
// Read-only mode (Settings → Open in → read-only) refuses every apply and undo with 403.

import type { Context, Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { openIn, type Runner } from '../core/open-in.js'
import { PRICED_MODELS } from '../core/pricing.js'
import { isSecretKey, MASK, redactJson, redactText } from '../core/redact.js'
import type { Settings } from '../core/settings.js'
import { adoptCandidates, compareAdoption, planAdopt, type Comparison } from '../core/profiles/adopt.js'
import { applyChangeSet, lastChange, PathNotAllowedError, PlanError, rememberPlan, takePlan, undo } from '../core/profiles/apply.js'
import { describeAction } from '../core/profiles/cli.js'
import { detectSetup, existingCommandNames, loginPresence, openSessionCount, readRcDefinitions, type DetectedFolder } from '../core/profiles/detect.js'
import { doctor } from '../core/profiles/doctor.js'
import { stepsFor } from '../core/profiles/before-start.js'
import { buildLaunch, checkLaunch, ProfileNotFoundError } from '../core/profiles/launcher.js'
import { mcpMatrix, planMcpAcrossProfiles, planMcpRemove, readMcpServers, removedMcpOf, type McpCopyRequest, planMcpCopy } from '../core/profiles/mcp.js'
import { displayPath, expandConfigDir, isPrimaryConfigDir, normDir, onPath, pathFor, profilesEnv, shimDir, defaultRcFile, type ProfilesEnv } from '../core/profiles/paths.js'
import { planRegistry, type RcCommentRequest } from '../core/profiles/plan.js'
import { PATH_MARKER, REPLACED_PREFIX } from '../core/profiles/rcparse.js'
import {
  accountOf,
  ignoredFolders,
  modelsOf,
  readRegistry,
  RegistryError,
  SHARE_ITEMS,
  suggestCommand,
  validateCommandName,
  validateProfileName,
  validateRegistry,
  envKeyProblem,
  folderProblem,
  WIZARD_ENV_KEYS,
} from '../core/profiles/registry.js'
import { compareSettings, openSessionsByProfile, planSettingsAcrossProfiles, ProfileFeatureError, readProfileSettings, type SettingsChange } from '../core/profiles/settings-multi.js'
import { pathEntryAction, ShimNameError, shimPaths, shimFiles } from '../core/profiles/shims.js'
import { createHereEntry, exportProfiles, profilesBackupStatus, readProfilesStatus } from '../core/profiles/sync-profiles.js'
import { planSwitchSession, SESSION_ID } from '../core/profiles/switch-session.js'
import type { AccountType, Action, BeforeStartStep, AppliedChange, ChangeSet, HealthItem, ProfileView, Registry, RegistryProfile, ShareItem } from '../core/profiles/types.js'

export interface ProfilesRouteContext {
  settings: () => Settings
  /** Fake home, PATH, exec and cache folder (tests and dev); the real machine when omitted. */
  env?: Partial<ProfilesEnv>
  /** Runs "Open in…" (replaced in tests). */
  runner?: Runner
}

class HttpError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

function fail(c: Context, e: unknown) {
  const msg = e instanceof Error ? e.message : String(e)
  if (e instanceof HttpError) return c.json({ error: msg, ...(e.code ? { code: e.code } : {}) }, e.status)
  if (e instanceof PlanError) return c.json({ error: msg, code: 'plan' }, 409)
  if (e instanceof PathNotAllowedError) return c.json({ error: msg, code: 'not-allowed' }, 400)
  if (e instanceof ProfileNotFoundError) return c.json({ error: msg }, 404)
  if (e instanceof ProfileFeatureError || e instanceof RegistryError || e instanceof ShimNameError) return c.json({ error: msg }, 400)
  return c.json({ error: msg }, 500)
}

const body = async (c: Context): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null)
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}
}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const SECRETISH = /(key|token|secret|password|passwd|credential|auth|headers)/i
const isSecretEnv = (k: string) => SECRETISH.test(k) || isSecretKey(k)

/** Env for display: secret-looking values masked, every other value text-redacted. */
export function maskEnv(env: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, isSecretEnv(k) ? MASK : redactText(String(v))]))
}
const maskProfile = <T extends { env?: Record<string, string> }>(p: T): T => ({ ...p, env: maskEnv(p.env) })
const ACCOUNT_TYPES: AccountType[] = ['claude-ai', 'api-key', 'vertex', 'bedrock']
const MODEL_KEYS = { opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL', sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL', haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' } as const

// ---- display views of change sets (no secrets) --------------------------------------------------------------

export type ActionGroup = 'registry' | 'folders' | 'settings' | 'commands' | 'links' | 'path' | 'shell' | 'mcp' | 'sessions'

export interface ActionView {
  kind: Action['kind']
  group: ActionGroup
  text: string
  path?: string
  /** Shim / registry text (masked). */
  content?: string
  /** comment-rc-lines: the exact lines before and after. */
  lines?: { n: number; before: string; after: string }[]
  /** path-entry: the line appended. */
  line?: string
  /** edit-json: masked values. */
  pointer?: string
  before?: unknown
  after?: unknown
  entries?: string[]
  /** merge-into-shared: the profile's own copy the entries come from. */
  from?: string
}

export interface ChangeSetView {
  id: string
  title: string
  actions: ActionView[]
  warnings: string[]
  blockedBy: ChangeSet['blockedBy']
  createdAt: number
  expiresAt: number
  backupDir: string
}

type PlanKind = 'registry' | 'adopt' | 'ignore' | 'path' | 'settings' | 'mcp' | 'session'
interface PlanMeta {
  kind: PlanKind
  /** Shown after an apply: the command to run, the session resume command, … */
  finish?: Record<string, unknown>
}

export function registerProfilesRoutes(app: Hono, ctx: ProfilesRouteContext) {
  const e: ProfilesEnv = profilesEnv(ctx.env)
  const pp = pathFor(e.os)
  const d = (p: string) => displayPath(p, e.home)
  const meta = new Map<string, PlanMeta & { at: number }>()
  const TTL = 15 * 60 * 1000

  const readOnly = () => ctx.settings().openIn.readOnly
  const refuseReadOnly = () => {
    if (readOnly()) throw new HttpError(403, 'Read-only mode is on (Settings → Open in), so profile changes are turned off. Turn it off to apply changes.', 'read-only')
  }

  function groupOf(a: Action): ActionGroup {
    switch (a.kind) {
      case 'mkdir':
        return 'folders'
      case 'link':
      case 'unlink-to-copy':
      case 'merge-into-shared':
        return 'links'
      case 'comment-rc-lines':
        return 'shell'
      case 'path-entry':
        return 'path'
      case 'copy-session':
        return 'sessions'
      case 'remove-file':
        return 'commands'
      case 'edit-json':
        return pp.basename(a.path) === 'settings.json' ? 'settings' : 'mcp'
      case 'write-file':
        if (normDir(a.path, e.os) === normDir(e.registryPath, e.os)) return 'registry'
        if (normDir(pp.dirname(a.path), e.os) === normDir(shimDir(e), e.os)) return 'commands'
        return 'settings'
    }
  }

  function viewAction(a: Action): ActionView {
    const v: ActionView = { kind: a.kind, group: groupOf(a), text: describeAction(a, e.home) }
    switch (a.kind) {
      case 'write-file':
        v.path = d(a.path)
        // shims and the registry hold account env, never secrets; still masked like any shown text
        v.content = v.group === 'settings' ? JSON.stringify(redactJson(safeJson(a.content)), null, 2) : redactText(a.content)
        break
      case 'remove-file':
      case 'mkdir':
        v.path = d(a.path)
        break
      case 'comment-rc-lines':
        v.path = d(a.file)
        v.lines = a.lines.map((n, i) => ({ n, before: a.text[i]!, after: `${REPLACED_PREFIX}${a.note ?? 'AgentsDotSync'} — ${a.text[i]}` }))
        break
      case 'path-entry':
        v.path = a.file ? d(a.file) : d(a.dir)
        if (a.line) v.line = a.line
        break
      case 'edit-json':
        v.path = d(a.path)
        v.pointer = a.pointer
        v.before = redactJson(a.before, a.pointer.split('/').pop())
        v.after = redactJson(a.after, a.pointer.split('/').pop())
        break
      case 'merge-into-shared':
        v.path = d(a.into)
        v.from = d(a.from)
        v.entries = a.entries
        break
      case 'link':
      case 'unlink-to-copy':
        v.path = d(a.path)
        break
      case 'copy-session':
        v.path = d(a.to)
        break
    }
    return v
  }

  function viewOf(cs: ChangeSet): ChangeSetView {
    return {
      id: cs.id,
      title: cs.title,
      actions: cs.actions.map(viewAction),
      warnings: cs.warnings,
      blockedBy: cs.blockedBy,
      createdAt: cs.createdAt,
      expiresAt: cs.createdAt + TTL,
      backupDir: d(pp.join(e.cacheDir, 'backups', 'profiles')),
    }
  }

  /** Keeps the plan for apply and returns its display view. */
  function remember(cs: ChangeSet, m: PlanMeta): ChangeSetView {
    cs.createdAt = e.now() // one clock for the 15-minute expiry
    rememberPlan(cs)
    for (const [id, x] of meta) if (e.now() - x.at > TTL) meta.delete(id)
    meta.set(cs.id, { ...m, at: cs.createdAt })
    return viewOf(cs)
  }

  async function applyId(planId: string | undefined, kinds: PlanKind[]): Promise<{ applied: AppliedChange; finish: Record<string, unknown> | null }> {
    refuseReadOnly()
    if (!planId) throw new HttpError(400, 'planId is required (preview the change first).')
    const m = meta.get(planId)
    if (!m) throw new HttpError(409, 'Unknown or expired preview; preview the change again.', 'plan')
    if (!kinds.includes(m.kind)) throw new HttpError(409, 'That preview belongs to another kind of change.', 'plan')
    const cs = takePlan(planId, e.now())
    const applied = await applyChangeSet(cs, e)
    meta.delete(planId)
    // The applied actions hold file contents and JSON values: send the masked display form only.
    return { applied: { ...applied, actions: applied.actions.map(viewAction) as unknown as Action[] }, finish: m.finish ?? null }
  }

  // ---- registry helpers ----

  const registryNow = () => readRegistry(e)
  /** The registry to change: the current one, or a new one with the primary (plain `claude`). */
  async function baseRegistry(): Promise<Registry> {
    const r = await registryNow()
    if (r.exists && (!r.registry || r.errors.length)) throw new HttpError(409, `Fix ${d(e.registryPath)} first: ${r.errors.join('; ')}`, 'registry-invalid')
    return r.registry ? structuredClone(r.registry) : { launcher: 'shims', shared: [], profiles: [{ name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} }] }
  }
  async function needRegistry(): Promise<Registry> {
    const r = await registryNow()
    if (!r.registry) throw new HttpError(409, r.exists ? `Fix ${d(e.registryPath)} first: ${r.errors.join('; ')}` : 'No profiles yet. Adopt an existing setup or create a profile first.', 'no-registry')
    return r.registry
  }

  /** Wizard input → registry entry. Account and model env come from the answers; other env of the profile is kept. */
  function profileFromInput(x: Record<string, unknown>, current: RegistryProfile | null): RegistryProfile {
    const name = (str(x.name) ?? current?.name ?? '').trim()
    const command = (str(x.command) ?? current?.command ?? '').trim()
    const configDir = current ? current.config_dir : (str(x.config_dir) ?? '').trim()
    const acct = isObj(x.account) ? x.account : {}
    const type = ACCOUNT_TYPES.includes(acct.type as AccountType) ? (acct.type as AccountType) : current ? accountOf(current).type : 'claude-ai'
    // Keep env the wizard doesn't manage (e.g. ANTHROPIC_MODEL); account and pinned-model keys come from the answers.
    const env: Record<string, string> = Object.fromEntries(Object.entries(current?.env ?? {}).filter(([k]) => !WIZARD_ENV_KEYS.includes(k)))
    if (isObj(x.env))
      for (const [k, v] of Object.entries(x.env)) {
        if (typeof v !== 'string' || v.includes(MASK) || isSecretEnv(k) || WIZARD_ENV_KEYS.includes(k)) continue // masked / secret values are never written back
        const bad = envKeyProblem(k)
        if (bad) throw new HttpError(400, bad)
        env[k] = v
      }
    const project = str(acct.project)?.trim()
    const region = str(acct.region)?.trim()
    const awsProfile = str(acct.awsProfile)?.trim()
    if (type === 'vertex') {
      if (!project) throw new HttpError(400, 'Vertex needs a Google Cloud project id.')
      env.CLAUDE_CODE_USE_VERTEX = '1'
      env.ANTHROPIC_VERTEX_PROJECT_ID = project
      env.CLOUD_ML_REGION = region || 'global'
    } else if (type === 'bedrock') {
      env.CLAUDE_CODE_USE_BEDROCK = '1'
      env.AWS_REGION = region || 'us-east-1'
      if (awsProfile) env.AWS_PROFILE = awsProfile
    }
    const models = isObj(x.models) ? x.models : null
    for (const [k, key] of Object.entries(MODEL_KEYS)) {
      const v = models ? str(models[k])?.trim() : current?.env[key]
      if (v) env[key] = v
    }
    const out: RegistryProfile = { ...(current ?? {}), name, command, config_dir: configDir, skip_permissions: x.skip_permissions === undefined ? (current?.skip_permissions ?? false) : x.skip_permissions === true, env }
    if (type === 'api-key') out.account = { type }
    else delete out.account
    return out
  }

  async function checkNewProfile(reg: Registry, p: RegistryProfile, current: RegistryProfile | null) {
    const nameErr = current ? null : validateProfileName(p.name, reg)
    if (nameErr) throw new HttpError(400, nameErr)
    if (!current) {
      if (!p.config_dir) throw new HttpError(400, 'Choose a folder for the profile.')
      if (isPrimaryConfigDir(p.config_dir, e.home, e.os)) throw new HttpError(400, '~/.claude is the primary (plain claude); pick another folder.')
      const bad = folderProblem(p.config_dir, reg, e.home, e.os)
      if (bad) throw new HttpError(400, bad)
    }
    const primary = isPrimaryConfigDir(p.config_dir, e.home, e.os)
    if (!primary || p.command) {
      const existing = await existingCommandNames(e, undefined, [p.command])
      const err = validateCommandName(p.command, { registry: reg, current: current?.name, existing, replacing: current?.command ? [current.command] : [] })
      if (err) throw new HttpError(400, err)
    }
  }

  // ---- overview -----------------------------------------------------------------------------------------

  app.get('/api/profiles/manage', async (c) => {
    try {
      const r = await registryNow()
      const reg = r.registry
      const det = await detectSetup(e, { registry: reg, quick: c.req.query('quick') === '1' })
      const detFolders = det.folders as DetectedFolder[]
      const health = await doctor(e, det)
      const backup = await profilesBackupStatus(e.cacheDir)
      const byDir = new Map(detFolders.map((f) => [normDir(f.path, e.os), f]))
      const profiles: (ProfileView & { dir: string; storedDir: string; commandOnPath: boolean; beforeStart: BeforeStartStep[]; beforeStartOwn: boolean })[] = []
      for (const p of reg?.profiles ?? []) {
        const dir = expandConfigDir(p.config_dir, e.home, e.os)
        const primary = isPrimaryConfigDir(p.config_dir, e.home, e.os)
        const f: DetectedFolder | undefined = byDir.get(normDir(dir, e.os))
        profiles.push({
          profile: maskProfile(p),
          primary,
          managed: true,
          account: accountOf(p),
          models: modelsOf(p),
          shared: primary ? [] : (reg?.shared ?? []),
          sessions: f?.sessions ?? 0,
          sizeBytes: f?.sizeBytes ?? 0,
          lastUsed: f?.lastUsed ?? null,
          openSessions: f ? f.openSessions : await openSessionCount(dir),
          health: health.filter((h) => h.profile === p.name),
          backup,
          dir: d(dir),
          storedDir: p.config_dir,
          commandOnPath: !!p.command && shimPaths(p.command, e).some((s) => existsSync(s)),
          beforeStart: reg ? stepsFor(reg, p) : [],
          beforeStartOwn: Array.isArray(p.before_start),
        })
      }
      const managedDirs = new Set((reg?.profiles ?? []).map((p) => normDir(expandConfigDir(p.config_dir, e.home, e.os), e.os)))
      const adoptable = adoptCandidates(det, reg, e).map((cand) => ({
        id: `${cand.definition.file}:${cand.definition.line}`,
        ...cand.definition,
        text: redactText(cand.definition.text),
        env: maskEnv(cand.definition.env),
        file: d(cand.definition.file),
        profile: maskProfile(cand.profile),
        configDirValue: d(cand.configDirValue),
        problems: cand.problems,
      }))
      const ignored = ignoredFolders(reg, e.env)
      const folders = detFolders
        .filter((f) => !isPrimaryConfigDir(f.path, e.home, e.os) && !managedDirs.has(normDir(f.path, e.os)))
        .map((f) => ({ path: d(f.path), ignored: f.ignored, hasLogin: f.hasLogin, sessions: f.sessions, sizeBytes: f.sizeBytes, lastUsed: f.lastUsed, openSessions: f.openSessions, adoptable: adoptable.some((a) => normDir(expandConfigDir(a.configDirValue, e.home, e.os), e.os) === normDir(f.path, e.os)) }))
      const status = await readProfilesStatus(e.cacheDir)
      const fromOtherDevices = status.fromOtherDevices.map((x) => ({ ...x, existsHere: !!reg?.profiles.some((p) => p.name === x.profile.name) }))
      const sd = shimDir(e)
      const rcFile = (typeof reg?.rc_file === 'string' && reg.rc_file ? expandConfigDir(reg.rc_file, e.home, e.os) : null) ?? defaultRcFile(e)
      const rcText = rcFile ? await readFile(rcFile, 'utf8').catch(() => '') : ''
      const pathState = onPath(sd, e) ? 'on-path' : rcText.split(/\r?\n/).some((l) => l.includes(PATH_MARKER) && !l.trim().startsWith('#')) ? 'added' : 'missing'
      const last = await lastChange(e)
      return c.json({
        os: e.os,
        home: e.home,
        registryPath: d(e.registryPath),
        registryExists: r.exists,
        registryErrors: r.errors,
        profiles,
        beforeStart: Array.isArray(reg?.before_start) ? reg.before_start : [],
        adoptable,
        folders,
        ignored,
        fromOtherDevices,
        health,
        shimDir: d(sd),
        shimDirOnPath: pathState === 'on-path',
        pathState,
        rcFile: rcFile ? d(rcFile) : null,
        realClaude: det.realClaude ? d(det.realClaude) : null,
        lastChange: last ? { id: last.id, title: last.title, appliedAt: last.appliedAt } : null,
        backup,
        cloudConfigured: ctx.settings().cloud.mode === 'folder' && !!ctx.settings().cloud.folder,
        readOnly: readOnly(),
        shareItems: SHARE_ITEMS,
        modelSuggestions: PRICED_MODELS,
      })
    } catch (err) {
      return fail(c, err)
    }
  })

  // Light: only health (for Overview → Needs attention).
  app.get('/api/profiles/health', async (c) => {
    try {
      const r = await registryNow()
      const det = await detectSetup(e, { registry: r.registry, quick: true })
      return c.json({ registryExists: r.exists, health: await doctor(e, det), adoptable: adoptCandidates(det, r.registry, e).length })
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- plan / apply / undo --------------------------------------------------------------------------------

  app.post('/api/profiles/plan', async (c) => {
    try {
      const b = await body(c)
      const intent = str(b.intent)
      let desired: Registry
      let title: string
      let finish: Record<string, unknown> | undefined
      const mcp: McpCopyRequest[] = []
      if (isObj(b.desired)) {
        const { registry, errors } = validateRegistry(b.desired, e.home, e.os)
        if (!registry || errors.length) throw new HttpError(400, errors.join('; ') || 'Not a valid registry.')
        desired = registry
        title = str(b.title) ?? 'Update profiles'
      } else {
        desired = await baseRegistry()
        switch (intent) {
          case 'create':
          case 'edit': {
            const input = isObj(b.profile) ? b.profile : {}
            const current = intent === 'edit' ? (desired.profiles.find((p) => p.name === str(b.name)) ?? null) : null
            if (intent === 'edit' && !current) throw new HttpError(404, `No profile named "${str(b.name) ?? ''}".`)
            if (current && str(input.name) && str(input.name) !== current.name) throw new HttpError(400, "A profile can't be renamed here; create a new one instead.")
            if (current && str(input.config_dir) && str(input.config_dir) !== current.config_dir)
              throw new HttpError(400, "A profile's folder can't be changed: its login and history are tied to the exact folder.")
            const p = profileFromInput(input, current)
            await checkNewProfile(desired, p, current)
            if (current) desired.profiles[desired.profiles.indexOf(current)] = p
            else desired.profiles.push(p)
            if (Array.isArray(b.shared)) desired.shared = strs(b.shared).filter((s): s is ShareItem => SHARE_ITEMS.includes(s as ShareItem))
            desired.launcher = 'shims'
            for (const m of Array.isArray(b.mcp) ? b.mcp : []) {
              if (isObj(m) && str(m.server) && str(m.from)) mcp.push({ server: str(m.server)!, from: str(m.from)!, to: [p.name], includeSecrets: m.includeSecrets === true })
            }
            title = `${current ? 'Edit' : 'Create'} profile ${p.name}`
            const acct = accountOf(p)
            finish = { profile: p.name, command: p.command, account: acct, login: acct.type === 'claude-ai' || acct.type === 'api-key' }
            break
          }
          case 'remove': {
            const p = desired.profiles.find((x) => x.name === str(b.name))
            if (!p) throw new HttpError(404, `No profile named "${str(b.name) ?? ''}".`)
            if (isPrimaryConfigDir(p.config_dir, e.home, e.os)) throw new HttpError(400, 'The primary profile (plain claude) stays in the list.')
            desired.profiles = desired.profiles.filter((x) => x !== p)
            title = `Remove ${p.name} from the list (${p.config_dir} and its login are kept)`
            break
          }
          case 'share':
            desired.shared = strs(b.shared).filter((s): s is ShareItem => SHARE_ITEMS.includes(s as ShareItem))
            title = 'Change what is shared with the primary'
            break
          case 'repair':
            title = 'Repair command files and shared items'
            break
          case 'path': {
            const rcFile = (typeof desired.rc_file === 'string' && desired.rc_file ? expandConfigDir(desired.rc_file, e.home, e.os) : null) ?? defaultRcFile(e)
            const a = pathEntryAction(e, rcFile)
            if (a.how === 'already') throw new HttpError(409, `${d(a.dir)} is already on PATH.`)
            const cs: ChangeSet = { id: newId(), title: `Add ${d(a.dir)} to PATH`, actions: [a], warnings: ['Open a new terminal afterwards: PATH changes apply to new shells.'], blockedBy: [], createdAt: e.now() }
            return c.json(remember(cs, { kind: 'path' }))
          }
          default:
            throw new HttpError(400, "intent must be one of create, edit, remove, share, repair, path (or send a full 'desired' registry).")
        }
      }
      const cs = await planRegistry(e, desired, { title })
      if (mcp.length) {
        const m = planMcpCopy(desired, await readMcpServers(desired, { home: e.home }), mcp, { openSessions: await openSessionsByProfile(desired, e.home), now: e.now() })
        cs.actions.push(...m.actions)
        cs.warnings.push(...m.warnings)
        cs.blockedBy.push(...m.blockedBy)
      }
      return c.json(remember(cs, { kind: 'registry', finish }))
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/apply', async (c) => {
    try {
      const { applied, finish } = await applyId(str((await body(c)).planId), ['registry', 'adopt', 'ignore', 'path'])
      return c.json({ ...applied, finish })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/undo', async (c) => {
    try {
      refuseReadOnly()
      const res = await undo(e, str((await body(c)).id))
      return c.json({ change: { id: res.change.id, title: res.change.title, appliedAt: res.change.appliedAt }, restored: res.restored.map(d), kept: res.kept.map(d) })
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- check / validation -----------------------------------------------------------------------------------

  app.post('/api/profiles/check/:name', async (c) => {
    try {
      const reg = await needRegistry()
      const spec = await checkLaunch(reg, buildLaunch(reg, c.req.param('name'), [], e.env, e.os, { home: e.home }), e)
      const p = reg.profiles.find((x) => x.name === spec.profile)!
      const set = maskEnv(spec.set)
      return c.json({ ...spec, set, claude: spec.claude ? d(spec.claude) : null, command: p.command, storedConfigDir: p.config_dir, account: accountOf(p) })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/validate-command', async (c) => {
    try {
      const b = await body(c)
      const name = (str(b.name) ?? '').trim()
      const r = await registryNow()
      const current = str(b.profile)
      const cur = current ? r.registry?.profiles.find((p) => p.name === current) : undefined
      const existing = await existingCommandNames(e, undefined, name ? [name] : [])
      const replacing = [...strs(b.replacing), ...(cur?.command ? [cur.command] : [])]
      const check = (n: string) => validateCommandName(n, { registry: r.registry, current, existing, replacing })
      const reason = name ? check(name) : 'Enter a command name.'
      let suggestion: string | null = null
      if (reason) {
        const base = name && name.toLowerCase() !== 'claude' && !/^claude[.]/i.test(name) ? name.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[^a-zA-Z]+/, '') : current ? suggestCommand(current) : 'claude-profile'
        for (const cand of [base, ...[2, 3, 4, 5].map((i) => `${base}-${i}`)]) {
          if (cand && !check(cand)) {
            suggestion = cand
            break
          }
        }
      }
      return c.json({ ok: !reason, reason, suggestion })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/validate-folder', async (c) => {
    try {
      const folder = (str((await body(c)).folder) ?? '').trim()
      if (!folder) throw new HttpError(400, 'Enter a folder.')
      const value = expandConfigDir(folder, e.home, e.os)
      const primary = isPrimaryConfigDir(folder, e.home, e.os)
      const r = await registryNow()
      const usedBy = r.registry?.profiles.find((p) => normDir(expandConfigDir(p.config_dir, e.home, e.os), e.os) === normDir(value, e.os))?.name ?? null
      const exists = existsSync(value)
      const absolute = pp.isAbsolute(value)
      const problem = primary || usedBy ? null : folderProblem(folder, r.registry, e.home, e.os)
      return c.json({ folder, value: d(value), absolute, primary, usedBy, problem, exists, hasLogin: exists ? await loginPresence(value, e) : false, hasSettings: existsSync(pp.join(value, 'settings.json')) })
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- adopt / ignore ------------------------------------------------------------------------------------

  app.post('/api/profiles/adopt/plan', async (c) => {
    try {
      const b = await body(c)
      const r = await registryNow()
      const det = await detectSetup(e, { registry: r.registry, quick: true })
      const cands = adoptCandidates(det, r.registry, e)
      const id = str(b.id)
      const cand = cands.find((x) => (id ? `${x.definition.file}:${x.definition.line}` === id : x.definition.name === str(b.definition) || x.definition.name === str(b.line)))
      if (!cand) throw new HttpError(404, 'That launcher is not adoptable any more (already managed, ignored or changed). Reload the page.')
      const plan = await planAdopt(e, { names: [cand.definition.name] })
      const a = plan.adopted[0]
      if (!a) throw new HttpError(400, plan.skipped.map((s) => `${s.name}: ${s.reason}`).join('; ') || 'Nothing to adopt.')
      let cs = plan.changeSet
      let comparison: Comparison = a.comparison
      let profile = a.candidate.profile
      const wantName = (str(b.name) ?? profile.name).trim()
      const wantCommand = (str(b.command) ?? profile.command).trim()
      if (wantName !== profile.name || wantCommand !== profile.command) {
        // Adapter: adopt under another name/command. Same registry entry otherwise; the old lines are still commented out.
        const desired = plan.desired
        const at = desired.profiles.findIndex((p) => p.name === profile.name)
        const nameErr = wantName !== profile.name ? validateProfileName(wantName, desired, profile.name) : null
        if (nameErr) throw new HttpError(400, nameErr)
        const existing = await existingCommandNames(e, undefined, [wantCommand])
        const cmdErr = validateCommandName(wantCommand, { registry: desired, current: profile.name, existing, replacing: [cand.definition.name] })
        if (cmdErr) throw new HttpError(400, cmdErr)
        profile = { ...desired.profiles[at]!, name: wantName, command: wantCommand }
        desired.profiles[at] = profile
        const note = d(shimPaths(wantCommand, e)[0]!)
        const rcComments: RcCommentRequest[] = cs.actions.flatMap((x) => (x.kind === 'comment-rc-lines' ? [{ file: x.file, lines: x.lines, text: x.text, note }] : []))
        cs = await planRegistry(e, desired, { title: `Adopt ${cand.definition.name} as ${wantCommand}`, rcComments })
        comparison = compareAdoption({ ...a.candidate, profile }, desired, e, await readRcDefinitions(e))
      }
      const shim = shimFiles(plan.desired, profile, e)[0]
      const acct = accountOf(profile)
      const view = remember(cs, { kind: 'adopt', finish: { profile: profile.name, command: profile.command, account: acct, login: acct.type === 'claude-ai' || acct.type === 'api-key' } })
      const maskedComparison: Comparison = {
        ...comparison,
        differences: comparison.differences.map((x) => (isSecretEnv(x.split(':')[0]!) ? `${x.split(':')[0]}: differs (value hidden)` : redactText(x))),
        old: { ...comparison.old, env: maskEnv(comparison.old.env) },
        new: { ...comparison.new, env: maskEnv(comparison.new.env) },
      }
      return c.json({
        definition: { ...cand.definition, file: d(cand.definition.file), text: redactText(cand.definition.text), env: maskEnv(cand.definition.env) },
        profile: maskProfile(profile),
        comparison: maskedComparison,
        oldCommand: redactText(cand.definition.text),
        newCommand: { command: profile.command, runs: `ads ${profile.name}`, file: shim ? d(shim.path) : null, content: shim ? redactText(shim.content) : null },
        keptAsIs: plan.keptAsIs.map((k) => ({ ...k, file: d(k.file) })),
        changeSet: view,
      })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/ignore', async (c) => {
    try {
      const b = await body(c)
      const folder = (str(b.folder) ?? '').trim()
      const value = expandConfigDir(folder, e.home, e.os)
      if (!folder || !/^\.claude(-[\w.-]+)?$/.test(pp.basename(value)) || isPrimaryConfigDir(folder, e.home, e.os)) throw new HttpError(400, 'Only ~/.claude-<name> folders can be ignored.')
      const desired = await baseRegistry()
      const stored = d(value)
      const cur = Array.isArray(desired.ignored) ? (desired.ignored as unknown[]).filter((x): x is string => typeof x === 'string') : []
      const same = (x: string) => normDir(expandConfigDir(x, e.home, e.os), e.os) === normDir(value, e.os)
      desired.ignored = b.ignored === false ? cur.filter((x) => !same(x)) : [...cur.filter((x) => !same(x)), stored]
      const cs = await planRegistry(e, desired, { title: `${b.ignored === false ? 'Stop ignoring' : 'Ignore'} ${stored}` })
      // only the registry's ignored list changes here (no repairs mixed in)
      cs.actions = cs.actions.filter((x) => x.kind === 'write-file' && normDir(x.path, e.os) === normDir(e.registryPath, e.os))
      cs.blockedBy = []
      return c.json(remember(cs, { kind: 'ignore' }))
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- settings across profiles ----------------------------------------------------------------------------

  app.get('/api/profiles/settings', async (c) => {
    try {
      const reg = await needRegistry()
      const files = await readProfileSettings(reg, { home: e.home })
      const rows = compareSettings(Object.fromEntries(Object.entries(files).map(([n, f]) => [n, f.json])))
      return c.json({
        profiles: Object.values(files).map((f) => ({ name: f.profile, file: d(f.file), exists: f.exists, symlink: f.symlink, error: f.error ?? null })),
        rows,
      })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/settings/plan', async (c) => {
    try {
      const b = await body(c)
      const reg = await needRegistry()
      const change = isObj(b.change) ? (b.change as unknown as SettingsChange) : null
      if (!change || !['set', 'unset', 'addAllow'].includes(String(change.op))) throw new HttpError(400, "change.op must be 'set', 'unset' or 'addAllow'.")
      const only = strs(b.only)
      if (Array.isArray(b.only) && !only.length) throw new HttpError(400, 'Choose at least one profile to change.')
      const cs = await planSettingsAcrossProfiles(reg, change, { only: only.length ? only : undefined, home: e.home })
      return c.json(remember(cs, { kind: 'settings' }))
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/settings/apply', async (c) => {
    try {
      const { applied } = await applyId(str((await body(c)).planId), ['settings'])
      return c.json(applied)
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- MCP across profiles --------------------------------------------------------------------------------

  app.get('/api/profiles/mcp', async (c) => {
    try {
      const reg = await needRegistry()
      const read = await readMcpServers(reg, { home: e.home })
      const open = await openSessionsByProfile(reg, e.home)
      const matrix = mcpMatrix(read, removedMcpOf(reg))
      return c.json({
        profiles: matrix.profiles.map((p) => ({ ...p, file: d(p.file), openSessions: open[p.name]?.length ?? 0 })),
        servers: matrix.servers,
      })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/mcp/plan', async (c) => {
    try {
      const b = await body(c)
      const reg = await needRegistry()
      if (isObj(b.remove)) {
        const server = str(b.remove.server)
        const from = strs(b.remove.from)
        if (!server || !from.length) throw new HttpError(400, 'remove needs a server and the profiles to remove it from.')
        const cs = planMcpRemove(reg, await readMcpServers(reg, { home: e.home }), { server, from }, { openSessions: await openSessionsByProfile(reg, e.home), now: e.now() })
        return c.json(remember(cs, { kind: 'mcp' }))
      }
      const requests: McpCopyRequest[] = (Array.isArray(b.requests) ? b.requests : []).flatMap((x) =>
        isObj(x) && str(x.server) && str(x.from)
          ? [{ server: str(x.server)!, from: str(x.from)!, to: x.to === 'all' ? ('all' as const) : strs(x.to), includeSecrets: x.includeSecrets === true, reAddRemoved: x.reAddRemoved === true }]
          : [],
      )
      if (!requests.length) throw new HttpError(400, 'Choose at least one server to copy.')
      const cs = await planMcpAcrossProfiles(reg, requests, { home: e.home })
      return c.json(remember(cs, { kind: 'mcp' }))
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/mcp/apply', async (c) => {
    try {
      const { applied } = await applyId(str((await body(c)).planId), ['mcp'])
      return c.json(applied)
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- copy / move a conversation to another profile --------------------------------------------------------

  app.post('/api/sessions/:dir/:id/copy-to-profile/plan', async (c) => {
    try {
      const id = c.req.param('id')
      if (!SESSION_ID.test(id)) throw new HttpError(400, 'Not a session id.')
      const b = await body(c)
      const reg = await needRegistry()
      const to = str(b.to)
      if (!to) throw new HttpError(400, 'Choose the profile to copy to.')
      const plan = await planSwitchSession(reg, { sessionId: id, to, from: str(b.from), move: b.move === true, force: b.force === true, home: e.home, now: e.now() })
      const view = remember(plan, { kind: 'session', finish: { resume: plan.resume, from: plan.from, to: plan.to, move: plan.move } })
      return c.json({ changeSet: view, resume: plan.resume, from: plan.from, to: plan.to, move: plan.move, sizeBytes: plan.source.sizeBytes, parts: plan.source.folderParts })
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/sessions/:dir/:id/copy-to-profile/apply', async (c) => {
    try {
      const { applied, finish } = await applyId(str((await body(c)).planId), ['session'])
      return c.json({ ...applied, finish })
    } catch (err) {
      return fail(c, err)
    }
  })

  // ---- export, other devices, open in -------------------------------------------------------------------------

  app.get('/api/profiles/export', async (c) => {
    try {
      const reg = await needRegistry()
      c.header('content-disposition', 'attachment; filename="agentsdotsync-profiles.json"')
      c.header('content-type', 'application/json; charset=utf-8')
      return c.body(exportProfiles(reg, { home: e.home, now: e.now() }))
    } catch (err) {
      return fail(c, err)
    }
  })

  app.post('/api/profiles/from-device/plan', async (c) => {
    try {
      const b = await body(c)
      const device = str(b.device)
      const name = str(b.name)
      const status = await readProfilesStatus(e.cacheDir)
      const item = status.fromOtherDevices.find((x) => (x.deviceId === device || x.device === device) && x.profile.name === name)
      if (!item) throw new HttpError(404, 'That profile from another device is not known here (sync again).')
      const desired = await baseRegistry()
      let entry: RegistryProfile
      try {
        entry = createHereEntry(item, desired, { confirmEnv: strs(b.confirmEnv) })
      } catch (err) {
        throw new HttpError(409, (err as Error).message)
      }
      await checkNewProfile(desired, entry, null)
      desired.profiles.push(entry)
      desired.launcher = 'shims'
      const cs = await planRegistry(e, desired, { title: `Create ${entry.name} here (from ${item.device})` })
      const acct = accountOf(entry)
      return c.json({ entry, changeSet: remember(cs, { kind: 'registry', finish: { profile: entry.name, command: entry.command, account: acct, login: acct.type === 'claude-ai' || acct.type === 'api-key' } }) })
    } catch (err) {
      return fail(c, err)
    }
  })

  // Open the registry, a profile folder or the command folder in Finder / a terminal / an editor.
  app.post('/api/profiles/open', async (c) => {
    try {
      const b = await body(c)
      let target: string | null = null
      switch (str(b.target)) {
        case 'registry':
          target = existsSync(e.registryPath) ? e.registryPath : path.dirname(e.registryPath)
          break
        case 'shims':
          target = existsSync(shimDir(e)) ? shimDir(e) : e.home
          break
        case 'folder': {
          const p = (await registryNow()).registry?.profiles.find((x) => x.name === str(b.profile))
          if (p) target = expandConfigDir(p.config_dir, e.home, e.os)
          break
        }
      }
      if (!target || !existsSync(target)) throw new HttpError(404, 'Nothing to open there.')
      // An app this OS doesn't have, read-only mode or a failed launch is the caller's problem (400), like /api/open.
      await openIn(str(b.app) ?? '', target, ctx.runner, ctx.settings().openIn).catch((err: unknown) => {
        throw new HttpError(400, err instanceof Error ? err.message : String(err))
      })
      return c.json({ ok: true })
    } catch (err) {
      return fail(c, err)
    }
  })
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const newId = () => randomBytes(12).toString('hex')

export type { HealthItem }
