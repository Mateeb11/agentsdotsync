// .claude.json: about 120 keys, mostly caches and UI flags. The useful parts (per-project settings, usage) are
// pulled out; the rest is summarized. Account details are never sent, only whether someone is signed in.

import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { AppStateView, Profile, UsageRow } from '../../provider.js'
import { redactJson } from '../../redact.js'

type Json = Record<string, unknown>

const USEFUL = new Set(['projects', 'mcpServers', 'skillUsage', 'toolUsage', 'pluginUsage', 'oauthAccount'])

function usage(v: unknown): UsageRow[] {
  return Object.entries((v ?? {}) as Record<string, Json>)
    .map(([name, u]) => ({
      name,
      count: typeof u?.usageCount === 'number' ? u.usageCount : 0,
      lastUsedAt: typeof u?.lastUsedAt === 'number' ? u.lastUsedAt : null,
    }))
    .sort((a, b) => b.count - a.count)
}

function summarize(v: unknown): string {
  if (Array.isArray(v)) return `list of ${v.length}`
  if (v && typeof v === 'object') return `${Object.keys(v).length} entries`
  if (typeof v === 'string') return v.length > 40 ? 'text' : 'short text'
  return String(v)
}

export async function readAppState(profile: Profile): Promise<AppStateView> {
  const empty: AppStateView = { file: null, size: 0, signedIn: false, projects: [], skillUsage: [], toolUsage: [], pluginUsage: [], other: [], raw: null }
  if (!profile.appStateFile) return empty
  let data: Json
  try {
    data = JSON.parse(await readFile(profile.appStateFile, 'utf8')) as Json
  } catch {
    return { ...empty, file: profile.appStateFile }
  }
  const { size } = await stat(profile.appStateFile)

  const projects = Object.entries((data.projects ?? {}) as Record<string, Json>)
    .map(([p, v]) => ({
      path: p,
      trusted: !!v?.hasTrustDialogAccepted,
      allowedTools: Array.isArray(v?.allowedTools) ? v.allowedTools.length : 0,
      mcpServers: Object.keys((v?.mcpServers ?? {}) as Json).length,
      exists: existsSync(p),
    }))
    .sort((a, b) => a.path.localeCompare(b.path))

  const other = Object.keys(data)
    .filter((k) => !USEFUL.has(k))
    .sort()
    .map((key) => {
      const r = redactJson(data[key], key)
      return { key, summary: typeof r === 'string' && r.startsWith('••') ? 'hidden' : summarize(data[key]) }
    })

  return {
    file: profile.appStateFile,
    size,
    signedIn: !!data.oauthAccount,
    projects,
    skillUsage: usage(data.skillUsage),
    toolUsage: usage(data.toolUsage),
    pluginUsage: usage(data.pluginUsage),
    other,
    raw: redactJson(data),
  }
}
