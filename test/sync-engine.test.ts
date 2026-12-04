// End to end: two temporary homes ("devices" A and B) sharing one in-memory sync folder.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { profileFromDir } from '../src/core/providers/claude/profiles.js'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { WrongSecretError, openBlob, sealBlob } from '../src/core/sync/crypto.js'
import { LockedError, createSyncEngine, type SyncEngine } from '../src/core/sync/engine.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import { unlockWithPassphrase } from '../src/core/sync/keys.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { deviceListName, parseDeviceList } from '../src/core/sync/manifest.js'
import { readMeta } from '../src/core/sync/meta.js'
import type { SettingsIO } from '../src/core/sync/settings-sync.js'
import { type Settings, sanitize } from '../src/core/settings.js'

const SID = '11111111-1111-1111-1111-111111111111'
const SID_B = '22222222-2222-2222-2222-222222222222'
const SID_LIVE = '33333333-3333-3333-3333-333333333333'
const MARKER = 'UNIQUE_TRANSCRIPT_MARKER_7f3a'
const SECRET = 'SUPER_SECRET_CREDENTIAL_VALUE'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-sync-e2e-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const line = (sid: string, cwd: string, text: string) =>
  JSON.stringify({ type: 'user', uuid: text, cwd, sessionId: sid, timestamp: '2026-11-01T10:00:00Z', message: { role: 'user', content: text } }) + '\n'

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** A fake home modelled on test/fixtures/fake-home, with paths under this home. */
function makeHomeA(home: string) {
  const c = path.join(home, '.claude')
  const app = path.join(home, 'Code', 'app')
  const proj = path.join(c, 'projects', encodeProjectPath(app))
  write(path.join(c, 'settings.json'), '{"model":"opus","statusLine":{"command":"~/.claude/statusline.sh"}}\n')
  write(path.join(c, 'CLAUDE.md'), '# A rules\n')
  write(path.join(c, 'skills', 'hello', 'SKILL.md'), '---\nname: hello\n---\nHello skill\n')
  write(path.join(home, 'shared-skills', 'linked', 'SKILL.md'), '---\nname: linked\n---\nLinked skill\n')
  symlinkSync('../../shared-skills/linked', path.join(c, 'skills', 'linked'))
  symlinkSync('../../nowhere', path.join(c, 'skills', 'gone'))
  write(path.join(c, 'plans', 'quiet-fox.md'), '# Quiet fox plan\n')
  write(path.join(c, 'plugins', 'installed_plugins.json'), '{"plugins":{}}\n')
  write(path.join(c, 'plugins', 'cache', 'x', 'a.txt'), 'cached\n')
  write(path.join(c, 'statusline.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(path.join(c, 'statusline.sh'), 0o755)
  let transcript = line(SID, app, `hello ${MARKER}`)
  for (let i = 0; i < 40; i++) transcript += line(SID, app, `message ${i} ${'x'.repeat(30)}`)
  write(path.join(proj, `${SID}.jsonl`), transcript)
  write(path.join(proj, SID, 'subagents', 'agent-a1.jsonl'), line(SID, app, 'sub-agent work'))
  write(path.join(proj, 'memory', 'MEMORY.md'), '- remember this\n')
  write(path.join(c, 'history.jsonl'), JSON.stringify({ display: 'hello', timestamp: 1, project: app, sessionId: SID }) + '\n')
  write(path.join(c, '.credentials.json'), `{"token":"${SECRET}"}`)
  write(path.join(c, 'sessions', '999999.json'), '{"pid":999999}')
  write(path.join(c, 'usage-cache.env'), 'X=1\n')
  write(path.join(c, 'file-history', 'abc', 'x'), 'machine only\n')
  write(
    path.join(home, '.claude.json'),
    JSON.stringify(
      { numStartups: 3, userID: 'A_USER', oauthAccount: { emailAddress: 'a@example.com' }, mcpServers: { demo: { type: 'stdio', command: 'node', args: ['server.js'] } }, projects: { [app]: { allowedTools: ['Bash(npm test)'], hasTrustDialogAccepted: true, mcpServers: {} } } },
      null,
      2,
    ),
  )
}

function makeHomeB(home: string) {
  const c = path.join(home, '.claude')
  const app = path.join(home, 'Code', 'app')
  write(path.join(c, 'projects', encodeProjectPath(app), `${SID_B}.jsonl`), line(SID_B, app, 'B own session'))
  write(path.join(c, 'history.jsonl'), JSON.stringify({ display: 'b prompt', timestamp: 2, project: app, sessionId: SID_B }) + '\n')
  write(path.join(c, '.credentials.json'), '{"token":"B_SECRET"}')
  write(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 9, userID: 'B_USER', mcpServers: { bonly: { command: 'b' } } }))
}

function fakeSettings(): SettingsIO & { current: () => Settings } {
  let s = sanitize({})
  return {
    current: () => s,
    load: async () => s,
    update: async (patch) => {
      const next = structuredClone(s) as unknown as Record<string, Record<string, unknown>>
      for (const [sec, vals] of Object.entries(patch)) for (const [k, v] of Object.entries(vals)) next[sec]![k] = v
      const stamped = sanitize(next)
      for (const [sec, vals] of Object.entries(patch)) for (const k of Object.keys(vals)) stamped._changed[`${sec}.${k}`] = new Date().toISOString()
      s = stamped
      return s
    },
  }
}

interface Dev {
  home: string
  cache: string
  engine: SyncEngine
  settings: ReturnType<typeof fakeSettings>
  live: Set<string>
  profile: () => ReturnType<typeof profileFromDir>
}

const FOLDER = '/virtual/cloud'

function device(name: string, id: string, storage: MemoryStorage, make: (home: string) => void): Dev {
  const home = path.join(tmp, name, 'home')
  const cache = path.join(tmp, name, 'cache')
  mkdirSync(home, { recursive: true })
  make(home)
  const settings = fakeSettings()
  const live = new Set<string>()
  const engine = createSyncEngine({
    home,
    cacheDir: cache,
    storageFor: () => storage,
    keyStore: memoryKeyStore(),
    now: () => Date.now() + 5 * 60_000, // every file looks quiet (ended) unless listed as live
    device: { id, name },
    chunkSize: 512,
    scrypt: { N: 1024 },
    liveIds: async () => live,
    settings,
  })
  return { home, cache, engine, settings, live, profile: () => profileFromDir(path.join(home, '.claude'), home) }
}

async function sync(d: Dev, resolutions: Record<string, string> = {}) {
  const preview = await d.engine.syncPreview({ folder: FOLDER, profiles: [d.profile()] })
  const result = await d.engine.syncApply(preview.id, resolutions)
  return { preview, result }
}

async function allStoredBytes(storage: MemoryStorage): Promise<Buffer> {
  const parts: Buffer[] = []
  for (const e of await storage.list()) parts.push(Buffer.from((await storage.get(e.name))!))
  return Buffer.concat(parts)
}

/** Every file under a folder (relative path → content), links followed. */
function tree(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) tree(p, base, out)
    else out[path.relative(base, p)] = readFileSync(p, 'utf8')
  }
  return out
}

function sessionFiles(d: Dev): Record<string, string> {
  const proj = path.join(d.home, '.claude', 'projects', encodeProjectPath(path.join(d.home, 'Code', 'app')))
  return Object.fromEntries(readdirSync(proj).filter((f) => f.endsWith('.jsonl')).map((f) => [f, readFileSync(path.join(proj, f), 'utf8')]))
}

describe('sync end to end (encrypted)', () => {
  const storage = new MemoryStorage()
  let A: Dev
  let B: Dev
  let recoveryWords: string[] | null = null
  let beforeB: Record<string, string>

  beforeAll(async () => {
    A = device('a', 'aaaaaaaaaa', storage, makeHomeA)
    B = device('b', 'bbbbbbbbbb', storage, makeHomeB)
  })

  it('A sets up encrypted sync and uploads', async () => {
    expect((await A.engine.getStatus(FOLDER)).setUp).toBe(false)
    const setup = await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'correct horse battery' })
    recoveryWords = setup.recoveryWords
    expect(recoveryWords).toHaveLength(24)
    expect((await readMeta(storage))?.encrypted).toBe(true)
    await A.settings.update({ ui: { theme: 'dark' } })

    const { preview, result } = await sync(A)
    expect(preview.downloads).toEqual([])
    const names = preview.uploads.map((u) => u.name)
    expect(names).toContain('settings.json')
    expect(names).toContain('skills/linked/SKILL.md')
    expect(names).toContain(`project:$HOME/Code/app//${SID}.jsonl`)
    expect(names).toContain(`project:$HOME/Code/app//${SID}/subagents/agent-a1.jsonl`)
    expect(names).toContain('project:$HOME/Code/app//memory/MEMORY.md')
    expect(names).toContain('appstate:.claude.json')
    expect(names).toContain('plugins/installed_plugins.json')
    for (const bad of ['.credentials.json', 'sessions/999999.json', 'usage-cache.env', 'plugins/cache/x/a.txt', 'file-history/abc/x', '.claude.json']) expect(names).not.toContain(bad)
    expect(result.profiles[0]!.uploaded).toBeGreaterThan(5)
    expect((await A.engine.getStatus(FOLDER)).lastSync.default).toBeTruthy()
  })

  it('stored files are unreadable without the key, and secrets never leave the machine', async () => {
    const all = await allStoredBytes(storage)
    expect(all.includes(Buffer.from(MARKER))).toBe(false)
    expect(all.includes(Buffer.from(SECRET))).toBe(false)
    expect(all.includes(Buffer.from('Hello skill'))).toBe(false)
    const names = (await storage.list()).map((e) => e.name).join('\n')
    expect(names).not.toMatch(/settings\.json|SKILL|\.jsonl|11111111/)
    const listBytes = (await storage.get(deviceListName('default', 'aaaaaaaaaa')))!
    expect(() => openBlob(listBytes, null)).toThrow()
  })

  it('B needs the passphrase, then gets A\'s setup under its own paths', async () => {
    const st = await B.engine.getStatus(FOLDER)
    expect(st).toMatchObject({ setUp: true, encrypted: true, unlocked: false })
    await expect(B.engine.syncPreview({ folder: FOLDER, profiles: [B.profile()] })).rejects.toBeInstanceOf(LockedError)
    await expect(B.engine.unlock({ folder: FOLDER, passphrase: 'wrong' })).rejects.toBeInstanceOf(WrongSecretError)
    await B.engine.unlock({ folder: FOLDER, passphrase: 'correct horse battery' })
    expect((await B.engine.getStatus(FOLDER)).unlocked).toBe(true)

    beforeB = tree(path.join(B.home, '.claude'))
    const { preview, result } = await sync(B)
    expect(preview.conflicts).toEqual([])
    expect(preview.downloads.map((d) => d.name)).toContain(`project:$HOME/Code/app//${SID}.jsonl`)
    expect(preview.merges.map((m) => m.kind).sort()).toEqual(['appstate', 'history'])
    expect(preview.settings['ui.theme']?.id).toBe('aaaaaaaaaa')

    const c = path.join(B.home, '.claude')
    const bProj = path.join(c, 'projects', encodeProjectPath(path.join(B.home, 'Code', 'app')))
    expect(readFileSync(path.join(bProj, `${SID}.jsonl`), 'utf8')).toBe(readFileSync(path.join(A.home, '.claude', 'projects', encodeProjectPath(path.join(A.home, 'Code', 'app')), `${SID}.jsonl`), 'utf8'))
    expect(existsSync(path.join(bProj, SID, 'subagents', 'agent-a1.jsonl'))).toBe(true)
    expect(readFileSync(path.join(bProj, 'memory', 'MEMORY.md'), 'utf8')).toBe('- remember this\n')
    expect(readFileSync(path.join(c, 'skills', 'linked', 'SKILL.md'), 'utf8')).toContain('Linked skill')
    expect(lstatSync(path.join(c, 'skills', 'linked')).isSymbolicLink()).toBe(false) // stored as files
    expect(readFileSync(path.join(c, 'settings.json'), 'utf8')).toContain('"model":"opus"')
    // Windows has no execute bit (Node reports 0o666 for every file), so only check it elsewhere
    if (process.platform !== 'win32') expect(statSync(path.join(c, 'statusline.sh')).mode & 0o111).toBeTruthy()
    expect(existsSync(path.join(c, 'plugins', 'cache'))).toBe(false)
    expect(B.settings.current().ui.theme).toBe('dark')

    // history: union of both
    const hist = readFileSync(path.join(c, 'history.jsonl'), 'utf8')
    expect(hist).toContain('"hello"')
    expect(hist).toContain('b prompt')

    // .claude.json: merged keys only, everything else kept, project path re-based on B's home
    const cj = JSON.parse(readFileSync(path.join(B.home, '.claude.json'), 'utf8'))
    expect(cj.numStartups).toBe(9)
    expect(cj.userID).toBe('B_USER')
    expect(cj.oauthAccount).toBeUndefined()
    expect(Object.keys(cj.mcpServers).sort()).toEqual(['bonly', 'demo'])
    expect(cj.projects[path.join(B.home, 'Code', 'app')].allowedTools).toEqual(['Bash(npm test)'])
    expect(readFileSync(path.join(B.home, '.claude.json'), 'utf8')).toContain('\n  "numStartups"')

    // backups of what changed; nothing removed
    const r = result.profiles[0]!
    expect(r.backups.some((b) => b.endsWith(path.join('default', 'history.jsonl')))).toBe(true)
    expect(r.backups.some((b) => b.endsWith('.claude.json'))).toBe(true)
    for (const b of r.backups) expect(existsSync(b)).toBe(true)
    const after = tree(c)
    for (const f of Object.keys(beforeB)) expect(after[f], f).toBeDefined()
  })

  it('a second sync on each side is quiet, and A gets B\'s session and MCP server', async () => {
    const a = await sync(A)
    expect(a.preview.downloads.map((d) => d.name)).toEqual([`project:$HOME/Code/app//${SID_B}.jsonl`])
    expect(a.preview.conflicts).toEqual([])
    expect(Object.keys(JSON.parse(readFileSync(path.join(A.home, '.claude.json'), 'utf8')).mcpServers).sort()).toEqual(['bonly', 'demo'])
    const b = await sync(B)
    expect([...b.preview.downloads, ...b.preview.updates, ...b.preview.merges, ...b.preview.conflicts]).toEqual([])
    const a2 = await sync(A)
    expect([...a2.preview.downloads, ...a2.preview.updates, ...a2.preview.merges, ...a2.preview.conflicts, ...a2.preview.uploads]).toEqual([])
  })

  it('edits on both sides: transcripts fork, history merges, config conflicts', async () => {
    const appA = path.join(A.home, 'Code', 'app')
    const appB = path.join(B.home, 'Code', 'app')
    appendFileSync(path.join(A.home, '.claude', 'projects', encodeProjectPath(appA), `${SID}.jsonl`), line(SID, appA, 'continued on A'))
    appendFileSync(path.join(B.home, '.claude', 'projects', encodeProjectPath(appB), `${SID}.jsonl`), line(SID, appA, 'continued on B'))
    writeFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), '# A rules, edited on A\n')
    writeFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), '# edited on B\n')
    appendFileSync(path.join(A.home, '.claude', 'history.jsonl'), JSON.stringify({ display: 'a2', timestamp: 10 }) + '\n')
    appendFileSync(path.join(B.home, '.claude', 'history.jsonl'), JSON.stringify({ display: 'b2', timestamp: 11 }) + '\n')
    // a plain fast-forward on B's own session, made on A
    appendFileSync(path.join(A.home, '.claude', 'projects', encodeProjectPath(appA), `${SID_B}.jsonl`), line(SID_B, appB, 'A continued B session'))

    const a = await sync(A) // nothing new elsewhere: only uploads
    expect([...a.preview.downloads, ...a.preview.updates, ...a.preview.merges, ...a.preview.conflicts]).toEqual([])

    const b = await sync(B)
    expect(b.preview.merges.find((m) => m.kind === 'fork')?.name).toBe(`project:$HOME/Code/app//${SID}.jsonl`)
    expect(b.preview.merges.some((m) => m.kind === 'history')).toBe(true)
    expect(b.preview.updates.find((u) => u.name.endsWith(`${SID_B}.jsonl`))?.kind).toBe('fast-forward')
    const conflict = b.preview.conflicts.find((c) => c.name === 'CLAUDE.md')!
    expect(conflict.options.map((o) => o.source).sort()).toEqual(['aaaaaaaaaa', 'local'])
    // unresolved: nothing written
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# edited on B\n')
    expect(b.result.profiles[0]!.conflictsLeft).toEqual([conflict.id])

    // resolve on the next sync: take A's
    const b2 = await sync(B, { [`default:CLAUDE.md`]: 'aaaaaaaaaa' })
    expect(b2.preview.conflicts.map((c) => c.name)).toEqual(['CLAUDE.md'])
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# A rules, edited on A\n')

    await sync(A)
    const fa = sessionFiles(A)
    const fb = sessionFiles(B)
    expect(Object.keys(fa).sort()).toEqual(Object.keys(fb).sort())
    expect(Object.keys(fa)).toHaveLength(3) // SID, its fork copy, SID_B
    for (const f of Object.keys(fa)) expect(fa[f], f).toBe(fb[f])
    const texts = Object.values(fa).join('')
    expect(texts).toContain('continued on A')
    expect(texts).toContain('continued on B')
    const fork = Object.keys(fa).find((f) => f !== `${SID}.jsonl` && f !== `${SID_B}.jsonl`)!
    expect(fa[fork]).not.toContain(SID)

    const ha = readFileSync(path.join(A.home, '.claude', 'history.jsonl'), 'utf8')
    expect(ha).toBe(readFileSync(path.join(B.home, '.claude', 'history.jsonl'), 'utf8'))
    expect(ha).toContain('a2')
    expect(ha).toContain('b2')
    expect(readFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# A rules, edited on A\n')

    // all settle
    const quiet = await sync(B)
    expect([...quiet.preview.downloads, ...quiet.preview.updates, ...quiet.preview.merges, ...quiet.preview.conflicts]).toEqual([])
  })

  it('an open session on A is listed in use and not written on B', async () => {
    const appA = path.join(A.home, 'Code', 'app')
    write(path.join(A.home, '.claude', 'projects', encodeProjectPath(appA), `${SID_LIVE}.jsonl`), line(SID_LIVE, appA, 'still typing'))
    A.live.add(SID_LIVE)
    await sync(A)
    const list = parseDeviceList(JSON.parse(openBlob((await storage.get(deviceListName('default', 'aaaaaaaaaa')))!, (await keyOf(A))).toString()))
    expect(list.inUse).toContain(`project:$HOME/Code/app//${SID_LIVE}.jsonl`)
    const b = await sync(B)
    expect(b.preview.skipped).toContainEqual(expect.objectContaining({ name: `project:$HOME/Code/app//${SID_LIVE}.jsonl`, reason: 'in-use' }))
    expect(sessionFiles(B)[`${SID_LIVE}.jsonl`]).toBeUndefined()
    // once it has ended, B gets it
    A.live.delete(SID_LIVE)
    await sync(A)
    await sync(B)
    expect(sessionFiles(B)[`${SID_LIVE}.jsonl`]).toContain('still typing')
  })

  it('deletes don\'t spread', async () => {
    rmSync(path.join(A.home, '.claude', 'plans', 'quiet-fox.md'))
    await sync(A)
    const b = await sync(B)
    expect(existsSync(path.join(B.home, '.claude', 'plans', 'quiet-fox.md'))).toBe(true)
    expect([...b.preview.downloads, ...b.preview.updates]).toEqual([])
    const a = await sync(A) // and it doesn't come back to A either
    expect(a.preview.downloads).toEqual([])
    expect(existsSync(path.join(A.home, '.claude', 'plans', 'quiet-fox.md'))).toBe(false)
  })

  it('reports unreadable device lists and a second machine using this device id', async () => {
    await storage.replace(deviceListName('default', 'cccccccccc'), Buffer.from('not a list'))
    await storage.replace(deviceListName('default', 'aaaaaaaaaa'), sealBlob(JSON.stringify({ v: 1, device: { id: 'aaaaaaaaaa', name: 'clone' }, updatedAt: '', files: {}, inUse: [] }), await keyOf(A)))
    const p = await A.engine.syncPreview({ folder: FOLDER, profiles: [A.profile()] })
    expect(p.errors.map((e) => e.deviceId)).toContain('cccccccccc')
    expect(p.duplicateDevice).toBe(true)
    const devices = await A.engine.listDevices({ folder: FOLDER })
    expect(devices.map((d) => d.id).sort()).toEqual(['aaaaaaaaaa', 'bbbbbbbbbb'])
    expect(devices[0]!.self).toBe(true)
    await storage.remove(deviceListName('default', 'cccccccccc'))
  })

  it('recovery words unlock a third device', async () => {
    const C = device('c', 'cccccccccc', storage, () => {})
    await C.engine.unlock({ folder: FOLDER, recoveryWords: recoveryWords! })
    expect((await C.engine.getStatus(FOLDER)).unlocked).toBe(true)
  })

  /** The data key, unwrapped into a scratch key store (the engines keep theirs to themselves). */
  async function keyOf(_d: Dev) {
    return unlockWithPassphrase(storage, 'correct horse battery', memoryKeyStore(), (await readMeta(storage))!.folderId)
  }
})

describe('sync end to end (plain)', () => {
  it('works without encryption; secrets still never uploaded', async () => {
    const storage = new MemoryStorage()
    const A = device('pa', 'dddddddddd', storage, makeHomeA)
    const B = device('pb', 'eeeeeeeeee', storage, makeHomeB)
    const setup = await A.engine.setupCloud({ folder: FOLDER, encrypt: false })
    expect(setup.recoveryWords).toBeNull()
    await sync(A)
    const list = parseDeviceList(JSON.parse(openBlob((await storage.get(deviceListName('default', 'dddddddddd')))!, null).toString()))
    expect(Object.keys(list.files)).toContain(`project:$HOME/Code/app//${SID}.jsonl`)
    expect(Object.keys(list.files).some((n) => n.includes('credentials'))).toBe(false)
    expect((await B.engine.getStatus(FOLDER)).unlocked).toBe(true)
    await sync(B)
    expect(sessionFiles(B)[`${SID}.jsonl`]).toContain(MARKER)
    // in plain mode content is only compressed; the secret never got there in the first place
    const all = await allStoredBytes(storage)
    for (const e of await storage.list()) {
      if (!e.name.includes('/blobs/')) continue
      expect(openBlob((await storage.get(e.name))!, null).includes(Buffer.from(SECRET))).toBe(false)
    }
    expect(all.length).toBeGreaterThan(0)
  })
})
