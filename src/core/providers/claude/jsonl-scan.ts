// Incremental reading of growing JSONL transcripts. Claude appends to a session's .jsonl while it works, so a reader
// that already parsed the file keeps its parse state plus where it stopped, and next time parses only the new bytes.
// Before resuming it checks the file is the same one with the same prefix (device + inode, size not smaller, the last
// few KB before the stop point unchanged); a truncated, replaced or rewritten file (compaction, sync writing a new
// file) is parsed again from the start. The state is kept in memory only, for a bounded number of recently changed
// files; the byte content itself is never kept.

import { createHash } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'

const CHUNK = 1 << 20
const CHECK_BYTES = 4096
const NL = 0x0a

/** Counters for tests and benchmarks: how many scans resumed, how many read whole files, and bytes read. */
export const scanStats = { resumed: 0, full: 0, bytes: 0 }

/** Where a reader stopped in a file. */
interface Mark {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  offset: number // bytes consumed: the end of the last line handed to the reader
  check: string // hash of the CHECK_BYTES before offset
  open: boolean // the last consumed line had no newline yet (it parsed as complete JSON)
}

export interface ScanResult<S> {
  state: S // treat as read-only: a later scan resumes from a copy, never from this object
  resumed: boolean // true when only appended bytes were parsed
}

export interface ScannerOptions<S> {
  create(): S
  /** A deep copy that a scan may keep feeding without changing the original. */
  clone(state: S): S
  /** One line (no newline, a trailing \r removed). Empty lines are not passed. */
  line(state: S, text: string): void
  /** Files whose parse state is kept for resuming (least recently used dropped first). */
  max: number
  /** Keep state only for files changed within this many ms (older files rarely grow; the initial build stays lean). */
  recentMs?: number
}

const hash = (buf: Buffer) => createHash('sha1').update(buf).digest('hex')

/** The last CHECK_BYTES of a + b. */
const lastBytes = (a: Buffer, b: Buffer) => (b.length >= CHECK_BYTES ? Buffer.from(b.subarray(b.length - CHECK_BYTES)) : Buffer.concat([a, b]).subarray(-CHECK_BYTES))

/** When the file still starts with what was parsed up to mark.offset: the CHECK_BYTES before it; otherwise null. */
async function resumeFrom(fh: FileHandle, st: { dev: number; ino: number; size: number }, mark: Mark): Promise<Buffer | null> {
  if (st.dev !== mark.dev || st.ino !== mark.ino || st.size < mark.offset) return null
  const start = Math.max(0, mark.offset - CHECK_BYTES)
  const before = Buffer.alloc(mark.offset - start)
  if (before.length && (await fh.read(before, 0, before.length, start)).bytesRead !== before.length) return null
  if (hash(before) !== mark.check) return null
  if (!mark.open) return before
  // The last line was consumed without its newline: what follows must end that line, not extend it.
  const buf = Buffer.alloc(Math.min(2, st.size - mark.offset))
  if (buf.length) await fh.read(buf, 0, buf.length, mark.offset)
  return buf.length === 0 || buf[0] === NL || (buf[0] === 0x0d && (buf.length === 1 || buf[1] === NL)) ? before : null
}

const decode = (buf: Buffer, start: number, end: number) => {
  if (end > start && buf[end - 1] === 0x0d) end--
  return buf.toString('utf8', start, end)
}

/**
 * Reads lines from `from` to the end of the file. An unterminated last line is handed over only when it already
 * parses as JSON (as a full read would see it); otherwise the reader stops before it and reads it again next time.
 */
async function readLines(fh: FileHandle, from: number, before: Buffer, onLine: (text: string) => void): Promise<{ offset: number; open: boolean; check: string }> {
  let pos = from
  let carry: Buffer = Buffer.alloc(0)
  let consumed = from
  let tail = before // the CHECK_BYTES before `consumed`
  for (;;) {
    const chunk = Buffer.alloc(CHUNK)
    const { bytesRead } = await fh.read(chunk, 0, CHUNK, pos)
    if (!bytesRead) break
    pos += bytesRead
    scanStats.bytes += bytesRead
    const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
    let start = 0
    for (let nl = buf.indexOf(NL, start); nl !== -1; nl = buf.indexOf(NL, start)) {
      if (nl > start) {
        const text = decode(buf, start, nl)
        if (text) onLine(text)
      }
      start = nl + 1
    }
    consumed += start
    tail = lastBytes(tail, buf.subarray(0, start))
    carry = Buffer.from(buf.subarray(start))
  }
  if (carry.length) {
    const text = decode(carry, 0, carry.length)
    let complete = false
    try {
      JSON.parse(text)
      complete = true
    } catch {
      // half-written: read it again once its newline arrives
    }
    if (complete) {
      onLine(text)
      return { offset: consumed + carry.length, open: true, check: hash(lastBytes(tail, carry)) }
    }
  }
  return { offset: consumed, open: false, check: hash(tail) }
}

/** Parses files into per-file state, resuming from where the last scan of the same file stopped. */
export class JsonlScanner<S> {
  private kept = new Map<string, { mark: Mark; state: S }>()

  constructor(private readonly opts: ScannerOptions<S>) {}

  /** null when the file can't be opened. */
  async scan(file: string): Promise<ScanResult<S> | null> {
    let fh: FileHandle
    try {
      fh = await open(file, 'r')
    } catch {
      return null
    }
    try {
      const st = await fh.stat()
      const prev = this.kept.get(file)
      if (prev && prev.mark.dev === st.dev && prev.mark.ino === st.ino && prev.mark.size === st.size && prev.mark.mtimeMs === st.mtimeMs) {
        // Unchanged since the last scan: nothing to read, and the kept state is never changed in place.
        this.kept.delete(file)
        this.kept.set(file, prev)
        scanStats.resumed++
        return { state: prev.state, resumed: true }
      }
      const before = prev ? await resumeFrom(fh, st, prev.mark) : null
      const resumed = before !== null
      const state = resumed ? this.opts.clone(prev!.state) : this.opts.create()
      const from = resumed ? prev!.mark.offset : 0
      scanStats[resumed ? 'resumed' : 'full']++
      const end = await readLines(fh, from, before ?? Buffer.alloc(0), (text) => this.opts.line(state, text))
      this.kept.delete(file)
      if (this.opts.recentMs === undefined || Date.now() - st.mtimeMs < this.opts.recentMs) {
        const mark: Mark = { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ...end }
        this.kept.set(file, { mark, state })
        if (this.kept.size > this.opts.max) this.kept.delete(this.kept.keys().next().value!)
      }
      return { state, resumed }
    } catch (e) {
      this.kept.delete(file)
      throw e
    } finally {
      await fh.close()
    }
  }

  /** Forget every kept state (tests). */
  clear() {
    this.kept.clear()
  }
}

/** structuredClone that keeps class instances' prototypes for the given paths (structuredClone drops them). */
export function cloneWith<T extends object>(value: T, protos: [(v: T) => object, object][]): T {
  const copy = structuredClone(value)
  Object.setPrototypeOf(copy, Object.getPrototypeOf(value))
  for (const [get, proto] of protos) Object.setPrototypeOf(get(copy), proto)
  return copy
}
