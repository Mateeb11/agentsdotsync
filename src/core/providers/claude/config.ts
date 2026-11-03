// The user-level setup: settings.json + settings.local.json (local wins), plugins, MCP servers, CLAUDE.md,
// agents and commands. Values are redacted; env values are never sent at all, only their names.

import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import path from 'node:path'
import { readHead } from '../../fs-readonly.js'
import { parseFrontmatter } from '../../markdown.js'
import type { ConfigView, Profile, SettingsSource } from '../../provider.js'
import { redactJson, redactText } from '../../redact.js'

type Json = Record<string, unknown>

async function readJson(file: string): Promise<Json | null> {
  try {
    const v = JSON.parse(await readFile(file, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null
  } catch {
    return null
  }
}

const SECTIONS = new Set(['permissions', 'hooks', 'env', 'statusLine', 'enabledPlugins', 'extraKnownMarketplaces'])

/** One-line description of an MCP server: its command line or URL. */
function mcpTarget(s: Json): { type: string; target: string } {
  const type = typeof s.type === 'string' ? s.type : s.url ? 'http' : 'stdio'
  if (typeof s.url === 'string') return { type, target: redactText(s.url) }
  const args = Array.isArray(s.args) ? s.args.map(String) : []
  return { type, target: redactText([s.command, ...args].filter(Boolean).join(' ')) }
}

async function markdownList(dir: string, rel: string): Promise<{ name: string; description: string; relPath: string }[]> {
  const out = []
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!f.endsWith('.md')) continue
    const { frontmatter } = parseFrontmatter((await readHead(path.join(dir, f), 32 * 1024).catch(() => ({ text: '' }))).text)
    out.push({ name: frontmatter.name || f.replace(/\.md$/, ''), description: redactText(frontmatter.description ?? ''), relPath: `${rel}/${f}` })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function readConfig(profile: Profile): Promise<ConfigView> {
  const sources: { source: SettingsSource; relPath: string }[] = [
    { source: 'user', relPath: 'settings.json' },
    { source: 'local', relPath: 'settings.local.json' },
  ]
  const files: ConfigView['files'] = []
  const data: Partial<Record<SettingsSource, Json>> = {}
  for (const s of sources) {
    const full = path.join(profile.root, s.relPath)
    const ls = await lstat(full).catch(() => null)
    const json = await readJson(full)
    if (json) data[s.source] = json
    files.push({ ...s, exists: !!ls, isSymlink: !!ls?.isSymbolicLink(), linkTarget: ls?.isSymbolicLink() ? await readlink(full).catch(() => null) : null })
  }

  const view: ConfigView = {
    files,
    settings: [],
    permissions: { defaultMode: null, rules: [] },
    hooks: [],
    env: [],
    statusLine: null,
    plugins: [],
    marketplaces: [],
    mcpServers: [],
    instructions: { relPath: 'CLAUDE.md', exists: existsSync(path.join(profile.root, 'CLAUDE.md')) },
    agents: await markdownList(path.join(profile.root, 'agents'), 'agents'),
    commands: await markdownList(path.join(profile.root, 'commands'), 'commands'),
  }

  // Plain settings: local overrides user for the same key.
  const keys = new Set([...Object.keys(data.user ?? {}), ...Object.keys(data.local ?? {})].filter((k) => !SECTIONS.has(k)))
  for (const key of [...keys].sort()) {
    for (const source of ['user', 'local'] as const) {
      const d = data[source]
      if (!d || !(key in d)) continue
      view.settings.push({ key, value: redactJson(d[key], key), source, overridden: source === 'user' && !!data.local && key in data.local })
    }
  }

  const enabled: Record<string, boolean> = {}
  const knownMarketplaces: Record<string, unknown> = {}
  for (const source of ['user', 'local'] as const) {
    const d = data[source]
    if (!d) continue
    const perms = (d.permissions ?? {}) as Json
    if (typeof perms.defaultMode === 'string') view.permissions.defaultMode = { value: perms.defaultMode, source }
    for (const kind of ['allow', 'deny', 'ask'] as const) {
      for (const rule of Array.isArray(perms[kind]) ? (perms[kind] as unknown[]) : []) {
        view.permissions.rules.push({ kind, rule: redactText(String(rule)), source })
      }
    }
    // hooks: { Event: [{ matcher, hooks: [{ type, command }] }] }
    for (const [event, groups] of Object.entries((d.hooks ?? {}) as Record<string, unknown>)) {
      for (const g of Array.isArray(groups) ? (groups as Json[]) : []) {
        for (const h of Array.isArray(g.hooks) ? (g.hooks as Json[]) : []) {
          view.hooks.push({ event, matcher: typeof g.matcher === 'string' && g.matcher ? g.matcher : '*', command: redactText(String(h.command ?? h.type ?? '')), source })
        }
      }
    }
    for (const name of Object.keys((d.env ?? {}) as Json)) view.env.push({ name, source })
    const sl = d.statusLine as Json | undefined
    if (sl && typeof sl.command === 'string') view.statusLine = { command: redactText(sl.command), source }
    Object.assign(enabled, d.enabledPlugins ?? {})
    Object.assign(knownMarketplaces, d.extraKnownMarketplaces ?? {})
  }

  // Plugins: what is installed (installed_plugins.json) plus what settings enable.
  const installed = ((await readJson(path.join(profile.root, 'plugins', 'installed_plugins.json')))?.plugins ?? {}) as Record<string, Json[]>
  for (const id of new Set([...Object.keys(installed), ...Object.keys(enabled)])) {
    const inst = installed[id]?.[0]
    const [name, marketplace = ''] = id.split('@')
    view.plugins.push({
      id,
      name,
      marketplace,
      enabled: id in enabled ? !!enabled[id] : null,
      version: typeof inst?.version === 'string' ? inst.version : null,
      installedAt: typeof inst?.installedAt === 'string' ? inst.installedAt : null,
      scope: typeof inst?.scope === 'string' ? inst.scope : null,
    })
  }
  const marketplaces = { ...knownMarketplaces, ...((await readJson(path.join(profile.root, 'plugins', 'known_marketplaces.json'))) ?? {}) }
  for (const [name, m] of Object.entries(marketplaces)) {
    const src = ((m as Json)?.source ?? {}) as Json
    view.marketplaces.push({
      name,
      source: redactText(String(src.repo ?? src.url ?? src.path ?? src.source ?? '')),
      lastUpdated: typeof (m as Json)?.lastUpdated === 'string' ? ((m as Json).lastUpdated as string) : null,
    })
  }

  // MCP servers live in the app state file: global ones and per-project ones.
  if (profile.appStateFile) {
    const app = (await readJson(profile.appStateFile)) ?? {}
    for (const [name, s] of Object.entries((app.mcpServers ?? {}) as Record<string, Json>)) {
      view.mcpServers.push({ name, scope: 'user', project: null, ...mcpTarget(s) })
    }
    for (const [project, p] of Object.entries((app.projects ?? {}) as Record<string, Json>)) {
      for (const [name, s] of Object.entries((p?.mcpServers ?? {}) as Record<string, Json>)) {
        view.mcpServers.push({ name, scope: 'project', project, ...mcpTarget(s) })
      }
    }
  }
  return view
}
