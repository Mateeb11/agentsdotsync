// Logical names: how a synced file is called in device lists, independent of the machine.
//
//   settings.json, skills/x/SKILL.md, plans/a.md      relative path inside the profile folder (POSIX)
//   project:$HOME/Code/app//<id>.jsonl                 a file in a project folder, keyed by the real project path
//                                                      ("//" separates the project path from the file inside it)
//   projectdir:-Users-x-Code-app//<id>.jsonl           same, when the real path is unknown (folder name kept as is)
//   appstate:.claude.json                              the synced part of .claude.json (virtual file)
//
// Project folders are named after the project path (pathcodec.encodeProjectPath), which differs between machines
// (/Users/alex vs /home/alex), so they are stored with $HOME and re-encoded on each machine.

import { createReadStream } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { classify } from '../providers/claude/classify.js'
import { encodeProjectPath, matchesDir } from '../providers/claude/pathcodec.js'

export const APPSTATE_NAME = 'appstate:.claude.json'
const PROJECT = 'project:'
const PROJECT_DIR = 'projectdir:'
const SEP = '//'

/** `/Users/alex/Code/app` → `$HOME/Code/app` (separators become "/"); paths outside home stay absolute. */
export function templateHome(p: string, home: string): string {
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '')
  const h = norm(home)
  const q = norm(p)
  if (h && (q === h || q.startsWith(h + '/'))) return '$HOME' + q.slice(h.length)
  return q
}

/** A Windows-style absolute path (`C:\…`, `C:/…`, `\\server\share`). */
export const isWindowsPath = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')

/**
 * Reverse of templateHome: the local path on the machine whose home is `home`. Logical names always use "/";
 * the result uses the separators of that home (Windows-style home → "\", otherwise "/"), not of the process,
 * so a name written on macOS lands as `C:\Users\b\…` on Windows and `/home/b/…` on Linux.
 */
export function untemplateHome(p: string, home: string): string {
  const win = isWindowsPath(home)
  if (p === '$HOME' || p.startsWith('$HOME/')) return (win ? path.win32 : path.posix).join(home, ...p.slice(5).split('/').filter(Boolean))
  return win ? p.replace(/\//g, '\\') : p
}

/** A relative path we are willing to write inside a profile folder: no "..", not absolute, synced category. */
export function isSafeRel(rel: string): boolean {
  if (!rel || rel.length > 1024 || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false
  const segs = rel.split('/')
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.ads-tmp-'))) return false
  if (segs[0] === '.claude.json') return false // only ever written key by key through the appstate merge
  const cat = classify(rel, false)
  return cat === 'config' || cat === 'sessions'
}

/** Real project paths of project folders, keyed by folder name: from transcripts' `cwd`, then history, then the old index. */
export async function resolveProjectPaths(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const projectsDir = path.join(root, 'projects')
  const dirs = (await readdir(projectsDir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name)
  if (!dirs.length) return out

  // history.jsonl records the project of every prompt
  const fromHistory = new Map<string, string>()
  await eachLine(path.join(root, 'history.jsonl'), Infinity, (r) => {
    if (typeof r.project === 'string') fromHistory.set(encodeProjectPath(r.project), r.project)
    return false
  })

  for (const dir of dirs) {
    let found: string | undefined
    const files = (await readdir(path.join(projectsDir, dir)).catch(() => [] as string[])).filter((f) => f.endsWith('.jsonl'))
    for (const f of files) {
      await eachLine(path.join(projectsDir, dir, f), 200, (r) => {
        if (typeof r.cwd === 'string' && matchesDir(r.cwd, dir)) found = r.cwd
        return !!found
      })
      if (found) break
    }
    found ??= fromHistory.get(dir)
    if (!found) {
      try {
        const idx = JSON.parse(await readFile(path.join(projectsDir, dir, 'sessions-index.json'), 'utf8')) as { entries?: { projectPath?: unknown }[] }
        const p = idx.entries?.find((e) => typeof e.projectPath === 'string' && matchesDir(e.projectPath, dir))?.projectPath
        if (typeof p === 'string') found = p
      } catch {
        // no old index
      }
    }
    if (found) out.set(dir, found)
  }
  return out
}

async function eachLine(file: string, maxLines: number, fn: (r: Record<string, unknown>) => boolean): Promise<void> {
  const stream = createReadStream(file, { encoding: 'utf8' })
  stream.on('error', () => {})
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let n = 0
  try {
    for await (const line of rl) {
      if (++n > maxLines) break
      if (!line) continue
      try {
        const r = JSON.parse(line)
        if (r && typeof r === 'object' && fn(r)) break
      } catch {
        // damaged or half-written line
      }
    }
  } catch {
    // missing file
  } finally {
    rl.close()
    stream.destroy()
  }
}

/** Logical name for a file inside a profile folder (`rel` is POSIX). */
export function toLogical(rel: string, home: string, projectPaths: Map<string, string>): string {
  const m = rel.match(/^projects\/([^/]+)\/(.+)$/)
  if (!m) return rel
  const [, dir, rest] = m
  const real = projectPaths.get(dir!)
  return real ? `${PROJECT}${templateHome(real, home)}${SEP}${rest}` : `${PROJECT_DIR}${dir}${SEP}${rest}`
}

/** Path inside the profile folder (POSIX) for a logical name on this machine; null for a name that isn't safe. */
export function fromLogical(name: string, home: string): string | null {
  if (name === APPSTATE_NAME) return null
  let rel: string
  if (name.startsWith(PROJECT) || name.startsWith(PROJECT_DIR)) {
    const body = name.startsWith(PROJECT) ? name.slice(PROJECT.length) : name.slice(PROJECT_DIR.length)
    const i = body.indexOf(SEP)
    if (i <= 0) return null
    const key = body.slice(0, i)
    const rest = body.slice(i + SEP.length)
    const dir = name.startsWith(PROJECT) ? encodeProjectPath(untemplateHome(key, home)) : key
    if (!/^[A-Za-z0-9-]+$/.test(dir)) return null
    rel = `projects/${dir}/${rest}`
  } else {
    rel = name
  }
  return isSafeRel(rel) ? rel : null
}

/** Session id of a top-level transcript (`…//<id>.jsonl`), or null. */
export function sessionIdOf(name: string): string | null {
  const m = name.match(/^project(?:dir)?:.+\/\/([0-9A-Za-z_-]+)\.jsonl$/)
  return m ? m[1]! : null
}

/** Session id that owns a sub-agent transcript (`…//<id>/subagents/x.jsonl`), or null. */
export function parentSessionOf(name: string): string | null {
  const m = name.match(/^project(?:dir)?:.+\/\/([0-9A-Za-z_-]+)\/subagents\/[^/]+\.jsonl$/)
  return m ? m[1]! : null
}

/** The same logical name with the session file renamed (fork copies). */
export function withSessionId(name: string, newId: string): string {
  return name.replace(/\/\/[0-9A-Za-z_-]+\.jsonl$/, `//${newId}.jsonl`)
}

export const isJsonl = (name: string) => name.endsWith('.jsonl')
export const isHistory = (name: string) => name === 'history.jsonl'
export const isTranscript = (name: string) => sessionIdOf(name) !== null
