// MCP servers across profiles. They live in each profile's .claude.json next to its login (primary: ~/.claude.json,
// others: <config_dir>/.claude.json), so they are copied per server, never linked.
// Rules (plan "Never break" 7, 8): merge per server with a preview; `env` and `headers` (keys, tokens) are not copied
// across accounts unless ticked for that server; servers removed on purpose are remembered (registry
// `removedMcp: {profile: [names]}`) and never re-added unless explicitly chosen; profiles with open sessions block
// the change (Claude rewrites .claude.json while running). Only user-scope `mcpServers` is handled here.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { redactJson } from '../redact.js'
import {
  type ApplyActions,
  ProfileFeatureError,
  claudeJsonOf,
  applyPlan,
  isPlainObject,
  newPlanId,
  openSessionsByProfile,
  pointerOf,
  profileByName,
} from './settings-multi.js'
import type { ChangeSet, Registry } from './types.js'

export type RemovedMcp = Record<string, string[]>

/** Read/write of the remembered removals (registry extra field `removedMcp`); injected so the registry owner writes it. */
export interface RemovedMcpStore {
  read(): Promise<RemovedMcp>
  write(next: RemovedMcp): Promise<void>
}

/** `removedMcp` from a registry object, cleaned. */
export function removedMcpOf(registry: Registry): RemovedMcp {
  const r = registry.removedMcp
  if (!isPlainObject(r)) return {}
  const out: RemovedMcp = {}
  for (const [p, names] of Object.entries(r)) if (Array.isArray(names)) out[p] = [...new Set(names.filter((n): n is string => typeof n === 'string'))]
  return out
}

export interface ProfileMcp {
  profile: string
  file: string
  exists: boolean
  servers: Record<string, Record<string, unknown>>
  error?: string
}

export async function readMcpServers(registry: Registry, opts: { home?: string } = {}): Promise<Record<string, ProfileMcp>> {
  const home = opts.home ?? os.homedir()
  const out: Record<string, ProfileMcp> = {}
  for (const p of registry.profiles) {
    const file = claudeJsonOf(p, home)
    const entry: ProfileMcp = { profile: p.name, file, exists: false, servers: {} }
    try {
      const j = JSON.parse(await readFile(file, 'utf8')) as unknown
      entry.exists = true
      if (!isPlainObject(j)) throw new Error('not a JSON object')
      if (isPlainObject(j.mcpServers)) for (const [n, c] of Object.entries(j.mcpServers)) if (isPlainObject(c)) entry.servers[n] = c
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') entry.error = e instanceof Error ? e.message : String(e)
    }
    out[p.name] = entry
  }
  return out
}

const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v

/** Short hash of a server config (secrets included, so a changed key shows as different; the value is never shown). */
export const configHash = (config: unknown) => createHash('sha256').update(JSON.stringify(canonical(config))).digest('hex').slice(0, 12)

export interface McpCell {
  present: boolean
  hash: string | null
  config: unknown // masked
  hasSecrets: boolean // env or headers set
  removedOnPurpose: boolean
}

export interface McpRow {
  name: string
  cells: Record<string, McpCell>
  /** Present in several profiles with different configs. */
  differs: boolean
  missingIn: string[]
}

export interface McpMatrix {
  profiles: { name: string; file: string; exists: boolean; error?: string }[]
  servers: McpRow[]
}

const hasSecrets = (c: Record<string, unknown>) => (isPlainObject(c.env) && Object.keys(c.env).length > 0) || (isPlainObject(c.headers) && Object.keys(c.headers).length > 0)

export function mcpMatrix(read: Record<string, ProfileMcp>, removed: RemovedMcp = {}): McpMatrix {
  const names = [...new Set(Object.values(read).flatMap((r) => Object.keys(r.servers)))].sort()
  const servers = names.map((name): McpRow => {
    const cells: Record<string, McpCell> = {}
    const missingIn: string[] = []
    for (const [p, r] of Object.entries(read)) {
      const c = r.servers[name]
      const removedOnPurpose = removed[p]?.includes(name) ?? false
      if (!c) missingIn.push(p)
      cells[p] = c
        ? { present: true, hash: configHash(c), config: redactJson(c), hasSecrets: hasSecrets(c), removedOnPurpose }
        : { present: false, hash: null, config: null, hasSecrets: false, removedOnPurpose }
    }
    const hashes = new Set(Object.values(cells).filter((c) => c.present).map((c) => c.hash))
    return { name, cells, differs: hashes.size > 1, missingIn }
  })
  return { profiles: Object.values(read).map((r) => ({ name: r.profile, file: r.file, exists: r.exists, ...(r.error ? { error: r.error } : {}) })), servers }
}

export interface McpCopyRequest {
  server: string
  /** Profile whose config is copied. */
  from: string
  /** Target profiles; 'all' = every other profile (servers removed on purpose are skipped). */
  to: string[] | 'all'
  /** Copy env and headers too (keys go to the other account). Default false: the target keeps its own, if any. */
  includeSecrets?: boolean
  /** Re-add to profiles where it was removed on purpose (explicit choice). */
  reAddRemoved?: boolean
}

export interface McpPlan extends ChangeSet {
  /** The `removedMcp` value to store after a successful apply (null = unchanged). */
  removedMcpAfter: RemovedMcp | null
}

function blockOpen(cs: ChangeSet, profiles: Iterable<string>, openSessions: Record<string, string[]>) {
  for (const p of profiles) {
    const n = openSessions[p]?.length ?? 0
    if (n) cs.blockedBy.push({ profile: p, reason: `${n} open session${n > 1 ? 's' : ''}: Claude rewrites .claude.json while running. Close ${n > 1 ? 'them' : 'it'} first.` })
  }
}

/** Plans per-server copies as edit-json on `/mcpServers/<name>`. */
export function planMcpCopy(
  registry: Registry,
  read: Record<string, ProfileMcp>,
  requests: McpCopyRequest[],
  opts: { removed?: RemovedMcp; openSessions?: Record<string, string[]>; now?: number } = {},
): McpPlan {
  const removed = structuredClone(opts.removed ?? removedMcpOf(registry))
  let removedChanged = false
  const cs: McpPlan = { id: newPlanId(), title: '', actions: [], warnings: [], blockedBy: [], createdAt: opts.now ?? Date.now(), removedMcpAfter: null }
  const touched = new Set<string>()
  for (const req of requests) {
    profileByName(registry, req.from)
    const src = read[req.from]?.servers[req.server]
    if (!src) throw new ProfileFeatureError(`"${req.from}" has no MCP server "${req.server}"`)
    const explicit = req.to !== 'all'
    const targets = req.to === 'all' ? registry.profiles.map((p) => p.name).filter((n) => n !== req.from) : req.to
    for (const t of targets) {
      profileByName(registry, t)
      if (t === req.from) continue
      const target = read[t]
      if (!target) throw new ProfileFeatureError(`.claude.json of "${t}" was not read`)
      if (target.error) {
        cs.blockedBy.push({ profile: t, reason: `.claude.json can't be read: ${target.error}` })
        continue
      }
      if (removed[t]?.includes(req.server)) {
        if (!(explicit && req.reAddRemoved)) {
          cs.warnings.push(`${req.server} was removed from ${t} on purpose; not added back.`)
          continue
        }
        removed[t] = removed[t]!.filter((n) => n !== req.server)
        if (!removed[t]!.length) delete removed[t]
        removedChanged = true
      }
      const before = target.servers[req.server]
      const after: Record<string, unknown> = structuredClone(src)
      if (!req.includeSecrets) {
        for (const k of ['env', 'headers'] as const) {
          delete after[k]
          if (before && before[k] !== undefined) after[k] = structuredClone(before[k]) // the target keeps its own keys
        }
        if (hasSecrets(src) && !(before && hasSecrets(before)))
          cs.warnings.push(`${req.server} → ${t}: keys (env/headers) were not copied; add them in ${t} if the server needs them.`)
      }
      if (before && configHash(before) === configHash(after)) continue
      cs.actions.push({ kind: 'edit-json', path: target.file, pointer: pointerOf(['mcpServers', req.server]), before, after, reason: `${before ? 'Update' : 'Add'} MCP server ${req.server} in ${t} (from ${req.from})` })
      touched.add(t)
    }
  }
  blockOpen(cs, touched, opts.openSessions ?? {})
  cs.removedMcpAfter = removedChanged ? removed : null
  const n = cs.actions.length
  cs.title = `MCP: ${n ? `${n} change${n > 1 ? 's' : ''} in ${touched.size} profile${touched.size > 1 ? 's' : ''}` : 'nothing to change'}`
  return cs
}

/** Removes a server from profiles and remembers it as removed on purpose. */
export function planMcpRemove(
  registry: Registry,
  read: Record<string, ProfileMcp>,
  req: { server: string; from: string[] },
  opts: { removed?: RemovedMcp; openSessions?: Record<string, string[]>; now?: number } = {},
): McpPlan {
  const removed = structuredClone(opts.removed ?? removedMcpOf(registry))
  const cs: McpPlan = { id: newPlanId(), title: `MCP: remove ${req.server} from ${req.from.join(', ')}`, actions: [], warnings: [], blockedBy: [], createdAt: opts.now ?? Date.now(), removedMcpAfter: removed }
  const touched: string[] = []
  for (const p of req.from) {
    profileByName(registry, p)
    const r = read[p]
    if (!r) throw new ProfileFeatureError(`.claude.json of "${p}" was not read`)
    const before = r.servers[req.server]
    if (before) {
      cs.actions.push({ kind: 'edit-json', path: r.file, pointer: pointerOf(['mcpServers', req.server]), before, after: undefined, reason: `Remove MCP server ${req.server} from ${p}` })
      touched.push(p)
    }
    if (!removed[p]?.includes(req.server)) (removed[p] ??= []).push(req.server)
  }
  blockOpen(cs, touched, opts.openSessions ?? {})
  return cs
}

/** Reads disk + open sessions + removedMcp, then plans copies. */
export async function planMcpAcrossProfiles(
  registry: Registry,
  requests: McpCopyRequest[],
  opts: { home?: string; store?: RemovedMcpStore; openSessions?: Record<string, string[]> } = {},
): Promise<McpPlan> {
  const read = await readMcpServers(registry, { home: opts.home })
  const removed = opts.store ? await opts.store.read() : removedMcpOf(registry)
  const openSessions = opts.openSessions ?? (await openSessionsByProfile(registry, opts.home))
  return planMcpCopy(registry, read, requests, { removed, openSessions })
}

/** Applies an MCP plan (refused while blocked), then stores the remembered removals. */
export async function applyMcpPlan(plan: McpPlan, opts: { store?: RemovedMcpStore; applyActions?: ApplyActions } = {}): Promise<unknown> {
  const result = await applyPlan(plan, opts.applyActions)
  if (plan.removedMcpAfter && opts.store) await opts.store.write(plan.removedMcpAfter)
  return result
}
