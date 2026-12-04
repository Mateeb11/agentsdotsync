import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cacheDir } from '../src/core/index-cache.js'
import { deviceId, deviceIdFile, deviceInfo, DEVICE_ID_PATTERN, newDeviceId } from '../src/core/sync/device.js'
import { detectCloudFolders } from '../src/core/sync/folders.js'

const home = () => mkdtempSync(path.join(os.tmpdir(), 'ads-home-'))
const dir = (...parts: string[]) => {
  const p = path.join(...parts)
  mkdirSync(p, { recursive: true })
  return p
}

describe('detectCloudFolders', () => {
  it('finds nothing in an empty home', () => {
    expect(detectCloudFolders(home())).toEqual([])
  })

  it('finds the macOS cloud folders that exist', () => {
    const h = home()
    const drive = dir(h, 'Library/CloudStorage/GoogleDrive-me@example.com/My Drive')
    dir(h, 'Library/CloudStorage/GoogleDrive-nodrive@example.com') // no My Drive yet: skipped
    const dropbox = dir(h, 'Library/CloudStorage/Dropbox')
    const onedrive = dir(h, 'Library/CloudStorage/OneDrive-Personal')
    const icloud = dir(h, 'Library/Mobile Documents/com~apple~CloudDocs')
    writeFileSync(path.join(h, 'Library/CloudStorage/OneDrive-NotAFolder'), '')
    expect(detectCloudFolders(h, { platform: 'darwin' })).toEqual([
      { id: 'dropbox', kind: 'dropbox', label: 'Dropbox', path: dropbox },
      { id: 'google-drive-me-example-com', kind: 'google-drive', label: 'Google Drive (me@example.com)', path: drive, account: 'me@example.com' },
      { id: 'onedrive-personal', kind: 'onedrive', label: 'OneDrive (Personal)', path: onedrive, account: 'Personal' },
      { id: 'icloud', kind: 'icloud', label: 'iCloud Drive', path: icloud },
    ])
  })

  it('finds Windows / Linux style folders in the home and skips duplicates', () => {
    const h = home()
    const dropbox = dir(h, 'Dropbox')
    const onedrive = dir(h, 'OneDrive')
    const work = dir(h, 'OneDrive - Acme Corp')
    expect(detectCloudFolders(h, { platform: 'linux' }).map((f) => [f.id, f.path])).toEqual([
      ['dropbox', dropbox],
      ['onedrive', onedrive],
      ['onedrive-acme-corp', work],
    ])
    // Windows only: Google Drive mirroring to ~\My Drive, iCloud for Windows
    const mirror = dir(h, 'My Drive')
    const icloud = dir(h, 'iCloudDrive')
    expect(detectCloudFolders(h, { platform: 'linux' }).map((f) => f.path)).not.toContain(mirror)
    expect(detectCloudFolders(h, { platform: 'win32' }).map((f) => [f.id, f.path])).toEqual([
      ['dropbox', dropbox],
      ['onedrive', onedrive],
      ['onedrive-acme-corp', work],
      ['google-drive', mirror],
      ['icloud', icloud],
    ])
    // ~/Dropbox as a link to the File Provider folder is the same folder
    const h2 = home()
    const real = dir(h2, 'Library/CloudStorage/Dropbox')
    symlinkSync(real, path.join(h2, 'Dropbox'))
    expect(detectCloudFolders(h2).map((f) => f.path)).toEqual([real])
  })
})

describe('device id', () => {
  it('is created once, owner-only, in the cache folder', async () => {
    expect(DEVICE_ID_PATTERN.test(newDeviceId())).toBe(true)
    expect(newDeviceId()).not.toBe(newDeviceId())
    const id = deviceId()
    expect(id).toMatch(DEVICE_ID_PATTERN)
    expect(deviceIdFile()).toBe(path.join(cacheDir(), 'device-id'))
    expect(readFileSync(deviceIdFile(), 'utf8').trim()).toBe(id)
    if (process.platform !== 'win32') expect(statSync(deviceIdFile()).mode & 0o777).toBe(0o600)
    expect(deviceId()).toBe(id)
    const info = await deviceInfo()
    expect(info.id).toBe(id)
    expect(info.name.length).toBeGreaterThan(0)
  })

  it('replaces an unreadable id file', () => {
    writeFileSync(deviceIdFile(), 'garbage!')
    const id = deviceId()
    expect(id).toMatch(DEVICE_ID_PATTERN)
    expect(deviceId()).toBe(id)
  })
})
