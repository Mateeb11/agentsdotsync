// Shared by sync-m5*.test.ts and sync-live*.test.ts: temporary homes ("devices") sharing one in-memory sync folder,
// with an injectable clock. Never touches the real ~/.claude, keychain or a real cloud folder.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll } from 'vitest'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { profileFromDir } from '../src/core/providers/claude/profiles.js'
import { type EngineOptions, type SyncEngine, createSyncEngine } from '../src/core/sync/engine.js'
import { type KeyStore, memoryKeyStore } from '../src/core/sync/keychain.js'
import type { MemoryStorage } from '../src/core/sync/memory.js'

export const SID = '11111111-1111-1111-1111-111111111111'
export const SID_B = '22222222-2222-2222-2222-222222222222'
export const SID_LIVE = '33333333-3333-3333-3333-333333333333'
export const MARKER = 'UNIQUE_TRANSCRIPT_MARKER_7f3a'
export const FOLDER = '/virtual/cloud'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-sync-m5-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

export const line = (sid: string, cwd: string, text: string) =>
  JSON.stringify({ type: 'user', uuid: text, cwd, sessionId: sid, timestamp: '2026-11-01T10:00:00Z', message: { role: 'user', content: text } }) + '\n'

export function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

export const appDir = (home: string) => path.join(home, 'Code', 'app')
export const projDir = (home: string) => path.join(home, '.claude', 'projects', encodeProjectPath(appDir(home)))

export function makeHomeA(home: string) {
  const c = path.join(home, '.claude')
  write(path.join(c, 'settings.json'), '{"model":"opus"}\n')
  write(path.join(c, 'CLAUDE.md'), '# A rules\n')
  write(path.join(c, 'skills', 'hello', 'SKILL.md'), '---\nname: hello\n---\nHello skill\n')
  let transcript = line(SID, appDir(home), `hello ${MARKER}`)
  for (let i = 0; i < 40; i++) transcript += line(SID, appDir(home), `message ${i} ${'x'.repeat(30)}`)
  write(path.join(projDir(home), `${SID}.jsonl`), transcript)
  write(path.join(c, 'history.jsonl'), JSON.stringify({ display: 'hello', timestamp: 1, project: appDir(home), sessionId: SID }) + '\n')
  write(path.join(home, '.claude.json'), JSON.stringify({ userID: 'A', mcpServers: { demo: { command: 'node' } } }))
}

export function makeHomeB(home: string) {
  const c = path.join(home, '.claude')
  write(path.join(projDir(home), `${SID_B}.jsonl`), line(SID_B, appDir(home), 'B own session'))
  write(path.join(c, 'history.jsonl'), JSON.stringify({ display: 'b prompt', timestamp: 2, project: appDir(home), sessionId: SID_B }) + '\n')
  write(path.join(home, '.claude.json'), JSON.stringify({ userID: 'B', mcpServers: { bonly: { command: 'b' } } }))
}

export interface Dev {
  id: string
  home: string
  cache: string
  engine: SyncEngine
  keys: KeyStore & { size(): number }
  live: Set<string>
  clock: { t: number }
  hook: { fn: NonNullable<NonNullable<EngineOptions['hooks']>['migrate']> | null }
  profile: () => ReturnType<typeof profileFromDir>
}

let n = 0

export function device(name: string, id: string, storage: MemoryStorage, make: (home: string) => void, extra: Partial<EngineOptions> = {}): Dev {
  const dir = path.join(tmp, `${name}-${n++}`)
  const home = path.join(dir, 'home')
  const cache = path.join(dir, 'cache')
  mkdirSync(home, { recursive: true })
  make(home)
  const live = new Set<string>()
  const clock = { t: Date.now() + 5 * 60_000 } // every file looks quiet (ended) unless listed as live
  const keys = memoryKeyStore()
  const hook: Dev['hook'] = { fn: null }
  const engine = createSyncEngine({
    home,
    cacheDir: cache,
    storageFor: () => storage,
    keyStore: keys,
    now: () => clock.t,
    device: { id, name },
    chunkSize: 512,
    scrypt: { N: 1024 },
    liveIds: async () => live,
    settings: null,
    cleanupGraceMs: 0,
    hooks: { migrate: async (step, info) => hook.fn?.(step, info) },
    ...extra,
  })
  return { id, home, cache, engine, keys, live, clock, hook, profile: () => profileFromDir(path.join(home, '.claude'), home) }
}

export async function sync(d: Dev, resolutions: Record<string, string> = {}) {
  const preview = await d.engine.syncPreview({ folder: FOLDER, profiles: [d.profile()] })
  const result = await d.engine.syncApply(preview.id, resolutions)
  return { preview, result }
}

export async function allStored(storage: MemoryStorage): Promise<{ name: string; bytes: Buffer }[]> {
  const out: { name: string; bytes: Buffer }[] = []
  for (const e of await storage.list()) out.push({ name: e.name, bytes: Buffer.from((await storage.get(e.name))!) })
  return out
}

export const blobNames = async (storage: MemoryStorage) => (await storage.list()).map((e) => e.name).filter((x) => x.includes('/blobs/'))

/** Every file under a folder (relative path → content + mtime). */
export function tree(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e)
    const st = statSync(p)
    if (st.isDirectory()) tree(p, base, out)
    else out[path.relative(base, p)] = `${st.mtimeMs}:${readFileSync(p, 'utf8')}`
  }
  return out
}

export function sessionFiles(d: Dev): Record<string, string> {
  return Object.fromEntries(readdirSync(projDir(d.home)).filter((f) => f.endsWith('.jsonl')).map((f) => [f, readFileSync(path.join(projDir(d.home), f), 'utf8')]))
}
