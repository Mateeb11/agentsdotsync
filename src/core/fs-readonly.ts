// Read-only file helpers. This module deliberately has no write functions: Phase 1 never changes agent folders.

import { lstat, open, readdir, readlink, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export interface Entry {
  name: string
  relPath: string
  isDir: boolean
  isSymlink: boolean
  linkTarget: string | null // where a symlink points, as written in the link
  brokenLink: boolean // symlink whose target is missing
  size: number // bytes; for folders, total of everything inside (followed through symlinks)
  mtimeMs: number
}

/** Resolve a user-supplied relative path inside root, refusing anything that escapes it. */
export function safeJoin(root: string, relPath: string): string {
  const full = path.resolve(root, relPath || '.')
  const rootResolved = path.resolve(root)
  if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) {
    throw new Error('Path is outside the profile folder')
  }
  return full
}

const sizeCache = new Map<string, { at: number; size: number }>()
const SIZE_TTL_MS = 60_000

/**
 * Total size of a folder, following symlinks (linked skills count too). Each real folder is counted once, which
 * also stops link loops. Cached for a minute because folders can be hundreds of MB.
 */
export async function folderSize(dir: string, seen = new Set<string>()): Promise<number> {
  const real = await realpath(dir).catch(() => dir)
  if (seen.has(real)) return 0
  seen.add(real)
  const hit = sizeCache.get(dir)
  if (hit && Date.now() - hit.at < SIZE_TTL_MS) return hit.size
  let total = 0
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    const st = e.isSymbolicLink() ? await stat(p).catch(() => null) : null
    if (e.isDirectory() || st?.isDirectory()) total += await folderSize(p, seen)
    else if (e.isFile()) total += (await lstat(p).catch(() => null))?.size ?? 0
    else if (st?.isFile()) total += st.size
  }
  sizeCache.set(dir, { at: Date.now(), size: total })
  return total
}

export async function listDir(root: string, relPath: string): Promise<Entry[]> {
  const dir = safeJoin(root, relPath)
  const entries = await readdir(dir, { withFileTypes: true })
  const out: Entry[] = []
  for (const e of entries) {
    const full = path.join(dir, e.name)
    const ls = await lstat(full).catch(() => null)
    if (!ls) continue
    const isSymlink = ls.isSymbolicLink()
    // Follow symlinks so linked skills and shared folders show their real contents and size.
    const target = isSymlink ? await stat(full).catch(() => null) : ls
    const st = target ?? ls
    const isDir = st.isDirectory()
    out.push({
      name: e.name,
      relPath: path.posix.join(relPath.split(path.sep).join('/'), e.name),
      isDir,
      isSymlink,
      linkTarget: isSymlink ? await readlink(full).catch(() => null) : null,
      brokenLink: isSymlink && !target,
      size: isDir ? await folderSize(full) : st.size,
      mtimeMs: st.mtimeMs,
    })
  }
  return out.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
}

/** Read at most maxBytes from the start of a file. */
export async function readHead(file: string, maxBytes: number): Promise<{ text: string; truncated: boolean; size: number }> {
  const fh = await open(file, 'r')
  try {
    const { size } = await fh.stat()
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, 0)
    return { text: buf.toString('utf8'), truncated: size > maxBytes, size }
  } finally {
    await fh.close()
  }
}

/** Heuristic: a file is binary if its first bytes contain a NUL. */
export async function looksBinary(file: string): Promise<boolean> {
  const { text } = await readHead(file, 4096)
  return text.includes('\u0000')
}
