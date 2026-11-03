// The small interface every cloud storage implements (a synced folder today; Drive API, Dropbox API, S3… later).
// Names are relative POSIX paths inside the AgentsDotSync root, e.g. "claude/default/blobs/abc123".
//
// Each file has exactly one writer: blobs are written once (put), and a device only replaces its own files (tails,
// device list, settings), so sync apps never have two versions of a file to reconcile.

export interface StorageEntry {
  name: string
  size: number
  mtimeMs: number
}

export interface StorageAdapter {
  /** Every file at or below `prefix` (a folder name, '' for everything), sorted by name. */
  list(prefix?: string): Promise<StorageEntry[]>
  /** Writes a file once. Identical content already there is a no-op; different content throws WriteOnceError. */
  put(name: string, bytes: Uint8Array): Promise<void>
  /** The file's bytes, or null when it doesn't exist (yet). */
  get(name: string): Promise<Uint8Array | null>
  /** Writes or overwrites one of this device's own files (tails, device lists, settings, meta, keys). */
  replace(name: string, bytes: Uint8Array): Promise<void>
  /** Deletes a file; missing files are fine. */
  remove(name: string): Promise<void>
  /** Calls `onChange` (possibly batched) when something in the storage may have changed. Returns a stop function. */
  watch(onChange: () => void): () => void
  /** Copies the sync app made because two versions collided ("name (1).json"); never read as real files. */
  conflictedCopies?(): Promise<string[]>
}

export class StorageError extends Error {}
export class WriteOnceError extends StorageError {
  constructor(name: string) {
    super(`${name} already exists with different content`)
  }
}

/** Temp files written before a rename; never listed and never valid names. */
export const TEMP_PREFIX = '.ads-tmp-'

/** Throws unless `name` is a safe relative POSIX path inside the root. Returns it unchanged. */
export function checkName(name: string): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 1024) throw new StorageError(`Invalid storage name: ${JSON.stringify(name)}`)
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) throw new StorageError(`Invalid storage name: ${name}`)
  for (const seg of name.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') throw new StorageError(`Invalid storage name: ${name}`)
    if (seg.startsWith(TEMP_PREFIX)) throw new StorageError(`Invalid storage name: ${name}`)
  }
  return name
}

/** '' (everything) or a valid name; a trailing slash is allowed. Returns the prefix without it. */
export function checkPrefix(prefix = ''): string {
  const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  return p === '' ? '' : checkName(p)
}

export const underPrefix = (name: string, prefix: string) => prefix === '' || name === prefix || name.startsWith(prefix + '/')

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)) === 0

// Copies sync apps create when two versions of a file collide:
//   Google Drive "name (1).json", Dropbox "name (Mito's conflicted copy 2024-05-01).json",
//   OneDrive / Box "name [Conflict].json", iCloud "name 2.json".
const CONFLICT_PATTERNS = [/ \(\d+\)(\.[^.]*)?$/, /\([^)]*conflicted copy[^)]*\)/i, /\[conflict\]/i, /-conflict(-\d+)?(\.[^.]*)?$/i, /^.+ \d+(\.[^. ]+)?$/]

/** True when the last segment of `name` looks like a sync app's conflicted copy. */
export function isConflictedCopy(name: string): boolean {
  const base = name.slice(name.lastIndexOf('/') + 1)
  return CONFLICT_PATTERNS.some((re) => re.test(base))
}
