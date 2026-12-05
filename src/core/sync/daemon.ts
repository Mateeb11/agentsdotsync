// Background sync (M6): `adsync daemon`. Every few minutes, and soon after something changes in the cloud folder or a
// profile folder, it previews a sync and applies it only when nothing needs a decision: conflicts, a paused sync
// (encryption switch), a locked folder (no key in the keychain) or a duplicate device are left for the user and
// recorded as "needs you". Open sessions' tails are rewritten every 15 s (M7).
//
// The engine's lock (sync.lock) keeps the daemon and the UI's "Sync now" from running at the same time; a busy lock
// means "try again in a moment". Only one daemon runs per cache folder (daemon.pid). Status for the UI goes to
// daemon-status.json (written atomically), a log to daemon.log (rotated at ~1 MB). The log holds outcomes and counts
// only: never file contents, file names, passphrases or keys.

import { watch as fsWatch, type FSWatcher, existsSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile, rename, stat, truncate, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cacheDir as defaultCacheDir } from '../index-cache.js'
import type { Profile } from '../provider.js'
import { classify } from '../providers/claude/classify.js'
import { detectClaudeProfiles, profileFromDir } from '../providers/claude/profiles.js'
import { type Settings, forgetSettings, loadSettings } from '../settings.js'
import { type EngineOptions, LockedError, MigrationInProgressError, NotSetUpError, type SyncEngine, type SyncPreview, createSyncEngine } from './engine.js'
import { LOCK_STALE_MS, SyncBusyError } from './lock.js'
import { liveSessionIds } from './scan.js'

export const LOG_MAX_BYTES = 1_000_000
export const DEFAULT_INTERVAL_MS = 5 * 60_000
export const TAIL_INTERVAL_MS = 15_000

export const daemonStatusFile = (dir = defaultCacheDir()) => path.join(dir, 'daemon-status.json')
export const daemonLogFile = (dir = defaultCacheDir()) => path.join(dir, 'daemon.log')
export const daemonPidFile = (dir = defaultCacheDir()) => path.join(dir, 'daemon.pid')

export type RunOutcome =
  | 'applied' // changes were synced
  | 'up-to-date' // nothing to do
  | 'conflicts' // left for the user
  | 'paused' // encryption switch in progress
  | 'locked' // encrypted and no key on this computer
  | 'busy' // another sync holds the lock: retried soon
  | 'duplicate-device' // another machine writes this device's list
  | 'off' // cloud.autoSync is off
  | 'not-set-up' // no cloud folder, or the folder isn't set up
  | 'error'

export interface RunCounts {
  uploads: number
  downloads: number
  updates: number
  merges: number
  conflicts: number
  skipped: number
  errors: number
}

export interface RunResult {
  at: string
  durationMs: number
  outcome: RunOutcome
  message: string | null
  counts: RunCounts
  /** Local files written by the apply. */
  written: number
  backups: number
}

export interface NeedsAttention {
  conflicts: number
  locked: boolean
  paused: string | null
  errors: string[]
}

export interface DaemonStatus {
  version: 1
  pid: number
  startedAt: string
  updatedAt: string
  stoppedAt: string | null
  state: 'idle' | 'syncing' | 'stopped'
  folder: string | null
  autoSync: boolean
  intervalMs: number
  lastRun: RunResult | null
  /** Last run that applied something. */
  lastApplied: string | null
  lastResult: RunCounts | null
  needsAttention: NeedsAttention
  nextRun: string | null
  lastTails: string | null
}

const ZERO: RunCounts = { uploads: 0, downloads: 0, updates: 0, merges: 0, conflicts: 0, skipped: 0, errors: 0 }

// ---------- log ----------

/** Removes anything that could be key material (long base64 / hex runs) and keeps one short line. */
export function scrub(msg: string): string {
  return msg
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 500)
}

/** Appends one line per event; rotated (copy to daemon.log.1, then truncate) above `maxBytes`. */
export class DaemonLog {
  private chain: Promise<void> = Promise.resolve()
  constructor(
    readonly file: string,
    private readonly maxBytes = LOG_MAX_BYTES,
    private readonly echo = false,
  ) {}

  info(msg: string) {
    return this.write('info', msg)
  }
  warn(msg: string) {
    return this.write('warn', msg)
  }
  error(msg: string) {
    return this.write('error', msg)
  }

  write(level: 'info' | 'warn' | 'error', msg: string): Promise<void> {
    const line = `${new Date().toISOString()} ${level} ${scrub(msg)}\n`
    if (this.echo) (level === 'info' ? console.log : console.error)(line.trimEnd())
    this.chain = this.chain.then(async () => {
      try {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
        const size = (await stat(this.file).catch(() => null))?.size ?? 0
        if (size + line.length > this.maxBytes) {
          // copy + truncate (not rename): launchd / systemd keep appending crash output to the same file
          await copyFile(this.file, `${this.file}.1`).catch(() => {})
          await truncate(this.file, 0).catch(() => {})
        }
        await appendFile(this.file, line, { mode: 0o600 })
      } catch {
        // logging never stops syncing
      }
    })
    return this.chain
  }
}

// ---------- status file and single-instance lock ----------

async function writeJsonAtomic(file: string, data: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, file)
}

export async function readDaemonStatus(dir = defaultCacheDir()): Promise<DaemonStatus | null> {
  try {
    const s = JSON.parse(await readFile(daemonStatusFile(dir), 'utf8')) as DaemonStatus
    return s && s.version === 1 ? s : null
  } catch {
    return null
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export class DaemonRunningError extends Error {
  constructor(readonly pid: number) {
    super(`The background sync is already running (pid ${pid}).`)
    this.name = 'DaemonRunningError'
  }
}

/** Takes daemon.pid or throws DaemonRunningError; a pid file of a process that's gone is taken over. */
export async function acquireDaemonLock(dir = defaultCacheDir()): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = daemonPidFile(dir)
  const mine = String(process.pid)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(file, mine, { flag: 'wx', mode: 0o600 })
      return async () => {
        if ((await readFile(file, 'utf8').catch(() => '')).trim() === mine) await unlink(file).catch(() => {})
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const pid = Number((await readFile(file, 'utf8').catch(() => '')).trim())
      if (pidAlive(pid)) throw new DaemonRunningError(pid)
      await unlink(file).catch(() => {})
    }
  }
  throw new DaemonRunningError(0)
}

/** True while another sync holds the engine's lock (not stale). */
async function syncLockHeld(dir: string, now: number): Promise<boolean> {
  const st = await stat(path.join(dir, 'sync.lock')).catch(() => null)
  return !!st && now - st.mtimeMs <= LOCK_STALE_MS
}

// ---------- profiles ----------

/** The Claude profiles that sync, like the UI: detected (or given) folders plus extra folders, minus hidden ones. */
export async function syncProfiles(settings: Settings, opts: { profileDirs?: string[]; home?: string } = {}): Promise<Profile[]> {
  const home = opts.home ?? os.homedir()
  const base = opts.profileDirs?.length ? opts.profileDirs.map((d) => profileFromDir(d, home)) : await detectClaudeProfiles(home)
  const roots = new Set(base.map((p) => p.root))
  const extra = settings.profiles.extraFolders.filter((d) => existsSync(d) && !roots.has(path.resolve(d))).map((d) => profileFromDir(d, home))
  return [...base, ...extra]
    .filter((p) => !settings.profiles.hidden.includes(p.id))
    .map((p) => (settings.profiles.names[p.id] ? { ...p, name: settings.profiles.names[p.id]! } : p))
}

// ---------- one run ----------

export interface DaemonOptions {
  /** Time between scheduled runs (default 5 min). */
  intervalMs?: number
  /** Time between tail writes for open sessions (default 15 s). */
  tailIntervalMs?: number
  signal?: AbortSignal
  cacheDir?: string
  home?: string
  /** Use this engine (tests); default: createSyncEngine({ home, cacheDir, ...engineOptions }). */
  engine?: SyncEngine
  engineOptions?: EngineOptions
  /** Fresh settings for each run (default: re-read the settings file). */
  settings?: () => Promise<Settings>
  profiles?: (settings: Settings) => Promise<Profile[]>
  /** Session ids open on this machine (default: live.ts); only used to skip tail writes when nothing is open. */
  liveIds?: (profile: Profile) => Promise<Set<string>>
  now?: () => number
  /** Watch the cloud folder and the profile folders (default true). */
  watch?: boolean
  /** Quiet time after a change before running (default 5 s). */
  debounceMs?: number
  /** Minimum time between two change-triggered runs (default 60 s). */
  minChangeGapMs?: number
  /** When nothing changed, still apply (refreshing this device's list and sync state) at most this often (default 1 h). */
  refreshMs?: number
  /** Retry delay when another sync holds the lock (default 30 s). */
  busyRetryMs?: number
  log?: DaemonLog
  /** Print log lines to the console too (foreground runs in a terminal). */
  echo?: boolean
  /**
   * Started once the daemon holds its lock (the glance host: snapshot, control socket, menu bar app). Gets the
   * daemon's own "Sync now"; returns how to stop it. A host that fails to start is logged and sync goes on.
   */
  host?: (daemon: DaemonControl) => Promise<(() => Promise<void>) | void>
}

/** What runDaemon hands to its host. */
export interface DaemonControl {
  /** Runs a sync now in the daemon's loop (ignores cloud.autoSync). Rejects with AlreadySyncingError while one runs. */
  syncNow(): Promise<RunResult>
  readonly log: DaemonLog
  readonly cacheDir: string
}

export class AlreadySyncingError extends Error {
  constructor() {
    super('Already syncing. Try again when this sync finishes.')
    this.name = 'AlreadySyncingError'
  }
}

interface Ready {
  folder: string
  profiles: Profile[]
  profileMap: Record<string, string>
}

export interface DaemonRunner {
  /** One run. `manual` ("Sync now"): runs even when cloud.autoSync is off, and applies even when nothing changed. */
  runOnce(o?: { manual?: boolean }): Promise<RunResult>
  writeTails(): Promise<number>
  status(): DaemonStatus
  /** Folder and profiles of the last run when it could sync (null otherwise). */
  ready(): Ready | null
  saveStatus(patch?: Partial<DaemonStatus>): Promise<void>
  readonly log: DaemonLog
  readonly engine: SyncEngine
}

const countsOf = (p: SyncPreview): RunCounts => ({
  uploads: p.uploads.length,
  downloads: p.downloads.length,
  updates: p.updates.length,
  merges: p.merges.length,
  conflicts: p.conflicts.length,
  skipped: p.skipped.length,
  errors: p.errors.length,
})

/** One daemon's state and its single sync run, without timers or watchers (runDaemon adds those). */
export function createDaemonRunner(opts: DaemonOptions = {}): DaemonRunner {
  const cache = opts.cacheDir ?? defaultCacheDir()
  const now = opts.now ?? Date.now
  const engine = opts.engine ?? createSyncEngine({ home: opts.home, cacheDir: cache, ...opts.engineOptions })
  const settingsOf =
    opts.settings ??
    (async () => {
      forgetSettings() // the UI (another process) may have changed it
      return loadSettings()
    })
  const profilesOf = opts.profiles ?? ((s: Settings) => syncProfiles(s, { home: opts.home }))
  const liveOf = opts.liveIds ?? opts.engineOptions?.liveIds ?? liveSessionIds
  const log = opts.log ?? new DaemonLog(daemonLogFile(cache), LOG_MAX_BYTES, !!opts.echo)
  const iso = (t = now()) => new Date(t).toISOString()
  let current: Ready | null = null
  let lastApplyAt = 0
  const refreshMs = opts.refreshMs ?? 60 * 60_000
  let lastTailError = ''
  const st: DaemonStatus = {
    version: 1,
    pid: process.pid,
    startedAt: iso(),
    updatedAt: iso(),
    stoppedAt: null,
    state: 'idle',
    folder: null,
    autoSync: false,
    intervalMs: opts.intervalMs ?? DEFAULT_INTERVAL_MS,
    lastRun: null,
    lastApplied: null,
    lastResult: null,
    needsAttention: { conflicts: 0, locked: false, paused: null, errors: [] },
    nextRun: null,
    lastTails: null,
  }

  async function saveStatus(patch: Partial<DaemonStatus> = {}) {
    Object.assign(st, patch, { updatedAt: iso() })
    await writeJsonAtomic(daemonStatusFile(cache), st).catch(() => {})
  }

  async function runOnce(o: { manual?: boolean } = {}): Promise<RunResult> {
    const t0 = now()
    let counts: RunCounts = { ...ZERO }
    let written = 0
    let backups = 0
    const errors: string[] = []
    let ready: Ready | null = null
    const done = async (outcome: RunOutcome, message: string | null = null): Promise<RunResult> => {
      const r: RunResult = { at: iso(t0), durationMs: now() - t0, outcome, message, counts, written, backups }
      current = ready && !['locked', 'paused', 'off', 'not-set-up', 'error'].includes(outcome) ? ready : null
      st.needsAttention = {
        conflicts: outcome === 'conflicts' ? counts.conflicts : 0,
        locked: outcome === 'locked',
        paused: outcome === 'paused' ? message : null,
        errors: [...(outcome === 'error' || outcome === 'duplicate-device' ? [message ?? outcome] : []), ...errors].slice(0, 5),
      }
      await saveStatus({ state: 'idle', lastRun: r, lastResult: counts, ...(outcome === 'applied' ? { lastApplied: r.at } : {}) })
      const c = counts
      const summary = `up ${c.uploads}, down ${c.downloads}, updated ${c.updates}, merged ${c.merges}, conflicts ${c.conflicts}, skipped ${c.skipped}, list errors ${c.errors}`
      await log[outcome === 'error' ? 'error' : 'info'](`sync ${outcome}${message ? `: ${message}` : ''} (${summary}; ${written} written, ${r.durationMs} ms)`)
      return r
    }

    await saveStatus({ state: 'syncing' })
    try {
      const s = await settingsOf()
      st.autoSync = s.cloud.autoSync
      st.folder = s.cloud.mode === 'folder' && s.cloud.folder ? s.cloud.folder : null
      if (!st.folder) return await done('not-set-up', 'No cloud folder chosen.')
      if (!s.cloud.autoSync && !o.manual) return await done('off', 'Background sync is off.')
      const status = await engine.getStatus(st.folder)
      if (status.error) return await done('error', status.error)
      if (!status.setUp) return await done('not-set-up', 'The cloud folder is not set up for sync yet.')
      if (!status.unlocked) return await done('locked', 'Sync is encrypted and this computer has no key yet.')
      const profiles = await profilesOf(s)
      ready = { folder: st.folder, profiles, profileMap: s.cloud.profileMap }
      if (!profiles.length) return await done('up-to-date', 'No profile to sync.')
      if (await syncLockHeld(cache, now())) return await done('busy', 'Another sync is running.')
      const preview = await engine.syncPreview({ folder: st.folder, profiles, profileMap: s.cloud.profileMap })
      counts = countsOf(preview)
      for (const e of preview.errors) errors.push(`A device list could not be read (${e.deviceId ?? 'unknown device'}).`)
      if (preview.paused) return await done('paused', preview.paused.message)
      if (preview.duplicateDevice) return await done('duplicate-device', 'Another computer is writing this device\'s list (same device id). Sync from the Sync page.')
      if (preview.conflicts.length) return await done('conflicts', `${preview.conflicts.length} conflict${preview.conflicts.length === 1 ? '' : 's'} to resolve on the Sync page.`)
      const todo = counts.uploads + counts.downloads + counts.updates + counts.merges + Object.keys(preview.settings).length
      // nothing to do: skip the apply (it rewrites this device's list, which wakes every other daemon), except once
      // in a while so this device's sync state catches up with files that became identical on both sides
      if (!todo && !o.manual && now() - lastApplyAt < refreshMs) return await done('up-to-date')
      const result = await engine.syncApply(preview.id)
      lastApplyAt = now()
      written = result.profiles.reduce((n, p) => n + p.written.length, 0)
      backups = result.profiles.reduce((n, p) => n + p.backups.length, 0)
      return await done(todo ? 'applied' : 'up-to-date')
    } catch (e) {
      if (e instanceof SyncBusyError) return done('busy', 'Another sync is running.')
      if (e instanceof LockedError) return done('locked', 'Sync is encrypted and this computer has no key yet.')
      if (e instanceof MigrationInProgressError) return done('paused', e.message)
      if (e instanceof NotSetUpError) return done('not-set-up', e.message)
      return done('error', e instanceof Error ? e.message : String(e))
    }
  }

  async function writeTails(): Promise<number> {
    const r = current
    if (!r) return 0
    try {
      let open = false
      for (const p of r.profiles) if ((await liveOf(p).catch(() => new Set<string>())).size) open = true
      if (!open) return 0
      const res = await engine.writeTails({ folder: r.folder, profiles: r.profiles, profileMap: r.profileMap })
      lastTailError = ''
      if (res.written.length) {
        await saveStatus({ lastTails: iso() })
        await log.info(`live: ${res.written.length} open session${res.written.length === 1 ? '' : 's'} written`)
      }
      return res.written.length
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== lastTailError) await log.warn(`live: ${msg}`)
      lastTailError = msg
      return 0
    }
  }

  return { runOnce, writeTails, status: () => st, ready: () => current, saveStatus, log, engine }
}

// ---------- the loop ----------

/** Paths inside a profile whose change should trigger a sync: synced files, except open transcripts (tails cover those). */
function profileChangeMatters(rel: string): boolean {
  const p = rel.replace(/\\/g, '/')
  if (p.startsWith('projects/') && p.endsWith('.jsonl')) return false
  const c = classify(p, false)
  return c === 'config' || c === 'sessions'
}

/**
 * Runs until `signal` aborts: a run at start, then every `intervalMs`, sooner after changes (debounced), retrying
 * soon when another sync holds the lock. Throws DaemonRunningError when another daemon runs.
 */
export async function runDaemon(opts: DaemonOptions = {}): Promise<void> {
  const cache = opts.cacheDir ?? defaultCacheDir()
  const now = opts.now ?? Date.now
  const signal = opts.signal ?? new AbortController().signal
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
  const debounceMs = opts.debounceMs ?? 5_000
  const minGap = opts.minChangeGapMs ?? 60_000
  const busyRetry = opts.busyRetryMs ?? 30_000
  const release = await acquireDaemonLock(cache)
  const runner = createDaemonRunner({ ...opts, cacheDir: cache })
  const log = runner.log
  await log.info(`started (pid ${process.pid}, every ${Math.round(intervalMs / 1000)} s)`)

  let running = false
  let syncing = false // a sync run (not a tail write)
  type Pending = { resolve: (r: RunResult) => void; reject: (e: unknown) => void }
  let manual = null as Pending | null // a "Sync now" waiting for the loop
  let lastRunEnd = 0
  let wakeFn: (() => void) | null = null
  let changeTimer: ReturnType<typeof setTimeout> | undefined
  let watchKey = ''
  let stops: (() => void)[] = []

  const onChange = () => {
    if (signal.aborted) return
    // our own writes show up as changes: ignore what happens during a run and just after it
    if (running || now() - lastRunEnd < 2_000) return
    clearTimeout(changeTimer)
    const delay = Math.max(debounceMs, lastRunEnd + minGap - now())
    changeTimer = setTimeout(() => wakeFn?.(), delay)
  }

  const stopWatchers = () => {
    for (const s of stops) s()
    stops = []
    watchKey = ''
  }

  const ensureWatchers = (ready: Ready | null) => {
    if (opts.watch === false) return
    const key = ready ? [ready.folder, ...ready.profiles.map((p) => p.root)].join('\0') : ''
    if (key === watchKey) return
    stopWatchers()
    if (!ready) return
    watchKey = key
    try {
      stops.push(runner.engine.liveWatch({ folder: ready.folder }, onChange))
    } catch (e) {
      void log.warn(`can't watch the cloud folder: ${(e as Error).message}`)
    }
    for (const p of ready.profiles) {
      try {
        const w: FSWatcher = fsWatch(p.root, { recursive: true }, (_ev, name) => {
          if (name && profileChangeMatters(name.toString())) onChange()
        })
        w.on('error', () => w.close())
        stops.push(() => w.close())
      } catch {
        // can't watch (e.g. recursive watching unsupported): the timer still runs
      }
    }
  }

  const tailTimer = setInterval(() => {
    if (running || signal.aborted) return
    running = true
    void runner.writeTails().finally(() => {
      running = false
      lastRunEnd = Math.max(lastRunEnd, now() - 1_000) // our tail write changes the cloud folder
    })
  }, opts.tailIntervalMs ?? TAIL_INTERVAL_MS)
  tailTimer.unref?.()

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (manual || signal.aborted) return resolve() // asked for a sync, or stopped during the last run
      const done = () => {
        clearTimeout(t)
        wakeFn = null
        signal.removeEventListener('abort', done)
        resolve()
      }
      const t = setTimeout(done, ms)
      wakeFn = done
      signal.addEventListener('abort', done, { once: true })
    })

  const syncNow = (): Promise<RunResult> => {
    if (signal.aborted) return Promise.reject(new Error('The background sync is stopping.'))
    if (syncing || manual) return Promise.reject(new AlreadySyncingError())
    return new Promise<RunResult>((resolve, reject) => {
      manual = { resolve, reject }
      clearTimeout(changeTimer)
      wakeFn?.()
    })
  }

  let stopHost: (() => Promise<void>) | void = undefined
  if (opts.host) {
    try {
      stopHost = await opts.host({ syncNow, log, cacheDir: cache })
    } catch (e) {
      await log.warn(`menu bar service not started: ${(e as Error).message}`)
    }
  }

  try {
    while (!signal.aborted) {
      // wait for a tail write in progress
      while (running && !signal.aborted) await new Promise((r) => setTimeout(r, 100))
      if (signal.aborted) break
      running = true
      syncing = true
      const asked = manual as Pending | null
      manual = null
      let result: RunResult
      try {
        result = await runner.runOnce({ manual: !!asked })
        asked?.resolve(result)
      } catch (e) {
        asked?.reject(e)
        throw e
      } finally {
        running = false
        syncing = false
        lastRunEnd = now()
      }
      ensureWatchers(runner.ready())
      const wait = result.outcome === 'busy' ? busyRetry : intervalMs
      await runner.saveStatus({ nextRun: new Date(now() + wait).toISOString() })
      await sleep(wait)
    }
  } finally {
    ;(manual as Pending | null)?.reject(new Error('The background sync stopped.'))
    manual = null
    if (stopHost) await stopHost().catch((e: Error) => log.warn(`menu bar service: ${e.message}`))
    clearInterval(tailTimer)
    clearTimeout(changeTimer)
    stopWatchers()
    await runner.saveStatus({ state: 'stopped', stoppedAt: new Date(now()).toISOString(), nextRun: null })
    await log.info('stopped')
    await release()
  }
}
