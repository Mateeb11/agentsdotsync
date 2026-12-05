// Where the menu bar app binary is. Shipped as per-OS optional npm packages (like esbuild), so `npm i -g agentsdotsync`
// installs only the one for this Mac. Plan: ~/.claude/plans/phase4-tray.md (decision 3).
import { accessSync, constants, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TRAY_BIN_NAME = 'agentsdotsync-tray'

/** The optional npm package holding the binary for this OS/CPU, e.g. `agentsdotsync-tray-darwin-arm64`. */
export const trayPackageName = (platform: string = process.platform, arch: string = process.arch) => `agentsdotsync-tray-${platform}-${arch}`

const BUILT = ['tray', 'src-tauri', 'target', 'release', TRAY_BIN_NAME]
const SUPPORTED = new Set(['darwin-arm64', 'darwin-x64'])

export interface TrayBinaryOptions {
  env?: NodeJS.ProcessEnv
  platform?: string
  arch?: string
  /** Folder of the running module (dist/ when bundled, src/core/glance/ under tsx). */
  here?: string
  /** Resolves `<pkg>/package.json` to a path; throws when the package is not installed. */
  resolvePackage?: (request: string) => string
  isExecutable?: (file: string) => boolean
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The menu bar app binary (macOS only), first that exists and is executable:
 * 1. `$ADS_TRAY_BIN`
 * 2. the installed optional package `agentsdotsync-tray-darwin-<arch>` (`bin/agentsdotsync-tray`)
 * 3. a dev build in this checkout, `tray/src-tauri/target/release/agentsdotsync-tray`
 */
export function trayBinary(opts: TrayBinaryOptions = {}): string | null {
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  if (platform !== 'darwin') return null
  const env = opts.env ?? process.env
  const here = opts.here ?? path.dirname(fileURLToPath(import.meta.url))
  const ok = opts.isExecutable ?? executable
  const resolvePackage = opts.resolvePackage ?? ((r: string) => createRequire(import.meta.url).resolve(r))

  const fromPackage = (): string | undefined => {
    if (!SUPPORTED.has(`${platform}-${arch}`)) return undefined
    try {
      return path.join(path.dirname(resolvePackage(`${trayPackageName(platform, arch)}/package.json`)), 'bin', TRAY_BIN_NAME)
    } catch {
      return undefined
    }
  }
  const candidates = [
    () => env.ADS_TRAY_BIN || undefined,
    fromPackage,
    () => path.resolve(here, '..', ...BUILT), // dist/ads.js → <repo>/tray/…
    () => path.resolve(here, '..', '..', '..', ...BUILT), // src/core/glance/*.ts (tsx) → <repo>/tray/…
  ]
  for (const next of candidates) {
    const c = next()
    if (c && ok(c)) return c
  }
  return null
}
