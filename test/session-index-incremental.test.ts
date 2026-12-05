// The session index parses a growing transcript only where it grew. These tests grow transcripts (main files and
// sub-agent files, in random chunks that split lines mid-way, with streamed replies repeating a message id with new
// usage, and with truncated / rewritten / replaced files) and check after every step that the incrementally kept
// index is exactly what a fresh full parse gives.

import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Profile } from '../src/core/provider.js'

type Sessions = typeof import('../src/core/providers/claude/sessions.js')
type Scan = typeof import('../src/core/providers/claude/jsonl-scan.js')

const FIXTURES = path.join(import.meta.dirname, 'fixtures')

/** A seeded random number generator (mulberry32), so a failure can be replayed. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Fresh copies of the session modules, with their own in-memory index and parse state. */
async function freshModules(): Promise<{ sessions: Sessions; scan: Scan }> {
  vi.resetModules()
  return { sessions: await import('../src/core/providers/claude/sessions.js'), scan: await import('../src/core/providers/claude/jsonl-scan.js') }
}

/** The whole index as saved: every session's entry (summary, usage, tools, plans, agents, cost by command…). */
async function indexOf(sessions: Sessions, profile: Profile, cacheDir: string): Promise<unknown> {
  const saved = process.env.ADS_CACHE_DIR
  process.env.ADS_CACHE_DIR = cacheDir
  try {
    await sessions.usageEntries(profile)
  } finally {
    process.env.ADS_CACHE_DIR = saved
  }
  const file = readdirSync(cacheDir).find((f) => f.startsWith('claude-sessions-'))!
  return (JSON.parse(readFileSync(path.join(cacheDir, file), 'utf8')) as { data: unknown }).data
}

/** Full parse of the profile as it is now, in fresh modules with an empty cache. */
async function fullIndex(profile: Profile): Promise<unknown> {
  const { sessions } = await freshModules()
  return indexOf(sessions, profile, mkdtempSync(path.join(os.tmpdir(), 'ads-full-')))
}

/** Assistant lines that repeat an earlier reply's message id with different usage, as streamed replies do. */
function restreamed(lines: string[], random: () => number): string[] {
  const out: string[] = []
  for (const line of lines) {
    try {
      const r = JSON.parse(line)
      if (r?.type !== 'assistant' || !r.message?.id || !r.message.usage || random() > 0.5) continue
      r.message.usage = { ...r.message.usage, output_tokens: (r.message.usage.output_tokens ?? 0) + 1000, input_tokens: (r.message.usage.input_tokens ?? 0) + 7 }
      out.push(JSON.stringify(r))
    } catch {
      // not JSON
    }
  }
  return out
}

interface Growing {
  file: string
  target: Buffer // everything this file will hold
  written: number
}

/** A temp profile with the fixture's projects, every transcript empty at first and grown later. Other files are copied. */
function stage(fixtureRoot: string, random: () => number): { profile: Profile; growing: Growing[] } {
  const root = path.join(mkdtempSync(path.join(os.tmpdir(), 'ads-grow-')), '.claude')
  cpSync(fixtureRoot, root, { recursive: true })
  const growing: Growing[] = []
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name)
      if (d.isDirectory()) walk(full)
      else if (d.name.endsWith('.jsonl')) {
        const lines = readFileSync(full, 'utf8').split('\n').filter(Boolean)
        // Mix streamed repeats in after the reply they repeat, so usage must still count each id once.
        const mixed: string[] = []
        for (const l of lines) mixed.push(l, ...restreamed([l], random))
        growing.push({ file: full, target: Buffer.from(mixed.map((l) => `${l}\n`).join('')), written: 0 })
        writeFileSync(full, '')
      }
    }
  }
  walk(path.join(root, 'projects'))
  return { profile: { id: 'test', name: 'Test', root, appStateFile: null, isDefault: false }, growing }
}

// Files get distinct, increasing mtimes some minutes in the past: recent enough that parse state is kept, old enough
// that no sub-agent counts as running (which depends on the clock, not the file).
let clock = Date.now() - 10 * 60_000
function touch(file: string) {
  clock += 1000
  utimesSync(file, new Date(clock), new Date(clock))
}

async function growAndCompare(fixtureRoot: string, seed: number) {
  const random = rng(seed)
  const { profile, growing } = stage(fixtureRoot, random)
  for (const g of growing) touch(g.file)
  const inc = await freshModules()
  const incCache = mkdtempSync(path.join(os.tmpdir(), 'ads-inc-'))
  let steps = 0
  while (growing.some((g) => g.written < g.target.length)) {
    // Grow one or a few files by a random number of bytes (often splitting a line, sometimes a UTF-8 character).
    const open = growing.filter((g) => g.written < g.target.length)
    for (const g of open.filter(() => random() < 0.6).concat(open[Math.floor(random() * open.length)])) {
      if (g.written >= g.target.length) continue
      const n = Math.max(1, Math.floor(random() ** 2 * 6000))
      const next = Math.min(g.target.length, g.written + n)
      appendFileSync(g.file, g.target.subarray(g.written, next))
      g.written = next
      touch(g.file)
    }
    expect(await indexOf(inc.sessions, profile, incCache)).toEqual(await fullIndex(profile))
    steps++
  }
  expect(steps).toBeGreaterThan(3)
  expect(inc.scan.scanStats.resumed).toBeGreaterThan(0)
  return { profile, growing, inc, incCache }
}

const fixtureRoots = ['fake-home', 'commands-home'].map((f) => path.join(FIXTURES, f, '.claude'))

describe('incremental session index', () => {
  for (const root of fixtureRoots) {
    for (const seed of [1, 2, 3]) {
      it(`equals a full parse at every step while ${path.basename(path.dirname(root))} transcripts grow (seed ${seed})`, async () => {
        await growAndCompare(root, seed)
      }, 60_000)
    }
  }

  it('parses again from the start when a transcript is truncated, rewritten or replaced', async () => {
    const { profile, growing, inc, incCache } = await growAndCompare(fixtureRoots[0], 7)
    const main = growing.filter((g) => !g.file.includes(`${path.sep}subagents${path.sep}`)).sort((a, b) => b.target.length - a.target.length)[0]
    const lines = main.target.toString('utf8').split('\n').filter(Boolean)
    const check = async () => expect(await indexOf(inc.sessions, profile, incCache)).toEqual(await fullIndex(profile))

    // Truncated (shorter than what was parsed).
    writeFileSync(main.file, lines.slice(0, Math.ceil(lines.length / 2)).map((l) => `${l}\n`).join(''))
    touch(main.file)
    await check()

    // Rewritten in place, longer than before, with a different prefix (as compaction might).
    writeFileSync(main.file, [...lines.slice(1), ...lines.slice(0, 1)].map((l) => `${l}\n`).join(''))
    touch(main.file)
    await check()

    // Same bytes up to the old end but the earlier part changed within the checked tail (last line edited).
    const edited = [...lines.slice(0, -1), lines.at(-1)!.replace(/"timestamp":"[^"]*"/, '"timestamp":"2020-01-01T00:00:00.000Z"')]
    writeFileSync(main.file, edited.map((l) => `${l}\n`).join(''))
    touch(main.file)
    await check()
    appendFileSync(main.file, `${lines[0]}\n`)
    touch(main.file)
    await check()

    // Replaced by a new file (another inode), e.g. sync writing a fresh copy and renaming it over.
    const tmp = `${main.file}.new`
    writeFileSync(tmp, readFileSync(main.file))
    appendFileSync(tmp, lines.slice(0, 3).map((l) => `${l}\n`).join(''))
    renameSync(tmp, main.file)
    touch(main.file)
    await check()

    // A sub-agent transcript emptied, then a new sub-agent appearing.
    const sub = growing.find((g) => g.file.includes(`${path.sep}subagents${path.sep}`))!
    writeFileSync(sub.file, '')
    touch(sub.file)
    await check()
    const extra = path.join(path.dirname(sub.file), 'agent-a0000000000000099.jsonl')
    writeFileSync(extra, sub.target.subarray(0, Math.floor(sub.target.length / 2)))
    touch(extra)
    await check()
  }, 60_000)

  it('treats a complete last line without its newline like a full read, and resumes correctly', async () => {
    const { profile, growing, inc, incCache } = await growAndCompare(fixtureRoots[1], 11)
    const main = growing.find((g) => !g.file.includes(`${path.sep}subagents${path.sep}`))!
    const lines = main.target.toString('utf8').split('\n').filter(Boolean)
    const check = async () => expect(await indexOf(inc.sessions, profile, incCache)).toEqual(await fullIndex(profile))
    for (const l of restreamed(lines, () => 0).slice(0, 3)) {
      appendFileSync(main.file, l) // complete JSON, no newline yet
      touch(main.file)
      await check()
      appendFileSync(main.file, '\r\n')
      touch(main.file)
      await check()
    }
    // A line that continues past what looked complete: a full read sees one damaged line.
    appendFileSync(main.file, lines[0])
    touch(main.file)
    await check()
    appendFileSync(main.file, ' trailing\n')
    touch(main.file)
    await check()
  }, 60_000)

  it('reads only the appended bytes of a large growing transcript', async () => {
    const { profile, growing, inc, incCache } = await growAndCompare(fixtureRoots[0], 5)
    const main = growing.filter((g) => !g.file.includes(`${path.sep}subagents${path.sep}`)).sort((a, b) => b.target.length - a.target.length)[0]
    const lines = main.target.toString('utf8').split('\n').filter(Boolean)
    for (let i = 0; i < 20; i++) appendFileSync(main.file, lines.map((l) => `${l}\n`).join(''))
    touch(main.file)
    await indexOf(inc.sessions, profile, incCache)
    const before = inc.scan.scanStats.bytes
    appendFileSync(main.file, `${lines[0]}\n`)
    touch(main.file)
    await indexOf(inc.sessions, profile, incCache)
    // The appended line, read once by the index and once by the agents scan (plus nothing else of that file).
    expect(inc.scan.scanStats.bytes - before).toBeLessThan(statSync(main.file).size / 10)
    expect(await indexOf(inc.sessions, profile, incCache)).toEqual(await fullIndex(profile))
  }, 60_000)
})

describe('JsonlScanner', () => {
  it('resumes, re-reads a half-written line once complete, and starts over on a new file', async () => {
    const { scan } = await freshModules()
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ads-scan-'))
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'a.jsonl')
    const s = new scan.JsonlScanner<string[]>({ create: () => [], clone: (a) => [...a], line: (a, t) => void a.push(t), max: 4 })
    writeFileSync(file, '{"a":1}\n{"b":')
    expect(await s.scan(file)).toEqual({ state: ['{"a":1}'], resumed: false })
    appendFileSync(file, '2}\n{"c":"é')
    expect(await s.scan(file)).toEqual({ state: ['{"a":1}', '{"b":2}'], resumed: true })
    appendFileSync(file, '"}\n')
    expect(await s.scan(file)).toEqual({ state: ['{"a":1}', '{"b":2}', '{"c":"é"}'], resumed: true })
    writeFileSync(`${file}.x`, '{"z":0}\n')
    renameSync(`${file}.x`, file)
    expect(await s.scan(file)).toEqual({ state: ['{"z":0}'], resumed: false })
    expect(await s.scan(path.join(dir, 'missing.jsonl'))).toBeNull()
  })
})
