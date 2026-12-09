// The release scripts used by .github/workflows/release.yml and ci.yml.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const run = (script: string, args: string[]) => spawnSync(process.execPath, [`scripts/${script}`, ...args], { encoding: 'utf8' })
const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

describe('check-release', () => {
  it('passes on the repository as committed', () => {
    const r = run('check-release.mjs', [])
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
  })

  it('accepts the matching tag and rejects another', () => {
    expect(run('check-release.mjs', ['--tag', `v${version}`]).status).toBe(0)
    const r = run('check-release.mjs', ['--tag', 'v99.0.0'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`tag v99.0.0 does not match package.json version ${version}`)
  })
})

describe('homebrew-formula', () => {
  const sha = 'a'.repeat(64)

  it('points at the npm tarball for the version and tests --version', () => {
    const r = run('homebrew-formula.mjs', ['--version', '1.2.3', '--sha256', sha])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('url "https://registry.npmjs.org/agentsdotsync/-/agentsdotsync-1.2.3.tgz"')
    expect(r.stdout).toContain(`sha256 "${sha}"`)
    expect(r.stdout).toContain('depends_on "node"')
    expect(r.stdout).toContain('shell_output("#{bin}/adsync --version")')
  })

  it('refuses a bad version or checksum', () => {
    expect(run('homebrew-formula.mjs', ['--version', 'latest', '--sha256', sha]).status).toBe(1)
    expect(run('homebrew-formula.mjs', ['--version', '1.2.3', '--sha256', 'abc']).status).toBe(1)
  })
})

describe('adsync --version', () => {
  it('prints the package version', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--version'], { encoding: 'utf8' })
    expect(r.stdout.trim()).toBe(version)
  })
})
