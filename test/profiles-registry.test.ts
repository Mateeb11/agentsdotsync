import { readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeWrapper } from '../src/core/profiles/before-start.js'
import { displayPath, expandConfigDir, isPrimaryConfigDir, keychainService } from '../src/core/profiles/paths.js'
import { parseRc, shellWords } from '../src/core/profiles/rcparse.js'
import { accountOf, readRegistry, suggestCommand, suggestFolder, validateCommandName, validateProfileName, writeRegistry } from '../src/core/profiles/registry.js'
import { fakeMachine, IS_WIN, tmpDir, WORK_ALIAS } from './profiles-helpers.js'

describe('registry', () => {
  it('round-trips and keeps unknown keys (top level and per profile)', async () => {
    const home = tmpDir()
    const { e } = fakeMachine(home)
    const raw = {
      rc_file: '~/.zshrc',
      somethingNew: { keep: true },
      shared: ['skills'],
      profiles: [
        { name: 'personal', command: 'claude-yolo', config_dir: '~/.claude', skip_permissions: true, env: {}, colour: 'blue' },
        { name: 'work', command: 'claude-work', config_dir: '$HOME/.claude-work', skip_permissions: true, env: { CLAUDE_CODE_USE_VERTEX: '1' } },
      ],
    }
    writeFileSync(e.registryPath, JSON.stringify(raw))
    const r = await readRegistry(e)
    expect(r.errors).toEqual([])
    await writeRegistry(r.registry!, e)
    const back = JSON.parse(readFileSync(e.registryPath, 'utf8'))
    expect(back.somethingNew).toEqual({ keep: true })
    expect(back.profiles[0].colour).toBe('blue')
    expect(back.profiles[1].config_dir).toBe('$HOME/.claude-work') // exact string, not expanded
    expect(back.launcher).toBe('shims')
    if (!IS_WIN) expect(statSync(e.registryPath).mode & 0o777).toBe(0o600)
  })

  it('reports duplicates and two primaries', async () => {
    const home = tmpDir()
    const { e } = fakeMachine(home)
    writeFileSync(e.registryPath, JSON.stringify({ profiles: [{ name: 'a', command: 'x', config_dir: '~/.claude' }, { name: 'a', command: 'x', config_dir: '$HOME/.claude' }] }))
    const r = await readRegistry(e)
    expect(r.errors.join(' ')).toMatch(/duplicate profile name/)
    expect(r.errors.join(' ')).toMatch(/duplicate command/)
    expect(r.errors.join(' ')).toMatch(/only one profile/)
  })

  it('derives the account from env', () => {
    expect(accountOf({ env: { CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'p', CLOUD_ML_REGION: 'global' } })).toEqual({ type: 'vertex', project: 'p', region: 'global' })
    expect(accountOf({ env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' } }).type).toBe('bedrock')
    expect(accountOf({ env: {} }).type).toBe('claude-ai')
  })
})

describe('names', () => {
  const ctx = { registry: null, existing: ['claude-old', 'gs'] }
  it('refuses claude in every form and the app commands', () => {
    for (const n of ['claude', 'Claude', 'claude.cmd', 'claude.ps1', 'claude.exe', 'ads', 'adsync', 'agentsdotsync']) expect(validateCommandName(n, ctx)).not.toBeNull()
  })
  it('checks characters and clashes', () => {
    expect(validateCommandName('claude-work', ctx)).toBeNull()
    expect(validateCommandName('cw.2_x', ctx)).toBeNull()
    expect(validateCommandName('-bad', ctx)).not.toBeNull()
    expect(validateCommandName('has space', ctx)).not.toBeNull()
    expect(validateCommandName('a'.repeat(65), ctx)).not.toBeNull()
    expect(validateCommandName('gs', ctx)).toMatch(/already exists/)
    expect(validateCommandName('claude-old', { ...ctx, replacing: ['claude-old'] })).toBeNull()
    const registry = { profiles: [{ name: 'w', command: 'cw', config_dir: '~/.claude-w', skip_permissions: false, env: {} }] }
    expect(validateCommandName('cw', { registry, existing: [] })).toMatch(/Another profile/)
    expect(validateCommandName('cw', { registry, existing: [], current: 'w' })).toBeNull()
  })
  it('validates profile names and suggests', () => {
    expect(validateProfileName('work', null)).toBeNull()
    expect(validateProfileName('Work', null)).not.toBeNull()
    expect(validateProfileName('-x', null)).not.toBeNull()
    expect(suggestCommand('work')).toBe('claude-work')
    expect(suggestFolder('work')).toBe('~/.claude-work')
  })
})

describe('paths', () => {
  it('expands only a leading home and keeps the rest byte for byte', () => {
    expect(expandConfigDir('$HOME/.claude-work', '/Users/m', 'darwin')).toBe('/Users/m/.claude-work')
    expect(expandConfigDir('${HOME}/.claude-work/', '/Users/m', 'darwin')).toBe('/Users/m/.claude-work/')
    expect(expandConfigDir('~/.claude-work', '/Users/m', 'darwin')).toBe('/Users/m/.claude-work')
    expect(expandConfigDir('/opt/x/$HOME', '/Users/m', 'darwin')).toBe('/opt/x/$HOME')
    expect(expandConfigDir('%USERPROFILE%\\.claude-work', 'C:\\Users\\m', 'win32')).toBe('C:\\Users\\m\\.claude-work')
    expect(isPrimaryConfigDir('$HOME/.claude/', '/Users/m', 'darwin')).toBe(true)
    expect(isPrimaryConfigDir('~/.claude-work', '/Users/m', 'darwin')).toBe(false)
    expect(displayPath('/Users/m/.zshrc', '/Users/m')).toBe('~/.zshrc')
  })
  it('names the login keychain entry from the exact CLAUDE_CONFIG_DIR value (sha256, first 8 hex)', () => {
    expect(keychainService(null)).toBe('Claude Code-credentials')
    // the two entries that exist on the author's Mac
    expect(keychainService('/Users/alex/.claude-work')).toBe('Claude Code-credentials-c381b4cb')
    expect(keychainService('/Users/alex/.claude-personal')).toBe('Claude Code-credentials-a2832eae')
    expect(keychainService('/Users/alex/.claude-work/')).not.toBe('Claude Code-credentials-c381b4cb')
  })
})

describe('rc parsing', () => {
  it('parses the real claude-work alias exactly', () => {
    const [d] = parseRc('/h/.zshrc', `# x\n${WORK_ALIAS}\n`)
    expect(d).toMatchObject({ kind: 'alias', name: 'claude-work', line: 2, endLine: 2, configDir: '$HOME/.claude-work', flags: ['--dangerously-skip-permissions'], problems: [] })
    expect(d.env).toEqual({
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: 'my-gcp-project',
      CLOUD_ML_REGION: 'global',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5[1m]',
    })
  })
  it('parses functions, exports, the skill block, fish and PowerShell', () => {
    const sh = parseRc(
      '/h/.bashrc',
      [
        'cw() {',
        '  export CLAUDE_CONFIG_DIR="$HOME/.claude-cw"',
        '  export ANTHROPIC_MODEL=opus',
        '  command claude --verbose "$@"',
        '}',
        'export CLAUDE_CONFIG_DIR=~/.claude-leak',
        '# >>> claude-profiles >>>',
        'claude-work() {  # profile: work',
        '  (',
        '    export CLAUDE_CONFIG_DIR="$HOME/.claude-work"',
        '    command claude --dangerously-skip-permissions "$@"',
        '  )',
        '}',
        '# <<< claude-profiles <<<',
        'alias bad="CLAUDE_CONFIG_DIR=$FOO/x claude"',
      ].join('\n'),
    )
    expect(sh.map((d) => [d.kind, d.name, d.line, d.endLine])).toEqual([
      ['function', 'cw', 1, 5],
      ['export', 'CLAUDE_CONFIG_DIR', 6, 6],
      ['skill-block', 'claude-work', 8, 13],
      ['alias', 'bad', 15, 15],
    ])
    expect(sh[0]).toMatchObject({ configDir: '$HOME/.claude-cw', env: { ANTHROPIC_MODEL: 'opus' }, flags: ['--verbose'] })
    expect(sh[3].problems!.join()).toMatch(/variable \$FOO/)
    const fish = parseRc('/h/.config/fish/config.fish', "function cw\n  set -gx CLAUDE_CONFIG_DIR ~/.claude-cw\n  claude $argv\nend\nalias cx 'env CLAUDE_CONFIG_DIR=$HOME/.claude-x claude'")
    expect(fish.map((d) => [d.name, d.configDir])).toEqual([['cw', '~/.claude-cw'], ['cx', '$HOME/.claude-x']])
    const ps = parseRc('/h/profile.ps1', 'function claude-work {\n  $env:CLAUDE_CONFIG_DIR = "$HOME\\.claude-work"\n  claude --dangerously-skip-permissions @args\n}')
    expect(ps[0]).toMatchObject({ name: 'claude-work', configDir: '$HOME\\.claude-work', flags: ['--dangerously-skip-permissions'], endLine: 4 })
  })
  it('flags a quoted ~ (the shell would not expand it)', () => {
    expect(shellWords(`"~/x"`)[0].dynamic.join()).toMatch(/quoted ~/)
  })
})

describe('fixture sanity', () => {
  it('helpers resolve', () => expect(path.isAbsolute(tmpDir())).toBe(true))
})

describe('claude() wrapper → pre-launch steps', () => {
  const ZSH_WRAPPER = [
    'claude() {',
    '  if [[ -z "$CLAUDECODE" && -x "$HOME/.claude/sync-mcp-servers.sh" ]]; then',
    '    "$HOME/.claude/sync-mcp-servers.sh" || echo "claude: MCP sync failed, continuing" >&2',
    '  fi',
    '  command claude "$@"',
    '}',
  ].join('\n')
  it('reads the exact zsh wrapper into one step', () => {
    const [def] = parseRc('/h/.zshrc', ZSH_WRAPPER)
    expect(def).toMatchObject({ kind: 'function', name: 'claude', line: 1, endLine: 6, configDir: null })
    expect(analyzeWrapper(def, '/h')).toEqual({
      steps: [{ run: '$HOME/.claude/sync-mcp-servers.sh', skipInsideSession: true, continueOnError: true, from: 'rc:~/.zshrc:1' }],
      problems: [],
    })
  })
  it('one-line bash and fish wrappers', () => {
    const [b] = parseRc('/h/.bashrc', 'claude() { ~/bin/pre.sh --quiet || return 1; command claude "$@"; }')
    expect(analyzeWrapper(b).steps).toEqual([{ run: '~/bin/pre.sh --quiet', skipInsideSession: false, continueOnError: false, from: 'rc:/h/.bashrc:1' }])
    const [f] = parseRc('/h/.config/fish/config.fish', 'function claude\n  if test -z "$CLAUDECODE"; and test -x $HOME/s.sh\n    $HOME/s.sh\n  end\n  command claude $argv\nend')
    expect(analyzeWrapper(f)).toMatchObject({ steps: [{ run: '$HOME/s.sh', skipInsideSession: true, continueOnError: true }], problems: [] })
  })
  it('lists what cannot be carried over', () => {
    const [d] = parseRc('/h/.zshrc', 'claude() {\n  export FOO=1\n  command claude --verbose "$@"\n  echo done\n}')
    const p = analyzeWrapper(d).problems.join(' | ')
    expect(p).toMatch(/changes the shell/)
    expect(p).toMatch(/adds --verbose/)
    expect(p).toMatch(/after claude exits/)
  })
})
