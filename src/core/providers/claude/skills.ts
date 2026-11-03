// Personal skills: every folder in skills/ that has a SKILL.md. Linked skills (symlinks, e.g. into ~/.agents/skills)
// are followed, so they show their real name, description and files.

import { lstat, readdir, readlink, stat } from 'node:fs/promises'
import path from 'node:path'
import { folderSize, readHead } from '../../fs-readonly.js'
import { parseFrontmatter } from '../../markdown.js'
import type { Profile, Skill } from '../../provider.js'
import { redactText } from '../../redact.js'

async function countFiles(dir: string, depth = 0): Promise<number> {
  if (depth > 6) return 0
  let n = 0
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith('.')) continue
    if (e.isDirectory()) n += await countFiles(path.join(dir, e.name), depth + 1)
    else n++
  }
  return n
}

export async function listSkills(profile: Profile): Promise<Skill[]> {
  const skillsDir = path.join(profile.root, 'skills')
  const out: Skill[] = []
  for (const name of await readdir(skillsDir).catch(() => [] as string[])) {
    if (name.startsWith('.')) continue
    const dir = path.join(skillsDir, name)
    const ls = await lstat(dir).catch(() => null)
    if (!ls) continue
    const isSymlink = ls.isSymbolicLink()
    const st = await stat(dir).catch(() => null)
    if (!st?.isDirectory() && !(isSymlink && !st)) continue
    let frontmatter: Record<string, string> = {}
    if (st) {
      try {
        frontmatter = parseFrontmatter((await readHead(path.join(dir, 'SKILL.md'), 64 * 1024)).text).frontmatter
      } catch {
        continue // a folder without SKILL.md is not a skill (e.g. a workspace or "synced" folder)
      }
    }
    out.push({
      name: frontmatter.name || name,
      description: redactText(frontmatter.description ?? ''),
      relPath: `skills/${name}`,
      isSymlink,
      linkTarget: isSymlink ? await readlink(dir).catch(() => null) : null,
      brokenLink: isSymlink && !st,
      files: st ? await countFiles(dir) : 0,
      size: st ? await folderSize(dir) : 0,
      mtimeMs: (st ?? ls).mtimeMs,
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}
