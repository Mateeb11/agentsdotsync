// Executes a ChangeSet: guarded (only the paths "Never break" rule 13 allows), with backups of everything it changes
// in <cacheDir>/backups/profiles/<time>/ (exact restore metadata), a change log in <cacheDir>/profile-changes.json,
// and undo (restores files, removes created shims/links, un-comments rc lines, restores the user PATH).

import { createHash, randomBytes } from 'node:crypto'
import { chmod, cp, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { isAppShim, rcFiles, SHIM_MARKER } from './detect.js'
import { createLink, isDirItem, mergeIntoShared, unregisterCopy, type LinkMethod } from './links.js'
import { claudeJsonOf, displayPath, expandConfigDir, normDir, pathFor, primaryDir, profilesEnv, shimDir, type ProfilesEnv } from './paths.js'
import { PATH_MARKER, REPLACED_PREFIX } from './rcparse.js'
import { atomicWrite, readRegistry, serializeRegistry, SHARE_ITEMS, validateRegistry } from './registry.js'
import { appendUserPath, assertNotClaude, writeUserPath } from './shims.js'
import { PLAN_TTL_MS } from './plan.js'
import type { Action, AppliedChange, ChangeSet, Registry, ShareItem } from './types.js'

export class PathNotAllowedError extends Error {}
export class PlanError extends Error {}

// ---- plan store (plan ids from a preview; expire after 15 min) ------------------------------------------

const plans = new Map<string, ChangeSet>()

export function rememberPlan(cs: ChangeSet): ChangeSet {
  for (const [id, p] of plans) if (Date.now() - p.createdAt > PLAN_TTL_MS) plans.delete(id)
  plans.set(cs.id, cs)
  return cs
}

export function takePlan(id: string, now = Date.now()): ChangeSet {
  const cs = plans.get(id)
  if (!cs) throw new PlanError('Unknown or already used plan. Preview the change again.')
  if (now - cs.createdAt > PLAN_TTL_MS) {
    plans.delete(id)
    throw new PlanError('This preview expired (15 minutes). Preview the change again.')
  }
  plans.delete(id)
  return cs
}

export async function applyPlanId(id: string, e: ProfilesEnv = profilesEnv()): Promise<AppliedChange> {
  return applyChangeSet(takePlan(id, e.now()), e)
}

// ---- allowed paths (rule 13) -----------------------------------------------------------------------------

interface Allowed {
  profileDirs: string[] // normalised
  primary: string
  claudeJsons: string[]
  shimDir: string
  registryPath: string
  rcFiles: string[]
}

async function allowedFor(e: ProfilesEnv, cs: ChangeSet): Promise<Allowed> {
  const regs: Registry[] = []
  const cur = await readRegistry(e)
  if (cur.registry) regs.push(cur.registry)
  for (const a of cs.actions) {
    if (a.kind === 'write-file' && normDir(a.path, e.os) === normDir(e.registryPath, e.os)) {
      try {
        const r = validateRegistry(JSON.parse(a.content), e.home, e.os).registry
        if (r) regs.push(r)
      } catch {
        // not JSON: refused when written
      }
    }
  }
  const profiles = regs.flatMap((r) => r.profiles)
  const n = (p: string) => normDir(p, e.os)
  const rc = rcFiles(e)
  for (const r of regs) if (typeof r.rc_file === 'string' && r.rc_file) rc.push(expandConfigDir(r.rc_file, e.home, e.os))
  return {
    profileDirs: [...new Set([n(primaryDir(e.home, e.os)), ...profiles.map((p) => n(expandConfigDir(p.config_dir, e.home, e.os)))])],
    primary: n(primaryDir(e.home, e.os)),
    claudeJsons: [...new Set([n(pathFor(e.os).join(e.home, '.claude.json')), ...profiles.map((p) => n(claudeJsonOf(p.config_dir, e.home, e.os)))])],
    shimDir: n(shimDir(e)),
    registryPath: n(e.registryPath),
    rcFiles: rc.map(n),
  }
}

function guard(a: Action, al: Allowed, e: ProfilesEnv) {
  const pp = pathFor(e.os)
  const n = (p: string) => normDir(p, e.os)
  const inProfile = (p: string) => al.profileDirs.some((d) => n(p) === d || n(p).startsWith(d + pp.sep))
  const isProfileDir = (p: string) => al.profileDirs.includes(n(p))
  const isShareItemOf = (p: string, dirs: string[]) => dirs.includes(n(pp.dirname(p))) && SHARE_ITEMS.includes(pp.basename(p) as ShareItem)
  const inShimDir = (p: string) => n(pp.dirname(p)) === al.shimDir
  const no = (why: string): never => {
    throw new PathNotAllowedError(`Refused (${a.kind}): ${why}`)
  }
  switch (a.kind) {
    case 'mkdir':
      if (!isProfileDir(a.path) && !isShareItemOf(a.path, [al.primary])) no(`${a.path} is not a profile folder or a shared item`)
      return
    case 'write-file':
      if (n(a.path) === al.registryPath) return
      if (inShimDir(a.path)) {
        try {
          assertNotClaude(a.path)
        } catch (err) {
          no((err as Error).message)
        }
        if (!a.content.includes(SHIM_MARKER)) no(`${a.path}: command files must carry the "${SHIM_MARKER}" marker`)
        return
      }
      if (isProfileDir(pp.dirname(a.path)) && pp.basename(a.path) === 'settings.json') return
      return no(`${a.path} is not the registry, a command file or a profile's settings.json`)
    case 'remove-file':
      if (!inShimDir(a.path)) no(`${a.path} is not in the command folder`)
      return
    case 'link':
    case 'unlink-to-copy': {
      const target = a.kind === 'link' ? a.target : a.from
      if (!isShareItemOf(a.path, al.profileDirs) || n(pp.dirname(a.path)) === al.primary) no(`${a.path} is not a shared item of a profile`)
      if (!isShareItemOf(target, [al.primary])) no(`${target} is not a shared item of the primary`)
      return
    }
    case 'merge-into-shared':
      if (!isShareItemOf(a.from, al.profileDirs) || !isShareItemOf(a.into, [al.primary])) no(`${a.from} → ${a.into} is not profile → primary`)
      if (a.entries.some((x) => x.includes('/') || x.includes('\\') || x === '..' || x === '.')) no('entries must be plain names')
      return
    case 'edit-json': {
      const ok = al.claudeJsons.includes(n(a.path)) || (isProfileDir(pp.dirname(a.path)) && pp.basename(a.path) === 'settings.json')
      if (!ok) no(`${a.path} is not a profile's settings.json or .claude.json`)
      if (al.claudeJsons.includes(n(a.path)) && !a.pointer.startsWith('/mcpServers')) no('only the MCP part of .claude.json may be changed')
      return
    }
    case 'comment-rc-lines':
      if (!al.rcFiles.includes(n(a.file))) no(`${a.file} is not a shell startup file`)
      return
    case 'path-entry':
      if (a.how === 'rc-line' && (!a.file || !al.rcFiles.includes(n(a.file)))) no(`${a.file} is not a shell startup file`)
      if (a.how === 'rc-line' && (!a.line || !a.line.includes(PATH_MARKER))) no('the PATH line must carry the marker')
      if (n(a.dir) !== al.shimDir) no(`${a.dir} is not the command folder`)
      return
    case 'copy-session':
      if (!inProfile(a.from) || !inProfile(a.to)) no('sessions are copied only between profile folders')
      return
  }
}

// ---- backups + manifest --------------------------------------------------------------------------------

type Entry =
  | { t: 'file'; path: string; existed: boolean; backup: string | null; mode: number | null; hashAfter: string | null; rc?: { lines: { n: number; original: string; commented: string }[] }; pathLine?: string; registry?: boolean }
  | { t: 'mkdir'; path: string }
  | { t: 'link'; path: string; target: string; method: LinkMethod }
  | { t: 'moved'; from: string; to: string }
  | { t: 'merged'; paths: string[] }
  | { t: 'unlinked'; path: string; target: string; method: LinkMethod }
  | { t: 'user-path'; before: string }
  | { t: 'copy-session'; from: string; to: string; move: boolean; existedBefore: boolean }

interface Manifest {
  id: string
  entries: Entry[]
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const hashOf = async (f: string) => readFile(f).then(sha).catch(() => null)
const stampOf = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

export const changesFile = (e: Pick<ProfilesEnv, 'cacheDir'>) => path.join(e.cacheDir, 'profile-changes.json')

export async function readChanges(e: Pick<ProfilesEnv, 'cacheDir'>): Promise<AppliedChange[]> {
  try {
    const raw = JSON.parse(await readFile(changesFile(e), 'utf8')) as { changes?: AppliedChange[] }
    return Array.isArray(raw.changes) ? raw.changes : []
  } catch {
    return []
  }
}

async function writeChanges(list: AppliedChange[], e: Pick<ProfilesEnv, 'cacheDir'>) {
  await atomicWrite(changesFile(e), JSON.stringify({ changes: list.slice(-50) }, null, 2) + '\n', 0o600)
}

export async function lastChange(e: Pick<ProfilesEnv, 'cacheDir'>): Promise<AppliedChange | null> {
  const list = await readChanges(e)
  return [...list].reverse().find((c) => !c.undone) ?? null
}

class Recorder {
  entries: Entry[] = []
  private n = 0
  constructor(readonly dir: string) {}
  /** Copies the current file (if any) into the backup folder; returns the entry to finish after writing. */
  async before(file: string): Promise<Extract<Entry, { t: 'file' }>> {
    const st = await lstat(file).catch(() => null)
    let backup: string | null = null
    if (st?.isFile()) {
      backup = path.join(this.dir, 'files', `${++this.n}-${path.basename(file)}`)
      await mkdir(path.dirname(backup), { recursive: true })
      await cp(file, backup, { preserveTimestamps: true })
    }
    const entry: Extract<Entry, { t: 'file' }> = { t: 'file', path: file, existed: !!st, backup, mode: st ? st.mode & 0o777 : null, hashAfter: null }
    this.entries.push(entry)
    return entry
  }
  push(e: Entry) {
    this.entries.push(e)
  }
  /** Creates a folder and its missing parents, recording each one so undo removes them (when empty). */
  async ensureDir(dir: string) {
    const missing: string[] = []
    for (let d = dir; !(await lstat(d).catch(() => null)); d = path.dirname(d)) {
      missing.unshift(d)
      if (path.dirname(d) === d) break
    }
    for (const d of missing) {
      await mkdir(d)
      this.entries.push({ t: 'mkdir', path: d })
    }
  }
  async save(id: string) {
    await atomicWrite(path.join(this.dir, 'manifest.json'), JSON.stringify({ id, entries: this.entries } satisfies Manifest, null, 2) + '\n', 0o600)
  }
}

async function writeKeepingMode(file: string, content: string, entry: Extract<Entry, { t: 'file' }>, fallbackMode: number) {
  await atomicWrite(file, content, entry.mode ?? fallbackMode)
  entry.hashAfter = sha(content)
}

// ---- JSON pointer ----------------------------------------------------------------------------------------

const unesc = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~')

function getPointer(doc: unknown, pointer: string): unknown {
  let cur = doc
  for (const seg of pointer.split('/').slice(1).map(unesc)) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

function setPointer(doc: Record<string, unknown>, pointer: string, value: unknown) {
  const segs = pointer.split('/').slice(1).map(unesc)
  if (!segs.length) throw new PlanError('cannot replace a whole JSON file')
  let cur = doc
  for (const s of segs.slice(0, -1)) {
    if (!cur[s] || typeof cur[s] !== 'object') cur[s] = {}
    cur = cur[s] as Record<string, unknown>
  }
  const last = segs[segs.length - 1]
  if (value === undefined) delete cur[last]
  else cur[last] = value
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ---- apply -----------------------------------------------------------------------------------------------

export interface ApplyOptions {
  /** Apply even though open sessions block it (tests only). */
  ignoreBlocked?: boolean
}

/**
 * Applies a ChangeSet (the shape every planner returns). Called directly, through a plan id (`applyPlanId`), or by
 * the features modules (`defaultApplyActions`). MCP plans may carry `removedMcpAfter`, stored in the registry.
 */
export async function applyChangeSet(cs: ChangeSet & { removedMcpAfter?: Record<string, string[]> | null }, e: ProfilesEnv = profilesEnv(), opts: ApplyOptions = {}): Promise<AppliedChange> {
  if (cs.blockedBy.length && !opts.ignoreBlocked) throw new PlanError(`Blocked: ${cs.blockedBy.map((b) => `${b.profile} (${b.reason})`).join('; ')}`)
  const al = await allowedFor(e, cs)
  for (const a of cs.actions) guard(a, al, e) // all-or-nothing check before anything is written

  const now = e.now()
  const backupDir = path.join(e.cacheDir, 'backups', 'profiles', `${stampOf(now)}-${cs.id.slice(0, 8)}`)
  await mkdir(backupDir, { recursive: true, mode: 0o700 })
  const rec = new Recorder(backupDir)
  const pp = pathFor(e.os)
  const stamp = stampOf(now)
  const actions = [...cs.actions]
  if (cs.removedMcpAfter) actions.push({ kind: 'write-file', path: e.registryPath, content: '', reason: 'remember removed MCP servers' })

  try {
    for (const a of actions) {
      switch (a.kind) {
        case 'mkdir': {
          await rec.ensureDir(a.path)
          break
        }
        case 'write-file': {
          const isRegistry = normDir(a.path, e.os) === normDir(e.registryPath, e.os)
          let content = a.content
          if (isRegistry) {
            const cur = await readFile(a.path, 'utf8').catch(() => null)
            if (a.reason === 'remember removed MCP servers') {
              if (cur === null) continue
              content = serializeRegistry({ ...JSON.parse(cur), removedMcp: cs.removedMcpAfter })
            }
            if (cur !== null) {
              const { backupRegistry } = await import('./sync-profiles.js')
              await backupRegistry(cur, { cacheDir: e.cacheDir, now })
            }
          } else if (normDir(pp.dirname(a.path), e.os) === al.shimDir && (await lstat(a.path).catch(() => null)) && !isAppShim(a.path)) {
            throw new PathNotAllowedError(`${a.path} was not made by AgentsDotSync; it is never overwritten`)
          }
          await rec.ensureDir(path.dirname(a.path))
          const entry = await rec.before(a.path)
          entry.registry = isRegistry || undefined
          await writeKeepingMode(a.path, content, entry, a.mode ?? 0o644)
          break
        }
        case 'remove-file': {
          if (!isAppShim(a.path)) throw new PathNotAllowedError(`${a.path} was not made by AgentsDotSync; not removed`)
          const entry = await rec.before(a.path)
          await unlink(a.path)
          entry.hashAfter = null
          break
        }
        case 'merge-into-shared': {
          const isDir = (await stat(a.from).catch(() => null))?.isDirectory() ?? isDirItem(a.item)
          const created = await mergeIntoShared(a.from, a.into, a.entries, e.os, isDir)
          rec.push({ t: 'merged', paths: created })
          break
        }
        case 'link': {
          if (await lstat(a.path).catch(() => null)) {
            const to = `${a.path}.pre-share.${stamp}`
            await rename(a.path, to)
            rec.push({ t: 'moved', from: a.path, to })
          }
          await createLink(a.path, a.target, a.method, e.os, e)
          rec.push({ t: 'link', path: a.path, target: a.target, method: a.method })
          break
        }
        case 'unlink-to-copy': {
          const st = await lstat(a.path)
          const method: LinkMethod = st.isSymbolicLink() ? (e.os === 'win32' && (await stat(a.path).catch(() => null))?.isDirectory() ? 'junction' : 'symlink') : 'copy-in-step'
          if (st.isSymbolicLink()) await (e.os === 'win32' ? rmdir(a.path).catch(() => unlink(a.path)) : unlink(a.path))
          else {
            await unregisterCopy(a.path, e.os, e)
          }
          if (method !== 'copy-in-step') await cp(a.from, a.path, { recursive: true, dereference: true })
          rec.push({ t: 'unlinked', path: a.path, target: a.from, method })
          break
        }
        case 'edit-json': {
          const text = await readFile(a.path, 'utf8').catch(() => null)
          const doc = text ? (JSON.parse(text) as Record<string, unknown>) : {}
          if (!same(getPointer(doc, a.pointer), a.before)) throw new PlanError(`${displayPath(a.path, e.home)} changed since the preview (${a.pointer}); preview again`)
          setPointer(doc, a.pointer, a.after)
          const entry = await rec.before(a.path)
          await writeKeepingMode(a.path, JSON.stringify(doc, null, 2) + '\n', entry, 0o600)
          break
        }
        case 'comment-rc-lines': {
          const text = await readFile(a.file, 'utf8')
          const eol = text.includes('\r\n') ? '\r\n' : '\n'
          const lines = text.split(/\r?\n/)
          const done: { n: number; original: string; commented: string }[] = []
          a.lines.forEach((n, i) => {
            if (lines[n - 1] !== a.text[i]) throw new PlanError(`${displayPath(a.file, e.home)} line ${n} changed since the preview; preview again`)
            const commented = `${REPLACED_PREFIX}${a.note ?? 'AgentsDotSync'} — ${a.text[i]}`
            lines[n - 1] = commented
            done.push({ n, original: a.text[i], commented })
          })
          const entry = await rec.before(a.file)
          entry.rc = { lines: done }
          await writeKeepingMode(a.file, lines.join(eol), entry, 0o644)
          break
        }
        case 'path-entry': {
          if (a.how === 'rc-line') {
            const text = (await readFile(a.file!, 'utf8').catch(() => null)) ?? ''
            if (text.split(/\r?\n/).includes(a.line!)) break
            const entry = await rec.before(a.file!)
            entry.pathLine = a.line!
            const eol = text.includes('\r\n') ? '\r\n' : '\n'
            const sep = text === '' || text.endsWith('\n') ? '' : eol
            await rec.ensureDir(pp.dirname(a.file!))
            await writeKeepingMode(a.file!, `${text}${sep}${a.line}${eol}`, entry, 0o644)
          } else if (a.how === 'user-path') {
            const before = await appendUserPath(a.dir, e)
            if (before !== null) rec.push({ t: 'user-path', before })
          }
          break
        }
        case 'copy-session': {
          const existedBefore = !!(await lstat(a.to).catch(() => null))
          const { executeCopySession } = await import('./switch-session.js')
          await executeCopySession(a)
          rec.push({ t: 'copy-session', from: a.from, to: a.to, move: a.move, existedBefore })
          break
        }
      }
    }
  } catch (err) {
    // Roll back what this apply already did, then report the original error.
    await rec.save(cs.id)
    await undoEntries(rec.entries, e).catch(() => {})
    throw err
  }
  await rec.save(cs.id)
  const applied: AppliedChange = { id: cs.id, title: cs.title, appliedAt: now, backupDir, actions: cs.actions, undone: false }
  await writeChanges([...(await readChanges(e)), applied], e)
  return applied
}

// ---- undo ------------------------------------------------------------------------------------------------

export interface UndoResult {
  change: AppliedChange
  restored: string[]
  kept: string[] // changed by someone since; left alone
}

/** Undoes the last applied (not yet undone) change, or the one with `id`. */
export async function undo(e: ProfilesEnv = profilesEnv(), id?: string): Promise<UndoResult> {
  const list = await readChanges(e)
  const change = id ? list.find((c) => c.id === id && !c.undone) : [...list].reverse().find((c) => !c.undone)
  if (!change) throw new PlanError('Nothing to undo.')
  const manifest = JSON.parse(await readFile(path.join(change.backupDir, 'manifest.json'), 'utf8')) as Manifest
  const res = await undoEntries(manifest.entries, e)
  change.undone = true
  await writeChanges(list, e)
  return { change, ...res }
}

async function undoEntries(entries: Entry[], e: ProfilesEnv): Promise<{ restored: string[]; kept: string[] }> {
  const restored: string[] = []
  const kept: string[] = []
  for (const en of [...entries].reverse()) {
    switch (en.t) {
      case 'file': {
        const now = await hashOf(en.path)
        if (now === en.hashAfter) {
          if (en.backup) {
            await cp(en.backup, en.path, { force: true, preserveTimestamps: true })
            if (en.mode !== null) await chmod(en.path, en.mode).catch(() => {})
          } else await rm(en.path, { force: true })
          restored.push(en.path)
        } else if (en.rc || en.pathLine) {
          // Edited since: surgical undo of only our lines.
          const text = await readFile(en.path, 'utf8')
          const eol = text.includes('\r\n') ? '\r\n' : '\n'
          let lines = text.split(/\r?\n/)
          for (const l of en.rc?.lines ?? []) {
            const i = lines.indexOf(l.commented)
            if (i >= 0) lines[i] = l.original
          }
          if (en.pathLine) lines = lines.filter((l) => l !== en.pathLine)
          await atomicWrite(en.path, lines.join(eol), en.mode ?? 0o644)
          restored.push(en.path)
        } else if (!en.existed && now === null) {
          // already gone
        } else kept.push(en.path)
        break
      }
      case 'mkdir':
        if ((await readdir(en.path).catch(() => ['x'])).length === 0) await rmdir(en.path).catch(() => {})
        break
      case 'link': {
        const st = await lstat(en.path).catch(() => null)
        if (st?.isSymbolicLink()) {
          await (e.os === 'win32' ? rmdir(en.path).catch(() => unlink(en.path)) : unlink(en.path))
          restored.push(en.path)
        } else if (st && en.method === 'copy-in-step') {
          await rm(en.path, { force: true })
          await unregisterCopy(en.path, e.os, e)
          restored.push(en.path)
        }
        break
      }
      case 'moved':
        if (!(await lstat(en.from).catch(() => null))) {
          await rename(en.to, en.from)
          restored.push(en.from)
        } else kept.push(en.to)
        break
      case 'merged':
        for (const p of en.paths) await rm(p, { recursive: true, force: true })
        break
      case 'unlinked':
        await rm(en.path, { recursive: true, force: true })
        await createLink(en.path, en.target, en.method, e.os, e)
        restored.push(en.path)
        break
      case 'user-path':
        await writeUserPath(en.before, e)
        restored.push('user PATH')
        break
      case 'copy-session':
        if (en.move) {
          await cp(en.to, en.from, { recursive: true, force: false, errorOnExist: false })
          restored.push(en.from)
        }
        if (!en.existedBefore) await rm(en.to, { recursive: true, force: true })
        break
    }
  }
  return { restored, kept }
}

export const newPlanId = () => randomBytes(12).toString('hex')
