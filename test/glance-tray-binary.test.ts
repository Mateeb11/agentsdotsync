// Finding the menu bar app binary: $ADS_TRAY_BIN, then the optional npm package, then a dev build. Real temp files,
// so the executable check is exercised; the package lookup is faked except in one test that uses a real node_modules.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { TRAY_BIN_NAME, trayBinary, trayPackageName } from '../src/core/glance/tray-binary.js'

// Menu bar features are macOS-only for now (Unix sockets, /tmp, app bundles): not run on Windows.
const IS_WIN = process.platform === 'win32'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ads-traybin-')))
function file(p: string, mode = 0o755) {
  mkdirSync(path.dirname(p), { recursive: true })
  writeFileSync(p, '#!/bin/sh\n')
  chmodSync(p, mode)
  return p
}
const BUILT = ['tray', 'src-tauri', 'target', 'release', TRAY_BIN_NAME]
const notInstalled = () => {
  throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' })
}

/** A fake repo: <root>/dist (bundled) and <root>/src/core/glance (tsx), plus an installed package folder. */
function layout() {
  const root = tmp()
  const pkgDir = path.join(root, 'node_modules', 'agentsdotsync-tray-darwin-arm64')
  return {
    root,
    dist: path.join(root, 'dist'),
    srcGlance: path.join(root, 'src', 'core', 'glance'),
    devBuild: path.join(root, ...BUILT),
    pkgDir,
    pkgBin: path.join(pkgDir, 'bin', TRAY_BIN_NAME),
    resolve: (req: string) => {
      if (req !== 'agentsdotsync-tray-darwin-arm64/package.json') return notInstalled()
      return path.join(pkgDir, 'package.json')
    },
  }
}
const mac = { platform: 'darwin', arch: 'arm64', env: {} as NodeJS.ProcessEnv }

describe.skipIf(IS_WIN)('trayBinary', () => {
  it('names the optional package per OS and CPU', () => {
    expect(trayPackageName('darwin', 'arm64')).toBe('agentsdotsync-tray-darwin-arm64')
    expect(trayPackageName('darwin', 'x64')).toBe('agentsdotsync-tray-darwin-x64')
  })

  it('is macOS only', () => {
    const l = layout()
    const bin = file(path.join(l.root, 'custom-tray'))
    for (const platform of ['linux', 'win32']) {
      expect(trayBinary({ ...mac, platform, env: { ADS_TRAY_BIN: bin }, here: l.dist, resolvePackage: l.resolve })).toBeNull()
    }
  })

  it('prefers $ADS_TRAY_BIN over the package and the dev build', () => {
    const l = layout()
    const bin = file(path.join(l.root, 'custom-tray'))
    file(l.pkgBin)
    file(l.devBuild)
    expect(trayBinary({ ...mac, env: { ADS_TRAY_BIN: bin }, here: l.dist, resolvePackage: l.resolve })).toBe(bin)
  })

  it('skips $ADS_TRAY_BIN when it is missing, not executable or a folder', () => {
    const l = layout()
    file(l.pkgBin)
    const notExec = file(path.join(l.root, 'not-exec'), 0o644)
    for (const ADS_TRAY_BIN of [path.join(l.root, 'nope'), notExec, l.root, '']) {
      expect(trayBinary({ ...mac, env: { ADS_TRAY_BIN }, here: l.dist, resolvePackage: l.resolve })).toBe(l.pkgBin)
    }
  })

  it('uses the installed optional package before a dev build', () => {
    const l = layout()
    file(l.pkgBin)
    file(l.devBuild)
    expect(trayBinary({ ...mac, here: l.dist, resolvePackage: l.resolve })).toBe(l.pkgBin)
  })

  it('looks up the package for this CPU only', () => {
    const l = layout()
    const asked: string[] = []
    const resolvePackage = (r: string) => {
      asked.push(r)
      return notInstalled()
    }
    expect(trayBinary({ ...mac, arch: 'x64', here: l.dist, resolvePackage })).toBeNull()
    expect(asked).toEqual(['agentsdotsync-tray-darwin-x64/package.json'])
    asked.length = 0
    expect(trayBinary({ ...mac, arch: 'ia32', here: l.dist, resolvePackage })).toBeNull()
    expect(asked).toEqual([]) // no such package is published
  })

  it('ignores an installed package without a usable binary', () => {
    const l = layout()
    file(path.join(l.pkgDir, 'package.json'), 0o644) // installed, but bin/ missing
    file(l.devBuild)
    expect(trayBinary({ ...mac, here: l.dist, resolvePackage: l.resolve })).toBe(l.devBuild)
  })

  it('falls back to the dev build from dist/ and from src/ (tsx)', () => {
    const l = layout()
    file(l.devBuild)
    const opts = { ...mac, resolvePackage: notInstalled }
    expect(trayBinary({ ...opts, here: l.dist })).toBe(l.devBuild)
    expect(trayBinary({ ...opts, here: l.srcGlance })).toBe(l.devBuild)
  })

  it('returns null when nothing is found or the dev build is not executable', () => {
    const l = layout()
    expect(trayBinary({ ...mac, here: l.dist, resolvePackage: notInstalled })).toBeNull()
    file(l.devBuild, 0o644)
    expect(trayBinary({ ...mac, here: l.dist, resolvePackage: notInstalled })).toBeNull()
  })

  it('finds a real installed package with Node resolution (node_modules next to dist/)', () => {
    const l = layout()
    mkdirSync(l.pkgDir, { recursive: true })
    writeFileSync(path.join(l.pkgDir, 'package.json'), JSON.stringify({ name: 'agentsdotsync-tray-darwin-arm64', version: '0.1.0' }))
    file(l.pkgBin)
    const req = createRequire(path.join(l.dist, 'ads.js'))
    expect(trayBinary({ ...mac, here: l.dist, resolvePackage: (r) => req.resolve(r) })).toBe(l.pkgBin)
  })

  it('the shipped optional packages match the root package', () => {
    const root = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8'))
    for (const [arch, cpu] of [['arm64', 'arm64'], ['x64', 'x64']]) {
      const pkg = JSON.parse(readFileSync(path.join(REPO, 'npm', `tray-darwin-${arch}`, 'package.json'), 'utf8'))
      expect(pkg.name).toBe(trayPackageName('darwin', arch))
      expect(pkg.version).toBe(root.version)
      expect(root.optionalDependencies[pkg.name]).toBe(root.version)
      expect(pkg).toMatchObject({ os: ['darwin'], cpu: [cpu], license: 'MIT', files: [`bin/${TRAY_BIN_NAME}`] })
      expect(pkg.bin).toBeUndefined()
    }
  })
})
