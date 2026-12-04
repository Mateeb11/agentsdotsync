// Regression tests for the Phase 3 review findings (apply/plan/rcparse/adopt/doctor/links/paths). Fake homes only.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { adoptCandidates, keptAsIs, planAdopt } from '../src/core/profiles/adopt.js'
import { applyChangeSet, applyPlanId, PathNotAllowedError, PlanError, rememberPlan, takePlan, undo } from '../src/core/profiles/apply.js'
import { doctor } from '../src/core/profiles/doctor.js'
import { createLink } from '../src/core/profiles/links.js'
import { currentOS, isPrimaryConfigDir } from '../src/core/profiles/paths.js'
import { planRegistry, seedSettings } from '../src/core/profiles/plan.js'
import { parseRc } from '../src/core/profiles/rcparse.js'
import { atomicWrite } from '../src/core/profiles/registry.js'
import type { ChangeSet, Registry } from '../src/core/profiles/types.js'
import { fakeMachine, IS_WIN, macHome, tmpDir, write } from './profiles-helpers.js'

const P = (name: string, extra: Partial<Registry['profiles'][number]> = {}) => ({ name, command: `claude-${name}`, config_dir: `~/.claude-${name}`, skip_permissions: false, env: {}, ...extra })
const PERSONAL = { name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} }
const cs = (id: string, actions: ChangeSet['actions']): ChangeSet => ({ id, title: id, actions, warnings: [], blockedBy: [], createdAt: Date.now() })
const crlfCount = (s: string) => (s.match(/\r\n/g) ?? []).length

describe.skipIf(IS_WIN)('1. symlinked rc / registry files', () => {
  it('atomicWrite writes the real file and keeps the link', async () => {
    const d = tmpDir()
    write(path.join(d, 'dot/zshrc'), 'a\n')
    symlinkSync(path.join(d, 'dot/zshrc'), path.join(d, '.zshrc'))
    await atomicWrite(path.join(d, '.zshrc'), 'b\n')
    expect(lstatSync(path.join(d, '.zshrc')).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(d, 'dot/zshrc'), 'utf8')).toBe('b\n')
  })

  it('adopt through a symlinked ~/.zshrc keeps the link; undo restores the dotfile (never deletes ~/.zshrc)', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const dot = tmpDir('dotfiles-')
    renameSync(path.join(home, '.zshrc'), path.join(dot, 'zshrc'))
    symlinkSync(path.join(dot, 'zshrc'), path.join(home, '.zshrc'))
    const orig = readFileSync(path.join(dot, 'zshrc'), 'utf8')
    const plan = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    await applyChangeSet(plan.changeSet, m.e)
    expect(lstatSync(path.join(home, '.zshrc')).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(dot, 'zshrc'), 'utf8')).toContain('# agentsdotsync: replaced by')
    await undo(m.e)
    expect(lstatSync(path.join(home, '.zshrc')).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(dot, 'zshrc'), 'utf8')).toBe(orig)
  })
})

describe.skipIf(IS_WIN)('2. mixed line endings', () => {
  it('commenting out and surgical undo keep every other line ending', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const zshrc = path.join(home, '.zshrc')
    const z = readFileSync(zshrc, 'utf8').replace(/(# me = personal[^\n]*)\n/, '$1\r\n')
    writeFileSync(zshrc, z)
    expect(crlfCount(z)).toBe(1)
    const plan = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    await applyChangeSet(plan.changeSet, m.e)
    expect(crlfCount(readFileSync(zshrc, 'utf8'))).toBe(1)
    writeFileSync(zshrc, readFileSync(zshrc, 'utf8') + 'echo later\n') // edited since → surgical undo
    await undo(m.e)
    expect(readFileSync(zshrc, 'utf8')).toBe(z + 'echo later\n')
  })
})

describe('3 / 10 / 14. rc parsing', () => {
  it('case patterns do not end the function early; two claude runs are a problem', () => {
    const [d] = parseRc('/h/.zshrc', `claude-w() {\n  case "$1" in\n    yolo) shift; CLAUDE_CONFIG_DIR=~/.cw claude --dangerously-skip-permissions "$@" ;;\n    *) CLAUDE_CONFIG_DIR=~/.cw claude "$@" ;;\n  esac\n}\necho tail`)
    expect([d.line, d.endLine]).toEqual([1, 6])
    expect(d.problems!.join()).toMatch(/more than once/)
  })
  it('a function whose end cannot be found is not adoptable', () => {
    const [d] = parseRc('/h/.zshrc', `claude-w() {\n  CLAUDE_CONFIG_DIR=~/.cw claude "$@"\n`)
    expect(d.problems!.join()).toMatch(/where this function ends/)
  })
  it('bare assignment before `;` is a problem; claude inside if/then is found; a second claude run is a problem', () => {
    expect(parseRc('/h/.zshrc', `alias claude-w='CLAUDE_CONFIG_DIR=~/.cw; claude'`)[0].problems!.join()).toMatch(/without export/)
    expect(parseRc('/h/.zshrc', `alias claude-w='export CLAUDE_CONFIG_DIR=~/.cw; claude'`)[0].problems).toEqual([])
    const [ifd] = parseRc('/h/.zshrc', `claude-w() {\n  if true; then CLAUDE_CONFIG_DIR=~/.cw claude --x "$@"; fi\n}`)
    expect(ifd).toMatchObject({ configDir: '~/.cw', flags: ['--x'], problems: [] })
    expect(parseRc('/h/.zshrc', `claude-w() {\n  CLAUDE_CONFIG_DIR=~/.cw claude --dangerously-skip-permissions "$@"\n  claude --version\n}`)[0].problems!.join()).toMatch(/more than once/)
  })
  it('joins backslash continuations and skips here-document bodies', () => {
    const [a] = parseRc('/h/.zshrc', `alias claude-w="CLAUDE_CONFIG_DIR=\\$HOME/.cw CLAUDE_CODE_USE_VERTEX=1 \\\n  claude --dangerously-skip-permissions"\necho after`)
    expect(a).toMatchObject({ line: 1, endLine: 2, configDir: '$HOME/.cw', env: { CLAUDE_CODE_USE_VERTEX: '1' }, flags: ['--dangerously-skip-permissions'], problems: [] })
    const [f] = parseRc('/h/.zshrc', `claude-w() {\n  cat <<'EOF2'\n  }\nEOF2\n  CLAUDE_CONFIG_DIR=~/.cw claude "$@"\n}\necho tail`)
    expect(f).toMatchObject({ line: 1, endLine: 6, configDir: '~/.cw', problems: [] })
  })
})

describe('4. quoted ~ after NAME=', () => {
  it('is flagged in an alias and in an export', () => {
    expect(parseRc('/h/.zshrc', `alias claude-x='CLAUDE_CONFIG_DIR="~/.cx" claude'`)[0].problems!.join()).toMatch(/quoted ~/)
    expect(parseRc('/h/.zshrc', `claude-x() {\n  export CLAUDE_CONFIG_DIR="~/.cx"\n  claude "$@"\n}`)[0].problems!.join()).toMatch(/quoted ~/)
  })
  it('is not adopted, and the old value is the literal string', () => {
    const defs = parseRc('/h/.zshrc', `alias claude-x='CLAUDE_CONFIG_DIR="~/.cx" claude'`)
    const [c] = adoptCandidates({ rcDefinitions: defs }, null, { home: '/h', os: 'linux', env: {} })
    expect(c.problems.join()).toMatch(/quoted ~/)
    expect(c.configDirValue).toBe('~/.cx')
  })
})

describe.skipIf(IS_WIN)('5. undo keeps content edited after sharing', () => {
  it('a merged skill edited since is moved aside, not deleted', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    write(path.join(home, '.claude-lab/settings.json'), '{}\n')
    write(path.join(home, '.claude-lab/skills/only-lab/SKILL.md'), 'lab v1\n')
    write(path.join(home, '.claude/skills/shared-one/SKILL.md'), 'p\n')
    const plan = await planRegistry(m.e, { launcher: 'shims', shared: ['skills'], profiles: [PERSONAL, P('lab')] }, { title: 'share' })
    await applyChangeSet(plan, m.e)
    write(path.join(home, '.claude-lab/skills/only-lab/SKILL.md'), 'lab v2 edited after sharing\n')
    const r = await undo(m.e)
    const aside = readdirSync(path.join(home, '.claude/skills')).find((n) => n.startsWith('only-lab.undo-kept.'))
    expect(aside).toBeTruthy()
    expect(readFileSync(path.join(home, '.claude/skills', aside!, 'SKILL.md'), 'utf8')).toBe('lab v2 edited after sharing\n')
    expect(r.kept.join()).toContain('only-lab.undo-kept.')
    expect(readFileSync(path.join(home, '.claude-lab/skills/only-lab/SKILL.md'), 'utf8')).toBe('lab v1\n') // the profile's own copy is back
  })
})

describe.skipIf(IS_WIN)('6. a profile folder that is really the primary', () => {
  it('a symlink to ~/.claude counts as the primary; links to itself are refused', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    write(path.join(home, '.claude/skills/mine/SKILL.md'), 'x\n')
    symlinkSync(path.join(home, '.claude'), path.join(home, '.claude-alias'))
    expect(isPrimaryConfigDir('~/.claude-alias', home)).toBe(true)
    const plan = await planRegistry(m.e, { launcher: 'shims', shared: ['skills'], profiles: [PERSONAL, P('alias')] }, { title: 'share' })
    expect(plan.actions.filter((a) => a.kind === 'link')).toEqual([])
    rmSync(path.join(home, '.claude/skills'), { recursive: true })
    await expect(createLink(path.join(home, '.claude-alias/skills'), path.join(home, '.claude/skills'), 'symlink', currentOS())).rejects.toThrow(/same place/)
  })
  it('~/.Claude on a case-insensitive disk is the primary', () => {
    const home = tmpDir()
    mkdirSync(path.join(home, '.claude'))
    if (!existsSync(path.join(home, '.CLAUDE'))) return // case-sensitive file system
    expect(isPrimaryConfigDir('~/.Claude', home)).toBe(true)
  })
})

describe.skipIf(IS_WIN)('7 / 17. stale previews', () => {
  it('refuses a settings.json created since the preview, and the plan stays retryable', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const plan = rememberPlan(await planRegistry(m.e, { launcher: 'shims', shared: [], profiles: [PERSONAL, P('lab')] }, { title: 't' }))
    write(path.join(home, '.claude-lab/settings.json'), '{"theme":"mine"}\n')
    await expect(applyPlanId(plan.id, m.e)).rejects.toThrow(/changed since the preview/)
    expect(readFileSync(path.join(home, '.claude-lab/settings.json'), 'utf8')).toBe('{"theme":"mine"}\n')
    expect(takePlan(plan.id, m.e.now()).id).toBe(plan.id) // still there after a refused apply
    rmSync(path.join(home, '.claude-lab/settings.json'))
    await applyPlanId(plan.id, m.e)
    expect(() => takePlan(plan.id, m.e.now())).toThrow(/Unknown or already used/)
  })
  it('refuses to overwrite a registry edited since the preview', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    await applyChangeSet(await planRegistry(m.e, { launcher: 'shims', shared: [], profiles: [PERSONAL, P('lab')] }, { title: 't' }), m.e)
    const stale = await planRegistry(m.e, { launcher: 'shims', shared: [], profiles: [PERSONAL, P('lab'), P('lab2')] }, { title: 't2' })
    const reg = JSON.parse(readFileSync(m.e.registryPath, 'utf8'))
    reg.profiles.push(P('other'))
    writeFileSync(m.e.registryPath, JSON.stringify(reg))
    await expect(applyChangeSet(stale, m.e)).rejects.toThrow(PlanError)
    expect(JSON.parse(readFileSync(m.e.registryPath, 'utf8')).profiles.map((p: { name: string }) => p.name)).toContain('other')
  })
})

describe.skipIf(IS_WIN)('8 / 9. which definitions are adopted', () => {
  it('the last of duplicate definitions is adopted, with a warning', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    writeFileSync(path.join(home, '.zshrc'), `alias claude-work="CLAUDE_CONFIG_DIR=\\$HOME/.claude-work CLOUD_ML_REGION=us-east5 claude"\nalias claude-work="CLAUDE_CONFIG_DIR=\\$HOME/.claude-work CLOUD_ML_REGION=global claude"\n`)
    const p = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    expect(p.adopted.map((a) => a.candidate.profile.env)).toEqual([{ CLOUD_ML_REGION: 'global' }])
    expect(p.changeSet.warnings.join()).toMatch(/defined 2 times/)
    expect(p.changeSet.actions.find((a) => a.kind === 'comment-rc-lines')).toMatchObject({ lines: [1] })
    expect(p.changeSet.actions.filter((a) => a.kind === 'comment-rc-lines')).toHaveLength(2) // both lines commented out
  })
  it('a helper that only exports CLAUDE_CONFIG_DIR is kept as is, not adopted', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    writeFileSync(path.join(home, '.zshrc'), `workenv() {\n  export CLAUDE_CONFIG_DIR=$HOME/.claude-work\n  export CLAUDE_CODE_USE_VERTEX=1\n}\n`)
    const p = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    expect(p.adopted).toEqual([])
    expect(p.keptAsIs.map((k) => k.name)).toContain('workenv')
    expect(keptAsIs({ rcDefinitions: parseRc('/h/.zshrc', `alias we='export CLAUDE_CONFIG_DIR=~/.cw'`) }).map((k) => k.name)).toEqual(['we'])
  })
})

describe.skipIf(IS_WIN)('11. allowed paths do not trust the registry being written', () => {
  it('refuses an rc_file outside the known startup files, and a config_dir that is home or a system folder', async () => {
    const home = tmpDir()
    const m = fakeMachine(home)
    write(path.join(home, '.ssh/config'), 'Host x\n')
    const reg = (r: object) => ({ kind: 'write-file' as const, path: m.e.registryPath, content: JSON.stringify(r), reason: 'registry' })
    await expect(applyChangeSet(cs('rc', [reg({ rc_file: '~/.ssh/config', profiles: [PERSONAL] }), { kind: 'comment-rc-lines', file: path.join(home, '.ssh/config'), lines: [1], text: ['Host x'] }]), m.e)).rejects.toThrow(PathNotAllowedError)
    for (const dir of ['~', '/etc', path.dirname(home)]) {
      const dirAbs = dir === '~' ? home : dir
      await expect(applyChangeSet(cs('dir', [reg({ profiles: [PERSONAL, P('x', { config_dir: dir })] }), { kind: 'write-file', path: path.join(dirAbs, 'settings.json'), content: '{}', reason: 's' }]), m.e)).rejects.toThrow(PathNotAllowedError)
    }
    expect(readFileSync(path.join(home, '.ssh/config'), 'utf8')).toBe('Host x\n')
    expect(existsSync(path.join(home, 'settings.json'))).toBe(false)
  })
})

describe('12. seeded settings.json', () => {
  it('drops the primary’s account/credential env and helpers, keeps preferences', () => {
    const primary = JSON.stringify({ theme: 'dark', apiKeyHelper: '/bin/key', awsAuthRefresh: 'x', awsCredentialExport: 'y', env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_USE_VERTEX: '1', AWS_PROFILE: 'p', ANTHROPIC_MODEL: 'opus', FOO: 'bar' } })
    expect(JSON.parse(seedSettings(primary, { profiles: [] }, false))).toEqual({ theme: 'dark', env: { ANTHROPIC_MODEL: 'opus', FOO: 'bar' } })
  })
})

describe.skipIf(IS_WIN)('13. doctor false positives', () => {
  it('accepts the marked PATH line, ignores model pins, and needs no login for an API-key profile', async () => {
    const home = tmpDir()
    write(path.join(home, '.zshrc'), 'export PATH="$HOME/.local/bin:$PATH" # added by agentsdotsync\n')
    write(path.join(home, '.claude/settings.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'opus' } }))
    write(path.join(home, '.claude-api/settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'k' } }))
    write(path.join(home, '.claude-profiles.json'), JSON.stringify({ launcher: 'shims', profiles: [PERSONAL, P('api', { env: { ANTHROPIC_MODEL: 'sonnet' } })] }))
    const m = fakeMachine(home, { pathDirs: [path.join(home, 'elsewhere')] })
    m.addLogin(null) // the primary is logged in; the api profile has no login
    const items = await doctor(m.e)
    expect(items.filter((h) => h.code === 'login-missing')).toEqual([])
    const codes = items.map((h) => h.code)
    expect(codes).not.toContain('not-on-path')
    expect(codes).not.toContain('env-in-primary')
    expect(codes).not.toContain('login-missing')
  })
})

describe.skipIf(IS_WIN)('15. undo is per entry, and JSON at the pointer', () => {
  it('a deleted rc file does not stop the rest of the undo', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const plan = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    await applyChangeSet(plan.changeSet, m.e)
    rmSync(path.join(home, '.zshrc'))
    const r = await undo(m.e)
    expect(r.kept).toContain(realpathSync(home) + '/.zshrc')
    expect(existsSync(m.e.registryPath)).toBe(false) // the rest was undone
    expect(existsSync(path.join(home, '.local/bin/claude-work'))).toBe(false)
  })
  it('edit-json undo reverts only our value when the file changed since', async () => {
    const home = tmpDir()
    const f = path.join(home, '.claude.json')
    write(f, JSON.stringify({ mcpServers: {}, numStartups: 1 }))
    const m = fakeMachine(home)
    await applyChangeSet(cs('ej', [{ kind: 'edit-json', path: f, pointer: '/mcpServers/a', before: undefined, after: { command: 'x' }, reason: 'add a' }]), m.e)
    const doc = JSON.parse(readFileSync(f, 'utf8'))
    doc.numStartups = 2 // Claude rewrote the file
    writeFileSync(f, JSON.stringify(doc))
    const r = await undo(m.e)
    expect(r.restored).toContain(f)
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ mcpServers: {}, numStartups: 2 })
  })
})

describe.skipIf(IS_WIN)('16. copy-session overwrite', () => {
  it('keeps the old target aside, replaces (not merges) the folder, and undo restores it', async () => {
    const home = tmpDir()
    const m = fakeMachine(home)
    write(m.e.registryPath, JSON.stringify({ launcher: 'shims', profiles: [PERSONAL, P('work')] }))
    const src = path.join(home, '.claude/projects/p')
    const dst = path.join(home, '.claude-work/projects/p')
    write(path.join(src, 'id.jsonl'), 'new\n')
    write(path.join(src, 'id/a.txt'), 'new a\n')
    write(path.join(dst, 'id.jsonl'), 'old\n')
    write(path.join(dst, 'id/stale.txt'), 'stale\n')
    await applyChangeSet(
      cs('copy', [
        { kind: 'copy-session', from: path.join(src, 'id'), to: path.join(dst, 'id'), move: false },
        { kind: 'copy-session', from: path.join(src, 'id.jsonl'), to: path.join(dst, 'id.jsonl'), move: false },
      ]),
      m.e,
    )
    expect(readFileSync(path.join(dst, 'id.jsonl'), 'utf8')).toBe('new\n')
    expect(readdirSync(path.join(dst, 'id'))).toEqual(['a.txt'])
    await undo(m.e)
    expect(readFileSync(path.join(dst, 'id.jsonl'), 'utf8')).toBe('old\n')
    expect(readdirSync(path.join(dst, 'id'))).toEqual(['stale.txt'])
    expect(readdirSync(dst).sort()).toEqual(['id', 'id.jsonl'])
  })
})
