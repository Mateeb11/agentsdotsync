// meta.json at the root of the sync folder: format version, encryption on/off, migration state. Plain JSON (it has to
// be readable before the key is known), written with `replace` by the device doing setup or a migration.

import { randomBytes } from 'node:crypto'
import type { StorageAdapter } from './storage.js'

export const META_FILE = 'meta.json'
export const META_FORMAT = 1

export interface SyncMeta {
  format: 1
  /** Random id of this sync folder; names the keychain entry of its data key and the local sync state. */
  folderId: string
  encrypted: boolean
  /** Identifies the data key without revealing it (encrypted mode). */
  keyCheck?: string
  createdAt: string
  /** Device id that set the folder up. */
  createdBy: string
  migrating?: Migrating
}

/**
 * An encryption switch in progress (see migrate.ts). `copying`: the switching device rewrites every blob in the new
 * form and other devices pause. `following`: the copy is done and `encrypted` already names the new form; other
 * devices rewrite their own lists from the mapping on their next sync, then the old blobs are deleted.
 */
export interface Migrating {
  to: 'encrypted' | 'plain'
  by: string
  startedAt: string
  byName?: string
  phase?: 'copying' | 'following'
  /** keyCheck of the new data key (switching to encrypted). */
  keyCheck?: string
  /** Blobs rewritten so far / to rewrite. */
  done?: number
  total?: number
}

export class MetaError extends Error {}

export const newFolderId = () => randomBytes(12).toString('hex')

const FOLDER_ID = /^[0-9a-f]{8,64}$/

/** The folder's meta.json, or null when the folder was never set up. Throws MetaError for a damaged or newer file. */
export async function readMeta(storage: Pick<StorageAdapter, 'get'>): Promise<SyncMeta | null> {
  const bytes = await storage.get(META_FILE)
  if (!bytes) return null
  let m: Partial<SyncMeta>
  try {
    m = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new MetaError(`${META_FILE} in the sync folder can't be read (it may still be downloading).`)
  }
  if (!m || typeof m !== 'object') throw new MetaError(`${META_FILE} is not valid.`)
  if (typeof m.format === 'number' && m.format > META_FORMAT) throw new MetaError('The sync folder was set up by a newer AgentsDotSync. Update this copy first.')
  if (m.format !== META_FORMAT || typeof m.folderId !== 'string' || !FOLDER_ID.test(m.folderId) || typeof m.encrypted !== 'boolean') {
    throw new MetaError(`${META_FILE} is not valid.`)
  }
  return m as SyncMeta
}

export async function writeMeta(storage: Pick<StorageAdapter, 'replace'>, meta: SyncMeta): Promise<void> {
  await storage.replace(META_FILE, Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8'))
}
