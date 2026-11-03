// Read-only file helpers. This module deliberately has no write functions: Phase 1 never changes agent folders.

import { open, readdir, stat, lstat } from 'node:fs/promises'
import path from 'node:path'

export interface Entry {
  name: string
  relPath: string
  isDir: boolean
  isSymlink: boolean
  size: number // bytes; for folders, total of everything inside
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

/** Total size of a folder (does not follow symlinks). Cached for a minute because folders can be hundreds of MB. */
export async function folderSize(dir: string): Promise<number> {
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
    if (e.isDirectory()) total += await folderSize(p)
    else if (e.isFile()) total += (await lstat(p).catch(() => null))?.size ?? 0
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
    const st = isSymlink ? await stat(full).catch(() => ls) : ls
    const isDir = st.isDirectory()
    out.push({
      name: e.name,
      relPath: path.posix.join(relPath.split(path.sep).join('/'), e.name),
      isDir,
      isSymlink,
      size: isDir ? (isSymlink ? 0 : await folderSize(full)) : st.size,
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
