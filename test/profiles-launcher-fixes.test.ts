// Regression tests for the Phase 3 review (launcher, shims, pre-launch steps, registry checks).
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveProgram, splitRun, stepCommand } from '../src/core/profiles/before-start.js'
import { buildLaunch, npmCmdTarget } from '../src/core/profiles/launcher.js'
import { validateRegistry } from '../src/core/profiles/registry.js'
import { shimFiles } from '../src/core/profiles/shims.js'
import type { OS, Registry } from '../src/core/profiles/types.js'
import { IS_WIN, tmpDir } from './profiles-helpers.js'

const opts = { home: '/Users/m', resolveClaude: () => '/usr/bin/claude' }
const env = (os: OS) => ({ home: os === 'win32' ? 'C:\\Users\\m' : '/Users/m', os, env: os === 'win32' ? { LOCALAPPDATA: 'C:\\Users\\m\\AppData\\Local' } : {} })
const work = (extra: Partial<Registry['profiles'][number]> = {}) => ({ name: 'work', command: 'claude-work', config_dir: '~/.claude-work', skip_permissions: true, env: { CLOUD_ML_REGION: 'global' }, ...extra })

describe('launcher review fixes', () => {
  it('profile args stay whole and first; only the skip flag is de-duplicated', () => {
    const reg: Registry = { profiles: [work({ args: ['--model', 'opus'] })] }
    expect(buildLaunch(reg, 'work', ['-p', 'opus'], {}, 'darwin', opts).args).toEqual(['--dangerously-skip-permissions', '--model', 'opus', '-p', 'opus'])
    expect(buildLaunch(reg, 'work', ['--dangerously-skip-permissions'], {}, 'darwin', opts).args).toEqual(['--model', 'opus', '--dangerously-skip-permissions'])
  })
  it('CLAUDE_CONFIG_DIR never comes from env; the primary never gets it', () => {
    const reg: Registry = { profiles: [{ name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: { CLAUDE_CONFIG_DIR: '/tmp/x', PATH: '/x' } }, work({ env: { CLAUDE_CONFIG_DIR: '/tmp/y' } })] }
    const p = buildLaunch(reg, 'personal', [], {}, 'darwin', opts)
    expect(p.set).toEqual({})
    expect(p.unset).toContain('CLAUDE_CONFIG_DIR')
    expect(p.unset).not.toContain('PATH')
    expect(buildLaunch(reg, 'work', [], {}, 'darwin', opts).set.CLAUDE_CONFIG_DIR).toBe('/Users/m/.claude-work')
  })
  it('refuses to start with a folder variable it cannot expand', () => {
    const s = buildLaunch({ profiles: [work({ config_dir: '$XDG_CONFIG_HOME/cw' })] }, 'work', [], {}, 'darwin', opts)
    expect(s.unexpandable).toBe(true)
  })
  it('finds the script behind npm claude.cmd so cmd.exe never re-reads the arguments', () => {
    const text = '@ECHO off\r\nGOTO start\r\n:start\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n'
    expect(npmCmdTarget('C:\\npm\\claude.cmd', text)).toBe('C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js')
    expect(npmCmdTarget('C:\\x\\claude.cmd', '@echo off\r\nfoo.exe %*')).toBeNull()
  })
})

describe('shim review fixes', () => {
  it('Windows: the exit code of `call ads` is not read inside a ( ) block', () => {
    const [cmd] = shimFiles({ profiles: [work()] }, work(), env('win32'))
    expect(cmd.content).toContain('where ads >nul 2>nul || goto noads\r\ncall ads work %*\r\nexit /b %ERRORLEVEL%\r\n:noads')
    expect(cmd.content).not.toMatch(/if %ERRORLEVEL%==0 \(/)
  })
  it('Windows: backslash paths in steps are kept, .ps1 goes through powershell, bare names through where', () => {
    const steps = [
      { run: 'C:\\tools\\sync.cmd --all', skipInsideSession: false, continueOnError: true },
      { run: 'C:\\tools\\sync.ps1', skipInsideSession: false, continueOnError: true },
      { run: 'node sync.js', skipInsideSession: false, continueOnError: true },
    ]
    const [cmd] = shimFiles({ profiles: [work()], before_start: steps }, work(), env('win32'))
    expect(cmd.content).toContain('if exist "C:\\tools\\sync.cmd" call "C:\\tools\\sync.cmd" "--all"')
    expect(cmd.content).toContain('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\tools\\sync.ps1"')
    expect(cmd.content).toContain('where "node" >nul 2>nul && call "node" "sync.js"')
  })
  it('sh: bare-name steps use command -v and ~ in arguments is expanded', () => {
    const [sh] = shimFiles({ profiles: [work()], before_start: [{ run: 'node ~/.claude/sync.js', skipInsideSession: true, continueOnError: true }] }, work(), env('darwin'))
    expect(sh.content).toContain(`command -v 'node' >/dev/null 2>&1; then 'node' "$HOME/.claude/sync.js"`)
  })
  it('home prefix matches the launcher exactly (case-sensitive, needs a separator)', () => {
    const [a] = shimFiles({ profiles: [work({ config_dir: '$Home/.cw' })] }, work({ config_dir: '$Home/.cw' }), env('darwin'))
    expect(a.content).toContain(`export CLAUDE_CONFIG_DIR='$Home/.cw'`)
    const [b] = shimFiles({ profiles: [work({ config_dir: '$HOMEDIR/x' })] }, work({ config_dir: '$HOMEDIR/x' }), env('darwin'))
    expect(b.content).toContain(`export CLAUDE_CONFIG_DIR='$HOMEDIR/x'`)
  })
  it('refuses unsafe names and env keys in generated files', () => {
    expect(() => shimFiles({ profiles: [] }, work({ name: 'work & calc' }), env('win32'))).toThrow()
    expect(() => shimFiles({ profiles: [] }, work({ env: { 'A B': '1' } }), env('darwin'))).toThrow()
    expect(() => shimFiles({ profiles: [] }, work({ env: { PATH: '/x' } }), env('darwin'))).toThrow()
  })
})

describe('registry review fixes', () => {
  it('rejects bad names, commands, env keys, relative / unexpandable / duplicate folders', () => {
    const { errors, registry } = validateRegistry({
      profiles: [
        { name: 'Work X', command: 'claude-x', config_dir: '~/.cx', env: {} },
        { name: 'a', command: 'claude', config_dir: '.claude-a', env: { CLAUDE_CONFIG_DIR: '/x', OK_KEY: '1' } },
        { name: 'b', command: 'claude-b', config_dir: '$XDG_CONFIG_HOME/b', env: {} },
        { name: 'c', command: 'claude-c', config_dir: '$HOME/.cx', env: {} },
      ],
    }, '/Users/m', 'darwin')
    const all = errors.join('\n')
    expect(all).toMatch(/name "Work X"/)
    expect(all).toMatch(/command "claude" is not allowed/)
    expect(all).toMatch(/CLAUDE_CONFIG_DIR is set from config_dir/)
    expect(all).toMatch(/must be a full path/)
    expect(all).toMatch(/can't be expanded/)
    expect(all).toMatch(/same folder/)
    expect(registry!.profiles[1].env).toEqual({ OK_KEY: '1' })
  })
})

describe.skipIf(IS_WIN)('pre-launch steps (sh)', () => {
  it('finds bare commands on PATH and expands ~ in arguments', () => {
    const d = tmpDir()
    mkdirSync(path.join(d, 'bin'))
    writeFileSync(path.join(d, 'bin', 'mysync'), '#!/bin/sh\n')
    chmodSync(path.join(d, 'bin', 'mysync'), 0o755)
    expect(resolveProgram('mysync', 'darwin', { PATH: path.join(d, 'bin') })).toBe(path.join(d, 'bin', 'mysync'))
    expect(resolveProgram('nope', 'darwin', { PATH: path.join(d, 'bin') })).toBeNull()
    expect(splitRun('node ~/.claude/s.js $HOME/x', '/Users/m', 'darwin').args).toEqual(['/Users/m/.claude/s.js', '/Users/m/x'])
  })
  it('Windows steps: .ps1 via powershell, .cmd quoted for cmd', () => {
    expect(stepCommand('C:\\a b\\s.ps1', ['x'], 'win32')).toEqual({ cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\a b\\s.ps1', 'x'], shell: false })
    expect(stepCommand('C:\\Jo Doe\\s.cmd', ['a b'], 'win32')).toEqual({ cmd: '"C:\\Jo Doe\\s.cmd" "a b"', args: [], shell: true })
  })
})

describe('Windows user PATH (raw registry value)', () => {
  it('appends once, keeps %VAR% entries and empty segments as they were, writes REG_EXPAND_SZ', async () => {
    const { appendUserPath } = await import('../src/core/profiles/shims.js')
    let value = '%JAVA_HOME%\\bin;;C:\\tools'
    const scripts: string[] = []
    const exec = async (_cmd: string, args: string[]) => {
      const s = args[args.length - 1]!
      scripts.push(s)
      const m = s.match(/SetValue\('Path', '((?:[^']|'')*)', \[Microsoft\.Win32\.RegistryValueKind\]::ExpandString\)/)
      if (m) value = m[1]!.replace(/''/g, "'")
      return { code: 0, stdout: m ? '' : value, stderr: '' }
    }
    expect(await appendUserPath('C:\\Users\\m\\AppData\\Local\\agentsdotsync\\bin', { exec })).toBe('%JAVA_HOME%\\bin;;C:\\tools')
    expect(value).toBe('%JAVA_HOME%\\bin;;C:\\tools;C:\\Users\\m\\AppData\\Local\\agentsdotsync\\bin')
    expect(scripts[0]).toContain('DoNotExpandEnvironmentNames')
    expect(await appendUserPath('c:\\users\\m\\appdata\\local\\agentsdotsync\\bin\\', { exec })).toBeNull()
  })
})
