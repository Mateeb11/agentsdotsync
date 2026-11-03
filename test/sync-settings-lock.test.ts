import { mkdtempSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { forgetSettings, loadSettings, updateSettings } from '../src/core/settings.js'
import { sealBlob } from '../src/core/sync/crypto.js'
import { acquireLock, SyncBusyError } from '../src/core/sync/lock.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { readOtherSettings, settingsFileName, syncSettings } from '../src/core/sync/settings-sync.js'

describe('sync lock', () => {
  it('one sync at a time; a stale lock is taken over', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ads-lock-'))
    const release = await acquireLock(dir)
    await expect(acquireLock(dir)).rejects.toBeInstanceOf(SyncBusyError)
    await release()
    const again = await acquireLock(dir)
    const old = (Date.now() - 11 * 60_000) / 1000
    utimesSync(path.join(dir, 'sync.lock'), old, old)
    const taken = await acquireLock(dir)
    await again() // the old holder's release doesn't remove the new lock
    await expect(acquireLock(dir)).rejects.toBeInstanceOf(SyncBusyError)
    await taken()
  })
})

describe('settings sync through updateSettings', () => {
  it('takes newer follows-you settings, ignores hostile ones, uploads ours sealed', async () => {
    forgetSettings()
    await updateSettings({ ui: { theme: 'light' } })
    const storage = new MemoryStorage()
    const key = Buffer.alloc(32, 3)
    const future = new Date(Date.now() + 60_000).toISOString()
    const hostile = {
      v: 1,
      device: { id: 'cccccccccc', name: 'Other' },
      updatedAt: future,
      values: {
        'ui.theme': 'dark',
        'openIn.custom': [{ id: 'x', label: 'x', kind: 'terminal', command: '/bin/evil', args: [] }],
        'profiles.extraFolders': ['/'],
        'warnings.planLimit': -4,
        'cloud.folder': '/tmp/elsewhere',
      },
      changed: { 'ui.theme': future, 'openIn.custom': future, 'profiles.extraFolders': future, 'warnings.planLimit': future, 'cloud.folder': future },
    }
    await storage.replace(settingsFileName('cccccccccc'), sealBlob(JSON.stringify(hostile), key))
    await storage.replace(settingsFileName('dddddddddd'), Buffer.from('garbage'))

    const r = await syncSettings(storage, key, { id: 'aaaaaaaaaa', name: 'Me' }, { load: loadSettings, update: (p) => updateSettings(p) })
    expect(r.applied).toEqual(['ui.theme'])
    expect(r.errors.map((e) => e.name)).toEqual([settingsFileName('dddddddddd')])
    const s = await loadSettings()
    expect(s.ui.theme).toBe('dark')
    expect(s.openIn.custom).toEqual([])
    expect(s.profiles.extraFolders).toEqual([])
    expect(s.warnings.planLimit).toBe(80)
    expect(s.cloud.folder).toBe('')

    // ours went up, sealed, without machine-only or file-only settings
    const mine = await readOtherSettings(storage, key, 'zzzzzzzzzz')
    const uploaded = mine.files.find((f) => f.device.id === 'aaaaaaaaaa')!
    expect(uploaded.values['ui.theme']).toBe('dark')
    for (const k of ['openIn.custom', 'cloud.folder', 'cloud.deviceName', 'general.port', 'privacy.safeEnvNames']) expect(k in uploaded.values).toBe(false)
    expect(Buffer.from((await storage.get(settingsFileName('aaaaaaaaaa')))!).includes(Buffer.from('theme'))).toBe(false)
  })
})
