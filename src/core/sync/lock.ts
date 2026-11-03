// One sync at a time on this machine: a lock file in the cache folder, created exclusively. A lock older than
// 10 minutes is from a crashed run and is taken over.

import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const LOCK_STALE_MS = 10 * 60_000

export class SyncBusyError extends Error {
  constructor(readonly holder: string) {
    super('Another sync is running on this computer. Try again in a moment.')
    this.name = 'SyncBusyError'
  }
}

/** Takes the lock or throws SyncBusyError. Returns the release function. */
export async function acquireLock(dir: string, name = 'sync.lock', now: () => number = Date.now): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, name)
  const token = `${process.pid} ${now()} ${Math.random().toString(36).slice(2)}`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(file, token, { flag: 'wx', mode: 0o600 })
      return async () => {
        // only remove our own lock (a stale-lock takeover by another run must not be undone)
        if ((await readFile(file, 'utf8').catch(() => '')) === token) await unlink(file).catch(() => {})
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const st = await stat(file).catch(() => null)
      if (!st || now() - st.mtimeMs > LOCK_STALE_MS) {
        await unlink(file).catch(() => {})
        continue
      }
      throw new SyncBusyError((await readFile(file, 'utf8').catch(() => '')).split(' ')[0] ?? '')
    }
  }
  throw new SyncBusyError('')
}
