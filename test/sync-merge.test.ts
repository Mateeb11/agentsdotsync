import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/core/sync/chunks.js'
import type { FileEntry } from '../src/core/sync/manifest.js'
import { type LocalVersion, type RemoteVersion, decide, forkSessionId, mergeAppState, mergeHistory, mergeSession, rewriteSessionId } from '../src/core/sync/merge.js'
import { APPSTATE_NAME, fromLogical, isSafeRel, sessionIdOf, templateHome, toLogical, untemplateHome, withSessionId } from '../src/core/sync/paths.js'
import { appStateSubset } from '../src/core/sync/scan.js'
import { followsYouKeys, mergeSettingsValues, type SettingsFile, validSetting } from '../src/core/sync/settings-sync.js'
import { sanitize } from '../src/core/settings.js'

const H = (s: string) => sha256(s)
const local = (content: string, extra: Partial<LocalVersion> = {}): LocalVersion => ({ sha256: H(content), size: content.length, mtimeMs: 1000, inUse: false, ...extra })
const entry = (content: string, mtimeMs = 2000): FileEntry => ({ kind: 'blob', blob: H('b' + content), sha256: H(content), size: content.length, mtimeMs })
const remote = (content: string, id = 'bbbbbbbbbb', extra: Partial<RemoteVersion> = {}): RemoteVersion => ({ device: { id, name: `dev-${id}` }, entry: entry(content), inUse: false, ...extra })
const never = () => undefined

describe('decide (three-way)', () => {
  it('unchanged → nothing; one side changed → take it', () => {
    expect(decide('settings.json', local('a'), H('a'), [remote('a')], never)).toEqual({ type: 'none' })
    expect(decide('settings.json', local('b'), H('a'), [remote('a')], never)).toEqual({ type: 'upload' })
    expect(decide('settings.json', local('a'), H('a'), [remote('c')], never)).toMatchObject({ type: 'take', replaces: true })
    expect(decide('settings.json', undefined, undefined, [remote('c')], never)).toMatchObject({ type: 'take', replaces: false })
  })

  it('a device still listing the version we saw last time is not a change', () => {
    // C hasn't synced since we saw "old" from it; our base is newer
    expect(decide('settings.json', local('new'), H('new'), [remote('old', 'cccccccccc')], () => H('old'))).toEqual({ type: 'none' })
  })

  it('config changed on both sides → conflict, newest pre-selected', () => {
    const d = decide('CLAUDE.md', local('mine', { mtimeMs: 5000 }), H('base'), [remote('theirs')], never)
    expect(d).toMatchObject({ type: 'conflict', selected: 'local' })
    if (d.type !== 'conflict') throw new Error()
    expect(d.options.map((o) => o.source)).toEqual(['local', 'bbbbbbbbbb'])
    const d2 = decide('CLAUDE.md', local('mine', { mtimeMs: 1 }), H('base'), [remote('theirs')], never)
    expect(d2).toMatchObject({ type: 'conflict', selected: 'bbbbbbbbbb' })
  })

  it('deletes never spread: a file deleted here stays deleted unless changed elsewhere', () => {
    expect(decide('plans/a.md', undefined, H('a'), [remote('a')], never)).toEqual({ type: 'none' })
    expect(decide('plans/a.md', undefined, H('a'), [remote('a2')], never)).toMatchObject({ type: 'take' })
    // another device not listing a file never removes ours
    expect(decide('plans/a.md', local('a'), H('a'), [], never)).toEqual({ type: 'none' })
  })

  it('skips files in use on another device, and open sessions here', () => {
    const t = 'project:$HOME/app//11111111-1111-1111-1111-111111111111.jsonl'
    expect(decide(t, undefined, undefined, [remote('x', 'bbbbbbbbbb', { inUse: true })], never)).toMatchObject({ type: 'skip', reason: 'in-use' })
    expect(decide('settings.json', local('a', { inUse: true }), H('a'), [remote('b')], never)).toMatchObject({ type: 'skip', reason: 'not-ended' })
  })

  it('transcripts, history and .claude.json need content when both exist', () => {
    const t = 'project:$HOME/app//11111111-1111-1111-1111-111111111111.jsonl'
    expect(decide(t, local('a'), H('a'), [remote('ab')], never)).toMatchObject({ type: 'bytes', kind: 'session' })
    expect(decide('history.jsonl', local('a'), H('a'), [remote('b')], never)).toMatchObject({ type: 'bytes', kind: 'history' })
    expect(decide(APPSTATE_NAME, local('a'), H('a'), [remote('b')], never)).toMatchObject({ type: 'bytes', kind: 'appstate' })
    expect(decide(t, undefined, undefined, [remote('a'), remote('abc', 'cccccccccc')], never)).toMatchObject({ type: 'take', from: { device: { id: 'cccccccccc' } } })
  })
})

describe('sessions', () => {
  const sid = '11111111-1111-1111-1111-111111111111'
  const line = (t: string) => JSON.stringify({ type: 'user', sessionId: sid, text: t }) + '\n'
  const base = Buffer.from(line('one') + line('two'))

  it('fast-forwards either way', () => {
    const more = Buffer.concat([base, Buffer.from(line('three'))])
    expect(mergeSession(base, more, sid)).toEqual({ type: 'take-remote' })
    expect(mergeSession(more, base, sid)).toEqual({ type: 'keep-local' })
    expect(mergeSession(base, Buffer.from(base), sid)).toEqual({ type: 'same' })
  })

  it('fork keeps both; the same copy gets the same new id on both devices', () => {
    const a = Buffer.concat([base, Buffer.from(line('from A'))])
    const b = Buffer.concat([base, Buffer.from(line('from B'))])
    const onA = mergeSession(a, b, sid)
    const onB = mergeSession(b, a, sid)
    if (onA.type !== 'fork' || onB.type !== 'fork') throw new Error('expected forks')
    expect(onA.localKeepsId).toBe(!onB.localKeepsId)
    expect(onA.forkId).toBe(onB.forkId)
    expect(onA.forkBytes.equals(onB.forkBytes)).toBe(true)
    expect(onA.forkId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const text = onA.forkBytes.toString()
    expect(text).not.toContain(sid)
    expect(text.split('\n').filter(Boolean).every((l) => JSON.parse(l).sessionId === onA.forkId)).toBe(true)
    expect(forkSessionId(sid, 'x')).toBe(forkSessionId(sid, 'x'))
  })

  it('rewrites only sessionId fields', () => {
    const src = Buffer.from(`{"sessionId":"${sid}","text":"mentions ${sid}"}\n{"sessionId": "${sid}"}\n`)
    const out = rewriteSessionId(src, sid, 'new-id').toString()
    expect(out).toBe(`{"sessionId":"new-id","text":"mentions ${sid}"}\n{"sessionId": "new-id"}\n`)
  })

  it('logical names map back with a new session id', () => {
    const n = `project:$HOME/Code/app//${sid}.jsonl`
    expect(sessionIdOf(n)).toBe(sid)
    expect(withSessionId(n, 'abc')).toBe('project:$HOME/Code/app//abc.jsonl')
  })
})

describe('history.jsonl', () => {
  it('union of lines, deduplicated, sorted by time, the same on every device', () => {
    const a = '{"display":"a","timestamp":1}\n{"display":"c","timestamp":3}\n'
    const b = '{"display":"b","timestamp":2}\n{"display":"a","timestamp":1}\n{"display":"d","timestamp":4}\n'
    const ab = mergeHistory([Buffer.from(a), Buffer.from(b)]).toString()
    expect(ab.split('\n').filter(Boolean).map((l) => JSON.parse(l).display)).toEqual(['a', 'b', 'c', 'd'])
    expect(mergeHistory([Buffer.from(b), Buffer.from(a)]).toString()).toBe(ab)
  })
})

describe('.claude.json', () => {
  const home = '/Users/a'
  const sub = (j: unknown) => appStateSubset(j, home)

  it('takes only MCP servers and per-project MCP servers / allowed tools, with $HOME paths', () => {
    const s = sub({ userID: 'x', oauthAccount: { a: 1 }, mcpServers: { m: { command: 'x' } }, projects: { '/Users/a/Code/p': { allowedTools: ['Bash'], hasTrustDialogAccepted: true, mcpServers: {} }, '/Users/a/empty': { allowedTools: [] } } })
    expect(s).toEqual({ mcpServers: { m: { command: 'x' } }, projects: { '$HOME/Code/p': { allowedTools: ['Bash'] } } })
  })

  it('merges by name, three-way; removals do not spread', () => {
    const base = sub({ mcpServers: { a: { v: 1 }, gone: { v: 1 } } })
    const mine = sub({ mcpServers: { a: { v: 1 }, mine: { v: 1 } } }) // removed "gone", added "mine"
    const theirs = sub({ mcpServers: { a: { v: 2 }, gone: { v: 1 }, theirs: { v: 1 } }, projects: { '/Users/a/p': { allowedTools: ['Read'] } } })
    const m = mergeAppState(base, mine, theirs, 1, 2)
    expect(m.mcpServers).toEqual({ a: { v: 2 }, mine: { v: 1 }, theirs: { v: 1 } })
    expect(m.projects).toEqual({ '$HOME/p': { allowedTools: ['Read'] } })
    // both changed the same server: the newer file wins
    const both = mergeAppState(base, sub({ mcpServers: { a: { v: 3 } } }), sub({ mcpServers: { a: { v: 4 } } }), 10, 5)
    expect(both.mcpServers.a).toEqual({ v: 3 })
  })
})

describe('paths', () => {
  it('templates home and re-encodes project folders per machine', () => {
    expect(templateHome('/Users/a/Code/app', '/Users/a')).toBe('$HOME/Code/app')
    expect(templateHome('/opt/x', '/Users/a')).toBe('/opt/x')
    expect(untemplateHome('$HOME/Code/app', '/home/b')).toBe('/home/b/Code/app')
    const name = toLogical('projects/-Users-a-Code-app/s.jsonl', '/Users/a', new Map([['-Users-a-Code-app', '/Users/a/Code/app']]))
    expect(name).toBe('project:$HOME/Code/app//s.jsonl')
    expect(fromLogical(name, '/home/b')).toBe('projects/-home-b-Code-app/s.jsonl')
    expect(toLogical('projects/-x/memory/M.md', '/Users/a', new Map())).toBe('projectdir:-x//memory/M.md')
    expect(fromLogical('projectdir:-x//memory/M.md', '/home/b')).toBe('projects/-x/memory/M.md')
    // the same name on a Windows machine: local separators come from that home, not from the OS running this
    expect(untemplateHome('$HOME/Code/app', 'C:\\Users\\b')).toBe('C:\\Users\\b\\Code\\app')
    expect(fromLogical(name, 'C:\\Users\\b')).toBe('projects/C--Users-b-Code-app/s.jsonl')
    expect(templateHome('C:\\Users\\b\\Code\\app', 'C:\\Users\\b')).toBe('$HOME/Code/app')
    expect(untemplateHome('D:/work/x', 'C:\\Users\\b')).toBe('D:\\work\\x')
    expect(untemplateHome('/opt/x', '/home/b')).toBe('/opt/x')
  })

  it('refuses names that would write outside the profile or into secret / machine files', () => {
    for (const bad of ['../x', '/etc/passwd', 'skills/../../x', '.credentials.json', 'sessions/1.json', 'plugins/cache/x', '.claude.json', 'projectdir:../..//x.jsonl', 'project:$HOME//../../x.jsonl', 'a\\b']) {
      expect(fromLogical(bad, '/home/b'), bad).toBeNull()
    }
    expect(isSafeRel('skills/x/SKILL.md')).toBe(true)
    expect(isSafeRel('plugins/installed_plugins.json')).toBe(true)
  })
})

describe('settings merge', () => {
  const file = (values: Record<string, unknown>, changed: Record<string, string>, id = 'cccccccccc'): SettingsFile => ({ v: 1, device: { id, name: id }, updatedAt: '', values, changed })

  it('uploads only follows-you settings', () => {
    const keys = followsYouKeys()
    expect(keys).toContain('ui.theme')
    for (const k of ['openIn.custom', 'profiles.extraFolders', 'privacy.safeEnvNames', 'cloud.folder', 'cloud.deviceName', 'general.port', 'cloud.mode']) expect(keys).not.toContain(k)
  })

  it('newest wins; hostile or invalid values are ignored', () => {
    const local = sanitize({ ui: { theme: 'light' }, _changed: { 'ui.theme': '2026-01-01T00:00:00Z', 'general.clock': '2026-06-01T00:00:00Z' } })
    const t = '2026-03-01T00:00:00Z'
    const { patch, from } = mergeSettingsValues(local, [
      file(
        {
          'ui.theme': 'dark', // newer → taken
          'general.clock': '24h', // older than ours → ignored
          'warnings.planLimit': 5000, // invalid → ignored
          'openIn.custom': [{ id: 'x', label: 'x', kind: 'terminal', command: '/bin/evil', args: [] }], // file-only → ignored
          'privacy.safeEnvNames': ['AWS_SECRET'], // file-only → ignored
          'cloud.folder': '/tmp/elsewhere', // this machine → ignored
          'sessions.previewRows': 9,
        },
        { 'ui.theme': t, 'general.clock': t, 'warnings.planLimit': t, 'openIn.custom': t, 'privacy.safeEnvNames': t, 'cloud.folder': t, 'sessions.previewRows': t },
      ),
    ])
    expect(patch).toEqual({ ui: { theme: 'dark' }, sessions: { previewRows: 9 } })
    expect(from['ui.theme']?.id).toBe('cccccccccc')
    expect(validSetting('warnings.planLimit', 5000)).toBe(false)
  })
})
