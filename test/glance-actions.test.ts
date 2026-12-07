// Menu bar action handlers (start / choose folder / pause / resume) and the sync notifier. exec, launch, settings and
// notifications are always faked: no dialog, terminal or notification appears.
import { describe, expect, it } from 'vitest'
import { actionHandlers, chooseFolder, startProfile, type ActionContext } from '../src/core/glance/actions.js'
import { createNotifier, sendNotification } from '../src/core/glance/notify.js'
import { LaunchError, type LaunchOptions } from '../src/core/glance/terminals.js'
import type { GlanceAttention, GlanceSnapshot } from '../src/core/glance/types.js'
import type { ExecFn, ExecResult } from '../src/core/profiles/paths.js'

function snap(over: Partial<GlanceSnapshot> = {}): GlanceSnapshot {
  const span = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, total: 0, costUSD: null }
  return {
    version: 2,
    generatedAt: '2026-12-05T10:00:00.000Z',
    pid: 1,
    socket: '/tmp/x.sock',
    device: 'test',
    profiles: [
      {
        name: 'work',
        command: 'claude-work',
        primary: false,
        managed: true,
        startCommand: 'ads work',
        configDir: '~/.claude-work',
        account: { type: 'vertex', project: 'p' },
        openSessions: 0,
        openProjects: [],
        lastUsed: null,
        loginFound: true,
        health: 'ok',
        recentProjects: [],
        today: span,
        week: span,
      },
    ],
    sync: { configured: true, state: 'idle', daemonRunning: true, lastRunAt: null, lastOutcome: null, lastAppliedAt: null, nextRunAt: null, conflicts: 0, errors: [] },
    usage: { today: span, week: span, showCost: false },
    attention: [],
    terminals: { available: ['cmux', 'ghostty', 'terminal'], chosen: 'cmux' },
    ui: { running: false, url: null },
    ...over,
  }
}

function harness(s: GlanceSnapshot | null = snap(), osascript: Partial<ExecResult> | ((args: string[]) => Partial<ExecResult>) = {}) {
  const launches: LaunchOptions[] = []
  const execs: string[][] = []
  const notes: string[] = []
  const patches: unknown[] = []
  let soon = 0
  let launchResult: { warning?: string } | Error = {}
  const exec: ExecFn = async (cmd, args) => {
    execs.push([cmd, ...args])
    const r = typeof osascript === 'function' ? osascript(args) : osascript
    return { code: 0, stdout: '', stderr: '', ...r }
  }
  const ctx: ActionContext = {
    service: {
      current: () => s,
      refresh: async () => s ?? snap(),
      refreshSoon: () => void soon++,
    },
    exec,
    launch: async (o) => {
      launches.push(o)
      if (launchResult instanceof Error) throw launchResult
      return { terminal: o.terminal, ...launchResult }
    },
    notify: (m) => void notes.push(m),
    settings: { update: async (p) => void patches.push(p) },
  }
  return {
    ctx,
    h: actionHandlers(ctx),
    launches,
    execs,
    notes,
    patches,
    soon: () => soon,
    setLaunch: (r: { warning?: string } | Error) => (launchResult = r),
  }
}

describe('startProfile / startClaude', () => {
  it("uses the profile's start command and the chosen terminal", async () => {
    const t = harness()
    const r = await t.h.startClaude({ id: 1, op: 'startClaude', profile: 'work', cwd: '/tmp/proj' })
    expect(r).toEqual({ terminal: 'cmux' })
    expect(t.launches).toEqual([{ terminal: 'cmux', cwd: '/tmp/proj', command: 'ads work', title: 'work · proj' }])
    expect(t.notes).toEqual([])
  })

  it('resolves a leading ~ to the home folder', async () => {
    const t = harness()
    t.ctx.home = '/Users/me'
    await t.h.startClaude({ id: 1, op: 'startClaude', profile: 'work', cwd: '~' })
    await startProfile(t.ctx, 'work', '~/a b/proj')
    await startProfile(t.ctx, 'work', '/x/~')
    await startProfile(t.ctx, 'work', '~other/x')
    expect(t.launches.map((l) => [l.cwd, l.title])).toEqual([
      ['/Users/me', 'work · me'],
      ['/Users/me/a b/proj', 'work · proj'],
      ['/x/~', 'work · ~'],
      ['~other/x', 'work · x'],
    ])
  })

  it('honours the request terminal; falls back to the first available when none is chosen', async () => {
    const t = harness(snap({ terminals: { available: ['ghostty', 'terminal'], chosen: null } }))
    await startProfile(t.ctx, 'work', '/tmp', 'terminal')
    await startProfile(t.ctx, 'work', '/tmp')
    expect(t.launches.map((l) => l.terminal)).toEqual(['terminal', 'ghostty'])
  })

  it('refuses unknown profiles and terminals that are not installed', async () => {
    const t = harness()
    await expect(startProfile(t.ctx, 'nope', '/tmp')).rejects.toThrow('No profile named "nope"')
    await expect(startProfile(t.ctx, 'work', '/tmp', 'iterm')).rejects.toThrow('iterm is not installed')
    const none = harness(snap({ terminals: { available: [], chosen: null } }))
    await expect(startProfile(none.ctx, 'work', '/tmp')).rejects.toThrow('No terminal app found')
    expect(t.launches).toEqual([])
  })

  it('a launch warning becomes a notification; launch errors keep their message', async () => {
    const t = harness()
    t.setLaunch({ warning: 'type "ads work" there' })
    expect(await startProfile(t.ctx, 'work', '/tmp')).toEqual({ terminal: 'cmux', warning: 'type "ads work" there' })
    expect(t.notes).toEqual(['type "ads work" there'])
    t.setLaunch(new LaunchError('Folder not found: /x'))
    await expect(startProfile(t.ctx, 'work', '/x')).rejects.toThrow(/^Folder not found: \/x$/)
    t.setLaunch(new Error('boom'))
    await expect(startProfile(t.ctx, 'work', '/x')).rejects.toThrow('Could not open cmux: boom')
  })

  it('refreshes when there is no snapshot yet', async () => {
    const t = harness(null)
    await startProfile(t.ctx, 'work', '/tmp')
    expect(t.launches).toHaveLength(1)
  })
})

describe('chooseFolderAndStart', () => {
  it('passes the prompt as an argument, then starts in the picked folder', async () => {
    const t = harness(snap(), { stdout: '/Users/me/My Projects/a b/\n' })
    const r = await t.h.chooseFolderAndStart({ id: 1, op: 'chooseFolderAndStart', profile: 'work', terminal: 'ghostty' })
    expect(r).toEqual({ terminal: 'ghostty' })
    expect(t.execs).toHaveLength(1)
    const args = t.execs[0]!
    expect(args[0]).toBe('osascript')
    expect(args.at(-1)).toBe('Start work in…')
    const script = args.filter((_, i) => args[i - 1] === '-e').join('\n')
    expect(script).toContain('choose folder with prompt (item 1 of argv)')
    expect(script).toContain('activate')
    expect(script).not.toContain('work')
    expect(t.launches[0]).toEqual({ terminal: 'ghostty', cwd: '/Users/me/My Projects/a b', command: 'ads work', title: 'work · a b' })
  })

  it('cancel (-128) resolves { cancelled: true } and starts nothing', async () => {
    const t = harness(snap(), { code: 1, stderr: '0:120: execution error: User canceled. (-128)\n' })
    expect(await t.h.chooseFolderAndStart({ id: 1, op: 'chooseFolderAndStart', profile: 'work' })).toEqual({ cancelled: true })
    expect(t.launches).toEqual([])
    expect(t.notes).toEqual([])
  })

  it('falls back to a plain dialog when System Events control is refused (-1743)', async () => {
    let n = 0
    const t = harness(snap(), () => (n++ === 0 ? { code: 1, stderr: 'Not authorized to send Apple events to System Events. (-1743)' } : { stdout: '/tmp/\n' }))
    expect(await t.h.chooseFolderAndStart({ id: 1, op: 'chooseFolderAndStart', profile: 'work' })).toEqual({ terminal: 'cmux' })
    expect(t.execs).toHaveLength(2)
    expect(t.execs[1]!.join('\n')).not.toContain('System Events')
    expect(t.launches[0]!.cwd).toBe('/tmp')
  })

  it('other picker failures are errors; unknown profile never shows a picker', async () => {
    const t = harness(snap(), { code: 1, stderr: 'execution error: something odd (-1700)\n' })
    await expect(t.h.chooseFolderAndStart({ id: 1, op: 'chooseFolderAndStart', profile: 'work' })).rejects.toThrow('Could not show the folder picker: execution error: something odd (-1700)')
    await expect(t.h.chooseFolderAndStart({ id: 2, op: 'chooseFolderAndStart', profile: 'ghost' })).rejects.toThrow('No profile named "ghost"')
    expect(t.execs).toHaveLength(1)
  })

  it('a launch warning after picking notifies', async () => {
    const t = harness(snap(), { stdout: '/tmp/\n' })
    t.setLaunch({ warning: 'folder opened' })
    await t.h.chooseFolderAndStart({ id: 1, op: 'chooseFolderAndStart', profile: 'work' })
    expect(t.notes).toEqual(['folder opened'])
  })

  it('only one picker at a time', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const t = harness()
    t.ctx.exec = async () => {
      await gate
      return { code: 0, stdout: '/tmp/\n', stderr: '' }
    }
    const h = actionHandlers(t.ctx)
    const first = h.chooseFolderAndStart({ id: 1, op: 'chooseFolderAndStart', profile: 'work' })
    await expect(h.chooseFolderAndStart({ id: 2, op: 'chooseFolderAndStart', profile: 'work' })).rejects.toThrow('already open')
    release()
    await expect(first).resolves.toEqual({ terminal: 'cmux' })
    await expect(h.chooseFolderAndStart({ id: 3, op: 'chooseFolderAndStart', profile: 'work' })).resolves.toEqual({ terminal: 'cmux' })
  })

  it('chooseFolder keeps "/" and strips the trailing slash elsewhere', async () => {
    const exec = (stdout: string): ExecFn => async () => ({ code: 0, stdout, stderr: '' })
    expect(await chooseFolder(exec('/\n'), 'x')).toBe('/')
    expect(await chooseFolder(exec('/Volumes/My Disk/a b/\n'), 'x')).toBe('/Volumes/My Disk/a b')
    await expect(chooseFolder(exec('relative/\n'), 'x')).rejects.toThrow('unexpected path')
  })
})

describe('pauseSync / resumeSync', () => {
  it('sets cloud.autoSync and asks for a refresh', async () => {
    const t = harness()
    expect(await t.h.pauseSync({ id: 1, op: 'pauseSync' })).toEqual({ autoSync: false })
    expect(await t.h.resumeSync({ id: 2, op: 'resumeSync' })).toEqual({ autoSync: true })
    expect(t.patches).toEqual([{ cloud: { autoSync: false } }, { cloud: { autoSync: true } }])
    expect(t.soon()).toBe(2)
  })

  it('refuses when sync is not set up', async () => {
    const s = snap()
    s.sync = { ...s.sync, configured: false, state: 'off' }
    const t = harness(s)
    await expect(t.h.pauseSync({ id: 1, op: 'pauseSync' })).rejects.toThrow('Cloud sync is not set up on this Mac')
    await expect(t.h.resumeSync({ id: 2, op: 'resumeSync' })).rejects.toThrow('Cloud sync is not set up')
    expect(t.patches).toEqual([])
    expect(t.soon()).toBe(0)
  })
})

describe('notifier', () => {
  const conflict = (n: number): GlanceAttention => ({ level: 'warn', kind: 'sync-conflicts', message: `${n} sync conflicts need a decision.`, page: '/sync' })
  const err = (m: string): GlanceAttention => ({ level: 'error', kind: 'sync-error', message: m, page: '/sync' })
  const other: GlanceAttention = { level: 'warn', kind: 'login-missing', message: 'Profile work has no login yet.', page: '/profiles' }

  function setup() {
    const calls: string[][] = []
    let t = 0
    const exec: ExecFn = async (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
    const n = createNotifier({ exec, now: () => t, platform: 'darwin', quietMs: 60_000 })
    return { n, calls, tick: (ms: number) => (t += ms), with: (attention: GlanceAttention[]) => n.onSnapshot(snap({ attention })) }
  }

  it('notifies problems present at start, once; ignores other kinds', async () => {
    const s = setup()
    expect(await s.with([conflict(1), other])).toEqual(['1 sync conflicts need a decision.'])
    expect(await s.with([conflict(1), other])).toEqual([])
    expect(await s.with([conflict(3)])).toEqual([]) // count changes: same problem
    expect(await s.with([other])).toEqual([])
    expect(s.calls).toHaveLength(1)
  })

  it('a cleared problem notifies again when it comes back (after the quiet time)', async () => {
    const s = setup()
    await s.with([err('disk full')])
    await s.with([])
    s.tick(10_000)
    expect(await s.with([err('disk full')])).toEqual([]) // flapping within quietMs
    await s.with([])
    s.tick(60_000)
    expect(await s.with([err('disk full')])).toEqual(['disk full'])
  })

  it('each distinct sync error is its own problem; several new ones fold into one notification', async () => {
    const s = setup()
    expect(await s.with([err('a')])).toEqual(['a'])
    expect(await s.with([err('a'), err('b')])).toEqual(['b'])
    expect(await s.with([err('a'), err('b'), err('c'), conflict(1), err('d')])).toEqual(['c (+2 more sync problems)'])
    expect(s.calls).toHaveLength(3)
  })

  it('null snapshots clear everything', async () => {
    const s = setup()
    await s.with([err('a')])
    await s.n.onSnapshot(null)
    s.tick(120_000)
    expect(await s.with([err('a')])).toEqual(['a'])
  })

  it('the text goes to osascript as an argument, not code', async () => {
    const s = setup()
    const nasty = 'quote " and \\ end tell\nnext line'
    await s.with([err(nasty)])
    const args = s.calls[0]!
    expect(args[0]).toBe('osascript')
    expect(args.at(-1)).toBe('quote " and \\ end tell next line')
    const code = args.slice(1, -1).join(' ')
    expect(code).toContain('display notification (item 1 of argv) with title "AgentsDotSync"')
    expect(code).not.toContain('quote')
  })

  it('sendNotification does nothing off macOS and never throws', async () => {
    const calls: unknown[] = []
    await sendNotification('x', { platform: 'linux', exec: async (...a) => (calls.push(a), { code: 0, stdout: '', stderr: '' }) })
    expect(calls).toEqual([])
    await expect(sendNotification('x', { platform: 'darwin', exec: async () => Promise.reject(new Error('no osascript')) })).resolves.toBeUndefined()
  })
})
