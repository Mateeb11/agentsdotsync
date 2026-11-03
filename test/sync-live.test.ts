// M7: tails of open sessions, read live on another device; throttled; sealed when the session ends.
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { openBlob } from '../src/core/sync/crypto.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import { unlockWithPassphrase } from '../src/core/sync/keys.js'
import { deviceListName, parseDeviceList } from '../src/core/sync/manifest.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { readMeta } from '../src/core/sync/meta.js'
import { tailsPrefix } from '../src/core/sync/tails.js'
import { FOLDER, SID_LIVE, allStored, appDir, device, line, makeHomeA, makeHomeB, projDir, sessionFiles, sync, write } from './sync-m5-harness.js'

const NAME = `project:$HOME/Code/app//${SID_LIVE}.jsonl`

describe('live tails', () => {
  const storage = new MemoryStorage()
  const A = device('a', 'aaaaaaaaaa', storage, makeHomeA)
  const B = device('b', 'bbbbbbbbbb', storage, makeHomeB)
  const file = path.join(projDir(A.home), `${SID_LIVE}.jsonl`)
  let pos = 0
  const key = async () => unlockWithPassphrase(storage, 'pw', memoryKeyStore(), (await readMeta(storage))!.folderId)
  const ownList = async () => parseDeviceList(JSON.parse(openBlob((await storage.get(deviceListName('default', 'aaaaaaaaaa')))!, await key()).toString()))

  it('an open session\'s unfinished end goes to a sealed tail file; the list entry names it', async () => {
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    let text = ''
    for (let i = 0; i < 20; i++) text += line(SID_LIVE, appDir(A.home), `live line ${i} SECRET_LIVE_TEXT`)
    write(file, text)
    A.live.add(SID_LIVE)
    await sync(A)
    const entry = (await ownList()).files[NAME]!
    expect(entry.kind).toBe('chunks')
    if (entry.kind !== 'chunks') return
    expect(entry.tailFile).toMatch(/^[0-9a-f]{64}$/)
    expect(entry.tail).toBeUndefined()
    expect(entry.chunks.length).toBeGreaterThan(0) // chunk size 512: sealed chunks still go to blobs
    const tails = await storage.list(tailsPrefix('default'))
    expect(tails.map((t) => t.name)).toEqual([`${tailsPrefix('default')}/aaaaaaaaaa-${entry.tailFile}`])
    for (const f of await allStored(storage)) expect(f.bytes.includes(Buffer.from('SECRET_LIVE_TEXT')), f.name).toBe(false)
  })

  it('another device lists it and reads it live (by session id or name), view only', async () => {
    const sessions = await B.engine.liveSessions({ folder: FOLDER, profile: 'default' })
    expect(sessions).toEqual([expect.objectContaining({ name: NAME, sessionId: SID_LIVE, device: { id: 'aaaaaaaaaa', name: 'a' } })])
    const r = await B.engine.liveRead({ folder: FOLDER, profile: 'default', sessionId: SID_LIVE, fromDevice: 'aaaaaaaaaa' })
    expect(r.live).toBe(true)
    expect(r.lines).toHaveLength(20)
    expect(JSON.parse(r.lines[19]!).message.content).toBe('live line 19 SECRET_LIVE_TEXT')
    expect(r.nextPos).toBe(readFileSync(file).length)
    expect(r.device.id).toBe('aaaaaaaaaa')
    pos = r.nextPos
    const byName = await B.engine.liveRead({ folder: FOLDER, profile: 'default', logicalName: NAME, fromDevice: 'aaaaaaaaaa', since: 0 })
    expect(byName.lines).toEqual(r.lines)
    // B never writes an open session locally
    const b = await sync(B)
    expect(b.preview.skipped).toContainEqual(expect.objectContaining({ name: NAME, reason: 'in-use' }))
    expect(sessionFiles(B)[`${SID_LIVE}.jsonl`]).toBeUndefined()
  })

  it('writeTails sends appended lines without a full sync, at most every 15 s per session', async () => {
    appendFileSync(file, line(SID_LIVE, appDir(A.home), 'appended one'))
    // the sync just wrote this tail: too soon
    let w = await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })
    expect(w).toMatchObject({ written: [], skipped: 1, paused: false })
    A.clock.t += 15_000
    w = await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })
    expect(w.written).toEqual([{ profile: 'default', name: NAME }])
    const r = await B.engine.liveRead({ folder: FOLDER, profile: 'default', sessionId: SID_LIVE, fromDevice: 'aaaaaaaaaa', since: pos })
    expect(r.lines.map((l) => JSON.parse(l).message.content)).toEqual(['appended one'])
    pos = r.nextPos

    // unchanged: nothing to write even after the interval
    A.clock.t += 60_000
    expect((await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })).written).toEqual([])
    // many lines (new sealed chunks), then again too soon, then due
    for (let i = 0; i < 15; i++) appendFileSync(file, line(SID_LIVE, appDir(A.home), `burst ${i}`))
    expect((await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })).written).toHaveLength(1)
    appendFileSync(file, line(SID_LIVE, appDir(A.home), 'late'))
    A.clock.t += 5_000
    expect((await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })).written).toEqual([])
    A.clock.t += 10_000
    expect((await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })).written).toHaveLength(1)
    const r2 = await B.engine.liveRead({ folder: FOLDER, profile: 'default', sessionId: SID_LIVE, fromDevice: 'aaaaaaaaaa', since: pos })
    expect(r2.lines.map((l) => JSON.parse(l).message.content)).toEqual([...Array.from({ length: 15 }, (_, i) => `burst ${i}`), 'late'])
    expect(r2.nextPos).toBe(readFileSync(file).length)
    // a position past the end (file replaced) starts over
    const r3 = await B.engine.liveRead({ folder: FOLDER, profile: 'default', sessionId: SID_LIVE, fromDevice: 'aaaaaaaaaa', since: 10_000_000 })
    expect(r3.reset).toBe(true)
    expect(r3.nextPos).toBe(readFileSync(file).length)
  })

  it('liveWatch reports changes in the folder', async () => {
    let calls = 0
    const stop = B.engine.liveWatch({ folder: FOLDER }, () => calls++)
    appendFileSync(file, line(SID_LIVE, appDir(A.home), 'watched'))
    A.clock.t += 15_000
    await A.engine.writeTails({ folder: FOLDER, profiles: [A.profile()] })
    await new Promise((r) => setTimeout(r, 5))
    stop()
    expect(calls).toBeGreaterThan(0)
  })

  it('when the session ends, the next sync seals the tail into a blob and removes the tail file', async () => {
    A.live.delete(SID_LIVE)
    await sync(A)
    expect(await storage.list(tailsPrefix('default'))).toEqual([])
    const entry = (await ownList()).files[NAME]!
    expect(entry.kind === 'chunks' && entry.tailFile).toBeFalsy()
    expect(await B.engine.liveSessions({ folder: FOLDER, profile: 'default' })).toEqual([])
    const r = await B.engine.liveRead({ folder: FOLDER, profile: 'default', sessionId: SID_LIVE, fromDevice: 'aaaaaaaaaa', since: pos })
    expect(r.live).toBe(false)
    expect(r.lines.map((l) => JSON.parse(l).message.content)).toContain('watched')
    await sync(B)
    expect(sessionFiles(B)[`${SID_LIVE}.jsonl`]).toBe(readFileSync(file, 'utf8'))
  })

  it('an unknown session is an error', async () => {
    await expect(B.engine.liveRead({ folder: FOLDER, profile: 'default', sessionId: 'nope', fromDevice: 'aaaaaaaaaa' })).rejects.toThrow(/not in the sync folder/)
    await expect(B.engine.liveRead({ folder: FOLDER, profile: '../x', sessionId: SID_LIVE })).rejects.toThrow(/profile/)
  })
})

describe('live tails off', () => {
  it('liveTails: false keeps the old behaviour (tail as a blob)', async () => {
    const storage = new MemoryStorage()
    const A = device('o', 'cccccccccc', storage, makeHomeA, { liveTails: false })
    await A.engine.setupCloud({ folder: FOLDER, encrypt: false })
    write(path.join(projDir(A.home), `${SID_LIVE}.jsonl`), line(SID_LIVE, appDir(A.home), 'open'))
    A.live.add(SID_LIVE)
    await sync(A)
    expect(await storage.list(tailsPrefix('default'))).toEqual([])
  })
})
