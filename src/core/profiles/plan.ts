// Planner: (current registry + what's on disk) + desired registry → ChangeSet. `planChanges` is pure: everything it
// needs from the disk is gathered first by `gatherSnapshot`. Applying a plan and planning again yields no actions.

import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAppShim, openSessionCount } from './detect.js'
import { isDirItem, linkMethodFor, linkStatus, loadCopies, mergePreview, type LinkStatus, type MergePreview } from './links.js'
import { defaultRcFile, displayPath, expandConfigDir, isPrimaryConfigDir, onPath, pathFor, primaryDir, shimDir, type ProfilesEnv } from './paths.js'
import { PATH_MARKER } from './rcparse.js'
import { allEnvKeys, readRegistry, serializeRegistry } from './registry.js'
import { pathEntryAction, readUserPath, shimFiles, shimPaths } from './shims.js'
import type { Action, ChangeSet, OS, Registry, ShareItem } from './types.js'

export const PLAN_TTL_MS = 15 * 60 * 1000

/** Env keys that pick the account/provider (or carry its credentials): never copied into another profile. */
export const ACCOUNT_ENV_KEYS = [
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_BEDROCK',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'AWS_REGION',
  'AWS_PROFILE',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
]
/** Top-level settings.json keys that fetch credentials for the account. */
const ACCOUNT_SETTINGS_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport']

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/** The shim folder is on PATH, or the app's PATH line (rc file) / user-PATH entry (Windows) is already in place. */
export async function pathIsSetUp(e: ProfilesEnv, rcFile: string | null, rcText?: string | null): Promise<boolean> {
  if (onPath(shimDir(e), e)) return true
  if (e.os !== 'win32') {
    if (!rcFile) return false
    const text = rcText !== undefined ? rcText : await readFile(rcFile, 'utf8').catch(() => null)
    return (text ?? '').split(/\r?\n/).some((l) => l.includes(PATH_MARKER) && !l.trim().startsWith('#'))
  }
  const dir = shimDir(e).toLowerCase()
  return readUserPath(e)
    .then((v) => v.split(';').some((x) => x.replace(/[\\/]+$/, '').toLowerCase() === dir))
    .catch(() => false)
}

export interface ShimFact {
  exists: boolean
  managed: boolean
  content: string | null
}

export interface LinkFact {
  profile: string
  item: ShareItem
  path: string
  target: string
  status: LinkStatus
  targetExists: boolean
  targetIsDir: boolean
  preview: MergePreview | null
}

export interface PlanSnapshot {
  home: string
  os: OS
  shimDir: string
  registryPath: string
  rcFile: string | null
  registryText: string | null
  current: Registry | null
  shims: Record<string, ShimFact>
  folders: Record<string, { exists: boolean; hasSettings: boolean }>
  primarySettings: string | null
  links: LinkFact[]
  openSessions: Record<string, number>
  /** The shim folder is on PATH now, or the app's PATH line / user-PATH entry is already in place. */
  pathDone: boolean
  /** Which comment requests still match uncommented lines on disk (file → line → text). */
  rcText: Record<string, string | null>
}

export interface RcCommentRequest {
  file: string
  lines: number[]
  text: string[]
  note: string
}

export interface PlanOptions {
  title: string
  rcComments?: RcCommentRequest[]
  now?: number
  id?: string
}

const profileDirs = (reg: Registry | null, home: string, o: OS) => (reg?.profiles ?? []).map((p) => ({ p, dir: expandConfigDir(p.config_dir, home, o), primary: isPrimaryConfigDir(p.config_dir, home, o) }))

/** Reads every fact the planner needs. Read-only. */
export async function gatherSnapshot(e: ProfilesEnv, desired: Registry, extra: { rcFiles?: string[] } = {}): Promise<PlanSnapshot> {
  const pp = pathFor(e.os)
  const cur = await readRegistry(e)
  const rcFile = typeof desired.rc_file === 'string' && desired.rc_file ? expandConfigDir(desired.rc_file, e.home, e.os) : defaultRcFile(e)
  const shims: Record<string, ShimFact> = {}
  for (const reg of [cur.registry, desired]) {
    for (const p of reg?.profiles ?? []) {
      if (!p.command || /^claude(\.|$)/i.test(p.command)) continue
      for (const f of shimPaths(p.command, e)) {
        if (shims[f]) continue
        const content = await readFile(f, 'utf8').catch(() => null)
        shims[f] = { exists: content !== null || existsSync(f), managed: content !== null && isAppShim(f), content }
      }
    }
  }
  const folders: PlanSnapshot['folders'] = {}
  const openSessions: Record<string, number> = {}
  for (const { p, dir } of [...profileDirs(desired, e.home, e.os), ...profileDirs(cur.registry, e.home, e.os)]) {
    if (folders[dir]) continue
    const st = await stat(dir).catch(() => null)
    folders[dir] = { exists: !!st?.isDirectory(), hasSettings: existsSync(pp.join(dir, 'settings.json')) }
    openSessions[p.name] = st ? await openSessionCount(dir) : 0
  }
  const pdir = primaryDir(e.home, e.os)
  const links: LinkFact[] = []
  const copies = await loadCopies(e)
  const items = [...new Set([...(desired.shared ?? []), ...(cur.registry?.shared ?? [])])]
  for (const { p, dir, primary } of profileDirs(desired, e.home, e.os)) {
    if (primary) continue
    for (const item of items) {
      const file = pp.join(dir, item)
      const target = pp.join(pdir, item)
      const tst = await stat(target).catch(() => null)
      const status = await linkStatus(file, target, e.os, copies)
      links.push({
        profile: p.name,
        item,
        path: file,
        target,
        status,
        targetExists: !!tst,
        targetIsDir: tst ? tst.isDirectory() : isDirItem(item),
        preview: status === 'own-copy' ? await mergePreview(item, file, target, e.os) : null,
      })
    }
  }
  const rcText: Record<string, string | null> = {}
  for (const f of new Set([...(extra.rcFiles ?? []), ...(rcFile ? [rcFile] : [])])) rcText[f] = await readFile(f, 'utf8').catch(() => null)
  const pathDone = await pathIsSetUp(e, rcFile, rcFile ? rcText[rcFile] : null)
  return {
    home: e.home,
    os: e.os,
    shimDir: shimDir(e),
    registryPath: e.registryPath,
    rcFile,
    registryText: cur.text,
    current: cur.registry,
    shims,
    folders,
    primarySettings: await readFile(pp.join(pdir, 'settings.json'), 'utf8').catch(() => null),
    links,
    openSessions,
    pathDone,
    rcText,
  }
}

/** settings.json for a new profile folder: the primary's preferences without any profile's account env. */
export function seedSettings(primarySettings: string | null, desired: Registry, skip: boolean): string {
  let base: Record<string, unknown> = {}
  try {
    const parsed = primarySettings ? JSON.parse(primarySettings) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed
  } catch {
    // unreadable primary settings: start empty
  }
  const keys = new Set([...allEnvKeys(desired), ...ACCOUNT_ENV_KEYS])
  const env = base.env && typeof base.env === 'object' ? Object.fromEntries(Object.entries(base.env as Record<string, unknown>).filter(([k]) => !keys.has(k))) : undefined
  const out: Record<string, unknown> = { ...base }
  for (const k of ACCOUNT_SETTINGS_KEYS) delete out[k]
  if (env && Object.keys(env).length) out.env = env
  else delete out.env
  if (skip) out.skipDangerousModePermissionPrompt = true
  return JSON.stringify(out, null, 2) + '\n'
}

const canon = (r: Registry | null) => (r ? serializeRegistry({ ...r, launcher: r.launcher ?? 'shims' }) : null)

/** Pure: the actions that take the disk from the snapshot to `desired`. */
export function planChanges(snap: PlanSnapshot, desired: Registry, opts: PlanOptions): ChangeSet {
  const e = { home: snap.home, os: snap.os, env: {} as Record<string, string | undefined> }
  const pp = pathFor(snap.os)
  const actions: Action[] = []
  const warnings: string[] = []
  const blockedBy: ChangeSet['blockedBy'] = []
  const touched = new Set<string>() // profiles whose folder changes
  const want: Registry = { ...desired, launcher: desired.launcher ?? 'shims' }

  // 1. folders + seeded settings.json
  for (const p of want.profiles) {
    const dir = expandConfigDir(p.config_dir, snap.home, snap.os)
    if (isPrimaryConfigDir(p.config_dir, snap.home, snap.os)) continue
    const f = snap.folders[dir]
    if (!f?.exists) {
      actions.push({ kind: 'mkdir', path: dir })
      touched.add(p.name)
    }
    if (!f?.hasSettings) {
      actions.push({ kind: 'write-file', path: pp.join(dir, 'settings.json'), content: seedSettings(snap.primarySettings, want, p.skip_permissions), mode: 0o600, reason: `own settings.json for ${p.name} (never shared)`, beforeHash: null })
      touched.add(p.name)
    }
  }

  // 2. shared items
  const wantShared = new Set(want.shared ?? [])
  const mkdirs = new Set<string>()
  for (const l of snap.links) {
    if (!want.profiles.some((p) => p.name === l.profile)) continue
    if (wantShared.has(l.item)) {
      if (l.status === 'linked' || l.status === 'copy-in-step') continue
      if (l.status === 'broken' || l.status === 'wrong-link') {
        warnings.push(`${l.profile}: ${l.item} is a ${l.status === 'broken' ? 'broken link' : 'link to somewhere else'}; left as is`)
        continue
      }
      if (!l.targetExists) {
        if (l.targetIsDir) {
          if (!mkdirs.has(l.target)) actions.push({ kind: 'mkdir', path: l.target })
          mkdirs.add(l.target)
        } else if (l.status !== 'own-copy') {
          warnings.push(`${l.item} does not exist in the primary yet; nothing to share`)
          continue
        }
      }
      if (l.status === 'own-copy' && l.preview) {
        // Items only in this profile go into the shared copy (nothing is hidden); the old copy stays as a backup folder.
        if (l.preview.onlyInProfile.length) actions.push({ kind: 'merge-into-shared', item: l.item, from: l.path, into: l.target, entries: l.preview.onlyInProfile })
        if (l.preview.differs.length) warnings.push(`${l.profile}: ${l.item} — ${l.preview.differs.join(', ')} differ from the shared copy; the shared copy is used and the profile's version is kept in ${displayPath(l.path, snap.home)}.pre-share.<time>`)
      }
      actions.push({ kind: 'link', path: l.path, target: l.target, method: linkMethodFor(snap.os, l.targetIsDir) })
      touched.add(l.profile)
    } else if (l.status === 'linked' || l.status === 'copy-in-step') {
      actions.push({ kind: 'unlink-to-copy', path: l.path, from: l.target })
      touched.add(l.profile)
    }
  }

  // 3. command files
  const wanted = new Set<string>()
  for (const p of want.profiles) {
    if (!p.command) continue
    let files
    try {
      files = shimFiles(want, p, e)
    } catch (err) {
      blockedBy.push({ profile: p.name, reason: (err as Error).message })
      continue
    }
    for (const f of files) {
      wanted.add(f.path)
      const fact = snap.shims[f.path]
      if (fact?.exists && !fact.managed) {
        blockedBy.push({ profile: p.name, reason: `${displayPath(f.path, snap.home)} exists and was not made by AgentsDotSync; it is never overwritten` })
        continue
      }
      if (!fact?.exists || fact.content !== f.content)
        actions.push({ kind: 'write-file', path: f.path, content: f.content, mode: f.mode, reason: `command ${p.command} → ads ${p.name}`, ...(fact?.exists && fact.content === null ? {} : { beforeHash: fact?.content != null ? sha(fact.content) : null }) })
    }
  }
  for (const [file, fact] of Object.entries(snap.shims)) {
    if (!wanted.has(file) && fact.exists && fact.managed) actions.push({ kind: 'remove-file', path: file, reason: 'command no longer in the registry' })
  }

  // 4. PATH (only when a command file is used)
  if (wanted.size && !snap.pathDone) {
    const a = pathEntryAction({ ...e, env: { PATH: '' } }, snap.rcFile)
    if (a.how !== 'already') actions.push(a)
  }

  // 5. old rc lines commented out (adopt)
  for (const req of opts.rcComments ?? []) {
    const text = snap.rcText[req.file]
    if (text == null) continue
    const lines = text.split(/\r?\n/)
    const idx = req.lines.filter((n, i) => lines[n - 1] === req.text[i])
    if (idx.length === req.lines.length) actions.push({ kind: 'comment-rc-lines', file: req.file, lines: req.lines, text: req.text, note: req.note })
    else if (idx.length) warnings.push(`${displayPath(req.file, snap.home)} changed since it was read; plan again`)
  }

  // 6. the registry itself (only when something in it changes)
  const before = canon(snap.current)
  const after = serializeRegistry(want)
  if (before !== after) actions.unshift({ kind: 'write-file', path: snap.registryPath, content: after, mode: 0o600, reason: 'profiles registry', beforeHash: snap.registryText == null ? null : sha(snap.registryText) })

  for (const name of touched) {
    const n = snap.openSessions[name] ?? 0
    if (n > 0) blockedBy.push({ profile: name, reason: `${n} open session${n === 1 ? '' : 's'}; changes wait until ${n === 1 ? 'it closes' : 'they close'}` })
  }
  return { id: opts.id ?? randomBytes(12).toString('hex'), title: opts.title, actions, warnings, blockedBy, createdAt: opts.now ?? Date.now() }
}

/** Gather + plan in one go. */
export async function planRegistry(e: ProfilesEnv, desired: Registry, opts: PlanOptions): Promise<ChangeSet> {
  const snap = await gatherSnapshot(e, desired, { rcFiles: (opts.rcComments ?? []).map((r) => r.file) })
  return planChanges(snap, desired, { ...opts, now: opts.now ?? e.now() })
}
