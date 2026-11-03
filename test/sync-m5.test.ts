// M5: encryption switch (both ways, two devices, interrupted + resumed), start over, clean up old versions, forget device,
// change passphrase / new recovery key.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { WrongSecretError } from '../src/core/sync/crypto.js'
import { ConfirmationError, LockedError, MigrationInProgressError, NotEncryptedError } from '../src/core/sync/engine.js'
import { PASSPHRASE_FILE, RECOVERY_FILE } from '../src/core/sync/keys.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { readMeta } from '../src/core/sync/meta.js'
import { FOLDER, MARKER, SID, SID_B, allStored, blobNames, device, makeHomeA, makeHomeB, sessionFiles, sync, tree, write } from './sync-m5-harness.js'

const quiet = (r: Awaited<ReturnType<typeof sync>>) => [...r.preview.downloads, ...r.preview.updates, ...r.preview.merges, ...r.preview.conflicts]

describe('encryption switch: plain → encrypted with two devices, interrupted and resumed', () => {
  const storage = new MemoryStorage()
  const A = device('a', 'aaaaaaaaaa', storage, makeHomeA)
  const B = device('b', 'bbbbbbbbbb', storage, makeHomeB)
  let oldBlobs: string[] = []
  let words: string[] | null = null

  it('sets up plain and syncs both ways', async () => {
    await A.engine.setupCloud({ folder: FOLDER, encrypt: false })
    await sync(A)
    await sync(B)
    await sync(A)
    expect(quiet(await sync(B))).toEqual([])
    oldBlobs = await blobNames(storage)
    expect(oldBlobs.length).toBeGreaterThan(5)
    // plain mode: the transcript is readable after brotli; the marker is in some blob
  })

  it('refuses without a passphrase, and while another device is switching', async () => {
    await expect(A.engine.switchEncryption({ folder: FOLDER, to: 'encrypted' })).rejects.toThrow(/passphrase/)
    await expect(A.engine.switchEncryption({ folder: FOLDER, to: 'plain', confirm: 'DECRYPT' })).rejects.toThrow(/already/)
    expect((await readMeta(storage))!.migrating).toBeUndefined()
  })

  it('an interruption mid-copy leaves the switch recorded; the other device is paused', async () => {
    let blobs = 0
    A.hook.fn = (step) => {
      if (step === 'blob' && ++blobs === 3) throw new Error('simulated crash')
    }
    await expect(A.engine.switchEncryption({ folder: FOLDER, to: 'encrypted', passphrase: 'new secret phrase' })).rejects.toThrow('simulated crash')
    A.hook.fn = null
    const meta = (await readMeta(storage))!
    expect(meta.migrating).toMatchObject({ to: 'encrypted', by: 'aaaaaaaaaa', phase: 'copying' })
    expect(meta.encrypted).toBe(false)
    expect((await A.engine.getStatus(FOLDER)).migrating?.total).toBeGreaterThan(0)

    const p = await B.engine.syncPreview({ folder: FOLDER, profiles: [B.profile()] })
    expect(p.paused).toMatchObject({ reason: 'encryption-switch', self: false, by: { id: 'aaaaaaaaaa', name: 'a' } })
    expect(p.paused!.message).toMatch(/Paused: encryption is being changed on a/)
    expect(await B.engine.syncApply(p.id)).toEqual({ profiles: [], settings: null })
    expect((await A.engine.syncPreview({ folder: FOLDER, profiles: [A.profile()] })).paused?.self).toBe(true)
    await expect(B.engine.switchEncryption({ folder: FOLDER, to: 'encrypted', passphrase: 'x' })).rejects.toBeInstanceOf(MigrationInProgressError)
    await expect(B.engine.cleanupPreview({ folder: FOLDER })).rejects.toBeInstanceOf(MigrationInProgressError)
    expect((await B.engine.writeTails({ folder: FOLDER, profiles: [B.profile()] })).paused).toBe(true)
  })

  it('re-running continues the copy; then it waits for B', async () => {
    const r = await A.engine.switchEncryption({ folder: FOLDER, to: 'encrypted' })
    expect(r.phase).toBe('following')
    expect(r.recoveryWords).toHaveLength(24) // the first run never returned its words: new ones
    words = r.recoveryWords
    expect(r.pending.map((d) => d.id)).toEqual(['bbbbbbbbbb'])
    expect(r.done).toBe(r.total)
    const meta = (await readMeta(storage))!
    expect(meta.encrypted).toBe(true)
    expect(meta.migrating?.phase).toBe('following')
    // old blobs are still there until B has followed
    for (const b of oldBlobs) expect(await storage.get(b)).not.toBeNull()
    // A keeps syncing meanwhile
    expect(quiet(await sync(A))).toEqual([])
  })

  it('B needs the new passphrase, then follows the mapping', async () => {
    await expect(B.engine.syncPreview({ folder: FOLDER, profiles: [B.profile()] })).rejects.toBeInstanceOf(LockedError)
    await B.engine.unlock({ folder: FOLDER, passphrase: 'new secret phrase' })
    const b = await sync(B)
    expect(b.preview.paused).toBeUndefined()
    expect(quiet(b)).toEqual([])
    expect(b.preview.errors).toEqual([])
  })

  it('A finishes on its next sync: old blobs gone, nothing left in plain form', async () => {
    const a = await sync(A)
    expect(quiet(a)).toEqual([])
    const meta = (await readMeta(storage))!
    expect(meta.migrating).toBeUndefined()
    expect(meta.encrypted).toBe(true)
    const now = new Set(await blobNames(storage))
    for (const b of oldBlobs) expect(now.has(b)).toBe(false)
    const files = await allStored(storage)
    expect(files.some((f) => f.name.startsWith('migration/'))).toBe(false)
    for (const f of files) {
      if (f.name === 'meta.json' || f.name.startsWith('keys/')) continue
      expect(f.bytes.subarray(0, 4).toString('latin1'), f.name).toBe('ADS1')
      expect(f.bytes.includes(Buffer.from(MARKER)), f.name).toBe(false)
    }
  })

  it('data is intact: edits flow both ways and a new device restores everything with the recovery words', async () => {
    appendFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), 'after the switch\n')
    await sync(A)
    await sync(B)
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toContain('after the switch')
    const C = device('c', 'cccccccccc', storage, () => {})
    await C.engine.unlock({ folder: FOLDER, recoveryWords: words! })
    await sync(C)
    expect(sessionFiles(C)[`${SID}.jsonl`]).toBe(sessionFiles(A)[`${SID}.jsonl`])
    expect(sessionFiles(C)[`${SID_B}.jsonl`]).toBe(sessionFiles(B)[`${SID_B}.jsonl`])
  })
})

describe('encryption switch: encrypted → plain', () => {
  const storage = new MemoryStorage()
  const A = device('a2', 'dddddddddd', storage, makeHomeA)
  const B = device('b2', 'eeeeeeeeee', storage, makeHomeB)

  it('needs DECRYPT typed exactly, and the folder unlocked or the passphrase', async () => {
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pass one' })
    await sync(A)
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pass one' })
    await sync(B)
    await sync(A)
    await expect(A.engine.switchEncryption({ folder: FOLDER, to: 'plain' })).rejects.toBeInstanceOf(ConfirmationError)
    await expect(A.engine.switchEncryption({ folder: FOLDER, to: 'plain', confirm: 'decrypt' })).rejects.toBeInstanceOf(ConfirmationError)
    const C = device('c2', 'ffffffffff', storage, () => {})
    await expect(C.engine.switchEncryption({ folder: FOLDER, to: 'plain', confirm: 'DECRYPT' })).rejects.toBeInstanceOf(LockedError)
    await expect(C.engine.switchEncryption({ folder: FOLDER, to: 'plain', confirm: 'DECRYPT', passphrase: 'nope' })).rejects.toBeInstanceOf(WrongSecretError)
    expect((await readMeta(storage))!.migrating).toBeUndefined()
  })

  it('switches, B follows, A finishes: everything plain, key files gone, data intact', async () => {
    const before = await blobNames(storage)
    const r = await A.engine.switchEncryption({ folder: FOLDER, to: 'plain', confirm: 'DECRYPT' })
    expect(r).toMatchObject({ phase: 'following', recoveryWords: null })
    expect(r.pending.map((d) => d.id)).toEqual(['eeeeeeeeee'])
    // still waiting: a re-run says so and changes nothing
    expect((await A.engine.switchEncryption({ folder: FOLDER, to: 'plain' })).phase).toBe('following')

    const b = await sync(B)
    expect(b.preview.paused).toBeUndefined()
    expect(quiet(b)).toEqual([])
    const fin = await A.engine.finishEncryptionSwitch({ folder: FOLDER })
    expect(fin.phase).toBe('done')
    expect(fin.removedBlobs).toBeGreaterThanOrEqual(before.length)
    const meta = (await readMeta(storage))!
    expect(meta).toMatchObject({ encrypted: false })
    expect(meta.migrating).toBeUndefined()
    expect(meta.keyCheck).toBeUndefined()
    expect(await storage.get(PASSPHRASE_FILE)).toBeNull()
    expect(await storage.get(RECOVERY_FILE)).toBeNull()
    for (const f of await allStored(storage)) if (f.name !== 'meta.json') expect(f.bytes.subarray(0, 4).toString('latin1'), f.name).toBe('ADS0')
    const now = new Set(await blobNames(storage))
    for (const old of before) expect(now.has(old)).toBe(false)

    writeFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), '# from B, plain now\n')
    await sync(B)
    const a = await sync(A)
    expect(quiet(a).length).toBeGreaterThan(0)
    expect(readFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# from B, plain now\n')
    const D = device('d2', 'gggggggggg', storage, () => {})
    await sync(D)
    expect(sessionFiles(D)[`${SID}.jsonl`]).toContain(MARKER)
  })

  it('finish with force removes a device that never followed', async () => {
    const s2 = new MemoryStorage()
    const X = device('x', 'hhhhhhhhhh', s2, makeHomeA)
    const Y = device('y', 'iiiiiiiiii', s2, makeHomeB)
    await X.engine.setupCloud({ folder: FOLDER, encrypt: false })
    await sync(X)
    await sync(Y)
    const r = await X.engine.switchEncryption({ folder: FOLDER, to: 'encrypted', passphrase: 'pp' })
    expect(r.pending.map((d) => d.id)).toEqual(['iiiiiiiiii'])
    await expect(Y.engine.finishEncryptionSwitch({ folder: FOLDER, force: true })).rejects.toBeInstanceOf(MigrationInProgressError)
    const fin = await X.engine.finishEncryptionSwitch({ folder: FOLDER, force: true })
    expect(fin.phase).toBe('done')
    expect((await s2.list('claude/default/devices')).map((e) => e.name)).toEqual(['claude/default/devices/hhhhhhhhhh.json'])
    for (const f of await allStored(s2)) if (f.name !== 'meta.json' && !f.name.startsWith('keys/')) expect(f.bytes.subarray(0, 4).toString('latin1'), f.name).toBe('ADS1')
    // Y comes back: unlocks and uploads again from its own files
    await Y.engine.unlock({ folder: FOLDER, passphrase: 'pp' })
    await sync(Y)
    await sync(X)
    expect(sessionFiles(X)[`${SID_B}.jsonl`]).toContain('B own session')
  })
})

describe('start over', () => {
  it('needs START OVER, clears the folder, this device\'s state and key, never local files; setup works again', async () => {
    const storage = new MemoryStorage()
    const A = device('so', 'jjjjjjjjjj', storage, makeHomeA)
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await sync(A)
    expect(A.keys.size()).toBe(1)
    const before = tree(A.home)
    await expect(A.engine.startOver({ folder: FOLDER, confirm: 'start over' })).rejects.toBeInstanceOf(ConfirmationError)
    expect((await storage.list()).length).toBeGreaterThan(0)
    const r = await A.engine.startOver({ folder: FOLDER, confirm: 'START OVER' })
    expect(r.removed).toBeGreaterThan(5)
    expect(await storage.list()).toEqual([])
    expect(A.keys.size()).toBe(0)
    expect((await A.engine.getStatus(FOLDER)).setUp).toBe(false)
    expect((await A.engine.getStatus(FOLDER)).lastSync).toEqual({})
    expect(tree(A.home)).toEqual(before)

    await A.engine.setupCloud({ folder: FOLDER, encrypt: false })
    const s = await sync(A)
    expect(s.preview.uploads.map((u) => u.name)).toContain(`project:$HOME/Code/app//${SID}.jsonl`)
    expect(s.result.profiles[0]!.uploaded).toBeGreaterThan(3)
  })
})

describe('clean up old versions', () => {
  it('removes only blobs no list refers to, never young ones by default', async () => {
    const storage = new MemoryStorage()
    const A = device('ca', 'kkkkkkkkkk', storage, makeHomeA)
    const B = device('cb', 'llllllllll', storage, makeHomeB)
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    await sync(A)
    await sync(B)
    await sync(A)
    // the first syncs leave old versions too (history and .claude.json before merging): clear them first
    const first = await A.engine.cleanupPreview({ folder: FOLDER })
    await A.engine.cleanup({ folder: FOLDER, previewId: first.id })
    expect((await A.engine.cleanupPreview({ folder: FOLDER })).count).toBe(0)

    writeFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), '# version 2\n')
    await sync(A)
    writeFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), '# version 3\n')
    await sync(A)
    await sync(B)
    const before = await blobNames(storage)
    const p = await A.engine.cleanupPreview({ folder: FOLDER })
    expect(p.count).toBe(2) // versions 1 and 2
    expect(p.bytes).toBeGreaterThan(0)
    expect(p.profiles.default?.count).toBe(2)

    // a device with the default grace period leaves fresh blobs alone
    const G = device('cg', 'mmmmmmmmmm', storage, () => {}, { cleanupGraceMs: undefined })
    await G.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    expect((await G.engine.cleanupPreview({ folder: FOLDER })).count).toBe(0)

    await expect(A.engine.cleanup({ folder: FOLDER, previewId: 'nope' })).rejects.toThrow(/no longer valid/)
    const r = await A.engine.cleanup({ folder: FOLDER, previewId: p.id })
    expect(r).toMatchObject({ removed: 2 })
    expect((await blobNames(storage)).length).toBe(before.length - 2)
    // everything still syncs to a fresh device
    const C = device('cc', 'nnnnnnnnnn', storage, () => {})
    await C.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    const c = await sync(C)
    expect(c.preview.skipped).toEqual([])
    expect(readFileSync(path.join(C.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# version 3\n')
    expect(sessionFiles(C)[`${SID_B}.jsonl`]).toContain('B own session')
    expect((await A.engine.cleanupPreview({ folder: FOLDER })).count).toBe(0)
  })
})

describe('forget a device', () => {
  it('ignores its list for merges and lets clean up drop blobs only it refers to', async () => {
    const storage = new MemoryStorage()
    const A = device('fa', 'oooooooooo', storage, makeHomeA)
    const B = device('fb', 'pppppppppp', storage, makeHomeB)
    await A.engine.setupCloud({ folder: FOLDER, encrypt: false })
    await sync(A)
    await sync(B)
    await sync(A)
    const first = await A.engine.cleanupPreview({ folder: FOLDER })
    await A.engine.cleanup({ folder: FOLDER, previewId: first.id })
    await expect(A.engine.forgetDevice({ folder: FOLDER, deviceId: 'oooooooooo' })).rejects.toThrow(/itself/)
    await expect(A.engine.forgetDevice({ folder: FOLDER, deviceId: '../x' })).rejects.toThrow(/device id/)
    expect(await A.engine.forgetDevice({ folder: FOLDER, deviceId: 'pppppppppp' })).toEqual({ forgotten: ['pppppppppp'] })
    const devices = await A.engine.listDevices({ folder: FOLDER })
    expect(devices.find((d) => d.id === 'pppppppppp')?.forgotten).toBe(true)
    expect(devices.find((d) => d.id === 'oooooooooo')?.forgotten).toBeUndefined()

    write(path.join(B.home, '.claude', 'plans', 'b-only.md'), '# only on B\n')
    await sync(B)
    const a = await sync(A)
    expect(a.preview.downloads.map((d) => d.name)).not.toContain('plans/b-only.md')
    const p = await A.engine.cleanupPreview({ folder: FOLDER })
    expect(p.count).toBe(1) // B's plan: only B's (ignored) list refers to it
    // B, which doesn't ignore itself, sees nothing to clean up
    expect((await B.engine.cleanupPreview({ folder: FOLDER })).count).toBe(0)

    expect(await A.engine.forgetDevice({ folder: FOLDER, deviceId: 'pppppppppp', undo: true })).toEqual({ forgotten: [] })
    expect((await A.engine.cleanupPreview({ folder: FOLDER })).count).toBe(0)
    await sync(A)
    expect(readFileSync(path.join(A.home, '.claude', 'plans', 'b-only.md'), 'utf8')).toBe('# only on B\n')
  })
})

describe('passphrase and recovery key', () => {
  it('re-wraps without re-encrypting; needs this device unlocked', async () => {
    const storage = new MemoryStorage()
    const A = device('pa', 'qqqqqqqqqq', storage, makeHomeA)
    const B = device('pb', 'rrrrrrrrrr', storage, makeHomeB)
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'old pass' })
    await sync(A)
    const blobs = await blobNames(storage)
    await expect(B.engine.changePassphrase({ folder: FOLDER, newPassphrase: 'x' })).rejects.toBeInstanceOf(LockedError)
    await A.engine.changePassphrase({ folder: FOLDER, newPassphrase: 'new pass' })
    await expect(B.engine.unlock({ folder: FOLDER, passphrase: 'old pass' })).rejects.toBeInstanceOf(WrongSecretError)
    const words = await A.engine.newRecoveryKey({ folder: FOLDER })
    expect(words).toHaveLength(24)
    await B.engine.unlock({ folder: FOLDER, recoveryWords: words })
    expect((await B.engine.getStatus(FOLDER)).unlocked).toBe(true)
    expect(await blobNames(storage)).toEqual(blobs)

    const s2 = new MemoryStorage()
    const P = device('pp', 'ssssssssss', s2, () => {})
    await P.engine.setupCloud({ folder: FOLDER, encrypt: false })
    await expect(P.engine.newRecoveryKey({ folder: FOLDER })).rejects.toBeInstanceOf(NotEncryptedError)
  })
})


describe('devices list', () => {
  it('counts this device\'s own list (files, last update) like the others', async () => {
    const storage = new MemoryStorage()
    const A = device('la', 'tttttttttt', storage, makeHomeA)
    const B = device('lb', 'uuuuuuuuuu', storage, makeHomeB)
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await sync(A)
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    await sync(B)
    const devices = await A.engine.listDevices({ folder: FOLDER })
    const self = devices.find((d) => d.self)!
    expect(self.id).toBe('tttttttttt')
    expect(self.files).toBeGreaterThan(4)
    expect(self.updatedAt).toBeTruthy()
    expect(self.profiles).toEqual(['default'])
    const other = devices.find((d) => !d.self)!
    expect(other.files).toBeGreaterThan(4)
    expect((await B.engine.listDevices({ folder: FOLDER })).find((d) => d.self)!.files).toBe(other.files)
  })
})

describe('MCP server env and headers', () => {
  const withSecrets = (home: string, token: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { api: { type: 'http', url: 'https://x.example', headers: { Authorization: `Bearer ${token}` } }, ...extra },
        projects: { [path.join(home, 'Code', 'app')]: { mcpServers: { local: { command: 'srv', env: { API_KEY: `${token}-proj` } } } } },
      }),
    )

  it('plain mode never uploads them and keeps each machine\'s own values', async () => {
    const storage = new MemoryStorage()
    const A = device('ma', 'vvvvvvvvvv', storage, (h) => withSecrets(h, 'A_TOKEN_123'))
    const B = device('mb', 'wwwwwwwwww', storage, (h) => withSecrets(h, 'B_TOKEN_456', { bonly: { command: 'b', env: { K: 'B_ONLY_KEY' } } }))
    await A.engine.setupCloud({ folder: FOLDER, encrypt: false })
    await sync(A)
    await sync(B)
    await sync(A)
    const { brotliDecompressSync } = await import('node:zlib')
    for (const f of await allStored(storage)) {
      const text = f.bytes.subarray(0, 4).toString('latin1') === 'ADS0' ? brotliDecompressSync(f.bytes.subarray(4)).toString() : f.bytes.toString()
      for (const secret of ['A_TOKEN_123', 'B_TOKEN_456', 'B_ONLY_KEY']) expect(text.includes(secret), f.name).toBe(false)
    }
    const a = JSON.parse(readFileSync(path.join(A.home, '.claude.json'), 'utf8'))
    expect(a.mcpServers.api.headers.Authorization).toBe('Bearer A_TOKEN_123')
    expect(a.mcpServers.bonly).toEqual({ command: 'b' }) // arrived without B's env
    expect(a.projects[path.join(A.home, 'Code', 'app')].mcpServers.local.env.API_KEY).toBe('A_TOKEN_123-proj')
    const b = JSON.parse(readFileSync(path.join(B.home, '.claude.json'), 'utf8'))
    expect(b.mcpServers.api.headers.Authorization).toBe('Bearer B_TOKEN_456')
    expect(b.mcpServers.bonly.env.K).toBe('B_ONLY_KEY')

    // a change elsewhere in a server still arrives, local secrets stay
    const raw = JSON.parse(readFileSync(path.join(B.home, '.claude.json'), 'utf8'))
    raw.mcpServers.api.url = 'https://y.example'
    writeFileSync(path.join(B.home, '.claude.json'), JSON.stringify(raw))
    await sync(B)
    await sync(A)
    const a2 = JSON.parse(readFileSync(path.join(A.home, '.claude.json'), 'utf8'))
    expect(a2.mcpServers.api).toEqual({ type: 'http', url: 'https://y.example', headers: { Authorization: 'Bearer A_TOKEN_123' } })
  })

  it('encrypted mode syncs them', async () => {
    const storage = new MemoryStorage()
    const A = device('me', 'xxxxxxxxxx', storage, (h) => withSecrets(h, 'A_TOKEN_123'))
    const B = device('mf', 'yyyyyyyyyy', storage, () => {})
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await sync(A)
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    await sync(B)
    const b = JSON.parse(readFileSync(path.join(B.home, '.claude.json'), 'utf8'))
    expect(b.mcpServers.api.headers.Authorization).toBe('Bearer A_TOKEN_123')
  })
})
