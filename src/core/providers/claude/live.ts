// Sessions open right now. Claude Code writes sessions/<pid>.json for each running process; the file can be left
// behind after a crash, so the process is checked too (alive, and same start time so a reused pid isn't trusted).

import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { LiveSession, Profile } from '../../provider.js'

const run = promisify(execFile)

interface StatusFile {
  pid?: number
  procStart?: string
  sessionId?: string
  cwd?: string
  name?: string
  kind?: string
  status?: string
  startedAt?: number
  statusUpdatedAt?: number
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' // exists, owned by someone else
  }
}

const norm = (s: string) => s.trim().replace(/\s+/g, ' ')

/** Start times of the given pids as `ps` prints them in UTC (the format Claude stores in procStart). */
async function startTimes(pids: number[]): Promise<Map<number, string> | null> {
  if (!pids.length || process.platform === 'win32') return null
  try {
    const { stdout } = await run('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], { env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } })
    const out = new Map<number, string>()
    for (const line of stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/)
      if (m) out.set(Number(m[1]), norm(m[2]))
    }
    return out
  } catch {
    return null // ps exits non-zero when none of the pids exist
  }
}

export async function liveSessions(profile: Profile): Promise<LiveSession[]> {
  const dir = path.join(profile.root, 'sessions')
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^\d+\.json$/.test(f))
  const raw: StatusFile[] = []
  for (const f of files) {
    try {
      raw.push(JSON.parse(await readFile(path.join(dir, f), 'utf8')) as StatusFile)
    } catch {
      // being rewritten right now; it will be read on the next poll
    }
  }
  const alive = raw.filter((r) => typeof r.pid === 'number' && isAlive(r.pid)).map((r) => r.pid!)
  const starts = await startTimes(alive)

  return raw
    .filter((r) => typeof r.pid === 'number' && r.sessionId)
    .map((r) => {
      const pid = r.pid!
      let running = alive.includes(pid)
      if (running && starts && r.procStart) running = starts.get(pid) === norm(r.procStart)
      return {
        sessionId: r.sessionId!,
        pid,
        name: r.name ?? null,
        cwd: r.cwd ?? null,
        kind: r.kind ?? null,
        status: !running ? 'stale' : r.status === 'busy' ? 'working' : 'idle',
        rawStatus: r.status ?? null,
        startedAt: r.startedAt ?? null,
        statusUpdatedAt: r.statusUpdatedAt ?? null,
      } satisfies LiveSession
    })
    .sort((a, b) => (b.statusUpdatedAt ?? 0) - (a.statusUpdatedAt ?? 0))
}
