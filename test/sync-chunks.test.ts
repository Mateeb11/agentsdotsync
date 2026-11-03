import { describe, expect, it } from 'vitest'
import { ChunkJoinError, chunkBoundaries, compareChunkLists, compareContent, forkPoint, joinChunks, sha256, splitChunks } from '../src/core/sync/chunks.js'
import { blobId } from '../src/core/sync/crypto.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { entryBlobIds, fetchEntry, knownBlobs, NotArrivedError, storeFile } from '../src/core/sync/manifest.js'

const lines = (n: number, tag = 'x') => Array.from({ length: n }, (_, i) => JSON.stringify({ i, tag, pad: 'p'.repeat(i % 7) })).join('\n') + '\n'

describe('chunks', () => {
  it('cuts only at line ends, each sealed chunk at least the chunk size', () => {
    const buf = Buffer.from(lines(200))
    const { sealed, tail } = splitChunks(buf, 256)
    expect(sealed.length).toBeGreaterThan(5)
    for (const c of sealed) {
      expect(c.length).toBeGreaterThanOrEqual(256)
      expect(c[c.length - 1]).toBe(0x0a)
      expect(c.subarray(0, c.length - 1).includes(0x0a, 255)).toBe(false) // first line end at/after the size
    }
    expect(Buffer.concat([...sealed, tail]).equals(buf)).toBe(true)
  })

  it('keeps a file shorter than one chunk, or without a line end, as tail only', () => {
    expect(splitChunks(Buffer.from('{"a":1}\n'), 256)).toMatchObject({ sealed: [] })
    const noNl = Buffer.from('y'.repeat(1000))
    const { sealed, tail } = splitChunks(noNl, 256)
    expect(sealed).toHaveLength(0)
    expect(tail.length).toBe(1000)
  })

  it('is deterministic: the same prefix gives the same sealed chunks; appending only adds chunks', () => {
    const a = Buffer.from(lines(150))
    const b = Buffer.concat([a, Buffer.from(lines(80, 'more'))])
    const ids = (buf: Buffer) => splitChunks(buf, 300).sealed.map((c) => blobId(c, null))
    const ia = ids(a)
    const ib = ids(b)
    expect(ib.slice(0, ia.length)).toEqual(ia)
    expect(ib.length).toBeGreaterThan(ia.length)
    expect(ids(Buffer.from(a))).toEqual(ia) // same content on another device
    expect(chunkBoundaries(a, 300)).toEqual(chunkBoundaries(Buffer.from(a), 300))
  })

  it('compares chunk lists: fast-forward and fork point', () => {
    expect(compareChunkLists(['a', 'b'], ['a', 'b', 'c'])).toEqual({ relation: 'a-prefix-of-b', forkAt: 2 })
    expect(compareChunkLists(['a', 'b', 'c'], ['a'])).toEqual({ relation: 'b-prefix-of-a', forkAt: 1 })
    expect(compareChunkLists(['a', 'x', 'c'], ['a', 'y'])).toEqual({ relation: 'fork', forkAt: 1 })
    expect(compareChunkLists(['a'], ['a'])).toEqual({ relation: 'same', forkAt: 1 })
    expect(forkPoint([], ['a'])).toBe(0)

    const base = Buffer.from(lines(100))
    const longer = Buffer.concat([base, Buffer.from('{"more":1}\n')])
    const other = Buffer.concat([base, Buffer.from('{"other":1}\n')])
    expect(compareContent(base, longer)).toBe('a-prefix-of-b')
    expect(compareContent(longer, base)).toBe('b-prefix-of-a')
    expect(compareContent(longer, other)).toBe('fork')
    expect(compareContent(base, Buffer.from(base))).toBe('same')
    // the fork point by chunks is where the first sealed chunk differs
    const la = splitChunks(longer, 200).sealed.map((c) => sha256(c))
    const lb = splitChunks(other, 200).sealed.map((c) => sha256(c))
    const shared = splitChunks(base, 200).sealed.length
    expect(shared).toBeGreaterThan(2)
    expect(forkPoint(la, lb)).toBeGreaterThanOrEqual(shared)
    expect(forkPoint(la, lb)).toBeLessThanOrEqual(shared + 1)
  })

  it('joins and checks size and hash', () => {
    const buf = Buffer.from(lines(50))
    const { sealed, tail } = splitChunks(buf, 128)
    expect(joinChunks([...sealed, tail], buf.length, sha256(buf)).equals(buf)).toBe(true)
    expect(() => joinChunks(sealed, buf.length, sha256(buf))).toThrow(ChunkJoinError)
    expect(() => joinChunks([...sealed, Buffer.from(tail.toString().replace('x', 'y'))], buf.length, sha256(buf))).toThrow(ChunkJoinError)
  })

  it('stores chunks once, fetches only what is missing, and verifies on download', async () => {
    const storage = new MemoryStorage()
    const key = Buffer.alloc(32, 7)
    const known = await knownBlobs(storage, 'default')
    const v1 = Buffer.from(lines(120))
    const e1 = await storeFile(storage, 'default', v1, { mtimeMs: 1, chunked: true }, key, known, 256)
    if (e1.kind !== 'chunks') throw new Error('expected chunks')
    const count1 = (await storage.list()).length
    const v2 = Buffer.concat([v1, Buffer.from(lines(60, 'new'))])
    const e2 = await storeFile(storage, 'default', v2, { mtimeMs: 2, chunked: true }, key, known, 256)
    if (e2.kind !== 'chunks') throw new Error('expected chunks')
    expect(e2.chunks.slice(0, e1.chunks.length)).toEqual(e1.chunks)
    // only the new chunks (and the new tail) were added
    expect((await storage.list()).length - count1).toBe(e2.chunks.length - e1.chunks.length + 1)
    expect(entryBlobIds(v2, key, true, 256)).toEqual([...e2.chunks, e2.tail])

    const cache = new Map<string, Buffer>()
    expect((await fetchEntry(storage, 'default', e1, key, cache)).equals(v1)).toBe(true)
    const before = cache.size
    expect((await fetchEntry(storage, 'default', e2, key, cache)).equals(v2)).toBe(true)
    expect(cache.size - before).toBe(e2.chunks.length - e1.chunks.length + 1)

    // a missing chunk is "not arrived yet", not a crash
    await storage.remove(`claude/default/blobs/${e2.tail}`)
    await expect(fetchEntry(storage, 'default', e2, key)).rejects.toBeInstanceOf(NotArrivedError)
  })
})
