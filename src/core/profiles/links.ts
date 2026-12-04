// Sharing items (skills, agents, CLAUDE.md, …) between the primary and other profiles.
// macOS/Linux: symlinks. Windows: folders → junctions (no admin needed), files → copies kept in step by the
// launcher (state with hashes in the cache folder; when both sides changed, both are kept and it's reported).

import { createHash } from 'node:crypto'
import path from 'node:path'
import { cp, lstat, mkdir, readdir, readFile, readlink, stat, symlink } from 'node:fs/promises'
import { atomicWrite } from './registry.js'
import { expandConfigDir, isPrimaryConfigDir, normDir, pathFor, primaryDir, sameDir, type ProfilesEnv } from './paths.js'
import type { OS, Registry, ShareItem } from './types.js'

export type LinkMethod = 'symlink' | 'junction' | 'copy-in-step'
export type LinkStatus = 'linked' | 'copy-in-step' | 'missing' | 'own-copy' | 'broken' | 'wrong-link'

export const DIR_ITEMS: ShareItem[] = ['skills', 'agents', 'commands']
export const isDirItem = (item: ShareItem) => DIR_ITEMS.includes(item)

export function linkMethodFor(o: OS, isDir: boolean): LinkMethod {
  if (o !== 'win32') return 'symlink'
  return isDir ? 'junction' : 'copy-in-step'
}

const stripNt = (p: string) => p.replace(/^\\\\\?\\/, '')

export async function linkStatus(file: string, target: string, o: OS, copies?: CopyState): Promise<LinkStatus> {
  const st = await lstat(file).catch(() => null)
  if (!st) return 'missing'
  if (st.isSymbolicLink()) {
    const to = stripNt(await readlink(file).catch(() => ''))
    const abs = pathFor(o).resolve(pathFor(o).dirname(file), to)
    if (!sameDir(abs, target, o)) return 'wrong-link'
    return (await stat(file).catch(() => null)) ? 'linked' : 'broken'
  }
  if (copies?.pairs[normDir(file, o)]) return 'copy-in-step'
  return 'own-copy'
}

export async function fileHash(file: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex')
  } catch {
    return null
  }
}

/** Content hash of a file or a whole folder (names + contents), for "same or different?". */
export async function treeHash(p: string): Promise<string | null> {
  const st = await stat(p).catch(() => null)
  if (!st) return null
  if (!st.isDirectory()) return fileHash(p)
  const h = createHash('sha256')
  for (const name of (await readdir(p)).sort()) h.update(name + '\0' + ((await treeHash(path.join(p, name))) ?? '') + '\n')
  return h.digest('hex')
}

export interface MergePreview {
  item: ShareItem
  /** Entries only in the profile: merged into the shared copy by default. */
  onlyInProfile: string[]
  /** Entries in both that differ: the shared copy wins; the profile's version stays in the backup folder. */
  differs: string[]
}

/** What sharing `item` would hide: entries of the profile's own copy that the shared copy lacks or has differently. */
export async function mergePreview(item: ShareItem, profileItem: string, sharedItem: string, o: OS): Promise<MergePreview> {
  const p = pathFor(o)
  const out: MergePreview = { item, onlyInProfile: [], differs: [] }
  const own = await lstat(profileItem).catch(() => null)
  if (!own || own.isSymbolicLink()) return out
  if (!own.isDirectory()) {
    const shared = await fileHash(sharedItem)
    if (shared === null) out.onlyInProfile.push(item)
    else if (shared !== (await fileHash(profileItem))) out.differs.push(item)
    return out
  }
  const sharedNames = new Set(await readdir(sharedItem).catch(() => [] as string[]))
  for (const name of (await readdir(profileItem)).sort()) {
    if (name === '.DS_Store') continue
    if (!sharedNames.has(name)) out.onlyInProfile.push(name)
    else if ((await treeHash(p.join(profileItem, name))) !== (await treeHash(p.join(sharedItem, name)))) out.differs.push(name)
  }
  return out
}

/** Copies `entries` of `from` into `into` without overwriting anything. Returns what was created. */
export async function mergeIntoShared(from: string, into: string, entries: string[], o: OS, isDir: boolean): Promise<string[]> {
  const p = pathFor(o)
  const created: string[] = []
  if (!isDir) {
    if (!(await lstat(into).catch(() => null))) {
      await cp(from, into, { errorOnExist: true, force: false })
      created.push(into)
    }
    return created
  }
  await mkdir(into, { recursive: true })
  for (const name of entries) {
    const dst = p.join(into, name)
    if (await lstat(dst).catch(() => null)) continue
    await cp(p.join(from, name), dst, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true })
    created.push(dst)
  }
  return created
}

/** Creates the link (or the first copy of a kept-in-step file). `file` must not exist. */
export async function createLink(file: string, target: string, method: LinkMethod, o: OS, e?: Pick<ProfilesEnv, 'cacheDir'>): Promise<void> {
  if (await lstat(file).catch(() => null)) throw new Error(`${file} already exists`)
  // A profile folder that is really the primary (~/.Claude, a link to ~/.claude): the link would point at itself.
  if (sameDir(file, target, o)) throw new Error(`${file} and ${target} are the same place; not linking it to itself`)
  const isDir = (await stat(target).catch(() => null))?.isDirectory() ?? false
  if (method === 'copy-in-step') {
    await cp(target, file, { recursive: isDir, errorOnExist: true, force: false })
    if (e) await registerCopy(file, target, o, e)
    return
  }
  await symlink(target, file, method === 'junction' ? 'junction' : isDir ? 'dir' : 'file')
}

// ---- kept-in-step copies (Windows files) ------------------------------------------------------------------

export interface CopyState {
  pairs: Record<string, { path: string; target: string; hash: string | null }>
}

export const copiesFile = (e: Pick<ProfilesEnv, 'cacheDir'>) => path.join(e.cacheDir, 'profile-copies.json')

export async function loadCopies(e: Pick<ProfilesEnv, 'cacheDir'>): Promise<CopyState> {
  try {
    const s = JSON.parse(await readFile(copiesFile(e), 'utf8')) as CopyState
    return s && typeof s.pairs === 'object' ? s : { pairs: {} }
  } catch {
    return { pairs: {} }
  }
}

async function saveCopies(s: CopyState, e: Pick<ProfilesEnv, 'cacheDir'>) {
  await atomicWrite(copiesFile(e), JSON.stringify(s, null, 2) + '\n', 0o600)
}

export async function registerCopy(file: string, target: string, o: OS, e: Pick<ProfilesEnv, 'cacheDir'>) {
  const s = await loadCopies(e)
  s.pairs[normDir(file, o)] = { path: file, target, hash: await fileHash(file) }
  await saveCopies(s, e)
}

export async function unregisterCopy(file: string, o: OS, e: Pick<ProfilesEnv, 'cacheDir'>) {
  const s = await loadCopies(e)
  delete s.pairs[normDir(file, o)]
  await saveCopies(s, e)
}

export interface CopySyncResult {
  updated: string[] // files overwritten with the other side's newer content
  conflicts: { path: string; target: string }[] // both changed: nothing overwritten
}

/**
 * Brings each kept-in-step pair in line: whichever side changed since the last sync wins; when both changed,
 * neither is touched and the pair is reported.
 */
export async function syncCopies(e: Pick<ProfilesEnv, 'cacheDir'>): Promise<CopySyncResult> {
  const s = await loadCopies(e)
  const out: CopySyncResult = { updated: [], conflicts: [] }
  let dirty = false
  for (const pair of Object.values(s.pairs)) {
    const a = await fileHash(pair.path)
    const b = await fileHash(pair.target)
    if (a === b) {
      if (pair.hash !== a) {
        pair.hash = a
        dirty = true
      }
      continue
    }
    if (a === pair.hash && b !== null) {
      await cp(pair.target, pair.path, { force: true })
      out.updated.push(pair.path)
      pair.hash = b
      dirty = true
    } else if (b === pair.hash && a !== null) {
      await cp(pair.path, pair.target, { force: true })
      out.updated.push(pair.target)
      pair.hash = a
      dirty = true
    } else {
      out.conflicts.push({ path: pair.path, target: pair.target })
    }
  }
  if (dirty) await saveCopies(s, e)
  return out
}

// ---- repair before launch ---------------------------------------------------------------------------------

export interface RepairResult {
  repaired: string[]
  problems: string[]
  copies: CopySyncResult
}

/**
 * Before a profile starts: re-creates shared links that are simply missing (never replaces anything that exists)
 * and keeps Windows file copies in step. Only touches the profile's own folder.
 */
export async function repairLinks(reg: Registry, profileName: string, e: Pick<ProfilesEnv, 'home' | 'os' | 'cacheDir'>): Promise<RepairResult> {
  const out: RepairResult = { repaired: [], problems: [], copies: { updated: [], conflicts: [] } }
  const prof = reg.profiles.find((p) => p.name === profileName)
  const shared = reg.shared ?? []
  if (prof && shared.length && !isPrimaryConfigDir(prof.config_dir, e.home, e.os)) {
    const p = pathFor(e.os)
    const dir = expandConfigDir(prof.config_dir, e.home, e.os)
    const copies = await loadCopies(e)
    for (const item of shared) {
      const file = p.join(dir, item)
      const target = p.join(primaryDir(e.home, e.os), item)
      const status = await linkStatus(file, target, e.os, copies)
      if (status === 'linked' || status === 'copy-in-step') continue
      if (status === 'missing' && (await stat(dir).catch(() => null)) && (await stat(target).catch(() => null))) {
        const isDir = (await stat(target))!.isDirectory()
        await createLink(file, target, linkMethodFor(e.os, isDir), e.os, e)
        out.repaired.push(file)
      } else if (status === 'broken') out.problems.push(`${item}: the shared copy ${target} is missing`)
      else if (status === 'wrong-link') out.problems.push(`${item} links somewhere else than ${target}`)
      else if (status === 'own-copy') out.problems.push(`${item} is a separate copy in this profile (not shared yet)`)
    }
  }
  if (e.os === 'win32') out.copies = await syncCopies(e)
  for (const c of out.copies.conflicts) out.problems.push(`${c.path} and ${c.target} both changed; both kept — merge them by hand`)
  return out
}
