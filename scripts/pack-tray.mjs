#!/usr/bin/env node
// Copy a built menu bar app binary into its optional npm package (npm/tray-darwin-<arch>/bin/) and check it:
// right CPU (lipo), signed (ad-hoc is enough: npm-installed files carry no quarantine mark), size.
// Usage: node scripts/pack-tray.mjs [--arch arm64|x64] [--target <rust triple>] [--from <binary>]
// Plan: ~/.claude/plans/phase4-tray.md (decision 3).
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = 'agentsdotsync-tray'
const TARGET_DIR = path.join(ROOT, 'tray', 'src-tauri', 'target')
const ARCHES = {
  arm64: { triple: 'aarch64-apple-darwin', lipo: 'arm64' },
  x64: { triple: 'x86_64-apple-darwin', lipo: 'x86_64' },
}
const MAX_MB = 25 // plan: ~5–10 MB; fail loudly if a change balloons it

const fail = (msg) => {
  console.error(`pack-tray: ${msg}`)
  process.exit(1)
}

if (process.platform !== 'darwin') fail('the macOS menu bar app can only be packed on macOS (lipo, codesign).')

const { values } = parseArgs({ options: { arch: { type: 'string' }, target: { type: 'string' }, from: { type: 'string' } } })
const triples = Object.fromEntries(Object.entries(ARCHES).map(([a, v]) => [v.triple, a]))
const arch = values.arch ?? (values.target ? triples[values.target] : process.arch)
const spec = ARCHES[arch]
if (!spec) fail(`unsupported arch "${arch}" (use arm64 or x64).`)
if (values.target && values.target !== spec.triple) fail(`--target ${values.target} does not match --arch ${arch}.`)

// Built binary: --from; with --target only target/<triple>/release (cargo --target); otherwise the host build
// target/release (same arch only) first, then target/<triple>/release.
const hostBuild = !values.target && arch === process.arch ? [path.join(TARGET_DIR, 'release', BIN)] : []
const candidates = values.from ? [path.resolve(values.from)] : [...hostBuild, path.join(TARGET_DIR, spec.triple, 'release', BIN)]
const src = candidates.find((c) => existsSync(c))
if (!src) fail(`no built binary for ${arch}; looked at:\n  ${candidates.join('\n  ')}\nBuild it with: cargo build --release --target ${spec.triple} (in tray/src-tauri)`)

// The binary embeds tray/dist (the panel). Without a panel build, tray/src-tauri/build.rs writes a placeholder page;
// refuse to pack a binary built from that.
const panelIndex = path.join(ROOT, 'tray', 'dist', 'index.html')
if (!existsSync(panelIndex) || readFileSync(panelIndex, 'utf8').includes('Build the panel:'))
  fail('tray/dist has no built panel. Run: npm --prefix web run build:panel, then rebuild the binary (or use npm run build:tray).')

const pkgDir = path.join(ROOT, 'npm', `tray-darwin-${arch}`)
const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
const root = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
if (pkg.version !== root.version) fail(`${pkg.name} is ${pkg.version} but agentsdotsync is ${root.version}; keep them equal.`)
if (root.optionalDependencies?.[pkg.name] !== root.version) fail(`package.json optionalDependencies["${pkg.name}"] must be exactly ${root.version}.`)

// One architecture, the right one (a universal or wrong-arch binary would install on the wrong Macs).
const archs = execFileSync('lipo', ['-archs', src], { encoding: 'utf8' }).trim()
if (archs !== spec.lipo) fail(`${src} is "${archs}", expected "${spec.lipo}".`)
const kind = execFileSync('file', ['-b', src], { encoding: 'utf8' }).trim()

const dest = path.join(pkgDir, 'bin', BIN)
mkdirSync(path.dirname(dest), { recursive: true })
copyFileSync(src, dest)
chmodSync(dest, 0o755)

// Apple Silicon refuses to run unsigned code; the linker adds an ad-hoc signature, but stripping or copying tools can
// drop it. Re-sign ad-hoc if it is missing or broken.
const signed = () => spawnSync('codesign', ['--verify', '--strict', dest], { encoding: 'utf8' }).status === 0
let resigned = false
if (!signed()) {
  execFileSync('codesign', ['--sign', '-', '--force', dest], { stdio: 'inherit' })
  resigned = true
  if (!signed()) fail(`${dest} is still not validly signed after ad-hoc signing.`)
}
const info = spawnSync('codesign', ['-dv', dest], { encoding: 'utf8' }).stderr // codesign -d prints to stderr
const signature = info.match(/^Signature=(.*)$/m)?.[1] ?? 'unknown'
const flags = info.match(/^CodeDirectory .*flags=(\S+)/m)?.[1] ?? ''

const bytes = statSync(dest).size
const mb = (bytes / 1024 / 1024).toFixed(2)
console.log(`${pkg.name}@${pkg.version}`)
console.log(`  from:      ${path.relative(ROOT, src)}`)
console.log(`  to:        ${path.relative(ROOT, dest)}`)
console.log(`  file:      ${kind}`)
console.log(`  arch:      ${archs}`)
console.log(`  signature: ${signature}${flags ? ` (flags ${flags})` : ''}${resigned ? ', re-signed ad-hoc' : ''}`)
console.log(`  size:      ${mb} MB (${bytes} bytes)`)
if (bytes > MAX_MB * 1024 * 1024) fail(`binary is ${mb} MB, over the ${MAX_MB} MB budget.`)
