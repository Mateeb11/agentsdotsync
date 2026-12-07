// Terminal detection and launch command lines. exec is always faked: nothing here opens a real app.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ExecFn, ExecResult } from '../src/core/profiles/paths.js'
import { detectTerminals, expandHome, launchInTerminal, LaunchError, resolveStartCommand, shq, START_COMMAND_RE } from '../src/core/glance/terminals.js'

// Menu bar features are macOS-only for now (Unix sockets, /tmp, app bundles): not run on Windows.
const IS_WIN = process.platform === 'win32'

const HOME = '/Users/test'
const CMUX = '/Applications/cmux.app'
const CMUX_CLI = `${CMUX}/Contents/Resources/bin/cmux`
const ALL_APPS = new Set([CMUX, CMUX_CLI, '/Applications/Ghostty.app', '/Applications/iTerm.app'])
const allExist = (p: string) => ALL_APPS.has(p)

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ads-term-')))
const NASTY = ['with space', `it's "quoted"`, 'dollar $HOME and `whoami`', 'semi; rm -rf x && \\back']

type Reply = Partial<ExecResult> | ((args: string[]) => Partial<ExecResult>)
function fakeExec(replies: Record<string, Reply | Reply[]> = {}) {
  const calls: [string, string[]][] = []
  const counters: Record<string, number> = {}
  const exec: ExecFn = async (cmd, args) => {
    calls.push([cmd, args])
    const key = cmd === CMUX_CLI ? `cmux ${args[0]}` : cmd
    let r = replies[key]
    if (Array.isArray(r)) {
      const i = counters[key] ?? 0
      counters[key] = i + 1
      r = r[Math.min(i, r.length - 1)]
    }
    const out = typeof r === 'function' ? r(args) : (r ?? {})
    return { code: 0, stdout: '', stderr: '', ...out }
  }
  return { exec, calls }
}
const base = { home: HOME, exists: allExist, sleep: async () => {} }

describe.skipIf(IS_WIN)('detectTerminals', () => {
  it('lists installed terminals in preference order; Terminal.app always', () => {
    expect(detectTerminals({ platform: 'darwin', home: HOME, exists: allExist })).toEqual({ available: ['cmux', 'ghostty', 'iterm', 'terminal'], chosen: 'cmux' })
    expect(detectTerminals({ platform: 'darwin', home: HOME, exists: () => false })).toEqual({ available: ['terminal'], chosen: 'terminal' })
  })

  it('needs the cmux CLI inside the app; finds apps in ~/Applications', () => {
    const exists = (p: string) => p === CMUX || p === `${HOME}/Applications/iTerm.app`
    expect(detectTerminals({ platform: 'darwin', home: HOME, exists }).available).toEqual(['iterm', 'terminal'])
  })

  it('uses the setting when that terminal is installed, else the first one', () => {
    expect(detectTerminals({ platform: 'darwin', home: HOME, exists: allExist, setting: 'iterm' }).chosen).toBe('iterm')
    expect(detectTerminals({ platform: 'darwin', home: HOME, exists: () => false, setting: 'ghostty' }).chosen).toBe('terminal')
  })

  it('finds nothing off macOS', () => {
    expect(detectTerminals({ platform: 'linux', exists: allExist })).toEqual({ available: [], chosen: null })
  })
})

describe.skipIf(IS_WIN)('launchInTerminal: input checks', () => {
  it('only runs profile start commands', async () => {
    for (const ok of ['ads work', 'ads my-2', 'claude', 'claude-work', 'claude-a.b_c']) expect(START_COMMAND_RE.test(ok)).toBe(true)
    const dir = tmp()
    for (const bad of ['ads Work', 'ads work; rm -rf /', 'claude && x', 'claude-$(x)', 'bash', 'ads', 'claude work', 'ads -x', 'claude\n']) {
      const { exec, calls } = fakeExec()
      await expect(launchInTerminal({ ...base, terminal: 'terminal', cwd: dir, command: bad, exec })).rejects.toThrow(LaunchError)
      expect(calls).toEqual([])
    }
  })

  it('resolves a leading ~ with the home folder before checking the folder', async () => {
    expect(expandHome('~', '/Users/me')).toBe('/Users/me')
    expect(expandHome('~/a b/c', '/Users/me/')).toBe('/Users/me/a b/c')
    expect(expandHome('~other/x', '/Users/me')).toBe('~other/x')
    expect(expandHome('/x/~', '/Users/me')).toBe('/x/~')
    expect(expandHome('~')).toBe(os.homedir())
    const home = tmp()
    mkdirSync(path.join(home, 'proj'))
    for (const [cwd, dir] of [['~', home], ['~/proj', path.join(home, 'proj')]]) {
      const { exec, calls } = fakeExec()
      await launchInTerminal({ ...base, home, terminal: 'terminal', cwd, command: 'claude', exec })
      expect(calls[0][1].at(-1)).toBe(`cd ${shq(dir)} && claude`)
    }
    const { exec } = fakeExec()
    await expect(launchInTerminal({ ...base, home, terminal: 'terminal', cwd: '~/missing', command: 'claude', exec })).rejects.toThrow(`Folder not found: ${path.join(home, 'missing')}`)
  })

  it('needs an existing absolute folder', async () => {
    const { exec, calls } = fakeExec()
    const dir = tmp()
    writeFileSync(path.join(dir, 'file'), '')
    for (const cwd of ['relative/dir', path.join(dir, 'missing'), path.join(dir, 'file')]) {
      await expect(launchInTerminal({ ...base, terminal: 'terminal', cwd, command: 'claude', exec })).rejects.toThrow(LaunchError)
    }
    expect(calls).toEqual([])
  })
})

describe.skipIf(IS_WIN)('launchInTerminal: Terminal.app and iTerm', () => {
  it('passes "cd <dir> && <cmd>" to AppleScript as an argument, quoted for the shell', async () => {
    for (const name of NASTY) {
      const dir = path.join(tmp(), name)
      mkdirSync(dir)
      for (const terminal of ['terminal', 'iterm'] as const) {
        const { exec, calls } = fakeExec()
        expect(await launchInTerminal({ ...base, terminal, cwd: dir, command: 'ads work', exec })).toEqual({ terminal })
        expect(calls).toHaveLength(1)
        const [cmd, args] = calls[0]
        expect(cmd).toBe('osascript')
        const line = args[args.length - 1]
        expect(line).toBe(`cd ${shq(dir)} && ads work`)
        // The script never embeds the data: it reads it from argv.
        const script = args.filter((_, i) => args[i - 1] === '-e').join('\n')
        expect(script).toContain('item 1 of argv')
        expect(script).not.toContain(name)
        expect(script).toContain(terminal === 'iterm' ? 'tell application "iTerm"' : 'do script')
        // The quoting really lands in the folder: run the line with the command swapped for pwd.
        const pwd = execFileSync('/bin/sh', ['-c', line.replace(/ && ads work$/, ' && pwd')], { encoding: 'utf8' }).trim()
        expect(pwd).toBe(dir)
      }
    }
  })

  it('reports osascript failures', async () => {
    const { exec } = fakeExec({ osascript: { code: 1, stderr: 'execution error: Not authorised to send Apple events to Terminal. (-1743)' } })
    await expect(launchInTerminal({ ...base, terminal: 'terminal', cwd: tmp(), command: 'claude', exec })).rejects.toThrow(/Not authorised/)
  })
})

describe.skipIf(IS_WIN)('launchInTerminal: Ghostty', () => {
  it('Ghostty 1.3+: a new tab through AppleScript with the folder and the command as initial input', async () => {
    const dir = path.join(tmp(), NASTY[2])
    mkdirSync(dir)
    const { exec, calls } = fakeExec()
    await launchInTerminal({ ...base, terminal: 'ghostty', cwd: dir, command: 'claude-work', exec })
    expect(calls).toHaveLength(1)
    const [cmd, args] = calls[0]
    expect(cmd).toBe('osascript')
    expect(args.slice(-2)).toEqual([dir, 'claude-work\n']) // folder and input reach AppleScript as data, never as code
    expect(args.join('\n')).toContain('new tab in front window with configuration cfg')
  })

  it('older Ghostty (no AppleScript): a login + interactive $SHELL that stays open', async () => {
    const dir = path.join(tmp(), NASTY[2])
    mkdirSync(dir)
    const { exec, calls } = fakeExec({ osascript: { code: 1, stderr: 'execution error' } })
    await launchInTerminal({ ...base, terminal: 'ghostty', cwd: dir, command: 'claude-work', env: { SHELL: '/opt/homebrew/bin/fish' }, exec })
    expect(calls[1]).toEqual(['open', ['-na', '/Applications/Ghostty.app', '--args', `--working-directory=${dir}`, '-e', '/opt/homebrew/bin/fish', '-l', '-i', '-c', `claude-work; exec '/opt/homebrew/bin/fish' -l`]])
  })

  it('older Ghostty: falls back to zsh for a missing or odd $SHELL', async () => {
    for (const SHELL of [undefined, 'zsh', '/bin/zsh; x']) {
      const { exec, calls } = fakeExec({ osascript: { code: 1 } })
      await launchInTerminal({ ...base, terminal: 'ghostty', cwd: tmp(), command: 'ads work', env: { SHELL }, exec })
      expect(calls[1][1].slice(4, 6)).toEqual(['-e', '/bin/zsh'])
    }
  })

  it('refuses when Ghostty is not installed', async () => {
    const { exec } = fakeExec()
    await expect(launchInTerminal({ ...base, exists: () => false, terminal: 'ghostty', cwd: tmp(), command: 'claude', exec })).rejects.toThrow(/not installed/)
  })
})

describe.skipIf(IS_WIN)('launchInTerminal: cmux', () => {
  const WIN = '14356EF2-D656-4130-9451-C57EDAFBBAD5'

  it('inside cmux: new workspace in the caller window, focused', async () => {
    const dir = path.join(tmp(), NASTY[1])
    mkdirSync(dir)
    const { exec, calls } = fakeExec({ 'cmux ping': { stdout: 'PONG\n' } })
    const r = await launchInTerminal({ ...base, terminal: 'cmux', cwd: dir, command: 'ads work', title: 'work · proj', env: { CMUX_WORKSPACE_ID: 'x' }, exec })
    expect(r).toEqual({ terminal: 'cmux' })
    expect(calls).toEqual([
      [CMUX_CLI, ['ping']],
      [CMUX_CLI, ['new-workspace', '--cwd', dir, '--name', 'work · proj', '--command', 'ads work', '--focus', 'true']],
      ['open', ['-a', CMUX]],
    ])
  })

  it('outside cmux: targets the selected window', async () => {
    const { exec, calls } = fakeExec({ 'cmux current-window': { stdout: `${WIN}\n` } })
    const dir = tmp()
    await launchInTerminal({ ...base, terminal: 'cmux', cwd: dir, command: 'claude', env: {}, exec })
    expect(calls[1]).toEqual([CMUX_CLI, ['current-window']])
    expect(calls[2][1]).toEqual(['new-workspace', '--cwd', dir, '--name', `claude · ${path.basename(dir)}`, '--command', 'claude', '--focus', 'true', '--window', WIN])
  })

  it('outside cmux with no window: makes one', async () => {
    const { exec, calls } = fakeExec({ 'cmux current-window': { code: 1, stderr: 'Error: no window' }, 'cmux new-window': { stdout: `OK ${WIN}\n` } })
    await launchInTerminal({ ...base, terminal: 'cmux', cwd: tmp(), command: 'claude', env: {}, exec })
    expect(calls.map(([, a]) => a[0])).toEqual(['ping', 'current-window', 'new-window', 'new-workspace', '-a'])
    expect(calls[3][1].slice(-2)).toEqual(['--window', WIN])
  })

  it('not running: launches cmux, waits for ping, then creates the workspace', async () => {
    const notFound = { code: 1, stderr: 'Error: Socket not found at /Users/test/.local/state/cmux/cmux.sock' }
    const { exec, calls } = fakeExec({ 'cmux ping': [notFound, notFound, notFound, { stdout: 'PONG' }], 'cmux current-window': { stdout: WIN } })
    const r = await launchInTerminal({ ...base, terminal: 'cmux', cwd: tmp(), command: 'ads work', env: {}, exec })
    expect(r.warning).toBeUndefined()
    expect(calls[1]).toEqual(['open', ['-a', CMUX]]) // no folder: no extra workspace
    expect(calls.filter(([, a]) => a[0] === 'ping')).toHaveLength(4)
    expect(calls.some(([, a]) => a[0] === 'new-workspace')).toBe(true)
  })

  it('not running and never answers: gives up after the wait', async () => {
    const { exec, calls } = fakeExec({ 'cmux ping': { code: 1, stderr: 'Error: Socket not found at x' } })
    await expect(launchInTerminal({ ...base, terminal: 'cmux', cwd: tmp(), command: 'claude', env: {}, exec, cmuxWaitMs: 1000 })).rejects.toThrow(/did not start/)
    expect(calls.filter(([, a]) => a[0] === 'ping')).toHaveLength(5) // first + 1000/250
  })

  it('refused by cmux socket access: AppleScript opens a workspace and types the command', async () => {
    const dir = path.join(tmp(), NASTY[1])
    mkdirSync(dir)
    const { exec, calls } = fakeExec({ 'cmux ping': { code: 1, stderr: 'Error: Failed to write to socket (Broken pipe, errno 32)' } })
    const r = await launchInTerminal({ ...base, terminal: 'cmux', cwd: dir, command: 'ads work', env: {}, exec })
    expect(r).toEqual({ terminal: 'cmux' })
    expect(calls.map((c) => c[0])).toEqual([CMUX_CLI, 'osascript'])
    const args = calls[1][1]
    expect(args.slice(-2)).toEqual([`cd ${shq(dir)} && ads work`, '2'])
    expect(args.join('\n')).toContain('perform action "text:\\\\n" on term')
    // the typed line really runs in a shell from that folder (quoting checked by a real sh)
    expect(execFileSync('/bin/sh', ['-c', args.at(-2)!.replace(/ads work$/, 'pwd')], { encoding: 'utf8' }).trim()).toBe(realpathSync(dir))
  })

  it('AppleScript refused too (Automation permission): opens the folder and explains', async () => {
    const dir = tmp()
    const { exec, calls } = fakeExec({ 'cmux ping': { code: 1, stderr: 'Broken pipe' }, osascript: { code: 1, stderr: 'execution error: Not authorized to send Apple events to cmux. (-1743)' } })
    const r = await launchInTerminal({ ...base, terminal: 'cmux', cwd: dir, command: 'ads work', env: {}, exec })
    expect(calls.at(-1)).toEqual(['open', ['-a', CMUX, dir]])
    expect(r.warning).toMatch(/type "ads work".*Automation/s)
  })

  it('refused at new-workspace: same fallbacks', async () => {
    const dir = tmp()
    const { exec, calls } = fakeExec({ 'cmux new-workspace': { code: 1, stderr: 'Error: Access denied' }, osascript: { code: 1, stderr: 'boom' } })
    const r = await launchInTerminal({ ...base, terminal: 'cmux', cwd: dir, command: 'claude', env: { CMUX_SURFACE_ID: 's' }, exec })
    expect(r.warning).toMatch(/type "claude"/)
    expect(calls.at(-1)).toEqual(['open', ['-a', CMUX, dir]])
  })
})

describe.skipIf(IS_WIN)('resolveStartCommand', () => {
  const registry = (home: string) => {
    const file = path.join(home, '.claude-profiles.json')
    writeFileSync(
      file,
      JSON.stringify({
        profiles: [
          { name: 'personal', command: 'claude-personal', config_dir: '~/.claude', skip_permissions: false, env: {} },
          { name: 'work', command: 'claude-work', config_dir: '~/.claude-work', skip_permissions: false, env: {} },
        ],
      }),
    )
    return { registryPath: file, home, os: 'darwin' as const }
  }

  it('managed profile → ads <name> (by name or command)', async () => {
    const e = registry(tmp())
    expect(await resolveStartCommand('work', e)).toBe('ads work')
    expect(await resolveStartCommand('claude-work', e)).toBe('ads work')
    expect(await resolveStartCommand('personal', e)).toBe('ads personal')
  })

  it('no registry: personal/primary → claude, anything else is an error', async () => {
    const home = tmp()
    const e = { registryPath: path.join(home, 'none.json'), home, os: 'darwin' as const }
    expect(await resolveStartCommand('personal', e)).toBe('claude')
    expect(await resolveStartCommand('primary', e)).toBe('claude')
    await expect(resolveStartCommand('work', e)).rejects.toThrow(/Unknown profile/)
  })
})
