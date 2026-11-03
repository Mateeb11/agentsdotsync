// AgentsDotSync's own settings across devices: agentsdotsync/settings-<deviceId>.json (sealed like everything else)
// holds this device's "follows you" settings with their change times. Never "this machine" or file-only settings:
// a cloud folder must not be able to turn on a custom command, an extra folder, a safe env name or another folder.
//
// Merge: per setting, the newest change among the other devices wins if it is newer than ours. Every value goes
// through the same validation as the API (sanitize + updateSettings), so hostile or invalid values are ignored.

import { isDeepStrictEqual } from 'node:util'
import { DEFAULTS, FILE_ONLY, MACHINE_ONLY, type Settings, sanitize, SettingsError } from '../settings.js'
import { openBlob, sealBlob } from './crypto.js'
import { DEVICE_ID_PATTERN } from './device.js'
import type { DeviceInfo, Key } from './manifest.js'
import type { StorageAdapter } from './storage.js'

export const SETTINGS_DIR = 'agentsdotsync'
export const settingsFileName = (deviceId: string) => `${SETTINGS_DIR}/settings-${deviceId}.json`

/** Never synced on top of MACHINE_ONLY and FILE_ONLY: whether this machine uses a cloud folder at all. */
const NOT_SYNCED = new Set<string>(['cloud.mode'])

/** "section.key" of every setting that follows you to other devices. */
export function followsYouKeys(): string[] {
  const out: string[] = []
  for (const [section, values] of Object.entries(DEFAULTS)) {
    if (section === 'version' || section === '_changed' || !values || typeof values !== 'object') continue
    for (const key of Object.keys(values)) {
      const k = `${section}.${key}`
      if (!(MACHINE_ONLY as string[]).includes(k) && !(FILE_ONLY as string[]).includes(k) && !NOT_SYNCED.has(k)) out.push(k)
    }
  }
  return out
}

export interface SettingsFile {
  v: 1
  device: DeviceInfo
  updatedAt: string
  values: Record<string, unknown>
  changed: Record<string, string>
}

const get = (s: Settings, k: string) => {
  const [section, key] = k.split('.') as [string, string]
  return (s as unknown as Record<string, Record<string, unknown>>)[section]?.[key]
}

// Settings._changed is written by settings.ts; older settings files may lack it.
const changedOf = (s: Settings): Record<string, string> => (s as Partial<Settings>)._changed ?? {}

export function settingsSnapshot(settings: Settings, device: DeviceInfo, now = Date.now()): SettingsFile {
  const values: Record<string, unknown> = {}
  const changed: Record<string, string> = {}
  const times = changedOf(settings)
  for (const k of followsYouKeys()) {
    values[k] = get(settings, k)
    if (times[k]) changed[k] = times[k]
  }
  return { v: 1, device, updatedAt: new Date(now).toISOString(), values, changed }
}

export async function uploadSettings(storage: StorageAdapter, key: Key, settings: Settings, device: DeviceInfo, now = Date.now()): Promise<void> {
  await storage.replace(settingsFileName(device.id), sealBlob(JSON.stringify(settingsSnapshot(settings, device, now)), key))
}

export async function readOtherSettings(storage: StorageAdapter, key: Key, selfId: string): Promise<{ files: SettingsFile[]; errors: { name: string; error: string }[] }> {
  const files: SettingsFile[] = []
  const errors: { name: string; error: string }[] = []
  for (const e of await storage.list(SETTINGS_DIR)) {
    const m = e.name.match(/^agentsdotsync\/settings-([a-z2-7]{10})\.json$/)
    if (!m || m[1] === selfId || !DEVICE_ID_PATTERN.test(m[1]!)) continue
    try {
      const bytes = await storage.get(e.name)
      if (!bytes) continue
      const j = JSON.parse(openBlob(bytes, key).toString('utf8')) as Partial<SettingsFile>
      if (j.v !== 1 || !j.values || typeof j.values !== 'object' || !j.changed || typeof j.changed !== 'object') throw new Error('not a settings file')
      const name = typeof j.device?.name === 'string' ? j.device.name.slice(0, 60) : m[1]!
      files.push({ v: 1, device: { id: m[1]!, name }, updatedAt: String(j.updatedAt ?? ''), values: j.values, changed: j.changed })
    } catch (err) {
      errors.push({ name: e.name, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return { files, errors }
}

/** True when `value` is a valid value for setting `k` (the same check sanitize applies to the file). */
export function validSetting(k: string, value: unknown): boolean {
  const [section, key] = k.split('.') as [string, string]
  const clean = sanitize({ [section]: { [key]: value } }) as unknown as Record<string, Record<string, unknown>>
  return isDeepStrictEqual(clean[section]?.[key], value)
}

/** Settings to take from other devices: newer change than ours, different value, valid, follows-you only. */
export function mergeSettingsValues(local: Settings, others: SettingsFile[]): { patch: Record<string, Record<string, unknown>>; from: Record<string, DeviceInfo> } {
  const patch: Record<string, Record<string, unknown>> = {}
  const from: Record<string, DeviceInfo> = {}
  const mine = changedOf(local)
  for (const k of followsYouKeys()) {
    let best: { t: number; value: unknown; device: DeviceInfo } | null = null
    for (const f of others) {
      if (!Object.prototype.hasOwnProperty.call(f.values, k)) continue
      const t = Date.parse(String(f.changed[k] ?? ''))
      if (Number.isNaN(t)) continue
      if (!best || t > best.t) best = { t, value: f.values[k], device: f.device }
    }
    if (!best) continue
    const ours = Date.parse(mine[k] ?? '')
    if (!Number.isNaN(ours) && ours >= best.t) continue
    if (isDeepStrictEqual(get(local, k), best.value)) continue
    if (!validSetting(k, best.value)) continue
    const [section, key] = k.split('.') as [string, string]
    ;(patch[section] ??= {})[key] = structuredClone(best.value)
    from[k] = best.device
  }
  return { patch, from }
}

export interface SettingsIO {
  load(): Promise<Settings>
  update(patch: Record<string, Record<string, unknown>>): Promise<Settings>
}

export interface SettingsSyncResult {
  applied: string[]
  from: Record<string, DeviceInfo>
  errors: { name: string; error: string }[]
}

/** Takes newer settings from other devices (through `io.update`, i.e. updateSettings), then uploads ours. */
export async function syncSettings(storage: StorageAdapter, key: Key, device: DeviceInfo, io: SettingsIO, now = Date.now()): Promise<SettingsSyncResult> {
  const { files, errors } = await readOtherSettings(storage, key, device.id)
  let settings = await io.load()
  const { patch, from } = mergeSettingsValues(settings, files)
  const applied: string[] = []
  for (const [section, values] of Object.entries(patch)) {
    for (const [k, value] of Object.entries(values)) {
      // one at a time: a value updateSettings refuses doesn't block the others
      try {
        settings = await io.update({ [section]: { [k]: value } })
        applied.push(`${section}.${k}`)
      } catch (e) {
        if (!(e instanceof SettingsError)) throw e
        delete from[`${section}.${k}`]
      }
    }
  }
  await uploadSettings(storage, key, settings, device, now)
  return { applied, from, errors }
}
