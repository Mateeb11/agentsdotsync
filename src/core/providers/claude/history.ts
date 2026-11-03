// history.jsonl: every prompt typed in Claude Code (what the up-arrow shows), with its project and session.
// It is kept in memory and re-read only when the file changes. Memory: projects/<dir>/memory/*.

import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import type { HistoryPage, HistoryPrompt, MemoryProject, Profile } from '../../provider.js'
import { redactText } from '../../redact.js'
import { encodeProjectPath, guessProjectPath } from './pathcodec.js'

const MAX_TEXT = 2000
const cache = new Map<string, { mtimeMs: number; size: number; prompts: HistoryPrompt[] }>()

export async function loadHistory(profile: Profile): Promise<HistoryPrompt[]> {
  const file = path.join(profile.root, 'history.jsonl')
  const st = await stat(file).catch(() => null)
  if (!st) return []
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.prompts
  const prompts: HistoryPrompt[] = []
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line) continue
    try {
      const r = JSON.parse(line) as { display?: unknown; timestamp?: unknown; project?: unknown; sessionId?: unknown }
      if (typeof r.display !== 'string' || !r.display.trim()) continue
      prompts.push({
        text: redactText(r.display.length > MAX_TEXT ? `${r.display.slice(0, MAX_TEXT)}…` : r.display),
        at: typeof r.timestamp === 'number' ? r.timestamp : null,
        project: typeof r.project === 'string' ? r.project : null,
        sessionId: typeof r.sessionId === 'string' ? r.sessionId : null,
      })
    } catch {
      // half-written last line
    }
  }
  prompts.reverse() // newest first
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, prompts })
  return prompts
}

export async function readHistory(profile: Profile, opts: { q?: string; project?: string; offset?: number; limit?: number }): Promise<HistoryPage> {
  const all = await loadHistory(profile)
  const counts = new Map<string, number>()
  for (const p of all) if (p.project) counts.set(p.project, (counts.get(p.project) ?? 0) + 1)
  const words = (opts.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const matched = all.filter((p) => (!opts.project || p.project === opts.project) && words.every((w) => p.text.toLowerCase().includes(w)))
  const offset = Math.max(0, opts.offset ?? 0)
  const limit = Math.min(500, Math.max(1, opts.limit ?? 100))
  return {
    prompts: matched.slice(offset, offset + limit),
    total: matched.length,
    projects: [...counts.entries()].map(([p, count]) => ({ path: p, count })).sort((a, b) => b.count - a.count),
  }
}

export async function listMemory(profile: Profile): Promise<MemoryProject[]> {
  const projectsDir = path.join(profile.root, 'projects')
  const known = new Map((await loadHistory(profile)).filter((p) => p.project).map((p) => [encodeProjectPath(p.project!), p.project!]))
  const out: MemoryProject[] = []
  for (const d of await readdir(projectsDir, { withFileTypes: true }).catch(() => [])) {
    if (!d.isDirectory()) continue
    const memDir = path.join(projectsDir, d.name, 'memory')
    const files = []
    for (const f of await readdir(memDir, { withFileTypes: true }).catch(() => [])) {
      if (!f.isFile() || f.name.startsWith('.')) continue
      const st = await stat(path.join(memDir, f.name)).catch(() => null)
      if (st) files.push({ name: f.name, relPath: `projects/${d.name}/memory/${f.name}`, size: st.size, mtimeMs: st.mtimeMs })
    }
    if (!files.length) continue
    // MEMORY.md is the index Claude reads first; keep it on top.
    files.sort((a, b) => Number(b.name === 'MEMORY.md') - Number(a.name === 'MEMORY.md') || a.name.localeCompare(b.name))
    out.push({ dir: d.name, path: known.get(d.name) ?? guessProjectPath(d.name), files })
  }
  return out.sort((a, b) => Math.max(...b.files.map((f) => f.mtimeMs)) - Math.max(...a.files.map((f) => f.mtimeMs)))
}
