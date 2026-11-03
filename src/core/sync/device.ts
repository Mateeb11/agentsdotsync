// This device's identity for sync: a random id kept in ~/.cache/agentsdotsync/device-id (created once, owner-only)
// and the name from settings (cloud.deviceName). The id names this device's files in the cloud folder.

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { cacheDir } from '../index-cache.js'
import { loadSettings } from '../settings.js'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567' // base32, lower case: safe in file names everywhere
const ID_LENGTH = 10
export const DEVICE_ID_PATTERN = /^[a-z2-7]{10}$/

export const deviceIdFile = () => path.join(cacheDir(), 'device-id')

export function newDeviceId(): string {
  const bytes = randomBytes(ID_LENGTH)
  let id = ''
  for (const b of bytes) id += ALPHABET[b & 31]
  return id
}

/** This device's id, created on first use. */
export function deviceId(): string {
  const file = deviceIdFile()
  const read = () => {
    try {
      const id = readFileSync(file, 'utf8').trim()
      return DEVICE_ID_PATTERN.test(id) ? id : null
    } catch {
      return null
    }
  }
  const existing = read()
  if (existing) return existing
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const id = newDeviceId()
  try {
    // 'wx': if another process created it meanwhile, use theirs
    writeFileSync(file, id + '\n', { mode: 0o600, flag: 'wx' })
    return id
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    const other = read()
    if (other) return other
    // an unreadable leftover: replace it
    writeFileSync(file, id + '\n', { mode: 0o600 })
    chmodSync(file, 0o600)
    return id
  }
}

export async function deviceInfo(): Promise<{ id: string; name: string }> {
  return { id: deviceId(), name: (await loadSettings()).cloud.deviceName }
}
