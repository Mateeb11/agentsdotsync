// Keeps `<cacheDir>/glance.json` up to date for the menu bar. Rebuilds the snapshot when a profile's `projects/` or
// `sessions/` folder changes or the daemon's status file is rewritten (debounced), and every minute as a fallback
// (sessions that die without cleaning up, the clock passing midnight). The file is written atomically, owner-only,
// and only when something other than generatedAt changed. Missing folders are fine: they are watched once they exist.

import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expandConfigDir, primaryDir, profilesEnv } from '../profiles/paths.js'
import { readRegistry } from '../profiles/registry.js'
import { buildGlanceSnapshot, type GlanceOptions } from './snapshot.js'
import { GLANCE_FILE, type GlanceSnapshot } from './types.js'

export interface GlanceServiceOptions extends GlanceOptions {
  /** Quiet time after a change before rebuilding (default 1.5 s). */
  debounceMs?: number
  /** Longest a steady stream of changes (a session at work) can hold a rebuild back (default 5 s). */
  maxWaitMs?: number
  /** Fallback rebuild interval (default 60 s). */
  intervalMs?: number
  /** Called after each rebuild whose content changed. */
  onChange?: (s: GlanceSnapshot) => void
  /** Called when a rebuild fails (the previous snapshot stays). */
  onError?: (e: unknown) => void
}

export interface GlanceService {
  /** Rebuild now (joins a rebuild already running, then runs once more). */
  refresh(): Promise<GlanceSnapshot>
  /** Rebuild after the debounce delay. */
  refreshSoon(): void
  current(): GlanceSnapshot | null
  stop(): Promise<void>
  readonly file: string
}

/** Snapshot text without the parts that change on every build. */
const comparable = (s: GlanceSnapshot) => JSON.stringify({ ...s, generatedAt: null })

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, text, { mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => {})
  await rename(tmp, file)
}

export async function startGlanceService(opts: GlanceServiceOptions = {}): Promise<GlanceService> {
  const e = opts.env ?? profilesEnv()
  const cacheDir = opts.cacheDir ?? e.cacheDir
  const file = path.join(cacheDir, GLANCE_FILE)
  const debounceMs = opts.debounceMs ?? 1500
  const maxWaitMs = Math.max(debounceMs, opts.maxWaitMs ?? 5000)
  const buildOpts: GlanceOptions = { ...opts, env: e, cacheDir }

  let snapshot: GlanceSnapshot | null = null
  let written: string | null = null
  let running: Promise<GlanceSnapshot> | null = null
  let again = false
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  let firstChangeAt: number | null = null
  const watchers = new Map<string, FSWatcher>()

  function watch(dir: string, recursive: boolean, filter: (name: string) => boolean) {
    if (stopped || watchers.has(dir)) return
    try {
      const w = fsWatch(dir, { recursive, persistent: true }, (_event, name) => {
        if (!name || filter(String(name))) refreshSoon()
      })
      w.on('error', () => {
        // Folder removed or unreadable: drop it; the next rebuild watches it again if it comes back.
        w.close()
        watchers.delete(dir)
        refreshSoon()
      })
      watchers.set(dir, w)
    } catch {
      // missing folder (ENOENT) or no watch support: the interval still refreshes
    }
  }

  /** Profile folders to watch: the registry's, else the primary and the ones the snapshot showed. */
  async function profileDirs(s: GlanceSnapshot): Promise<string[]> {
    const dirs = new Set<string>([primaryDir(e.home, e.os)])
    const reg = (await readRegistry(e)).registry
    for (const p of reg?.profiles ?? []) if (p.config_dir) dirs.add(expandConfigDir(p.config_dir, e.home, e.os))
    for (const p of s.profiles) dirs.add(expandConfigDir(p.configDir, e.home, e.os))
    return [...dirs]
  }

  async function syncWatchers(s: GlanceSnapshot) {
    watch(cacheDir, false, (n) => n === 'daemon-status.json')
    for (const dir of await profileDirs(s)) {
      watch(path.join(dir, 'projects'), true, (n) => n.endsWith('.jsonl'))
      watch(path.join(dir, 'sessions'), false, (n) => n.endsWith('.json'))
    }
  }

  async function build(): Promise<GlanceSnapshot> {
    const s = await buildGlanceSnapshot(buildOpts)
    if (stopped) return s
    snapshot = s
    const cmp = comparable(s)
    if (cmp !== written) {
      await writeAtomic(file, JSON.stringify(s, null, 2) + '\n')
      written = cmp
      opts.onChange?.(s)
    }
    await syncWatchers(s)
    return s
  }

  function refresh(): Promise<GlanceSnapshot> {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        let s: GlanceSnapshot
        do {
          again = false
          s = await build()
        } while (again && !stopped)
        return s
      } finally {
        running = null
      }
    })()
    return running
  }

  function refreshSoon() {
    if (stopped) return
    const now = Date.now()
    firstChangeAt ??= now
    if (timer) clearTimeout(timer)
    timer = setTimeout(
      () => {
        timer = null
        firstChangeAt = null
        refresh().catch((err) => opts.onError?.(err))
      },
      Math.max(0, Math.min(debounceMs, firstChangeAt + maxWaitMs - now)),
    )
  }

  await refresh()
  const interval = setInterval(() => refresh().catch((err) => opts.onError?.(err)), opts.intervalMs ?? 60_000)

  return {
    file,
    refresh,
    refreshSoon,
    current: () => snapshot,
    async stop() {
      stopped = true
      clearInterval(interval)
      if (timer) clearTimeout(timer)
      for (const w of watchers.values()) w.close()
      watchers.clear()
      await running?.catch(() => {})
    },
  }
}
