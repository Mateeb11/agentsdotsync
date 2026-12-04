// Copy (default) or move a conversation from one profile to another so it can be resumed there.
// The transcript lives at <config_dir>/projects/<encoded cwd>/<id>.jsonl; its sub-agents and tool results sit in the
// sibling folder <id>/ (subagents/, tool-results/). Both go to the same encoded project folder in the target profile.
//
// planSwitchSession is a planner (reads only) and returns `copy-session` actions plus the resume command.
// executeCopySession is the executor for one `copy-session` action (the engine's apply calls it): copy, verify every
// file by size + sha256, and only then — for a move — delete the source.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { liveSessions } from '../providers/claude/live.js'
import { profileFromDir } from '../providers/claude/profiles.js'
import { ProfileFeatureError, configDirOf, isPrimaryProfile, newPlanId, profileByName } from './settings-multi.js'
import type { Action, ChangeSet, Registry, RegistryProfile } from './types.js'

export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface SessionLocation {
  profile: string
  projectDir: string // encoded project folder name
  file: string // the .jsonl transcript
  folder: string | null // <id>/ with subagents/ and tool-results/, when present
  folderParts: string[] // which of subagents/, tool-results/ … exist
  cwd: string | null
  sizeBytes: number
}

const exists = (p: string) => stat(p).then(
  () => true,
  () => false,
)

/** Working directory the session ran in: the first "cwd" in the transcript. */
export async function sessionCwd(file: string): Promise<string | null> {
  const fh = await open(file, 'r').catch(() => null)
  if (!fh) return null
  try {
    const buf = Buffer.alloc(256 * 1024)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd
        if (typeof cwd === 'string' && cwd) return cwd
      } catch {
        const m = line.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/)
        if (m) return JSON.parse(`"${m[1]}"`) as string
      }
    }
    return null
  } finally {
    await fh.close()
  }
}

/** Where a session id exists, per profile. */
export async function findSession(registry: Registry, sessionId: string, opts: { home?: string } = {}): Promise<SessionLocation[]> {
  if (!SESSION_ID.test(sessionId)) throw new ProfileFeatureError(`Invalid session id: ${sessionId}`)
  const home = opts.home ?? os.homedir()
  const out: SessionLocation[] = []
  for (const p of registry.profiles) {
    const projects = path.join(configDirOf(p, home), 'projects')
    for (const dir of await readdir(projects).catch(() => [] as string[])) {
      const file = path.join(projects, dir, `${sessionId}.jsonl`)
      const st = await stat(file).catch(() => null)
      if (!st?.isFile()) continue
      const folder = path.join(projects, dir, sessionId)
      const hasFolder = (await stat(folder).catch(() => null))?.isDirectory() ?? false
      const folderParts = hasFolder ? (await readdir(folder)).sort() : []
      out.push({ profile: p.name, projectDir: dir, file, folder: hasFolder ? folder : null, folderParts, cwd: await sessionCwd(file), sizeBytes: st.size })
    }
  }
  return out
}

/** POSIX single quotes: safe for any path. */
export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** `cd '<cwd>' && <command> --resume <id>`; the primary profile is started with plain `claude`. */
export function resumeCommand(target: RegistryProfile, sessionId: string, cwd: string | null, home = os.homedir()): string {
  const command = isPrimaryProfile(target, home) ? 'claude' : target.command
  return `${cwd ? `cd ${shellQuote(cwd)}` : 'cd <original folder>'} && ${command} --resume ${sessionId}`
}

export interface SwitchSessionRequest {
  sessionId: string
  to: string
  /** Needed only when the session exists in several other profiles. */
  from?: string
  move?: boolean
  force?: boolean
  home?: string
  /** Open session ids per profile (default: live.ts for the source profile). */
  openSessions?: Record<string, string[]>
  now?: number
}

export interface SwitchSessionPlan extends ChangeSet {
  from: string
  to: string
  source: SessionLocation
  targetFile: string
  resume: string
  move: boolean
}

export async function planSwitchSession(registry: Registry, req: SwitchSessionRequest): Promise<SwitchSessionPlan> {
  const home = req.home ?? os.homedir()
  const target = profileByName(registry, req.to)
  if (req.from !== undefined) profileByName(registry, req.from)
  if (req.from === req.to) throw new ProfileFeatureError('The session is already in that profile.')

  const found = await findSession(registry, req.sessionId, { home })
  let candidates = found.filter((l) => l.profile !== req.to && (req.from === undefined || l.profile === req.from))
  if (!candidates.length) {
    if (found.some((l) => l.profile === req.to)) throw new ProfileFeatureError(`Session ${req.sessionId} is already in "${req.to}".`)
    throw new ProfileFeatureError(`Session ${req.sessionId} was not found${req.from ? ` in "${req.from}"` : ' in any other profile'}.`)
  }
  if (new Set(candidates.map((c) => c.profile)).size > 1) throw new ProfileFeatureError(`Session ${req.sessionId} exists in several profiles (${candidates.map((c) => c.profile).join(', ')}); choose where to take it from.`)
  // the same id in two project folders of one profile is not expected; take the biggest (the real one)
  candidates = candidates.sort((a, b) => b.sizeBytes - a.sizeBytes)
  const source = candidates[0]!

  const dstDir = path.join(configDirOf(target, home), 'projects', source.projectDir)
  const targetFile = path.join(dstDir, `${req.sessionId}.jsonl`)
  const targetFolder = path.join(dstDir, req.sessionId)
  if (!req.force && ((await exists(targetFile)) || (source.folder && (await exists(targetFolder)))))
    throw new ProfileFeatureError(`"${req.to}" already has this conversation (${targetFile}). Copy again with "overwrite" to replace it.`)

  const move = req.move === true
  const cs: SwitchSessionPlan = {
    id: newPlanId(),
    title: `${move ? 'Move' : 'Copy'} conversation ${req.sessionId.slice(0, 8)} from ${source.profile} to ${req.to}`,
    actions: [],
    warnings: [],
    blockedBy: [],
    createdAt: req.now ?? Date.now(),
    from: source.profile,
    to: req.to,
    source,
    targetFile,
    resume: resumeCommand(target, req.sessionId, source.cwd, home),
    move,
  }
  // the folder first: on a move, the transcript (what --resume needs) is the last thing to leave the source
  if (source.folder) cs.actions.push({ kind: 'copy-session', from: source.folder, to: targetFolder, move })
  cs.actions.push({ kind: 'copy-session', from: source.file, to: targetFile, move })

  const srcProfile = profileByName(registry, source.profile)
  const open = req.openSessions?.[source.profile] ?? (await liveSessions(profileFromDir(configDirOf(srcProfile, home), home)).catch(() => [])).filter((s) => s.status !== 'stale').map((s) => s.sessionId)
  if (open.includes(req.sessionId)) {
    if (move) cs.blockedBy.push({ profile: source.profile, reason: 'The conversation is open. Exit it first, or copy instead of moving.' })
    else cs.warnings.push('The conversation is open: this copies a snapshot, so the latest replies may be missing. Copy again (overwrite) after you exit it.')
  }
  if (!source.cwd) cs.warnings.push('The folder the conversation ran in was not found in the transcript; cd there yourself before resuming.')
  cs.warnings.push(`Resume it in a new terminal: ${cs.resume}`)
  return cs
}

// ---- executor for one copy-session action ----

async function filesUnder(p: string): Promise<Map<string, string>> {
  const out = new Map<string, string>() // relative → absolute
  const st = await stat(p)
  if (st.isFile()) {
    out.set('', p)
    return out
  }
  const walk = async (dir: string, rel: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) await walk(abs, r)
      else if (e.isFile()) out.set(r, abs)
    }
  }
  await walk(p, '')
  return out
}

const sha256 = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })

/** True when every file under `from` exists under `to` with the same size and sha256. */
export async function verifyCopy(from: string, to: string): Promise<{ ok: boolean; problems: string[] }> {
  const problems: string[] = []
  const src = await filesUnder(from)
  const dst = await filesUnder(to).catch(() => new Map<string, string>())
  for (const [rel, abs] of src) {
    const other = dst.get(rel)
    const label = rel || path.basename(from)
    if (!other) {
      problems.push(`${label}: missing in the copy`)
      continue
    }
    const [a, b] = await Promise.all([stat(abs), stat(other)])
    if (a.size !== b.size) problems.push(`${label}: size differs`)
    else if ((await sha256(abs)) !== (await sha256(other))) problems.push(`${label}: content differs`)
  }
  return { ok: problems.length === 0, problems }
}

export class CopyNotVerifiedError extends ProfileFeatureError {
  constructor(readonly problems: string[]) {
    super(`The copy could not be verified, so the original was kept: ${problems.join('; ')}`)
    this.name = 'CopyNotVerifiedError'
  }
}

/** Runs one `copy-session` action. A move deletes the source only after the copy is verified (size + hash). */
export async function executeCopySession(action: Extract<Action, { kind: 'copy-session' }>): Promise<{ verified: boolean; removedSource: boolean }> {
  const st = await stat(action.from)
  await mkdir(path.dirname(action.to), { recursive: true })
  await cp(action.from, action.to, { recursive: st.isDirectory(), force: true, preserveTimestamps: true, errorOnExist: false })
  const v = await verifyCopy(action.from, action.to)
  if (!v.ok) throw new CopyNotVerifiedError(v.problems)
  if (!action.move) return { verified: true, removedSource: false }
  await rm(action.from, { recursive: st.isDirectory(), force: false })
  return { verified: true, removedSource: true }
}
