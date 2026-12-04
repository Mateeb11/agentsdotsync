import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseFrontmatter } from '../src/core/markdown.js'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

const ROOT = path.join(import.meta.dirname, 'fixtures/fake-home/.claude')
const PORT = 4997
const app = createApp({ port: PORT, key: 'k', profileDirs: [ROOT] })
const json = async (url: string) => (await app.request(url, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })).json()

describe('front matter', () => {
  it('reads simple and folded values and strips them from the body', () => {
    const doc = parseFrontmatter('---\nname: "x"\ndescription: >\n  one\n  two\n---\n\n# Body\n')
    expect(doc.frontmatter).toEqual({ name: 'x', description: 'one two' })
    expect(doc.body.trim()).toBe('# Body')
  })
  it('leaves files without front matter alone', () => {
    expect(parseFrontmatter('# Just text').body).toBe('# Just text')
  })
})

describe('skills', () => {
  it('lists skills, following links and flagging broken ones', async () => {
    const skills = await json('/api/claude/default/skills')
    const by = Object.fromEntries(skills.map((s: { relPath: string }) => [s.relPath, s]))
    expect(by['skills/hello']).toMatchObject({ name: 'hello', description: 'Says hello', isSymlink: false })
    expect(by['skills/linked']).toMatchObject({ name: 'linked-skill', description: 'A skill that lives in another folder and is linked in.', isSymlink: true, brokenLink: false, files: 1 })
    expect(by['skills/gone']).toMatchObject({ isSymlink: true, brokenLink: true })
  })

  it('shows linked folders with their contents and size in the explorer', async () => {
    const entries = await json('/api/claude/default/tree?path=skills')
    const linked = entries.find((e: { name: string }) => e.name === 'linked')
    // linkTarget is the link as the OS reports it: Windows (git core.symlinks) gives back \ separators
    expect(linked).toMatchObject({ isDir: true, isSymlink: true, linkTarget: path.normalize('../../shared-skills/linked') })
    expect(linked.size).toBeGreaterThan(0)
    expect((await json('/api/claude/default/tree?path=skills/linked')).map((e: { name: string }) => e.name)).toEqual(['SKILL.md'])
  })

  it('returns Markdown with its front matter split out', async () => {
    const view = await json('/api/claude/default/file?path=skills/linked/SKILL.md')
    expect(view.kind).toBe('markdown')
    expect(view.frontmatter.name).toBe('linked-skill')
    expect(view.text).not.toContain('---')
  })
})

describe('plans', () => {
  it('finds plan-mode, memory and project plans (from sub-agent writes)', async () => {
    const plans = await json('/api/claude/default/plans')
    const by = Object.fromEntries(plans.map((p: { name: string }) => [p.name, p]))
    expect(by['quiet-fox.md']).toMatchObject({ kind: 'plan-mode', title: 'Plan', relPath: 'plans/quiet-fox.md', exists: true })
    expect(by['demo-plan.md']).toMatchObject({ kind: 'memory', title: 'The two-step plan for the demo', project: '/Users/test/Code/demo', exists: true })
    expect(by['PROD_PLAN.md']).toMatchObject({ kind: 'project', path: '/Users/test/Code/demo/PROD_PLAN.md', exists: false })
    expect(by['PROD_PLAN.md'].sessions).toEqual([expect.objectContaining({ id: '11111111-1111-1111-1111-111111111111', available: true })])
    expect(by['MEMORY.md']).toBeUndefined()
  })

  it('serves content only for listed plans that exist', async () => {
    const plans = await json('/api/claude/default/plans')
    const memory = plans.find((p: { name: string }) => p.name === 'demo-plan.md')
    expect((await json(`/api/claude/default/plans/${memory.id}`)).kind).toBe('markdown')
    const gone = plans.find((p: { name: string }) => p.name === 'PROD_PLAN.md')
    const req = (id: string) => app.request(`/api/claude/default/plans/${id}`, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })
    expect((await req(gone.id)).status).toBe(404)
    expect((await req('not-a-real-id')).status).toBe(404)
  })
})
