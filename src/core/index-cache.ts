// Small JSON caches kept outside agent folders (~/.cache/agentsdotsync), so agent folders are never written to.

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function cacheDir(): string {
  const base = process.env.ADS_CACHE_DIR ?? (process.env.XDG_CACHE_HOME ? path.join(process.env.XDG_CACHE_HOME, 'agentsdotsync') : path.join(os.homedir(), '.cache', 'agentsdotsync'))
  return base
}

/** Where AgentsDotSync keeps its own settings (~/.config/agentsdotsync, %APPDATA%\agentsdotsync on Windows). */
export function configDir(): string {
  if (process.env.ADS_CONFIG_DIR) return process.env.ADS_CONFIG_DIR
  if (process.platform === 'win32' && process.env.APPDATA) return path.join(process.env.APPDATA, 'agentsdotsync')
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'agentsdotsync')
}

export function cacheFile(name: string, scope: string): string {
  const h = createHash('sha256').update(scope).digest('hex').slice(0, 12)
  return path.join(cacheDir(), `${name}-${h}.json`)
}

export async function loadCache<T>(file: string, version: number): Promise<T | null> {
  try {
    const data = JSON.parse(await readFile(file, 'utf8')) as { version: number; data: T }
    return data.version === version ? data.data : null
  } catch {
    return null
  }
}

export async function saveCache<T>(file: string, version: number, data: T): Promise<void> {
  try {
    await mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify({ version, data }))
    await rename(tmp, file)
  } catch {
    // the cache only saves time; failing to write it is not an error
  }
}
