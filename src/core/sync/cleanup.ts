// "Clean up old versions": blobs no device list refers to are old versions (version history until now). They are
// listed first (count + bytes), then removed on confirmation, re-checking each one at that moment.
//
// Kept: blobs any list refers to (this device's list and local state included), blobs newer than a grace period
// (another device may have just written them and not yet replaced its list), and everything in a profile where some
// list couldn't be read (its references are unknown). Lists of devices this device forgot don't count, so their blobs
// become old versions. Never during an encryption switch.

import { type Key, entryIds, openList, parseDeviceList, profilePrefix, readDeviceLists } from './manifest.js'
import { loadState, stateFile } from './state.js'
import type { StorageAdapter } from './storage.js'

/** Blobs younger than this are never cleaned up (default 1 hour). */
export const CLEANUP_GRACE_MS = 60 * 60_000

export interface CleanupCandidates {
  /** profile → blob names to remove */
  byProfile: Map<string, { name: string; size: number }[]>
  count: number
  bytes: number
  /** Profiles left alone because a device list couldn't be read. */
  skippedProfiles: { profile: string; reason: string }[]
}

export interface CleanupEnv {
  storage: StorageAdapter
  key: Key
  folderId: string
  deviceId: string
  cacheDir: string
  forgotten: Set<string>
  now: number
  graceMs: number
}

/** Blob ids still referenced in a profile, or null when a list couldn't be read. */
export async function referencedBlobs(env: CleanupEnv, profile: string): Promise<{ ids: Set<string> } | { error: string }> {
  const lists = await readDeviceLists(env.storage, profile, env.key, env.deviceId, { ignore: env.forgotten })
  if (lists.errors.length) return { error: lists.errors.map((e) => `${e.deviceId ?? e.name}: ${e.error}`).join('; ') }
  const ids = new Set<string>()
  for (const l of lists.lists) for (const e of Object.values(l.files)) for (const id of entryIds(e)) ids.add(id)
  if (lists.own) {
    try {
      for (const e of Object.values(parseDeviceList(JSON.parse(openList(lists.own, env.key).toString('utf8')), env.deviceId).files)) for (const id of entryIds(e)) ids.add(id)
    } catch (e) {
      return { error: `this device's list: ${e instanceof Error ? e.message : String(e)}` }
    }
  }
  const state = await loadState(stateFile(env.cacheDir, env.folderId, profile), env.deviceId)
  for (const e of Object.values(state.entries)) for (const id of entryIds(e)) ids.add(id)
  return { ids }
}

export async function findUnreferenced(env: CleanupEnv, profiles: string[]): Promise<CleanupCandidates> {
  const out: CleanupCandidates = { byProfile: new Map(), count: 0, bytes: 0, skippedProfiles: [] }
  for (const p of profiles) {
    const refs = await referencedBlobs(env, p)
    if ('error' in refs) {
      out.skippedProfiles.push({ profile: p, reason: refs.error })
      continue
    }
    const prefix = `${profilePrefix(p)}/blobs/`
    const items: { name: string; size: number }[] = []
    for (const e of await env.storage.list(`${profilePrefix(p)}/blobs`)) {
      if (refs.ids.has(e.name.slice(prefix.length))) continue
      if (env.now - e.mtimeMs < env.graceMs) continue
      items.push({ name: e.name, size: e.size })
      out.count++
      out.bytes += e.size
    }
    if (items.length) out.byProfile.set(p, items)
  }
  return out
}

/** Removes the candidates that are still unreferenced now. Returns what was removed. */
export async function removeUnreferenced(env: CleanupEnv, candidates: Map<string, { name: string; size: number }[]>): Promise<{ removed: number; bytes: number }> {
  let removed = 0
  let bytes = 0
  for (const [p, items] of candidates) {
    const refs = await referencedBlobs(env, p)
    if ('error' in refs) continue
    const prefix = `${profilePrefix(p)}/blobs/`
    for (const it of items) {
      if (refs.ids.has(it.name.slice(prefix.length))) continue
      await env.storage.remove(it.name)
      removed++
      bytes += it.size
    }
  }
  return { removed, bytes }
}
