// One contract for every StorageAdapter: the sync engine must behave the same on any storage.
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FolderStorage, isTransientReadError, ROOT_NAME } from '../src/core/sync/folder-storage.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { isConflictedCopy, StorageError, WriteOnceError, type StorageAdapter } from '../src/core/sync/storage.js'

const bytes = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null)
const until = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  return cond()
}

const stops: (() => void)[] = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
})

const adapters: [string, () => StorageAdapter][] = [
  ['memory', () => new MemoryStorage()],
  ['folder', () => new FolderStorage(mkdtempSync(path.join(os.tmpdir(), 'ads-cloud-')), { rescanMs: 300 })],
]

describe.each(adapters)('StorageAdapter contract: %s', (_kind, make) => {
  it('writes once and reads back', async () => {
    const s = make()
    await s.put('claude/default/blobs/a1', bytes('hello'))
    expect(text(await s.get('claude/default/blobs/a1'))).toBe('hello')
  })

  it('treats an identical put as a no-op and refuses different content', async () => {
    const s = make()
    await s.put('blobs/x', bytes('one'))
    await s.put('blobs/x', bytes('one'))
    await expect(s.put('blobs/x', bytes('two'))).rejects.toBeInstanceOf(WriteOnceError)
    expect(text(await s.get('blobs/x'))).toBe('one')
  })

  it('returns null for missing files', async () => {
    const s = make()
    expect(await s.get('nothing/here')).toBeNull()
    expect(await s.get('meta.json')).toBeNull()
  })

  it('lists recursively under a prefix, with sizes and times', async () => {
    const s = make()
    await s.put('claude/a/blobs/1', bytes('1'))
    await s.put('claude/a/devices/d1.json', bytes('{}'))
    await s.put('claude/ab/blobs/2', bytes('22'))
    await s.replace('meta.json', bytes('{"v":1}'))
    expect((await s.list()).map((e) => e.name)).toEqual(['claude/a/blobs/1', 'claude/a/devices/d1.json', 'claude/ab/blobs/2', 'meta.json'])
    expect((await s.list('claude/a')).map((e) => e.name)).toEqual(['claude/a/blobs/1', 'claude/a/devices/d1.json'])
    expect((await s.list('claude/a/')).map((e) => e.name)).toEqual(['claude/a/blobs/1', 'claude/a/devices/d1.json'])
    expect(await s.list('nope')).toEqual([])
    const [blob] = await s.list('claude/ab')
    expect(blob.size).toBe(2)
    expect(blob.mtimeMs).toBeGreaterThan(0)
  })

  it('replaces own files and removes files', async () => {
    const s = make()
    await s.replace('claude/a/tails/dev-s1', bytes('first'))
    await s.replace('claude/a/tails/dev-s1', bytes('second, longer'))
    expect(text(await s.get('claude/a/tails/dev-s1'))).toBe('second, longer')
    await s.remove('claude/a/tails/dev-s1')
    expect(await s.get('claude/a/tails/dev-s1')).toBeNull()
    await s.remove('claude/a/tails/dev-s1') // missing is fine
    await s.remove('never/existed')
    expect(await s.list()).toEqual([])
  })

  it('rejects unsafe names', async () => {
    const s = make()
    for (const bad of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', 'a/', './a', 'a\\b', 'C:/x', '.ads-tmp-1', 'a/.ads-tmp-2', 'a\0b']) {
      await expect(s.put(bad, bytes('x')), bad).rejects.toBeInstanceOf(StorageError)
      await expect(s.replace(bad, bytes('x')), bad).rejects.toBeInstanceOf(StorageError)
      await expect(s.get(bad), bad).rejects.toBeInstanceOf(StorageError)
      await expect(s.remove(bad), bad).rejects.toBeInstanceOf(StorageError)
    }
    await expect(s.list('../')).rejects.toBeInstanceOf(StorageError)
    expect(await s.list()).toEqual([])
  })

  it('never shows a partly written file', async () => {
    const s = make()
    const big = new Uint8Array(4 * 1024 * 1024).fill(7)
    await s.replace('t/big', bytes('small'))
    const seen = new Set<number>()
    let done = false
    const writes = (async () => {
      for (let i = 0; i < 3; i++) await s.replace('t/big', i % 2 ? bytes('small') : big)
    })().finally(() => (done = true)) // a failed write ends the loop and fails the test below, instead of hanging
    while (!done) {
      const b = await s.get('t/big')
      if (b) seen.add(b.length)
      for (const e of await s.list('t')) expect(e.name).toBe('t/big')
    }
    await writes
    for (const n of seen) expect([5, big.length]).toContain(n)
  }, 30_000) // Windows: a replace can wait for the reader to let go of the file (see renameOver)

  it('tells watchers about changes', async () => {
    const s = make()
    await s.list() // creates the folder root
    let calls = 0
    stops.push(s.watch(() => calls++))
    await new Promise((r) => setTimeout(r, 100))
    await s.put('claude/a/blobs/w1', bytes('w'))
    expect(await until(() => calls > 0, 2000)).toBe(true)
  })
})

describe('isTransientReadError', () => {
  // What Node throws when read() fails with an errno libuv has no name for (EDEADLK: an online-only file that the
  // cloud app couldn't download yet): the code is the "unknown" text, only errno says what it is.
  const unnamed = (errno: number) =>
    Object.assign(new Error(`Unknown system error ${errno}: Unknown system error ${errno}, read`), {
      code: `Unknown system error ${errno}`,
      errno,
      syscall: 'read',
    })

  it('retries EDEADLK even when Node has no name for it', () => {
    expect(isTransientReadError(unnamed(-os.constants.errno.EDEADLK))).toBe(true)
  })
  it('retries named transient errors and timeouts', () => {
    expect(isTransientReadError(Object.assign(new Error('busy'), { code: 'EBUSY' }))).toBe(true)
    expect(isTransientReadError(new DOMException('timed out', 'TimeoutError'))).toBe(true)
  })
  it('does not retry permanent errors', () => {
    expect(isTransientReadError(Object.assign(new Error('denied'), { code: 'EACCES', errno: -os.constants.errno.EACCES }))).toBe(false)
    expect(isTransientReadError(unnamed(-99999))).toBe(false)
  })
})

describe('FolderStorage', () => {
  const setup = () => {
    const cloud = mkdtempSync(path.join(os.tmpdir(), 'ads-cloud-'))
    return { cloud, root: path.join(cloud, ROOT_NAME), s: new FolderStorage(cloud, { rescanMs: 300 }) }
  }

  it('writes only inside <folder>/AgentsDotSync and leaves no temp files', async () => {
    const { cloud, root, s } = setup()
    await s.put('claude/a/blobs/1', bytes('x'))
    await s.replace('meta.json', bytes('{}'))
    expect(readdirSync(cloud)).toEqual([ROOT_NAME])
    expect(readdirSync(root).sort()).toEqual(['claude', 'meta.json'])
    expect(readdirSync(path.join(root, 'claude/a/blobs'))).toEqual(['1'])
  })

  it('ignores temp files and system files left by others', async () => {
    const { root, s } = setup()
    mkdirSync(path.join(root, 'claude/a/blobs'), { recursive: true })
    writeFileSync(path.join(root, 'claude/a/blobs/.ads-tmp-999-abc'), 'partial')
    writeFileSync(path.join(root, '.DS_Store'), '')
    writeFileSync(path.join(root, 'claude/a/blobs/b1'), 'done')
    expect((await s.list()).map((e) => e.name)).toEqual(['claude/a/blobs/b1'])
  })

  it('reports sync-app conflicted copies instead of listing them', async () => {
    const { root, s } = setup()
    mkdirSync(path.join(root, 'claude/a/devices'), { recursive: true })
    for (const n of ['d1.json', 'd1 (1).json', "d1 (Mito's conflicted copy 2026-01-02).json", 'd1 [Conflict].json', 'd1 2.json'])
      writeFileSync(path.join(root, 'claude/a/devices', n), '{}')
    expect((await s.list()).map((e) => e.name)).toEqual(['claude/a/devices/d1.json'])
    expect((await s.conflictedCopies()).sort()).toEqual(
      ["claude/a/devices/d1 (1).json", "claude/a/devices/d1 (Mito's conflicted copy 2026-01-02).json", 'claude/a/devices/d1 2.json', 'claude/a/devices/d1 [Conflict].json'].sort(),
    )
    expect(isConflictedCopy('claude/a/blobs/9f3a0c')).toBe(false)
    expect(isConflictedCopy('settings-abcde23456.json')).toBe(false)
  })

  it('notices files the sync app drops in', async () => {
    const { root, s } = setup()
    await s.list()
    let calls = 0
    stops.push(s.watch(() => calls++))
    await new Promise((r) => setTimeout(r, 100))
    mkdirSync(path.join(root, 'claude/b/blobs'), { recursive: true })
    writeFileSync(path.join(root, 'claude/b/blobs/from-other-device'), 'x')
    expect(await until(() => calls > 0, 2000)).toBe(true)
  })

  it('refuses to follow a symlink out of the root', async () => {
    const { root, s } = setup()
    const outside = mkdtempSync(path.join(os.tmpdir(), 'ads-outside-'))
    mkdirSync(root, { recursive: true })
    symlinkSync(outside, path.join(root, 'claude'))
    await expect(s.put('claude/x', bytes('x'))).rejects.toBeInstanceOf(StorageError)
    await expect(s.replace('claude/x', bytes('x'))).rejects.toBeInstanceOf(StorageError)
    expect(readdirSync(outside)).toEqual([])
    writeFileSync(path.join(outside, 'secret'), 'no')
    await expect(s.get('claude/secret')).rejects.toBeInstanceOf(StorageError)
  })

  it('refuses a root that is a symlink to somewhere else', async () => {
    const cloud = mkdtempSync(path.join(os.tmpdir(), 'ads-cloud-'))
    const outside = mkdtempSync(path.join(os.tmpdir(), 'ads-outside-'))
    symlinkSync(outside, path.join(cloud, ROOT_NAME))
    const s = new FolderStorage(cloud)
    await expect(s.replace('meta.json', bytes('{}'))).rejects.toBeInstanceOf(StorageError)
    expect(readdirSync(outside)).toEqual([])
  })

  it('needs an absolute cloud folder', () => {
    expect(() => new FolderStorage('relative/dir')).toThrow(StorageError)
  })
})
