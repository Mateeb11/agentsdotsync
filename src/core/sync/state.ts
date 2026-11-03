// This device's last synced state for one folder + cloud profile, kept in the cache folder:
//   <cacheDir>/sync-<folderId>-<profile>.json
// base: name → hash of the version both sides agreed on at the last sync (the merge base)
// seen: device id → name → hash that device listed at our last sync
// entries: name → the list entry we stored for our current version (reused when the file hasn't changed)

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { FileEntry } from './manifest.js'
import type { AppStateSubset, HashCacheEntry } from './scan.js'

export interface SyncState {
  v: 1
  deviceId: string
  base: Record<string, string>
  seen: Record<string, Record<string, string>>
  entries: Record<string, FileEntry>
  hashCache: Record<string, HashCacheEntry>
  /** The merged .claude.json subset at the last sync (merge base for key-by-key merging). */
  appStateBase: AppStateSubset | null
  /** SHA-256 of the sealed list bytes we last wrote (another machine with our id would change it). */
  lastListSha: string | null
  lastSyncAt: string | null
  /** Project folders this device created from other devices' files: folder name → $HOME-templated project path. */
  projectDirs: Record<string, string>
}

export const emptyState = (deviceId: string): SyncState => ({
  v: 1,
  deviceId,
  base: {},
  seen: {},
  entries: {},
  hashCache: {},
  appStateBase: null,
  lastListSha: null,
  lastSyncAt: null,
  projectDirs: {},
})

export const stateFile = (cacheDir: string, folderId: string, profile: string) => path.join(cacheDir, `sync-${folderId}-${profile}.json`)

export async function loadState(file: string, deviceId: string): Promise<SyncState> {
  try {
    const s = JSON.parse(await readFile(file, 'utf8')) as SyncState
    if (s?.v === 1 && s.deviceId === deviceId) return { ...emptyState(deviceId), ...s }
  } catch {
    // first sync, or unreadable: start fresh (nothing is lost, only the merge base)
  }
  return emptyState(deviceId)
}

export async function saveState(file: string, state: SyncState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600 })
  await rename(tmp, file)
}
