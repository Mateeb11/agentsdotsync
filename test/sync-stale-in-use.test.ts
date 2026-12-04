// "In use" marks of a device that has gone quiet expire after IN_USE_STALE_MS: fresh marks still block, stale ones don't.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { IN_USE_STALE_MS } from '../src/core/sync/apply.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { FOLDER, SID_LIVE, appDir, device, line, makeHomeA, makeHomeB, projDir, sessionFiles, sync, write } from './sync-m5-harness.js'

const NAME = `project:$HOME/Code/app//${SID_LIVE}.jsonl`

describe('stale in-use marks', () => {
  const storage = new MemoryStorage()
  const A = device('a', 'aaaaaaaaaa', storage, makeHomeA)
  const B = device('b', 'bbbbbbbbbb', storage, makeHomeB)
  const file = path.join(projDir(A.home), `${SID_LIVE}.jsonl`)

  it('a fresh in-use mark blocks the session on another device', async () => {
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    write(file, line(SID_LIVE, appDir(A.home), 'open on A, then A went away'))
    A.live.add(SID_LIVE)
    await sync(A)
    const b = await sync(B)
    expect(b.preview.skipped).toContainEqual(expect.objectContaining({ name: NAME, reason: 'in-use' }))
    expect(b.preview.staleInUse).toEqual([])
    expect(sessionFiles(B)[`${SID_LIVE}.jsonl`]).toBeUndefined()
  })

  it('an old list still blocks while the session\'s tail file keeps changing', async () => {
    B.clock.t += IN_USE_STALE_MS + 60 * 60_000
    const list = storage.list.bind(storage)
    storage.list = async (prefix) => (await list(prefix)).map((e) => (e.name.includes('/tails/') ? { ...e, mtimeMs: B.clock.t - 60 * 60_000 } : e))
    try {
      const preview = await B.engine.syncPreview({ folder: FOLDER, profiles: [B.profile()] })
      expect(preview.skipped).toContainEqual(expect.objectContaining({ name: NAME, reason: 'in-use' }))
      expect(preview.staleInUse).toEqual([])
    } finally {
      storage.list = list
    }
  })

  it('once neither the list nor the tail changed for a day, the mark is ignored and the session syncs', async () => {
    const b = await sync(B)
    expect(b.preview.skipped.filter((s) => s.name === NAME)).toEqual([])
    expect(b.preview.downloads.map((d) => d.name)).toContain(NAME)
    expect(b.preview.staleInUse).toEqual([expect.objectContaining({ profile: 'default', name: NAME, from: { id: 'aaaaaaaaaa', name: 'a' } })])
    expect(B.clock.t - Date.parse(b.preview.staleInUse[0]!.lastSeen)).toBeGreaterThan(IN_USE_STALE_MS)
    expect(sessionFiles(B)[`${SID_LIVE}.jsonl`]).toBe(readFileSync(file, 'utf8'))
  })
})
