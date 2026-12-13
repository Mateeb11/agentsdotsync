// StorageAdapter on a folder that a desktop sync app keeps in the cloud (Google Drive for desktop, Dropbox, OneDrive,
// iCloud Drive…). Everything lives in <cloud folder>/AgentsDotSync/ and nothing is ever written outside it.
//
// - Writes go to a temp file in the same folder, then are renamed into place, so the sync app never uploads a
//   half-written file. Temp files start with ".ads-tmp-" and are never listed.
// - Reads use a timeout and retry: an online-only file (Google Drive "stream" mode) is downloaded on first read.
// - Changes are noticed with fs.watch (recursive where the platform supports it) plus a rescan every 30 s.
// - Copies the sync app makes when versions collide ("name (1).json") are reported, never read as real files.

import { randomBytes } from 'node:crypto'
import { constants as osConstants } from 'node:os'
import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { link, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  checkName,
  checkPrefix,
  isConflictedCopy,
  sameBytes,
  StorageError,
  TEMP_PREFIX,
  underPrefix,
  WriteOnceError,
  type StorageAdapter,
  type StorageEntry,
} from './storage.js'

export const ROOT_NAME = 'AgentsDotSync'

export interface FolderStorageOptions {
  /** Rescan interval for changes fs.watch misses (default 30 s). */
  rescanMs?: number
  /** Timeout for one read attempt (default 30 s; online-only files download first). */
  readTimeoutMs?: number
  /** Extra read attempts after a timeout or transient error (default 2). */
  readRetries?: number
}

// Files sync apps and operating systems drop into folders; never ours.
const SYSTEM_FILES = new Set(['.DS_Store', 'desktop.ini', 'Thumbs.db', 'Icon\r', '.dropbox', '.dropbox.attr'])
const TRANSIENT = ['EAGAIN', 'EBUSY', 'EIO', 'ETIMEDOUT', 'EDEADLK', 'ECANCELED', 'EINTR'] as const
// Matched by number too: libuv has no name for some of these (EDEADLK, which macOS returns when an online-only
// file can't be downloaded yet), so Node reports them as code "Unknown system error -11".
const TRANSIENT_ERRNOS = new Set<number>(TRANSIENT.map((n) => osConstants.errno[n]).filter((n) => n !== undefined))
const TRANSIENT_CODES = new Set<string>([...TRANSIENT, 'ABORT_ERR', 'AbortError', 'TimeoutError'])

// A DOMException (AbortSignal.timeout) has a numeric legacy `code`; its name ("TimeoutError") is what matters.
const code = (e: unknown) => {
  const c = (e as NodeJS.ErrnoException)?.code
  return typeof c === 'string' ? c : (e as Error)?.name
}

/** A read error worth retrying: a timeout, or a busy/not-yet-downloaded file. */
export const isTransientReadError = (e: unknown) => {
  const errno = (e as NodeJS.ErrnoException)?.errno
  return TRANSIENT_CODES.has(code(e) ?? '') || (typeof errno === 'number' && TRANSIENT_ERRNOS.has(Math.abs(errno)))
}

export class FolderStorage implements StorageAdapter {
  /** <cloud folder>/AgentsDotSync */
  readonly root: string
  private realRoot: Promise<string> | null = null
  private readonly opts: Required<FolderStorageOptions>

  constructor(
    readonly cloudFolder: string,
    opts: FolderStorageOptions = {},
  ) {
    if (!path.isAbsolute(cloudFolder)) throw new StorageError(`Cloud folder must be an absolute path: ${cloudFolder}`)
    this.root = path.join(cloudFolder, ROOT_NAME)
    this.opts = { rescanMs: 30_000, readTimeoutMs: 30_000, readRetries: 2, ...opts }
  }

  // ---------- paths ----------

  /** Creates the root once and remembers its real path; refuses a root that resolves outside the cloud folder. */
  private ensureRoot(): Promise<string> {
    this.realRoot ??= (async () => {
      const realCloud = await realpath(this.cloudFolder)
      await mkdir(this.root, { recursive: true })
      const real = await realpath(this.root)
      if (real !== path.join(realCloud, ROOT_NAME)) throw new StorageError(`${this.root} points outside ${this.cloudFolder}`)
      return real
    })().catch((e) => {
      this.realRoot = null
      throw e
    })
    return this.realRoot
  }

  private abs(name: string) {
    return path.join(this.root, ...checkName(name).split('/'))
  }

  /** Throws unless `dir` (an existing folder) really is the root or inside it, after following symlinks. */
  private async checkInside(dir: string) {
    const root = await this.ensureRoot()
    const real = await realpath(dir)
    if (real !== root && !real.startsWith(root + path.sep)) throw new StorageError(`${dir} points outside ${this.root}`)
  }

  /** Makes the file's folder (inside the root) and returns the file's absolute path. */
  private async prepareWrite(name: string) {
    const file = this.abs(name)
    await this.ensureRoot()
    await mkdir(path.dirname(file), { recursive: true })
    await this.checkInside(path.dirname(file))
    return file
  }

  private tempFor(file: string) {
    return path.join(path.dirname(file), `${TEMP_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`)
  }

  private async writeTemp(file: string, bytes: Uint8Array) {
    const tmp = this.tempFor(file)
    await writeFile(tmp, bytes, { flag: 'wx' })
    return tmp
  }

  // ---------- StorageAdapter ----------

  async put(name: string, bytes: Uint8Array): Promise<void> {
    const file = await this.prepareWrite(name)
    const tmp = await this.writeTemp(file, bytes)
    try {
      // link() fails if the target exists, so two writers can't both win; some cloud file systems don't support
      // hard links, then fall back to check + rename.
      try {
        await link(tmp, file)
        return
      } catch (e) {
        if (code(e) !== 'EEXIST') {
          if (!(await exists(file))) {
            await rename(tmp, file)
            return
          }
        }
      }
      const existing = await this.get(name)
      if (existing && sameBytes(existing, bytes)) return
      throw new WriteOnceError(name)
    } finally {
      await rm(tmp, { force: true })
    }
  }

  async get(name: string): Promise<Uint8Array | null> {
    const file = this.abs(name)
    if (!(await exists(path.dirname(file)))) return null
    await this.checkInside(path.dirname(file))
    let lastError: unknown
    for (let attempt = 0; attempt <= this.opts.readRetries; attempt++) {
      try {
        const st = await lstat(file)
        if (!st.isFile()) return null
        return new Uint8Array(await readFile(file, { signal: AbortSignal.timeout(this.opts.readTimeoutMs) }))
      } catch (e) {
        if (code(e) === 'ENOENT') return null
        if (!isTransientReadError(e)) throw e
        lastError = e
        if (attempt < this.opts.readRetries) await sleep(Math.min(1000 * 2 ** attempt, 5000))
      }
    }
    throw new StorageError(`Couldn't read ${name} from the cloud folder (is it still downloading?): ${(lastError as Error)?.message}`)
  }

  async replace(name: string, bytes: Uint8Array): Promise<void> {
    const file = await this.prepareWrite(name)
    const tmp = await this.writeTemp(file, bytes)
    try {
      await renameOver(tmp, file)
    } catch (e) {
      await rm(tmp, { force: true })
      throw e
    }
  }

  async remove(name: string): Promise<void> {
    const file = this.abs(name)
    if (!(await exists(path.dirname(file)))) return
    await this.checkInside(path.dirname(file))
    try {
      await unlink(file)
    } catch (e) {
      if (code(e) !== 'ENOENT') throw e
    }
  }

  async list(prefix = ''): Promise<StorageEntry[]> {
    const p = checkPrefix(prefix)
    const out: StorageEntry[] = []
    for (const f of await this.walk()) if (!f.conflicted && underPrefix(f.name, p)) out.push({ name: f.name, size: f.size, mtimeMs: f.mtimeMs })
    return out
  }

  async conflictedCopies(): Promise<string[]> {
    return (await this.walk()).filter((f) => f.conflicted).map((f) => f.name)
  }

  /** Every regular file under the root (symlinks, temp and system files skipped), sorted by name. */
  private async walk(): Promise<(StorageEntry & { conflicted: boolean })[]> {
    const root = await this.ensureRoot()
    const out: (StorageEntry & { conflicted: boolean })[] = []
    const visit = async (dir: string, rel: string) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return // removed while listing
      }
      for (const e of entries) {
        if (e.name.startsWith(TEMP_PREFIX) || SYSTEM_FILES.has(e.name)) continue
        const name = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) await visit(path.join(dir, e.name), name)
        else if (e.isFile()) {
          let valid = true
          try {
            checkName(name)
          } catch {
            valid = false
          }
          if (!valid) continue
          try {
            const st = await stat(path.join(dir, e.name))
            out.push({ name, size: st.size, mtimeMs: st.mtimeMs, conflicted: isConflictedCopy(name) })
          } catch {
            // removed while listing
          }
        }
      }
    }
    await visit(root, '')
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  watch(onChange: () => void): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const fire = () => {
      if (stopped) return
      clearTimeout(timer)
      timer = setTimeout(() => !stopped && onChange(), 50)
    }

    let watcher: FSWatcher | null = null
    this.ensureRoot()
      .then((root) => {
        if (stopped) return
        try {
          watcher = fsWatch(root, { recursive: true }, (_event, filename) => {
            const base = filename ? path.basename(filename.toString()) : ''
            if (base.startsWith(TEMP_PREFIX) || SYSTEM_FILES.has(base)) return
            fire()
          })
          watcher.on('error', () => {
            watcher?.close()
            watcher = null // the rescan still notices changes
          })
        } catch {
          // recursive watching not supported here: the rescan covers it
        }
      })
      .catch(() => {})

    // fs.watch misses changes on some network and cloud file systems; compare a snapshot regularly.
    let last: string | null = null
    const snapshot = async () => (await this.list()).map((f) => `${f.name}:${f.size}:${f.mtimeMs}`).join('\n')
    snapshot().then(
      (s) => (last ??= s),
      () => {},
    )
    const interval = setInterval(async () => {
      try {
        const s = await snapshot()
        if (last !== null && s !== last) fire()
        last = s
      } catch {
        // folder unavailable for now
      }
    }, this.opts.rescanMs)
    interval.unref?.()

    return () => {
      stopped = true
      clearTimeout(timer)
      clearInterval(interval)
      watcher?.close()
    }
  }
}

async function exists(p: string) {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Windows refuses to rename over a file another process (a reader, the sync app, an antivirus scan) has open
// at that moment: EPERM / EACCES / EBUSY. The lock is brief, so retry with backoff (about 10 s in all).
const RENAME_LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY'])
async function renameOver(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (e) {
      if (process.platform !== 'win32' || !RENAME_LOCKED.has(code(e) ?? '') || attempt >= 20) throw e
      await sleep(Math.min(10 * 2 ** attempt, 1000))
    }
  }
}
