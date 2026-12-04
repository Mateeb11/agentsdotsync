// Phase 3 feature modules: settings across profiles, copy/move a conversation, MCP across profiles.
// Everything runs on temporary fake homes; nothing touches the real home.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { encodeProjectPath } from '../src/core/providers/claude/pathcodec.js'
import { MASK } from '../src/core/redact.js'
import { applyMcpPlan, mcpMatrix, planMcpCopy, planMcpRemove, readMcpServers, removedMcpOf, type RemovedMcp } from '../src/core/profiles/mcp.js'
import { applyPlan, compareSettings, isAccountEnvKey, planSettingsChange, readProfileSettings } from '../src/core/profiles/settings-multi.js'
import { CopyNotVerifiedError, executeCopySession, planSwitchSession, resumeCommand, verifyCopy } from '../src/core/profiles/switch-session.js'
import type { Action, ChangeSet, Registry } from '../src/core/profiles/types.js'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-profiles-features-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}
const json = (file: string, v: unknown) => write(file, JSON.stringify(v, null, 2))

let n = 0
function makeHome() {
  const home = path.join(tmp, `home-${++n}`)
  mkdirSync(home, { recursive: true })
  const registry: Registry = {
    shared: [],
    profiles: [
      { name: 'personal', command: 'claude-yolo', config_dir: '~/.claude', skip_permissions: true, env: {} },
      {
        name: 'work',
        command: 'claude-work',
        config_dir: '~/.claude-work',
        skip_permissions: true,
        env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'acme-ai', CLOUD_ML_REGION: 'global' },
      },
      { name: 'side', command: 'claude-side', config_dir: path.join(home, '.claude-side'), skip_permissions: false, env: {} },
    ],
  }
  return { home, registry, dir: (p: string) => path.join(home, p === 'personal' ? '.claude' : p === 'work' ? '.claude-work' : '.claude-side') }
}

/** Fake engine apply: records the change set and applies edit-json / copy-session for real (on the temp home). */
function fakeApply() {
  const applied: ChangeSet[] = []
  const fn = async (cs: ChangeSet) => {
    applied.push(cs)
    for (const a of cs.actions) {
      if (a.kind === 'edit-json') {
        const doc = existsSync(a.path) ? (JSON.parse(readFileSync(a.path, 'utf8')) as Record<string, unknown>) : {}
        const segs = a.pointer.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
        let cur = doc
        for (const s of segs.slice(0, -1)) cur = (cur[s] ??= {}) as Record<string, unknown>
        if (a.after === undefined) delete cur[segs[segs.length - 1]!]
        else cur[segs[segs.length - 1]!] = a.after
        json(a.path, doc)
      } else if (a.kind === 'copy-session') await executeCopySession(a)
    }
  }
  return { fn, applied }
}

describe('settings across profiles', () => {
  function setup() {
    const h = makeHome()
    json(path.join(h.dir('personal'), 'settings.json'), { theme: 'dark', permissions: { allow: ['Bash(ls:*)'], defaultMode: 'acceptEdits' }, statusLine: { type: 'command', command: 'x' } })
    json(path.join(h.dir('work'), 'settings.json'), {
      theme: 'light',
      permissions: { allow: ['Bash(git:*)', 'Bash(ls:*)'] },
      env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'acme-ai', SOME_TOKEN: 'sk-abcdefghijklmnopqrstuvwxyz' },
      apiKeyHelper: 'secret-helper',
    })
    // side has no settings.json yet
    return h
  }

  it('compares by nested key, masks secrets, flags differences and account keys', async () => {
    const h = setup()
    const files = await readProfileSettings(h.registry, { home: h.home })
    expect(files.side!.exists).toBe(false)
    const rows = compareSettings(Object.fromEntries(Object.entries(files).map(([k, f]) => [k, f.json])))
    const row = (k: string) => rows.find((r) => r.key === k)!
    expect(row('theme')).toMatchObject({ differs: true, values: { personal: 'dark', work: 'light', side: undefined }, missingIn: ['side'] })
    expect(row('permissions.defaultMode').section).toBe('permissions')
    expect(row('permissions.allow').values.work).toEqual(['Bash(git:*)', 'Bash(ls:*)'])
    expect(row('env.SOME_TOKEN').values.work).toBe(MASK)
    expect(row('env.CLAUDE_CODE_USE_VERTEX').account).toBe(true)
    expect(JSON.stringify(rows)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
    expect(JSON.stringify(rows)).not.toContain('acme-ai')
  })

  it('set deep-merges objects and replaces arrays; one edit-json per changed key with before/after', async () => {
    const h = setup()
    const files = await readProfileSettings(h.registry, { home: h.home })
    const cs = planSettingsChange(h.registry, { op: 'set', value: { theme: 'dark', permissions: { allow: ['Read'] } } }, { files })
    const work = cs.actions.filter((a): a is Extract<Action, { kind: 'edit-json' }> => a.kind === 'edit-json' && a.path.includes('.claude-work'))
    expect(work.map((a) => a.pointer).sort()).toEqual(['/permissions', '/theme'])
    expect(work.find((a) => a.pointer === '/permissions')!.after).toEqual({ allow: ['Read'] })
    const personal = cs.actions.find((a) => a.kind === 'edit-json' && a.path === path.join(h.dir('personal'), 'settings.json') && a.pointer === '/permissions') as Extract<Action, { kind: 'edit-json' }>
    expect(personal.before).toEqual({ allow: ['Bash(ls:*)'], defaultMode: 'acceptEdits' })
    expect(personal.after).toEqual({ allow: ['Read'], defaultMode: 'acceptEdits' }) // merged object, replaced array
    expect(cs.actions.some((a) => a.kind === 'edit-json' && a.path.includes('.claude/') && a.pointer === '/theme')).toBe(false) // unchanged
    // side has no file: created with the keys
    expect(cs.actions.filter((a) => a.kind === 'edit-json' && a.path.includes('.claude-side')).length).toBe(2)
  })

  it('addAllow is a union (order kept, no duplicates); unset removes a nested key; --only', async () => {
    const h = setup()
    const files = await readProfileSettings(h.registry, { home: h.home })
    const cs = planSettingsChange(h.registry, { op: 'addAllow', rules: ['Bash(git:*)', 'WebFetch(domain:github.com)'] }, { files, only: ['personal', 'work'] })
    const after = (p: string) => (cs.actions.find((a) => a.kind === 'edit-json' && a.path.startsWith(h.dir(p) + path.sep)) as Extract<Action, { kind: 'edit-json' }>).after
    expect(after('personal')).toEqual({ allow: ['Bash(ls:*)', 'Bash(git:*)', 'WebFetch(domain:github.com)'], defaultMode: 'acceptEdits' })
    expect(after('work')).toEqual({ allow: ['Bash(git:*)', 'Bash(ls:*)', 'WebFetch(domain:github.com)'] })
    expect(cs.actions.some((a) => a.kind === 'edit-json' && a.path.includes('.claude-side'))).toBe(false)

    const un = planSettingsChange(h.registry, { op: 'unset', path: 'permissions.defaultMode' }, { files })
    expect(un.actions).toHaveLength(1)
    expect(un.actions[0]).toMatchObject({ pointer: '/permissions', after: { allow: ['Bash(ls:*)'] } })
  })

  it('refuses account env across profiles, allows it per profile, refuses another profile’s key', async () => {
    const h = setup()
    const files = await readProfileSettings(h.registry, { home: h.home })
    for (const k of ['CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'AWS_PROFILE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) {
      expect(isAccountEnvKey(k)).toBe(true)
      expect(() => planSettingsChange(h.registry, { op: 'set', value: { env: { [k]: 'x' } } }, { files })).toThrow(/account settings/)
    }
    expect(() => planSettingsChange(h.registry, { op: 'unset', path: 'env.CLOUD_ML_REGION' }, { files, only: ['personal', 'work'] })).toThrow(/account/)
    expect(() => planSettingsChange(h.registry, { op: 'set', value: { env: { X: '1' } } }, { files })).not.toThrow()
    // per profile: fine for its own key
    const ok = planSettingsChange(h.registry, { op: 'set', value: { env: { CLOUD_ML_REGION: 'us-east5' } } }, { files, only: ['work'] })
    expect(ok.actions).toHaveLength(1)
    // but never another profile's key into the primary
    expect(() => planSettingsChange(h.registry, { op: 'set', value: { env: { CLAUDE_CODE_USE_VERTEX: '1' } } }, { files, only: ['personal'] })).toThrow(/another profile/)
  })

  it('open sessions only warn; a symlinked settings.json blocks that profile; apply goes through the injected engine', async () => {
    const h = setup()
    mkdirSync(h.dir('side'), { recursive: true })
    symlinkSync(path.join(h.dir('personal'), 'settings.json'), path.join(h.dir('side'), 'settings.json'))
    const files = await readProfileSettings(h.registry, { home: h.home })
    const cs = planSettingsChange(h.registry, { op: 'set', value: { effortLevel: 'high' } }, { files, openSessions: { work: ['s1'] } })
    expect(cs.warnings.join()).toMatch(/work has 1 open session/)
    expect(cs.blockedBy).toEqual([{ profile: 'side', reason: expect.stringMatching(/shared/) }])
    await expect(applyPlan(cs, async () => null)).rejects.toThrow(/Blocked/)
    const ok = planSettingsChange(h.registry, { op: 'set', value: { effortLevel: 'high' } }, { files, only: ['work'] })
    const eng = fakeApply()
    await applyPlan(ok, eng.fn)
    expect(JSON.parse(readFileSync(path.join(h.dir('work'), 'settings.json'), 'utf8')).effortLevel).toBe('high')
  })
})

describe('copy / move a conversation', () => {
  const SID = 'aaaaaaaa-1111-2222-3333-444444444444'
  function setup() {
    const h = makeHome()
    const cwd = path.join(h.home, "Code/it's app")
    const proj = encodeProjectPath(cwd)
    const src = path.join(h.dir('work'), 'projects', proj)
    write(path.join(src, `${SID}.jsonl`), JSON.stringify({ type: 'summary' }) + '\n' + JSON.stringify({ type: 'user', cwd, sessionId: SID }) + '\n')
    write(path.join(src, SID, 'subagents', 'agent-1.jsonl'), '{"sub":1}\n')
    write(path.join(src, SID, 'tool-results', 'r1.txt'), 'big tool result\n')
    return { ...h, cwd, proj, src }
  }

  it('plans a copy of transcript + subagents + tool-results and the resume command (primary = plain claude)', async () => {
    const h = setup()
    const plan = await planSwitchSession(h.registry, { sessionId: SID, to: 'personal', home: h.home, openSessions: {} })
    expect(plan.from).toBe('work')
    expect(plan.source.folderParts).toEqual(['subagents', 'tool-results'])
    const dst = path.join(h.dir('personal'), 'projects', h.proj)
    expect(plan.actions).toEqual([
      { kind: 'copy-session', from: path.join(h.src, SID), to: path.join(dst, SID), move: false },
      { kind: 'copy-session', from: path.join(h.src, `${SID}.jsonl`), to: path.join(dst, `${SID}.jsonl`), move: false },
    ])
    expect(plan.resume).toBe(`cd '${h.cwd.replace(/'/g, `'\\''`)}' && claude --resume ${SID}`)
    expect(resumeCommand(h.registry.profiles[1]!, SID, '/x', h.home)).toBe(`cd '/x' && claude-work --resume ${SID}`)

    const eng = fakeApply()
    await applyPlan(plan, eng.fn)
    expect(readFileSync(path.join(dst, SID, 'tool-results', 'r1.txt'), 'utf8')).toBe('big tool result\n')
    expect(existsSync(path.join(h.src, `${SID}.jsonl`))).toBe(true) // copy keeps the source
  })

  it('refuses when the target already has it unless force; warns (copy) or blocks (move) when open', async () => {
    const h = setup()
    write(path.join(h.dir('side'), 'projects', h.proj, `${SID}.jsonl`), 'old\n')
    await expect(planSwitchSession(h.registry, { sessionId: SID, to: 'side', from: 'work', home: h.home, openSessions: {} })).rejects.toThrow(/already has/)
    const forced = await planSwitchSession(h.registry, { sessionId: SID, to: 'side', from: 'work', force: true, home: h.home, openSessions: {} })
    expect(forced.resume).toContain('claude-side --resume')
    await expect(planSwitchSession(h.registry, { sessionId: SID, to: 'personal', home: h.home, openSessions: {} })).rejects.toThrow(/several profiles/)
    const open = await planSwitchSession(h.registry, { sessionId: SID, to: 'personal', from: 'work', home: h.home, openSessions: { work: [SID] } })
    expect(open.warnings.join()).toMatch(/snapshot/)
    expect(open.blockedBy).toEqual([])
    const mv = await planSwitchSession(h.registry, { sessionId: SID, to: 'personal', from: 'work', move: true, home: h.home, openSessions: { work: [SID] } })
    expect(mv.blockedBy[0]!.profile).toBe('work')
    await expect(planSwitchSession(h.registry, { sessionId: '../x', to: 'personal', home: h.home })).rejects.toThrow(/Invalid/)
  })

  it('move deletes the source only after the copy is verified by size + hash', async () => {
    const h = setup()
    const plan = await planSwitchSession(h.registry, { sessionId: SID, to: 'personal', move: true, home: h.home, openSessions: {} })
    await applyPlan(plan, fakeApply().fn)
    const dst = path.join(h.dir('personal'), 'projects', h.proj)
    expect(existsSync(path.join(dst, `${SID}.jsonl`))).toBe(true)
    expect(existsSync(path.join(dst, SID, 'subagents', 'agent-1.jsonl'))).toBe(true)
    expect(existsSync(path.join(h.src, `${SID}.jsonl`))).toBe(false)
    expect(existsSync(path.join(h.src, SID))).toBe(false)

    // a copy that doesn't match is detected, and the source is kept
    const a = path.join(tmp, `verify-${n}-a.txt`)
    const b = path.join(tmp, `verify-${n}-b.txt`)
    write(a, 'hello')
    write(b, 'hellO')
    expect((await verifyCopy(a, b)).problems).toEqual([`${path.basename(a)}: content differs`])
    write(b, 'hello!')
    expect((await verifyCopy(a, b)).problems[0]).toMatch(/size differs/)
  })

  it('a failed copy keeps the source', async () => {
    const h = setup()
    const from = path.join(h.src, `${SID}.jsonl`)
    // the target path is taken by a folder: the copy fails and nothing is deleted
    const to = path.join(tmp, `blocked-${n}`, 'x.jsonl')
    mkdirSync(path.join(to, 'inner'), { recursive: true })
    await expect(executeCopySession({ kind: 'copy-session', from, to, move: true })).rejects.toBeTruthy()
    expect(existsSync(from)).toBe(true)
    expect(new CopyNotVerifiedError(['x: size differs']).message).toMatch(/original was kept/)
  })
})

describe('MCP servers across profiles', () => {
  function setup() {
    const h = makeHome()
    json(path.join(h.home, '.claude.json'), {
      oauthAccount: { emailAddress: 'me@example.com' },
      mcpServers: {
        github: { type: 'http', url: 'https://api.github.com/mcp', headers: { Authorization: 'Bearer ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa' } },
        files: { command: 'npx', args: ['files-mcp'], env: { ROOT: '/tmp' } },
        shared: { command: 'shared' },
      },
    })
    json(path.join(h.dir('work'), '.claude.json'), { mcpServers: { shared: { command: 'shared', args: ['--work'] }, jira: { command: 'jira', env: { JIRA_TOKEN: 'work-token' } }, files: { command: 'old', env: { ROOT: '/work' } } } })
    mkdirSync(h.dir('side'), { recursive: true }) // never launched: no .claude.json
    return h
  }

  it('matrix: server × profile with config hashes, differing configs flagged, secrets masked', async () => {
    const h = setup()
    const read = await readMcpServers(h.registry, { home: h.home })
    expect(read.personal!.file).toBe(path.join(h.home, '.claude.json'))
    expect(read.work!.file).toBe(path.join(h.dir('work'), '.claude.json'))
    expect(read.side!.exists).toBe(false)
    const m = mcpMatrix(read, { side: ['jira'] })
    const row = (name: string) => m.servers.find((s) => s.name === name)!
    expect(m.servers.map((s) => s.name)).toEqual(['files', 'github', 'jira', 'shared'])
    expect(row('shared').differs).toBe(true)
    expect(row('github').differs).toBe(false)
    expect(row('github').missingIn).toEqual(['work', 'side'])
    expect(row('jira').cells.side!.removedOnPurpose).toBe(true)
    expect(row('github').cells.personal!.hash).toMatch(/^[0-9a-f]{12}$/)
    expect(row('github').cells.personal!.hasSecrets).toBe(true)
    const text = JSON.stringify(m)
    expect(text).not.toContain('ghp_')
    expect(text).not.toContain('work-token')
  })

  it('copy strips env/headers unless includeSecrets; the target keeps its own keys', async () => {
    const h = setup()
    const read = await readMcpServers(h.registry, { home: h.home })
    const plan = planMcpCopy(h.registry, read, [{ server: 'github', from: 'personal', to: ['work'] }, { server: 'files', from: 'personal', to: 'all' }], { openSessions: {} })
    const gh = plan.actions.find((a) => a.kind === 'edit-json' && a.pointer === '/mcpServers/github') as Extract<Action, { kind: 'edit-json' }>
    expect(gh).toMatchObject({ path: path.join(h.dir('work'), '.claude.json'), before: undefined, after: { type: 'http', url: 'https://api.github.com/mcp' } })
    expect(plan.warnings.join()).toMatch(/github → work: keys/)
    const filesWork = plan.actions.find((a) => a.kind === 'edit-json' && a.pointer === '/mcpServers/files' && a.path.includes('.claude-work')) as Extract<Action, { kind: 'edit-json' }>
    expect(filesWork.after).toEqual({ command: 'npx', args: ['files-mcp'], env: { ROOT: '/work' } })
    const filesSide = plan.actions.find((a) => a.kind === 'edit-json' && a.pointer === '/mcpServers/files' && a.path.includes('.claude-side')) as Extract<Action, { kind: 'edit-json' }>
    expect(filesSide.after).toEqual({ command: 'npx', args: ['files-mcp'] })

    const withKeys = planMcpCopy(h.registry, read, [{ server: 'github', from: 'personal', to: ['side'], includeSecrets: true }], { openSessions: {} })
    expect((withKeys.actions[0] as Extract<Action, { kind: 'edit-json' }>).after).toMatchObject({ headers: { Authorization: expect.stringContaining('ghp_') } })

    await applyMcpPlan(plan, { applyActions: fakeApply().fn })
    const workJson = JSON.parse(readFileSync(path.join(h.dir('work'), '.claude.json'), 'utf8'))
    expect(workJson.mcpServers.github.headers).toBeUndefined()
    expect(workJson.mcpServers.jira.env.JIRA_TOKEN).toBe('work-token') // untouched
  })

  it('servers removed on purpose are remembered and not re-added unless explicitly chosen', async () => {
    const h = setup()
    let stored: RemovedMcp = {}
    const store = { read: async () => stored, write: async (r: RemovedMcp) => void (stored = r) }
    let read = await readMcpServers(h.registry, { home: h.home })
    const rm = planMcpRemove(h.registry, read, { server: 'shared', from: ['work'] }, { removed: stored, openSessions: {} })
    expect(rm.actions[0]).toMatchObject({ pointer: '/mcpServers/shared', after: undefined })
    await applyMcpPlan(rm, { store, applyActions: fakeApply().fn })
    expect(stored).toEqual({ work: ['shared'] })
    expect(removedMcpOf({ profiles: [], removedMcp: stored })).toEqual({ work: ['shared'] })

    read = await readMcpServers(h.registry, { home: h.home })
    const all = planMcpCopy(h.registry, read, [{ server: 'shared', from: 'personal', to: 'all' }], { removed: stored, openSessions: {} })
    expect(all.actions.some((a) => a.kind === 'edit-json' && a.path.includes('.claude-work'))).toBe(false)
    expect(all.actions.some((a) => a.kind === 'edit-json' && a.path.includes('.claude-side'))).toBe(true)
    expect(all.warnings.join()).toMatch(/removed from work on purpose/)
    const named = planMcpCopy(h.registry, read, [{ server: 'shared', from: 'personal', to: ['work'] }], { removed: stored, openSessions: {} })
    expect(named.actions).toHaveLength(0)

    const explicit = planMcpCopy(h.registry, read, [{ server: 'shared', from: 'personal', to: ['work'], reAddRemoved: true }], { removed: stored, openSessions: {} })
    expect(explicit.actions).toHaveLength(1)
    expect(explicit.removedMcpAfter).toEqual({})
    await applyMcpPlan(explicit, { store, applyActions: fakeApply().fn })
    expect(stored).toEqual({})
  })

  it('a target profile with open sessions blocks the change', async () => {
    const h = setup()
    const read = await readMcpServers(h.registry, { home: h.home })
    const plan = planMcpCopy(h.registry, read, [{ server: 'github', from: 'personal', to: ['work', 'side'] }], { openSessions: { work: ['x', 'y'], personal: ['z'] } })
    expect(plan.blockedBy).toEqual([{ profile: 'work', reason: expect.stringMatching(/2 open sessions/) }])
    let called = false
    await expect(
      applyMcpPlan(plan, {
        applyActions: async () => {
          called = true
        },
      }),
    ).rejects.toThrow(/Blocked/)
    expect(called).toBe(false)
  })
})
