import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRealClaude } from '../src/core/profiles/detect.js'
import { buildLaunch, checkLaunch, formatSpec, launchEnv, runLaunch } from '../src/core/profiles/launcher.js'
import { assertNotClaude, pathEntryAction, pathRcLine, shimFiles } from '../src/core/profiles/shims.js'
import { expandConfigDir, keychainService } from '../src/core/profiles/paths.js'
import type { Registry } from '../src/core/profiles/types.js'
import { fakeMachine, IS_WIN, tmpDir, write } from './profiles-helpers.js'

const REG: Registry = {
  launcher: 'shims',
  profiles: [
    { name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} },
    {
      name: 'work',
      command: 'claude-work',
      config_dir: '$HOME/.claude-work',
      skip_permissions: true,
      env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'my-gcp-project', CLOUD_ML_REGION: 'global', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5[1m]' },
    },
    { name: 'bed', command: 'claude-bed', config_dir: '~/.claude-bed', skip_permissions: false, env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' } },
  ],
}
const opts = { home: '/Users/m', resolveClaude: () => '/usr/bin/claude' }

describe('buildLaunch', () => {
  it('primary: unsets CLAUDE_CONFIG_DIR and every profile env key, sets nothing', () => {
    const s = buildLaunch(REG, 'personal', ['--resume', 'x'], {}, 'darwin', opts)
    expect(s.primary).toBe(true)
    expect(s.configDir).toBeNull()
    expect(s.set).toEqual({})
    expect(s.unset).toContain('CLAUDE_CONFIG_DIR')
    expect(s.unset).toEqual(expect.arrayContaining(['CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION']))
    expect(s.args).toEqual(['--resume', 'x'])
  })
  it('other profile: exact config_dir string expanded like the shell, own env, skip flag once', () => {
    const s = buildLaunch(REG, 'work', ['--dangerously-skip-permissions', '-c'], {}, 'darwin', opts)
    expect(s.configDir).toBe('/Users/m/.claude-work')
    expect(s.set.CLAUDE_CONFIG_DIR).toBe('/Users/m/.claude-work')
    expect(s.set.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-5-5[1m]')
    expect(s.unset).toEqual(['AWS_REGION', 'CLAUDE_CODE_USE_BEDROCK'])
    expect(s.args).toEqual(['--dangerously-skip-permissions', '-c'])
    // a trailing slash is part of the exact string (it changes the login entry), so it's kept
    const slash = buildLaunch({ profiles: [{ ...REG.profiles[1], config_dir: '~/.claude-work/' }] }, 'work', [], {}, 'darwin', opts)
    expect(slash.configDir).toBe('/Users/m/.claude-work/')
  })
  it('finds a profile by command too, and refuses unknown names', () => {
    expect(buildLaunch(REG, 'claude-work', [], {}, 'darwin', opts).profile).toBe('work')
    expect(() => buildLaunch(REG, 'nope', [], {}, 'darwin', opts)).toThrow(/No profile/)
  })
  it('launchEnv clears only registry keys; unrelated variables survive', () => {
    const s = buildLaunch(REG, 'personal', [], {}, 'darwin', opts)
    const env = launchEnv(s, { PATH: '/bin', CLAUDE_CONFIG_DIR: '/x', CLAUDE_CODE_USE_VERTEX: '1', OTHER_TOOL_TOKEN: 'keep', ANTHROPIC_BASE_URL: 'keep' }, 'darwin')
    expect(env).toEqual({ PATH: '/bin', OTHER_TOOL_TOKEN: 'keep', ANTHROPIC_BASE_URL: 'keep' })
  })
  it('--check output carries no secret values and shows login presence', async () => {
    const home = tmpDir()
    const m = fakeMachine(home, { os: 'darwin' })
    const reg: Registry = { profiles: [{ ...REG.profiles[1], env: { ...REG.profiles[1].env, SOME_API_KEY: 'sk-secret-value' } }] }
    const spec = buildLaunch(reg, 'work', [], m.e.env, 'darwin', { home, resolveClaude: () => '/bin/claude' })
    const checked = await checkLaunch(reg, spec, m.e)
    expect(checked.loginFound).toBe(false) // service name not in the fake keychain
    const text = formatSpec(checked, reg).join('\n')
    expect(text).not.toContain('sk-secret-value')
    expect(text).toContain('Login: not found')
    expect(m.calls[0][0]).toBe('security')
    expect(m.calls[0][1]).not.toContain('-w') // never asks for the secret
    expect(m.calls[0][1]).not.toContain('-g')
    m.keychain.add(keychainService(`${home}/.claude-work`))
    expect((await checkLaunch(reg, spec, m.e)).loginFound).toBe(true)
  })
})

describe('real claude resolution', () => {
  it.skipIf(IS_WIN)('finds claude in the shim folder itself, skipping files the app made', () => {
    const home = tmpDir()
    const bin = path.join(home, '.local', 'bin')
    const other = path.join(home, 'other')
    write(path.join(other, 'claude'), '#!/bin/sh\n# managed by agentsdotsync — should never exist\n', 0o755)
    write(path.join(bin, 'claude'), '#!/bin/sh\necho real\n', 0o755)
    const m = fakeMachine(home, { pathDirs: [other, bin] })
    expect(resolveRealClaude(m.e)).toBe(path.join(bin, 'claude'))
  })
})

describe('shims', () => {
  const e = (o: 'darwin' | 'linux' | 'win32') => ({ home: o === 'win32' ? 'C:\\Users\\m' : '/Users/m', os: o, env: { LOCALAPPDATA: 'C:\\Users\\m\\AppData\\Local' } })
  it('sh shim: marker, calls ads, self-contained fallback (exact dir, unset others, skip flag)', () => {
    const [f] = shimFiles(REG, REG.profiles[1], e('darwin'))
    expect(f.path).toBe('/Users/m/.local/bin/claude-work')
    expect(f.mode).toBe(0o755)
    expect(f.content).toMatch(/^#!\/bin\/sh\n# managed by agentsdotsync/)
    expect(f.content).toContain(`if command -v ads >/dev/null 2>&1; then exec ads 'work' "$@"; fi`)
    expect(f.content).toContain('unset AWS_REGION CLAUDE_CODE_USE_BEDROCK\n')
    expect(f.content).toContain('export CLAUDE_CONFIG_DIR="$HOME/.claude-work"')
    expect(f.content).toContain(`export ANTHROPIC_DEFAULT_OPUS_MODEL='claude-opus-5-5[1m]'`)
    expect(f.content).toContain(`exec claude '--dangerously-skip-permissions' "$@"`)
  })
  it('primary shim (skill-style registry with a command) never sets CLAUDE_CONFIG_DIR', () => {
    const reg: Registry = { profiles: [{ ...REG.profiles[0], command: 'claude-yolo', skip_permissions: true }, REG.profiles[1]] }
    const [f] = shimFiles(reg, reg.profiles[0], e('linux'))
    expect(f.content).not.toMatch(/export CLAUDE_CONFIG_DIR/)
    expect(f.content).toMatch(/unset .*CLAUDE_CONFIG_DIR/)
  })
  it('Windows: .cmd (setlocal, call ads) and .ps1 (restores env) in %LOCALAPPDATA%', () => {
    const [cmd, ps1] = shimFiles(REG, REG.profiles[1], e('win32'))
    expect(cmd.path).toBe('C:\\Users\\m\\AppData\\Local\\agentsdotsync\\bin\\claude-work.cmd')
    expect(ps1.path.endsWith('claude-work.ps1')).toBe(true)
    expect(cmd.content).toContain('rem managed by agentsdotsync')
    expect(cmd.content).toContain('setlocal')
    expect(cmd.content).toContain('call ads work %*')
    expect(cmd.content).toContain('set "CLAUDE_CONFIG_DIR=%USERPROFILE%/.claude-work"')
    expect(cmd.content).toContain('set "CLAUDE_CODE_USE_BEDROCK="')
    expect(cmd.content).toContain('call claude "--dangerously-skip-permissions" %*')
    expect(cmd.content).toContain('\r\n')
    expect(ps1.content).toContain("& ads 'work' @args")
    expect(ps1.content).toContain("$env:CLAUDE_CONFIG_DIR = $HOME + '/.claude-work'")
    expect(ps1.content).toContain('finally')
  })
  it('never creates a command named claude', () => {
    for (const n of ['claude', 'CLAUDE.cmd', '/x/claude.ps1', 'C:\\x\\claude.exe']) expect(() => assertNotClaude(n)).toThrow()
    const reg: Registry = { profiles: [{ ...REG.profiles[1], command: 'claude' }] }
    expect(() => shimFiles(reg, reg.profiles[0], e('darwin'))).toThrow(/never shadowed/)
    for (const o of ['darwin', 'linux', 'win32'] as const) {
      for (const p of REG.profiles) for (const f of shimFiles(REG, p, e(o))) expect(path.basename(f.path).replace(/\.(cmd|ps1)$/, '')).not.toBe('claude')
    }
  })
  it('PATH: appended (never prepended) with a marker; user PATH on Windows; nothing when present', () => {
    expect(pathRcLine('/Users/m/.local/bin', '/Users/m', '/Users/m/.zshrc')).toBe('export PATH="$PATH:$HOME/.local/bin"  # added by agentsdotsync')
    expect(pathRcLine('/Users/m/.local/bin', '/Users/m', '/Users/m/.config/fish/config.fish')).toBe('set -gx PATH $PATH $HOME/.local/bin  # added by agentsdotsync')
    expect(pathEntryAction({ ...e('darwin'), env: { PATH: '/usr/bin' } }, '/Users/m/.zshrc')).toMatchObject({ how: 'rc-line', file: '/Users/m/.zshrc' })
    expect(pathEntryAction({ ...e('darwin'), env: { PATH: '/usr/bin:/Users/m/.local/bin' } }, '/Users/m/.zshrc').how).toBe('already')
    expect(pathEntryAction({ ...e('win32'), env: { ...e('win32').env, PATH: 'C:\\Windows' } }, null).how).toBe('user-path')
  })
})

describe.skipIf(IS_WIN)('shims and launcher end to end (sh)', () => {
  // A fake claude that records its env + args, an unrelated variable that must survive.
  function setup(withAds: boolean) {
    const home = tmpDir()
    const bin = path.join(home, 'bin')
    const out = path.join(home, 'out.txt')
    write(path.join(bin, 'claude'), `#!/bin/sh\n{ echo "ARGS=$*"; echo "DIR=\${CLAUDE_CONFIG_DIR-<unset>}"; echo "BED=\${CLAUDE_CODE_USE_BEDROCK-<unset>}"; echo "VTX=\${CLAUDE_CODE_USE_VERTEX-<unset>}"; echo "KEEP=\${KEEP_ME-<unset>}"; } > "${out}"\nexit 3\n`, 0o755)
    if (withAds) write(path.join(bin, 'ads'), `#!/bin/sh\necho "ADS $*" > "${out}"\n`, 0o755)
    const m = fakeMachine(home, { pathDirs: [bin], os: 'linux' })
    const [shim] = shimFiles(REG, REG.profiles[1], m.e)
    write(shim.path, shim.content, shim.mode)
    return { home, bin, out, shim, m }
  }
  const env = (home: string, bin: string) => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, KEEP_ME: 'yes', CLAUDE_CODE_USE_BEDROCK: '1' })

  it('with ads installed the shim just runs `ads work …`', () => {
    const { home, bin, out, shim } = setup(true)
    execFileSync(shim.path, ['--resume', 'abc'], { env: env(home, bin) })
    expect(readFileSync(out, 'utf8').trim()).toBe('ADS work --resume abc')
  })
  it('without ads the fallback gives claude the same dir string as the launcher', () => {
    const { home, bin, out, shim } = setup(false)
    try {
      execFileSync(shim.path, ['-c'], { env: env(home, bin) })
    } catch (err) {
      expect((err as { status: number }).status).toBe(3)
    }
    const got = readFileSync(out, 'utf8')
    expect(got).toContain('ARGS=--dangerously-skip-permissions -c')
    expect(got).toContain(`DIR=${expandConfigDir('$HOME/.claude-work', home, 'linux')}`)
    expect(got).toContain('BED=<unset>')
    expect(got).toContain('VTX=1')
    expect(got).toContain('KEEP=yes')
  })
  it('runLaunch starts claude with the env, passes args and the exit code', async () => {
    const { home, bin, out, m } = setup(false)
    const spec = buildLaunch(REG, 'work', ['-p', 'hi'], env(home, bin), 'linux', { home })
    expect(spec.claude).toBe(path.join(bin, 'claude'))
    const res = await runLaunch(spec, { registry: REG, env: m.e, baseEnv: env(home, bin), onNotice: () => {} })
    expect(res.code).toBe(3)
    const got = readFileSync(out, 'utf8')
    expect(got).toContain(`DIR=${home}/.claude-work`)
    expect(got).toContain('ARGS=--dangerously-skip-permissions -p hi')
    expect(got).toContain('BED=<unset>')
    expect(got).toContain('KEEP=yes')
  })
})

describe.runIf(IS_WIN)('launcher on Windows (.cmd claude)', () => {
  it('runLaunch runs a claude.cmd and passes the exit code', async () => {
    const home = tmpDir()
    const bin = path.join(home, 'bin')
    const out = path.join(home, 'out.txt')
    write(path.join(bin, 'claude.cmd'), `@echo off\r\necho DIR=%CLAUDE_CONFIG_DIR% ARGS=%*> "${out}"\r\nexit /b 3\r\n`)
    const m = fakeMachine(home, { pathDirs: [bin] })
    const spec = buildLaunch(REG, 'work', ['-c'], m.e.env, 'win32', { home })
    expect(spec.claude!.toLowerCase()).toBe(path.join(bin, 'claude.cmd').toLowerCase())
    const res = await runLaunch(spec, { registry: REG, env: m.e, baseEnv: { ...process.env, ...m.e.env }, onNotice: () => {} })
    expect(res.code).toBe(3)
    expect(readFileSync(out, 'utf8')).toContain(`DIR=${home}/.claude-work`)
  })
})
