// Chunked transcripts. A .jsonl file is cut into ~1 MB chunks at line ends; full chunks are "sealed" (stored once as
// blobs, never rewritten) and the unfinished end is the tail.
//
// Boundaries depend only on content: starting at the previous boundary, a chunk ends at the first line end at or
// after CHUNK_SIZE bytes. So the same prefix produces the same sealed chunks on every device, and appending to a
// file only ever adds chunks after the existing ones (plus a new tail).

import { createHash } from 'node:crypto'

export const CHUNK_SIZE = 1024 * 1024

export const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

const NL = 0x0a

/** Byte ranges [start, end) of the sealed chunks, and where the tail starts. */
export function chunkBoundaries(buf: Uint8Array, chunkSize = CHUNK_SIZE): { sealed: [number, number][]; tailStart: number } {
  if (chunkSize < 1) throw new Error('chunkSize must be positive')
  const sealed: [number, number][] = []
  let start = 0
  while (start + chunkSize <= buf.length) {
    const nl = buf.indexOf(NL, start + chunkSize - 1)
    if (nl < 0) break
    sealed.push([start, nl + 1])
    start = nl + 1
  }
  return { sealed, tailStart: start }
}

/** Sealed chunks and the tail (possibly empty) as views into `buf`. */
export function splitChunks(buf: Uint8Array, chunkSize = CHUNK_SIZE): { sealed: Buffer[]; tail: Buffer } {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  const { sealed, tailStart } = chunkBoundaries(b, chunkSize)
  return { sealed: sealed.map(([s, e]) => b.subarray(s, e)), tail: b.subarray(tailStart) }
}

export class ChunkJoinError extends Error {}

/** Joins chunk contents and checks the result against the expected size and SHA-256. */
export function joinChunks(parts: Uint8Array[], size: number, hash: string): Buffer {
  const out = Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)))
  if (out.length !== size) throw new ChunkJoinError(`Joined size ${out.length} ≠ expected ${size}`)
  if (sha256(out) !== hash) throw new ChunkJoinError('Joined content does not match its hash')
  return out
}

/** Number of leading chunk ids the two lists share: equal to both lengths when equal, else the fork point. */
export function forkPoint(a: string[], b: string[]): number {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

export type ChunkRelation = 'same' | 'a-prefix-of-b' | 'b-prefix-of-a' | 'fork'

/** How two versions of an append-only file relate, by content. */
export function compareContent(a: Uint8Array, b: Uint8Array): ChunkRelation {
  const A = Buffer.from(a.buffer, a.byteOffset, a.byteLength)
  const B = Buffer.from(b.buffer, b.byteOffset, b.byteLength)
  if (A.length === B.length) return A.equals(B) ? 'same' : 'fork'
  if (A.length < B.length) return B.subarray(0, A.length).equals(A) ? 'a-prefix-of-b' : 'fork'
  return A.subarray(0, B.length).equals(B) ? 'b-prefix-of-a' : 'fork'
}

/** How two chunk lists relate without content (sealed chunks only): a prefix means a fast-forward is possible. */
export function compareChunkLists(a: string[], b: string[]): { relation: 'same' | 'a-prefix-of-b' | 'b-prefix-of-a' | 'fork'; forkAt: number } {
  const forkAt = forkPoint(a, b)
  if (forkAt === a.length && forkAt === b.length) return { relation: 'same', forkAt }
  if (forkAt === a.length) return { relation: 'a-prefix-of-b', forkAt }
  if (forkAt === b.length) return { relation: 'b-prefix-of-a', forkAt }
  return { relation: 'fork', forkAt }
}
