import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createLink, linkMethodFor, linkStatus, loadCopies, mergeIntoShared, mergePreview, registerCopy, repairLinks, syncCopies } from '../src/core/profiles/links.js'
import { currentOS } from '../src/core/profiles/paths.js'
import type { Registry } from '../src/core/profiles/types.js'
import { fakeMachine, IS_WIN, tmpDir, write } from './profiles-helpers.js'

const os = currentOS()

describe('link method per OS', () => {
  it('symlinks on macOS/Linux; junction for folders and kept-in-step copies for files on Windows', () => {
    expect(linkMethodFor('darwin', true)).toBe('symlink')
    expect(linkMethodFor('linux', false)).toBe('symlink')
    expect(linkMethodFor('win32', true)).toBe('junction')
    expect(linkMethodFor('win32', false)).toBe('copy-in-step')
  })
})

describe.skipIf(IS_WIN)('symlinks', () => {
  it('creates, reports linked / broken / wrong-link / own-copy', async () => {
    const d = tmpDir()
    write(path.join(d, 'primary/skills/a/SKILL.md'), 'a')
    const link = path.join(d, 'work/skills')
    write(path.join(d, 'work/x'), '')
    await createLink(link, path.join(d, 'primary/skills'), 'symlink', os)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(await linkStatus(link, path.join(d, 'primary/skills'), os)).toBe('linked')
    expect(await linkStatus(link, path.join(d, 'elsewhere'), os)).toBe('wrong-link')
    expect(await linkStatus(path.join(d, 'work/x'), path.join(d, 'primary/x'), os)).toBe('own-copy')
    expect(await linkStatus(path.join(d, 'work/none'), path.join(d, 'primary/none'), os)).toBe('missing')
    await createLink(path.join(d, 'work/gone'), path.join(d, 'primary/gone'), 'symlink', os)
    expect(await linkStatus(path.join(d, 'work/gone'), path.join(d, 'primary/gone'), os)).toBe('broken')
    await expect(createLink(link, path.join(d, 'primary/skills'), 'symlink', os)).rejects.toThrow(/exists/)
  })
})

describe.runIf(IS_WIN)('junctions', () => {
  it('links a folder without admin rights', async () => {
    const d = tmpDir()
    write(path.join(d, 'primary/skills/a/SKILL.md'), 'a')
    const link = path.join(d, 'work/skills')
    write(path.join(d, 'work/x'), '')
    await createLink(link, path.join(d, 'primary/skills'), 'junction', 'win32')
    expect(readFileSync(path.join(link, 'a/SKILL.md'), 'utf8')).toBe('a')
    expect(await linkStatus(link, path.join(d, 'primary/skills'), 'win32')).toBe('linked')
  })
})

describe('kept-in-step copies', () => {
  it('copies, follows whichever side changed, keeps both when both changed', async () => {
    const d = tmpDir()
    const m = fakeMachine(d)
    const target = path.join(d, 'primary/CLAUDE.md')
    const copy = path.join(d, 'work/CLAUDE.md')
    write(target, 'v1')
    write(path.join(d, 'work/.keep'), '')
    await createLink(copy, target, 'copy-in-step', os, m.e)
    expect(readFileSync(copy, 'utf8')).toBe('v1')
    expect(await linkStatus(copy, target, os, await loadCopies(m.e))).toBe('copy-in-step')

    writeFileSync(target, 'v2') // primary changed
    expect((await syncCopies(m.e)).updated).toEqual([copy])
    expect(readFileSync(copy, 'utf8')).toBe('v2')

    writeFileSync(copy, 'v3') // profile changed
    expect((await syncCopies(m.e)).updated).toEqual([target])
    expect(readFileSync(target, 'utf8')).toBe('v3')

    writeFileSync(copy, 'mine')
    writeFileSync(target, 'theirs') // both changed
    const r = await syncCopies(m.e)
    expect(r.updated).toEqual([])
    expect(r.conflicts).toEqual([{ path: copy, target }])
    expect(readFileSync(copy, 'utf8')).toBe('mine')
    expect(readFileSync(target, 'utf8')).toBe('theirs')
  })
  it('registerCopy records the current hash', async () => {
    const d = tmpDir()
    const m = fakeMachine(d)
    write(path.join(d, 'a'), 'x')
    write(path.join(d, 'b'), 'x')
    await registerCopy(path.join(d, 'a'), path.join(d, 'b'), os, m.e)
    expect(Object.values((await loadCopies(m.e)).pairs)[0].hash).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('merge preview and merge', () => {
  it('lists items only in the profile and items that differ; merges without overwriting', async () => {
    const d = tmpDir()
    const own = path.join(d, 'work/skills')
    const shared = path.join(d, 'primary/skills')
    write(path.join(own, 'work-only/SKILL.md'), 'w')
    write(path.join(own, 'same/SKILL.md'), 's')
    write(path.join(own, 'changed/SKILL.md'), 'mine')
    write(path.join(shared, 'same/SKILL.md'), 's')
    write(path.join(shared, 'changed/SKILL.md'), 'theirs')
    const p = await mergePreview('skills', own, shared, os)
    expect(p.onlyInProfile).toEqual(['work-only'])
    expect(p.differs).toEqual(['changed'])
    const created = await mergeIntoShared(own, shared, [...p.onlyInProfile, 'changed'], os, true)
    expect(created).toEqual([path.join(shared, 'work-only')])
    expect(readFileSync(path.join(shared, 'changed/SKILL.md'), 'utf8')).toBe('theirs')
    // file items
    write(path.join(d, 'work/CLAUDE.md'), 'w')
    expect((await mergePreview('CLAUDE.md', path.join(d, 'work/CLAUDE.md'), path.join(d, 'primary/CLAUDE.md'), os)).onlyInProfile).toEqual(['CLAUDE.md'])
  })
})

describe('repair before launch', () => {
  it('re-creates a missing shared link and never replaces an existing copy', async () => {
    const home = tmpDir()
    const m = fakeMachine(home)
    write(path.join(home, '.claude/skills/a/SKILL.md'), 'a')
    write(path.join(home, '.claude/CLAUDE.md'), 'hi')
    write(path.join(home, '.claude-w/CLAUDE.md'), 'my own')
    const reg: Registry = { shared: ['skills', 'CLAUDE.md'], profiles: [{ name: 'w', command: 'cw', config_dir: '~/.claude-w', skip_permissions: false, env: {} }] }
    const r = await repairLinks(reg, 'w', m.e)
    expect(r.repaired).toEqual([path.join(home, '.claude-w', 'skills')])
    expect(existsSync(path.join(home, '.claude-w/skills/a/SKILL.md'))).toBe(true)
    expect(readFileSync(path.join(home, '.claude-w/CLAUDE.md'), 'utf8')).toBe('my own')
    expect(r.problems.join()).toMatch(/separate copy/)
  })
})
