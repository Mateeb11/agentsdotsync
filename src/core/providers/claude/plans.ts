// Plans come from three places:
//  - plan mode: plans/<random-name>.md, one folder per profile;
//  - memory: projects/<dir>/memory/*plan*.md (or a memory file whose first heading starts with "Plan");
//  - project folders: PLAN.md, PROD_PLAN.md… that Claude wrote or edited (found in the transcripts), plus a light scan
//    of each known project's top folder.
// Transcripts are deleted after 30 days, so every plan seen is remembered in AgentsDotSync's own cache, with the
// conversations that wrote it. Content is only served for plans on this list, never for an arbitrary path.

import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { readHead } from '../../fs-readonly.js'
import { cacheFile, loadCache, saveCache } from '../../index-cache.js'
import { firstHeading, parseFrontmatter } from '../../markdown.js'
import type { Plan, PlanKind, PlanSession, Profile } from '../../provider.js'
import { redactText } from '../../redact.js'
import { readHistory } from './history.js'
import { encodeProjectPath, guessProjectPath } from './pathcodec.js'
import { listSessions, PLAN_FILE, sessionsByPlan } from './sessions.js'

const STORE_VERSION = 1

interface Remembered {
  kind: PlanKind
  project: string | null
  sessions: Omit<PlanSession, 'available'>[]
}

const planId = (p: string) => createHash('sha256').update(p).digest('base64url').slice(0, 16)

/** A plan's title: its first heading, or the description in its front matter (memory files have no heading). */
async function headingOf(file: string): Promise<string | null> {
  try {
    const doc = parseFrontmatter((await readHead(file, 16 * 1024)).text)
    return firstHeading(doc.body) ?? (doc.frontmatter.description || null)
  } catch {
    return null
  }
}

/** Known project folders: from conversations and from the prompt history. */
async function knownProjects(profile: Profile): Promise<string[]> {
  const fromSessions = (await listSessions(profile)).filter((g) => !g.pathGuessed).map((g) => g.path)
  const fromHistory = (await readHistory(profile, { limit: 1 })).projects.map((p) => p.path)
  return [...new Set([...fromSessions, ...fromHistory])]
}

export async function listPlans(profile: Profile): Promise<Plan[]> {
  const root = profile.root
  const storeFile = cacheFile('claude-plans', root)
  const store = (await loadCache<Record<string, Remembered>>(storeFile, STORE_VERSION)) ?? {}
  const projects = await knownProjects(profile)
  const projectByDir = new Map(projects.map((p) => [encodeProjectPath(p), p]))
  const candidates = new Map<string, { kind: PlanKind; project: string | null }>()
  const add = (file: string, kind: PlanKind, project: string | null) => {
    if (!candidates.has(file)) candidates.set(file, { kind, project })
  }
  const kindOf = (file: string): PlanKind =>
    file.startsWith(path.join(root, 'plans') + path.sep) ? 'plan-mode' : file.startsWith(path.join(root, 'projects') + path.sep) ? 'memory' : 'project'
  const memoryProject = (file: string) => {
    const dir = path.relative(path.join(root, 'projects'), file).split(path.sep)[0]
    return projectByDir.get(dir) ?? guessProjectPath(dir)
  }

  // 1. Plan mode.
  for (const f of await readdir(path.join(root, 'plans')).catch(() => [] as string[])) {
    if (f.endsWith('.md')) add(path.join(root, 'plans', f), 'plan-mode', null)
  }
  // 2. Memory files that are plans.
  for (const d of await readdir(path.join(root, 'projects'), { withFileTypes: true }).catch(() => [])) {
    if (!d.isDirectory()) continue
    const memDir = path.join(root, 'projects', d.name, 'memory')
    for (const f of await readdir(memDir).catch(() => [] as string[])) {
      if (!f.endsWith('.md') || f === 'MEMORY.md') continue
      const file = path.join(memDir, f)
      if (PLAN_FILE.test(f) || /^plan\b/i.test((await headingOf(file)) ?? '')) add(file, 'memory', memoryProject(file))
    }
  }
  // 3. Plans written in conversations (plan mode, memory or project files).
  const links = await sessionsByPlan(profile)
  for (const [file, sessions] of links) {
    const kind = kindOf(file)
    add(file, kind, kind === 'memory' ? memoryProject(file) : kind === 'project' ? path.dirname(file) : sessions[0]?.cwd ?? null)
  }
  // 4. Remembered from earlier runs (their conversations may be gone now).
  for (const [file, r] of Object.entries(store)) add(file, r.kind, r.project)
  // 5. Top level of each known project folder.
  for (const dir of projects) {
    for (const f of await readdir(dir).catch(() => [] as string[])) {
      if (PLAN_FILE.test(f)) add(path.join(dir, f), 'project', dir)
    }
  }

  const out: Plan[] = []
  let changed = false
  for (const [file, c] of candidates) {
    const st = await stat(file).catch(() => null)
    if (st && !st.isFile()) continue
    const live: PlanSession[] = (links.get(file) ?? []).map((s) => ({ id: s.id, projectDir: s.projectDir, title: s.title, cwd: s.cwd, available: true }))
    const liveIds = new Set(live.map((s) => s.id))
    const remembered = (store[file]?.sessions ?? []).filter((s) => !liveIds.has(s.id)).map((s) => ({ ...s, available: false }))
    const sessions = [...live, ...remembered]
    const project = c.kind === 'plan-mode' ? (live[0]?.cwd ?? store[file]?.project ?? null) : c.project

    // Remember this plan and its conversations for when the transcripts are cleaned up.
    const keep: Remembered = { kind: c.kind, project, sessions: sessions.map(({ available: _, ...s }) => s) }
    if (JSON.stringify(store[file]) !== JSON.stringify(keep)) {
      store[file] = keep
      changed = true
    }

    const name = path.basename(file)
    out.push({
      id: planId(file),
      kind: c.kind,
      name,
      title: redactText(((st ? await headingOf(file) : null) ?? name.replace(/\.md$/, '')).replace(/^Plan:\s*/i, '')),
      path: file,
      relPath: file.startsWith(root + path.sep) ? path.relative(root, file).split(path.sep).join('/') : null,
      project,
      exists: !!st,
      size: st?.size ?? 0,
      mtimeMs: st?.mtimeMs ?? 0,
      sessions,
    })
  }
  if (changed) await saveCache(storeFile, STORE_VERSION, store)
  // Existing plans first, newest first.
  return out.sort((a, b) => Number(b.exists) - Number(a.exists) || b.mtimeMs - a.mtimeMs)
}

export async function readPlan(profile: Profile, id: string): Promise<{ plan: Plan; path: string } | null> {
  const plan = (await listPlans(profile)).find((p) => p.id === id)
  return plan?.exists ? { plan, path: plan.path } : null
}
