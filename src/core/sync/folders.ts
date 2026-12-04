// Finds folders that a desktop sync app keeps in the cloud. Only these can be chosen in the UI; any other folder must
// be set in the settings file (cloud.folder), so a stolen page key can't point AgentsDotSync somewhere arbitrary.

import { readdirSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type CloudKind = 'google-drive' | 'dropbox' | 'onedrive' | 'icloud'

export interface CloudFolder {
  id: string
  kind: CloudKind
  label: string
  path: string
  account?: string
}

const NAMES: Record<CloudKind, string> = { 'google-drive': 'Google Drive', dropbox: 'Dropbox', onedrive: 'OneDrive', icloud: 'iCloud Drive' }

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
const children = (p: string) => {
  try {
    return readdirSync(p).sort()
  } catch {
    return []
  }
}

export interface DetectOptions {
  /** Defaults to process.platform; Windows also checks drive letters for Google Drive's "My Drive". */
  platform?: NodeJS.Platform
}

/** Existing cloud folders under `home` (and Google Drive's drive letter on Windows), best first, without duplicates. */
export function detectCloudFolders(home = os.homedir(), opts: DetectOptions = {}): CloudFolder[] {
  const platform = opts.platform ?? process.platform
  const found: { kind: CloudKind; path: string; account?: string }[] = []

  // macOS: File Provider folders
  const cloudStorage = path.join(home, 'Library', 'CloudStorage')
  for (const name of children(cloudStorage)) {
    const dir = path.join(cloudStorage, name)
    if (name.startsWith('GoogleDrive-')) found.push({ kind: 'google-drive', path: path.join(dir, 'My Drive'), account: name.slice('GoogleDrive-'.length) })
    else if (name === 'Dropbox') found.push({ kind: 'dropbox', path: dir })
    else if (name.startsWith('Dropbox-')) found.push({ kind: 'dropbox', path: dir, account: name.slice('Dropbox-'.length) })
    else if (name.startsWith('OneDrive-')) found.push({ kind: 'onedrive', path: dir, account: name.slice('OneDrive-'.length) })
  }
  found.push({ kind: 'icloud', path: path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs') })

  // Windows / Linux / older macOS installs
  found.push({ kind: 'dropbox', path: path.join(home, 'Dropbox') })
  found.push({ kind: 'onedrive', path: path.join(home, 'OneDrive') })
  for (const name of children(home)) {
    if (name.startsWith('OneDrive - ')) found.push({ kind: 'onedrive', path: path.join(home, name), account: name.slice('OneDrive - '.length) })
    else if (name.startsWith('Dropbox (') && name.endsWith(')')) found.push({ kind: 'dropbox', path: path.join(home, name), account: name.slice(9, -1) })
  }
  if (platform === 'win32') {
    // Google Drive for desktop: a drive letter (streaming, default G:) or ~\My Drive (mirroring); iCloud for Windows
    for (const letter of 'GDEFHIJKLMNOPQRSTUVWXYZ') found.push({ kind: 'google-drive', path: `${letter}:\\My Drive` })
    found.push({ kind: 'google-drive', path: path.join(home, 'My Drive') })
    found.push({ kind: 'icloud', path: path.join(home, 'iCloudDrive') })
  }

  const seen = new Set<string>()
  const ids = new Set<string>()
  const out: CloudFolder[] = []
  for (const f of found) {
    if (!isDir(f.path)) continue
    let real = f.path
    try {
      real = realpathSync(f.path)
    } catch {
      // keep the given path
    }
    if (seen.has(real)) continue
    seen.add(real)
    let id = f.kind + (f.account ? '-' + f.account.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : '')
    for (let n = 2; ids.has(id); n++) id = `${id.replace(/-\d+$/, '')}-${n}`
    ids.add(id)
    out.push({ id, kind: f.kind, label: f.account ? `${NAMES[f.kind]} (${f.account})` : NAMES[f.kind], path: f.path, ...(f.account ? { account: f.account } : {}) })
  }
  return out
}
