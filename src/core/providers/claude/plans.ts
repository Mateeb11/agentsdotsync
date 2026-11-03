// Plans written in plan mode live in one folder per profile (plans/<random-name>.md), not per project.
// The link back to the conversation (and so the project) comes from the transcripts, which record planFilePath.

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { readHead } from '../../fs-readonly.js'
import { firstHeading, parseFrontmatter } from '../../markdown.js'
import type { Plan, Profile } from '../../provider.js'
import { redactText } from '../../redact.js'
import { sessionsByPlan } from './sessions.js'

export async function listPlans(profile: Profile): Promise<Plan[]> {
  const plansDir = path.join(profile.root, 'plans')
  const files = (await readdir(plansDir).catch(() => [] as string[])).filter((f) => f.endsWith('.md'))
  const links = await sessionsByPlan(profile)
  const out: Plan[] = []
  for (const f of files) {
    const full = path.join(plansDir, f)
    const st = await stat(full).catch(() => null)
    if (!st?.isFile()) continue
    const { text } = await readHead(full, 16 * 1024)
    const name = f.replace(/\.md$/, '')
    out.push({
      name,
      title: redactText(firstHeading(parseFrontmatter(text).body)?.replace(/^Plan:\s*/i, '') ?? name),
      relPath: `plans/${f}`,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sessions: links.get(full) ?? [],
    })
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}
