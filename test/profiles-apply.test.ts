import { lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { adoptCandidates, planAdopt } from '../src/core/profiles/adopt.js'
import { applyChangeSet, applyPlanId, PathNotAllowedError, readChanges, rememberPlan, takePlan, undo } from '../src/core/profiles/apply.js'
import { profileCommand, adsMain } from '../src/core/profiles/cli.js'
import { detectSetup } from '../src/core/profiles/detect.js'
import { diagnose, doctor, gatherDoctorFacts } from '../src/core/profiles/doctor.js'
import { buildLaunch } from '../src/core/profiles/launcher.js'
import { keychainService } from '../src/core/profiles/paths.js'
import { planRegistry, PLAN_TTL_MS } from '../src/core/profiles/plan.js'
import { readRegistry } from '../src/core/profiles/registry.js'
import type { ChangeSet, Registry } from '../src/core/profiles/types.js'
import { changedPaths, fakeMachine, IS_WIN, macHome, tmpDir, treeSnapshot, WORK_ALIAS, write } from './profiles-helpers.js'

const capture = () => {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), interactive: false } }
}

describe.skipIf(IS_WIN)('adopt on a copy of this Mac (claude-work alias, ignored ~/.claude-personal)', () => {
  it('detects the layout: folders, logins by keychain name, the alias, the real claude in ~/.local/bin', async () => {
    const home = macHome()
    const m = fakeMachine(home, { env: { ADS_PROFILES_IGNORE: '~/.claude-personal' } })
    m.keychain.add(keychainService(null))
    m.keychain.add(keychainService(path.join(home, '.claude-work')))
    const det = await detectSetup(m.e)
    expect(det.folders.map((f) => [path.basename(f.path), f.hasLogin, f.hasClaudeJson, f.ignored])).toEqual([
      ['.claude', true, true, false],
      ['.claude-personal', false, false, true],
      ['.claude-work', true, true, false],
    ])
    expect(det.realClaude).toBe(path.join(home, '.local/bin/claude'))
    const cands = adoptCandidates(det, null, m.e)
    expect(cands.map((c) => c.definition.name)).toEqual(['claude-work']) // claude-me / claude-yolo set no folder; personal is ignored
  })

  it('adopt changes only the approved files, keeps the exact strings, comments (not deletes), and undo restores byte for byte', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const before = treeSnapshot(home)
    const zshBefore = readFileSync(path.join(home, '.zshrc'), 'utf8')

    const plan = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    expect(plan.adopted).toHaveLength(1)
    const { candidate, comparison } = plan.adopted[0]
    expect(candidate.profile).toMatchObject({ name: 'work', command: 'claude-work', config_dir: '$HOME/.claude-work', skip_permissions: true })
    expect(candidate.profile.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('claude-sonnet-5-5[1m]')
    expect(comparison.equal).toBe(true)
    expect(comparison.differences).toEqual([])
    expect(comparison.notes.join()).toMatch(/`claude` function/) // the zsh wrapper that the alias went through
    expect(plan.changeSet.blockedBy).toEqual([])
    expect(plan.changeSet.actions.map((a) => a.kind)).toEqual(['write-file', 'write-file', 'comment-rc-lines'])
    // nothing proposed for ~/.claude-personal
    expect(JSON.stringify(plan.changeSet.actions)).not.toContain('.claude-personal/')

    rememberPlan(plan.changeSet)
    await applyPlanId(plan.changeSet.id, m.e)
    const after = treeSnapshot(home)
    expect(changedPaths(before, after)).toEqual(['.claude-profiles.json', '.local/bin/claude-work', '.zshrc'])

    const zsh = readFileSync(path.join(home, '.zshrc'), 'utf8').split('\n')
    expect(zsh.length).toBe(zshBefore.split('\n').length) // nothing deleted
    expect(zsh).toContain(`# agentsdotsync: replaced by ~/.local/bin/claude-work — ${WORK_ALIAS}`)
    expect(zsh.filter((l) => l.startsWith('alias claude-'))).toHaveLength(2) // claude-yolo, claude-me untouched

    const reg = (await readRegistry(m.e)).registry!
    expect(reg.ignored).toEqual(['~/.claude-personal'])
    expect(reg.profiles.map((p) => [p.name, p.command, p.config_dir])).toEqual([
      ['personal', '', '~/.claude'],
      ['work', 'claude-work', '$HOME/.claude-work'],
    ])
    const spec = buildLaunch(reg, 'work', [], m.e.env, m.e.os, { home })
    expect(spec.configDir).toBe(`${home}/.claude-work`)
    expect(spec.claude).toBe(path.join(home, '.local/bin/claude'))

    // idempotent: planning the same again changes nothing
    const again = await planAdopt(m.e, { ignore: ['~/.claude-personal'] })
    expect(again.adopted).toEqual([])
    expect(again.changeSet.actions).toEqual([])

    // --check through the CLI
    const c = capture()
    m.keychain.add(keychainService(`${home}/.claude-work`))
    expect(await adsMain(['work', '--check'], { env: m.e, io: c.io })).toBe(0)
    expect(c.out.join('\n')).toContain(`CLAUDE_CONFIG_DIR: ${home}/.claude-work   (stored as $HOME/.claude-work)`)
    expect(c.out.join('\n')).toContain('Login: found')

    await undo(m.e)
    expect(changedPaths(before, treeSnapshot(home))).toEqual([])
    expect((await readChanges(m.e))[0].undone).toBe(true)
  })

  it('keeps the claude() wrapper behaviour: its pre-launch step is carried over; claude-me and claude() stay byte-identical', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const zsh = () => readFileSync(path.join(home, '.zshrc'), 'utf8').split('\n')
    const before = zsh()
    const fnStart = before.indexOf('claude() {')
    const fnLines = before.slice(fnStart, fnStart + 6)
    expect(fnLines[5]).toBe('}')
    const meLine = before.find((l) => l.startsWith('alias claude-me='))!

    const plan = await planAdopt(m.e, { names: ['claude-work'] })
    expect(plan.desired.before_start).toEqual([{ run: '$HOME/.claude/sync-mcp-servers.sh', skipInsideSession: true, continueOnError: true, from: `rc:~/.zshrc:${fnStart + 1}` }])
    const cmp = plan.adopted[0].comparison
    expect(cmp.equal).toBe(true)
    expect(cmp.notes).toContain(`pre-launch step kept ✓: $HOME/.claude/sync-mcp-servers.sh (skipped inside a session; failures continue), from rc:~/.zshrc:${fnStart + 1}`)
    expect(cmp.notes.join()).toMatch(/stays as is; plain claude keeps using it/)
    expect(plan.keptAsIs.map((k) => k.name)).toEqual(['claude-yolo', 'claude-me', 'claude'])
    // no comment action touches anything but the claude-work line
    const comments = plan.changeSet.actions.filter((a) => a.kind === 'comment-rc-lines')
    expect(comments).toHaveLength(1)
    expect((comments[0] as { text: string[] }).text).toEqual([WORK_ALIAS])
    const shim = plan.changeSet.actions.find((a) => a.kind === 'write-file' && a.path.endsWith('claude-work')) as { content: string }
    expect(shim.content).toContain('[ -x "$HOME/.claude/sync-mcp-servers.sh" ]')

    await applyChangeSet(plan.changeSet, m.e)
    const after = zsh()
    expect(after.slice(fnStart, fnStart + 6)).toEqual(fnLines)
    expect(after.find((l) => l.startsWith('alias claude-me='))).toBe(meLine)
    expect(after.filter((l, i) => l !== before[i])).toEqual([`# agentsdotsync: replaced by ~/.local/bin/claude-work — ${WORK_ALIAS}`])
    // doctor doesn't flag the primary aliases or the wrapper
    const health = await doctor(m.e)
    expect(health.filter((h) => /claude-me|claude-yolo|claude\(\)|wrapper/.test(h.message))).toEqual([])
    const c = capture()
    await profileCommand('adopt', [], { dryRun: true }, { env: m.e, io: c.io })
    expect(c.out.join('\n')).toMatch(/Kept as is: claude-me \(~\/\.zshrc:\d+\)/)
  })

  it('undo un-comments surgically when the rc file changed after apply', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const plan = await planAdopt(m.e)
    await applyChangeSet(plan.changeSet, m.e)
    writeFileSync(path.join(home, '.zshrc'), readFileSync(path.join(home, '.zshrc'), 'utf8') + 'alias ll="ls -l"\n')
    await undo(m.e)
    const zsh = readFileSync(path.join(home, '.zshrc'), 'utf8')
    expect(zsh).toContain(`\n${WORK_ALIAS}\n`)
    expect(zsh).toContain('alias ll="ls -l"')
  })

  it('CLI: adopt --dry-run writes nothing; adopt --yes applies; profile undo --yes', async () => {
    const home = macHome()
    const m = fakeMachine(home)
    const before = treeSnapshot(home)
    const c = capture()
    expect(await profileCommand('adopt', [], { dryRun: true }, { env: m.e, io: c.io })).toBe(0)
    expect(c.out.join('\n')).toMatch(/Same account, folder, env and flags: ✓/)
    expect(c.out.join('\n')).toMatch(/Dry run/)
    expect(changedPaths(before, treeSnapshot(home))).toEqual([])
    const c2 = capture()
    expect(await profileCommand('adopt', [], {}, { env: m.e, io: c2.io })).toBe(1) // no TTY, no --yes
    expect(changedPaths(before, treeSnapshot(home))).toEqual([])
    expect(await profileCommand('adopt', ['claude-work'], { yes: true }, { env: m.e, io: capture().io })).toBe(0)
    expect(changedPaths(before, treeSnapshot(home)).length).toBe(3)
    const l = capture()
    expect(await profileCommand('list', [], {}, { env: m.e, io: l.io })).toBe(0)
    expect(l.out.join('\n')).toContain('work         claude-work')
    expect(await profileCommand('undo', [], { yes: true }, { env: m.e, io: capture().io })).toBe(0)
    expect(changedPaths(before, treeSnapshot(home))).toEqual([])
  })
})

function newProfileRegistry(home: string): Registry {
  return {
    launcher: 'shims',
    shared: ['skills'],
    profiles: [
      { name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} },
      { name: 'lab', command: 'claude-lab', config_dir: '~/.claude-lab', skip_permissions: true, env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' } },
    ],
  }
}

describe('planner + executor', () => {
  it('new profile: folder, seeded settings (no account env), shared skills, shim, PATH; idempotent; undo removes it all', async () => {
    const home = tmpDir()
    write(path.join(home, '.claude/settings.json'), JSON.stringify({ theme: 'dark', env: { CLAUDE_CODE_USE_BEDROCK: '1', KEEP: 'x' } }))
    write(path.join(home, '.claude/skills/s/SKILL.md'), 's')
    write(path.join(home, '.zshrc'), '# rc\n')
    const m = fakeMachine(home, { pathDirs: ['/usr/bin'] })
    const before = treeSnapshot(home)
    const cs = await planRegistry(m.e, newProfileRegistry(home), { title: 'Add lab' })
    const kinds = cs.actions.map((a) => a.kind)
    expect(kinds).toEqual(['write-file', 'mkdir', 'write-file', 'link', 'write-file', ...(IS_WIN ? ['write-file'] : []), 'path-entry'])
    const settings = cs.actions.find((a) => a.kind === 'write-file' && a.path.endsWith('settings.json')) as Extract<ChangeSet['actions'][number], { kind: 'write-file' }>
    expect(JSON.parse(settings.content)).toEqual({ theme: 'dark', env: { KEEP: 'x' }, skipDangerousModePermissionPrompt: true })
    await applyChangeSet(cs, m.e)
    expect(readFileSync(path.join(home, '.claude-lab/skills/s/SKILL.md'), 'utf8')).toBe('s')
    if (!IS_WIN) {
      expect(lstatSync(path.join(home, '.claude-lab/skills')).isSymbolicLink()).toBe(true)
      expect(readFileSync(path.join(home, '.zshrc'), 'utf8')).toContain('export PATH="$PATH:$HOME/.local/bin"  # added by agentsdotsync')
    } else {
      expect(m.userPath.value).toContain(path.join(home, 'AppData', 'Local', 'agentsdotsync', 'bin'))
    }
    const again = await planRegistry(m.e, newProfileRegistry(home), { title: 'again' })
    expect(again.actions).toEqual([])
    await undo(m.e)
    expect(changedPaths(before, treeSnapshot(home))).toEqual([])
    if (IS_WIN) expect(m.userPath.value).toBe('')
  })

  it('sharing a folder the profile already has: merge preview, backup folder, nothing lost', async () => {
    const home = tmpDir()
    write(path.join(home, '.claude/skills/s/SKILL.md'), 's')
    write(path.join(home, '.claude-lab/skills/lab-only/SKILL.md'), 'mine')
    write(path.join(home, '.claude-lab/settings.json'), '{}')
    const m = fakeMachine(home)
    const cs = await planRegistry(m.e, newProfileRegistry(home), { title: 'share' })
    const merge = cs.actions.find((a) => a.kind === 'merge-into-shared')
    expect(merge).toMatchObject({ entries: ['lab-only'] })
    await applyChangeSet(cs, m.e)
    expect(readFileSync(path.join(home, '.claude/skills/lab-only/SKILL.md'), 'utf8')).toBe('mine')
    expect(readFileSync(path.join(home, '.claude-lab/skills/lab-only/SKILL.md'), 'utf8')).toBe('mine')
    const backups = (await import('node:fs')).readdirSync(path.join(home, '.claude-lab')).filter((n) => n.startsWith('skills.pre-share.'))
    expect(backups).toHaveLength(1)
    await undo(m.e)
    expect(readFileSync(path.join(home, '.claude-lab/skills/lab-only/SKILL.md'), 'utf8')).toBe('mine')
    expect((await import('node:fs')).existsSync(path.join(home, '.claude/skills/lab-only'))).toBe(false)
  })

  it('is blocked while the target profile has open sessions', async () => {
    const home = tmpDir()
    write(path.join(home, '.claude/skills/s/SKILL.md'), 's')
    write(path.join(home, '.claude-lab/settings.json'), '{}')
    write(path.join(home, '.claude-lab/sessions/1.json'), JSON.stringify({ pid: process.pid, sessionId: 'abc', status: 'busy' }))
    const m = fakeMachine(home)
    const cs = await planRegistry(m.e, newProfileRegistry(home), { title: 'share' })
    expect(cs.blockedBy).toEqual([{ profile: 'lab', reason: expect.stringMatching(/1 open session/) }])
    await expect(applyChangeSet(cs, m.e)).rejects.toThrow(/Blocked/)
  })

  it('never overwrites a command file it did not create', async () => {
    const home = tmpDir()
    const m = fakeMachine(home)
    const shim = IS_WIN ? path.join(home, 'AppData/Local/agentsdotsync/bin/claude-lab.cmd') : path.join(home, '.local/bin/claude-lab')
    write(shim, 'my own script')
    const cs = await planRegistry(m.e, newProfileRegistry(home), { title: 'x' })
    expect(cs.blockedBy[0].reason).toMatch(/not made by AgentsDotSync/)
  })

  it('allowed-path guard refuses anything outside rule 13, before writing anything', async () => {
    const home = tmpDir()
    write(path.join(home, '.bashrc'), 'x\n')
    const m = fakeMachine(home)
    const mk = (actions: ChangeSet['actions']): ChangeSet => ({ id: 'guard-test-' + Math.random(), title: 't', actions, warnings: [], blockedBy: [], createdAt: Date.now() })
    const shimDir = IS_WIN ? path.join(home, 'AppData/Local/agentsdotsync/bin') : path.join(home, '.local/bin')
    const bad: ChangeSet['actions'][] = [
      [{ kind: 'write-file', path: path.join(home, '.ssh/config'), content: 'x', reason: 'r' }],
      [{ kind: 'write-file', path: path.join(home, '.bashrc'), content: 'x', reason: 'r' }],
      [{ kind: 'write-file', path: path.join(shimDir, 'claude-x'), content: 'no marker', reason: 'r' }],
      [{ kind: 'write-file', path: path.join(shimDir, 'claude'), content: '# managed by agentsdotsync', reason: 'r' }],
      [{ kind: 'mkdir', path: path.join(home, 'Documents/x') }],
      [{ kind: 'edit-json', path: path.join(home, '.claude.json'), pointer: '/oauthAccount', before: undefined, after: 1, reason: 'r' }],
      [{ kind: 'comment-rc-lines', file: path.join(home, 'notes.txt'), lines: [1], text: ['x'] }],
      [{ kind: 'remove-file', path: path.join(home, '.bashrc'), reason: 'r' }],
    ]
    for (const actions of bad) {
      const ok = { kind: 'write-file' as const, path: m.e.registryPath, content: '{"profiles":[]}\n', reason: 'registry' }
      await expect(applyChangeSet(mk([ok, ...actions]), m.e)).rejects.toThrow(PathNotAllowedError)
      expect((await import('node:fs')).existsSync(m.e.registryPath)).toBe(false) // all-or-nothing
    }
    expect(readFileSync(path.join(home, '.bashrc'), 'utf8')).toBe('x\n')
  })

  it('edit-json with after undefined deletes the key; plan ids expire after 15 minutes', async () => {
    const home = tmpDir()
    write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { a: { command: 'x' }, b: { command: 'y' } }, other: 1 }))
    const m = fakeMachine(home)
    const cs: ChangeSet = { id: 'edit-json-1', title: 't', warnings: [], blockedBy: [], createdAt: Date.now(), actions: [{ kind: 'edit-json', path: path.join(home, '.claude.json'), pointer: '/mcpServers/a', before: { command: 'x' }, after: undefined, reason: 'remove a' }] }
    await applyChangeSet(cs, m.e)
    expect(JSON.parse(readFileSync(path.join(home, '.claude.json'), 'utf8'))).toEqual({ mcpServers: { b: { command: 'y' } }, other: 1 })
    rememberPlan({ ...cs, id: 'old', createdAt: Date.now() - PLAN_TTL_MS - 1 })
    expect(() => takePlan('old')).toThrow(/expired/)
    expect(() => takePlan('never')).toThrow(/Unknown/)
  })
})

describe('doctor', () => {
  it('reports claude-shadowed, skill-block-conflict, alias-shadows-shim, not-on-path, env-in-primary', async () => {
    const home = tmpDir()
    const other = path.join(home, 'other')
    write(path.join(other, IS_WIN ? 'claude.cmd' : 'claude'), '# managed by agentsdotsync\n', 0o755)
    write(path.join(home, '.claude/settings.json'), JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1' } }))
    write(path.join(home, '.claude-work/settings.json'), '{}')
    const rc = IS_WIN ? path.join(home, 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1') : path.join(home, '.zshrc')
    write(
      rc,
      IS_WIN
        ? 'function claude-work { $env:CLAUDE_CONFIG_DIR = "$HOME\\.claude-work"; claude @args }\n'
        : 'alias claude-work="CLAUDE_CONFIG_DIR=$HOME/.claude-work claude"\n# >>> claude-profiles >>>\nclaude-work() {\n  command claude "$@"\n}\n# <<< claude-profiles <<<\n',
    )
    write(path.join(home, '.claude-profiles.json'), JSON.stringify({ launcher: 'shims', profiles: [{ name: 'personal', command: '', config_dir: '~/.claude', env: {} }, { name: 'work', command: 'claude-work', config_dir: '~/.claude-work', env: { CLAUDE_CODE_USE_VERTEX: '1' } }] }))
    const m = fakeMachine(home, { pathDirs: [other] })
    const codes = (await doctor(m.e)).map((h) => h.code)
    expect(codes).toEqual(expect.arrayContaining(['claude-shadowed', 'alias-shadows-shim', 'not-on-path', 'env-in-primary', 'shim-missing']))
    if (!IS_WIN) expect(codes).toContain('skill-block-conflict')
    const facts = await gatherDoctorFacts(m.e)
    expect(diagnose({ ...facts, claudeOnPath: [] }).map((h) => h.code)).not.toContain('claude-shadowed')
  })
})
