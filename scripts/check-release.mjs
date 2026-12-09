#!/usr/bin/env node
// Checks that a release can't ship mismatched packages: the main package, every platform package under npm/, the
// optionalDependencies (package.json and package-lock.json) and release-please's manifest all carry one version, and
// release-please bumps every one of those places.
// Usage: node scripts/check-release.mjs [--tag vX.Y.Z] [--binaries]
//   --tag       the version must also equal this tag (release workflow)
//   --binaries  every platform package must contain its built, executable binary (release workflow, before publish)
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (f) => JSON.parse(readFileSync(path.join(ROOT, f), 'utf8'))
const { values } = parseArgs({ options: { tag: { type: 'string' }, binaries: { type: 'boolean', default: false } } })

const problems = []
const pkg = read('package.json')
const lock = read('package-lock.json')
const manifest = read('.release-please-manifest.json')
const config = read('release-please-config.json')
const version = pkg.version

const expectVersion = (where, v) => {
  if (v !== version) problems.push(`${where} is ${v ?? 'missing'}, expected ${version}`)
}

expectVersion('.release-please-manifest.json "."', manifest['.'])
expectVersion('package-lock.json version', lock.version)
expectVersion('package-lock.json packages[""].version', lock.packages?.['']?.version)
if (values.tag !== undefined && values.tag !== `v${version}`) problems.push(`tag ${values.tag} does not match package.json version ${version}`)

const extra = (config.packages?.['.']?.['extra-files'] ?? []).map((e) => `${e.path} ${e.jsonpath}`)
const needExtra = (file, jsonpath) => {
  if (!extra.includes(`${file} ${jsonpath}`)) problems.push(`release-please-config.json extra-files is missing ${file} ${jsonpath}`)
}

const platformDirs = readdirSync(path.join(ROOT, 'npm'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(path.join(ROOT, 'npm', d.name, 'package.json')))
  .map((d) => d.name)
if (platformDirs.length === 0) problems.push('no platform packages found under npm/')

const optional = pkg.optionalDependencies ?? {}
const lockOptional = lock.packages?.['']?.optionalDependencies ?? {}
const names = new Set()
for (const dir of platformDirs) {
  const rel = `npm/${dir}/package.json`
  const p = read(rel)
  names.add(p.name)
  expectVersion(rel, p.version)
  expectVersion(`package.json optionalDependencies["${p.name}"]`, optional[p.name])
  expectVersion(`package-lock.json optionalDependencies["${p.name}"]`, lockOptional[p.name])
  needExtra(rel, '$.version')
  needExtra('package.json', `$.optionalDependencies['${p.name}']`)
  needExtra('package-lock.json', `$.packages[''].optionalDependencies['${p.name}']`)
  if (p.license !== pkg.license) problems.push(`${rel} license ${p.license} differs from ${pkg.license}`)
  if (p.repository?.url !== pkg.repository?.url) problems.push(`${rel} repository.url differs from the main package`)
  if (values.binaries) {
    for (const f of p.files ?? []) {
      const file = path.join(ROOT, 'npm', dir, f)
      try {
        if (!statSync(file).isFile()) throw new Error('not a file')
        accessSync(file, constants.X_OK)
      } catch {
        problems.push(`${path.relative(ROOT, file)} is missing or not executable`)
      }
    }
  }
}
for (const name of Object.keys(optional)) if (!names.has(name)) problems.push(`optionalDependencies["${name}"] has no package under npm/`)

if (problems.length) {
  console.error(`check-release: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
console.log(`check-release: ok (${version}, ${platformDirs.length} platform packages${values.binaries ? ', binaries present' : ''})`)
