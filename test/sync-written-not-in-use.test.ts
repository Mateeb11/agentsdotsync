// Files sync just wrote have a fresh mtime; they must not count as "changed in the last minute" (in use).
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { profileFromDir } from '../src/core/providers/claude/profiles.js'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { createSyncEngine } from '../src/core/sync/engine.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import { MemoryStorage } from '../src/core/sync/memory.js'

const SID = '44444444-4444-4444-4444-444444444444'
const FOLDER = '/virtual/cloud'

function dev(tmp: string, name: string, id: string, storage: MemoryStorage, now?: () => number) {
  const home = path.join(tmp, name)
  mkdirSync(path.join(home, '.claude'), { recursive: true })
  const engine = createSyncEngine({ home, cacheDir: path.join(tmp, `${name}-cache`), storageFor: () => storage, keyStore: memoryKeyStore(), now, device: { id, name }, chunkSize: 512, scrypt: { N: 1024 }, liveIds: async () => new Set(), settings: null })
  const profile = () => profileFromDir(path.join(home, '.claude'), home)
  return { home, engine, profile }
}

describe('restored files are not "in use"', () => {
  it('a fresh restore lists no sessions in use, while a real recent edit still does', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-written-'))
    const storage = new MemoryStorage()
    const A = dev(tmp, 'a', 'aaaaaaaaaa', storage, () => Date.now() + 5 * 60_000)
    const cwd = path.join(A.home, 'Code', 'app')
    const dir = path.join(A.home, '.claude', 'projects', encodeProjectPath(cwd))
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${SID}.jsonl`)
    writeFileSync(file, JSON.stringify({ type: 'user', sessionId: SID, cwd, message: { role: 'user', content: 'hi' } }) + '\n')
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'correct horse battery' })
    await A.engine.syncApply((await A.engine.syncPreview({ folder: FOLDER, profiles: [A.profile()] })).id)

    const C = dev(tmp, 'c', 'cccccccccc', storage) // real clock: everything it writes is "recent"
    await C.engine.unlock({ folder: FOLDER, passphrase: 'correct horse battery' })
    const p = await C.engine.syncPreview({ folder: FOLDER, profiles: [C.profile()] })
    expect(p.downloads.length).toBeGreaterThan(0)
    await C.engine.syncApply(p.id)
    const self = (await C.engine.listDevices({ folder: FOLDER })).find((d) => d.self)
    expect(self).toMatchObject({ inUse: 0 })

    // a real edit right now on C is still treated as in use
    const projects = path.join(C.home, '.claude', 'projects')
    const folder = readdirSync(projects).find((d) => readdirSync(path.join(projects, d)).includes(`${SID}.jsonl`))!
    const restored = path.join(projects, folder, `${SID}.jsonl`)
    writeFileSync(restored, JSON.stringify({ type: 'user', sessionId: SID, cwd, message: { role: 'user', content: 'more' } }) + '\n', { flag: 'a' })
    await C.engine.syncApply((await C.engine.syncPreview({ folder: FOLDER, profiles: [C.profile()] })).id)
    expect((await C.engine.listDevices({ folder: FOLDER })).find((d) => d.self)).toMatchObject({ inUse: 1 })
  })
})
