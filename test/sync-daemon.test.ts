// Background sync (M6): service files, one daemon run, the single-instance lock, the log, the API routes and the
// one-shot CLI. Temporary homes, memory storage and memory key stores only: never the real launchd / systemd,
// keychain, settings file or a real cloud folder.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { type Settings, forgetSettings, loadSettings, sanitize, settingsFile } from '../src/core/settings.js'
import { DaemonLog, DaemonRunningError, acquireDaemonLock, createDaemonRunner, daemonLogFile, daemonPidFile, readDaemonStatus, runDaemon } from '../src/core/sync/daemon.js'
import { type DaemonEnv, type Exec, DaemonUnsupportedError, daemonEnv, daemonStatus, installDaemon, uninstallDaemon } from '../src/core/sync/daemon-install.js'
import { createSyncEngine, type SyncEngine } from '../src/core/sync/engine.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { createApp } from '../src/server/app.js'
import { type Dev, FOLDER, MARKER, SID, device, makeHomeA, makeHomeB, projDir, sync, write } from './sync-m5-harness.js'

const PASS = 'correct horse battery staple'
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ads-daemon-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const settingsWith = (cloud: Partial<Settings['cloud']>): Settings => sanitize({ cloud: { mode: 'folder', folder: FOLDER, autoSync: true, ...cloud } })

function runnerFor(d: Dev, settings: Settings = settingsWith({}), engine: SyncEngine = d.engine) {
  return createDaemonRunner({ engine, cacheDir: d.cache, settings: async () => settings, profiles: async () => [d.profile()], liveIds: async () => d.live })
}

function fakeExec(results: Record<string, number> = {}) {
  const calls: string[][] = []
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    return { code: results[`${cmd} ${args[0]}`] ?? 0, stdout: '', stderr: '' }
  }
  return { calls, exec }
}

function envFor(platform: NodeJS.Platform, extra: Partial<DaemonEnv> = {}): DaemonEnv {
  const dir = mkdtempSync(path.join(tmp, `${platform}-`))
  return daemonEnv({ platform, home: path.join(dir, 'home'), uid: 501, nodePath: '/usr/local/bin/node', cliPath: '/opt/ads & co/dist/cli.js', cacheDir: path.join(dir, 'cache'), exec: fakeExec().exec, env: {}, ...extra })
}

describe('service files', () => {
  it('launchd plist (dry run): absolute node + cli + daemon, RunAtLoad, KeepAlive on crash, log; nothing written or run', async () => {
    const f = fakeExec()
    const env = envFor('darwin', { exec: f.exec, env: { ADS_CACHE_DIR: '/tmp/c' } })
    const r = await installDaemon({ dryRun: true, env })
    expect(r.file).toBe(path.join(env.home, 'Library', 'LaunchAgents', 'com.agentsdotsync.daemon.plist'))
    expect(r.content).toContain('<string>com.agentsdotsync.daemon</string>')
    expect(r.content).toContain('<string>/usr/local/bin/node</string>\n    <string>/opt/ads &amp; co/dist/cli.js</string>\n    <string>daemon</string>')
    expect(r.content).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(r.content).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/)
    expect(r.content).toContain(`<key>StandardOutPath</key>\n  <string>${daemonLogFile(env.cacheDir)}</string>`)
    expect(r.content).toContain(`<key>StandardErrorPath</key>\n  <string>${daemonLogFile(env.cacheDir)}</string>`)
    expect(r.content).toContain('<key>ADS_CACHE_DIR</key>\n    <string>/tmp/c</string>')
    expect(r.commands).toEqual([
      ['launchctl', 'bootout', 'gui/501/com.agentsdotsync.daemon'],
      ['launchctl', 'bootstrap', 'gui/501', r.file],
    ])
    expect(f.calls).toEqual([])
    expect(existsSync(r.file)).toBe(false)
  })

  it('systemd user unit (dry run)', async () => {
    const env = envFor('linux', { cliPath: '/opt/a "b"/100%/cli.js' })
    const r = await installDaemon({ dryRun: true, env })
    expect(r.file).toBe(path.join(env.home, '.config', 'systemd', 'user', 'agentsdotsync.service'))
    expect(r.content).toContain('ExecStart="/usr/local/bin/node" "/opt/a \\"b\\"/100%%/cli.js" daemon')
    expect(r.content).toContain('Restart=on-failure')
    expect(r.content).toContain(`StandardOutput=append:${daemonLogFile(env.cacheDir)}`)
    expect(r.content).toContain('WantedBy=default.target')
    expect(r.commands).toContainEqual(['systemctl', '--user', 'enable', '--now', 'agentsdotsync.service'])
  })

  it('Windows Task Scheduler (dry run): hidden launcher, logon task XML, schtasks commands; nothing written or run', async () => {
    const f = fakeExec()
    const env = envFor('win32', { exec: f.exec, nodePath: 'C:\\Program Files\\nodejs\\node.exe', cliPath: 'C:\\ads & co\\dist\\cli.js' })
    env.env = { USERNAME: 'alex', USERDOMAIN: 'PC', ADS_CACHE_DIR: 'C:\\c "q"' }
    const r = await installDaemon({ dryRun: true, env })
    expect(r.file).toBe(path.join(env.home, 'AppData', 'Roaming', 'AgentsDotSync', 'adsync-daemon.vbs'))
    // node + cli + daemon run hidden (window style 0) and waited for; crash output to its own file, not the log
    const consoleLog = path.join(path.dirname(daemonLogFile(env.cacheDir)), 'daemon-console.log')
    expect(r.content).toContain(`WScript.Quit sh.Run("cmd.exe /d /c """"C:\\Program Files\\nodejs\\node.exe"" ""C:\\ads & co\\dist\\cli.js"" daemon >> ""${consoleLog}"" 2>&1""", 0, True)`)
    expect(r.content).toContain('sh.Environment("Process")("ADS_CACHE_DIR") = "C:\\c ""q"""')
    const xmlFile = path.join(env.home, 'AppData', 'Roaming', 'AgentsDotSync', 'adsync-daemon-task.xml')
    expect(r.also).toEqual([{ file: xmlFile, content: expect.any(String) }])
    const xml = r.also![0]!.content
    expect(xml).toMatch(/<LogonTrigger>\s*<Enabled>true<\/Enabled>\s*<UserId>PC\\alex<\/UserId>/)
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>')
    expect(xml).toContain(`<Command>wscript.exe</Command>\n      <Arguments>//B //NoLogo "${r.file}"</Arguments>`)
    expect(r.commands).toEqual([
      ['schtasks', '/End', '/TN', 'AgentsDotSync'],
      ['schtasks', '/Create', '/TN', 'AgentsDotSync', '/XML', xmlFile, '/F'],
      ['schtasks', '/Run', '/TN', 'AgentsDotSync'],
    ])
    expect(f.calls).toEqual([])
    expect(existsSync(r.file)).toBe(false)
    expect(existsSync(xmlFile)).toBe(false)
  })

  it('Windows install / status / uninstall with injected schtasks', async () => {
    const f = fakeExec({ 'schtasks /End': 1 }) // not running yet: fine
    const env = envFor('win32', { exec: f.exec })
    env.cliPath = path.join(env.home, 'dist', 'cli.js')
    write(env.cliPath, '// built\n')
    const r = await installDaemon({ env })
    expect(readFileSync(r.file, 'utf8')).toBe(r.content)
    const xmlBytes = readFileSync(r.also![0]!.file)
    expect([...xmlBytes.subarray(0, 2)]).toEqual([0xff, 0xfe]) // UTF-16 LE with a BOM, as schtasks /XML expects
    expect(xmlBytes.subarray(2).toString('utf16le')).toBe(r.also![0]!.content.replace(/\n/g, '\r\n'))
    expect(f.calls).toEqual(r.commands)
    f.calls.length = 0
    expect(await daemonStatus({ env })).toMatchObject({ supported: true, installed: true, loaded: true, running: false })
    expect(f.calls).toEqual([['schtasks', '/Query', '/TN', 'AgentsDotSync', '/FO', 'LIST']])
    f.calls.length = 0
    expect(await uninstallDaemon({ env })).toMatchObject({ removed: true })
    expect(f.calls).toEqual([
      ['schtasks', '/End', '/TN', 'AgentsDotSync'],
      ['schtasks', '/Delete', '/TN', 'AgentsDotSync', '/F'],
    ])
    expect(existsSync(r.file)).toBe(false)
    expect(existsSync(r.also![0]!.file)).toBe(false)
    expect((await daemonStatus({ env })).installed).toBe(false)
  })

  it('a failing schtasks /Create is reported', async () => {
    const env = envFor('win32', { exec: fakeExec({ 'schtasks /Create': 1 }).exec })
    env.cliPath = path.join(env.home, 'cli.js')
    write(env.cliPath, '')
    await expect(installDaemon({ env })).rejects.toThrow(/schtasks \/Create .* failed/)
  })

  it('other systems are reported as unsupported', async () => {
    const env = envFor('freebsd')
    await expect(installDaemon({ dryRun: true, env })).rejects.toBeInstanceOf(DaemonUnsupportedError)
    expect((await daemonStatus({ env })).supported).toBe(false)
  })

  it('install / status / uninstall with injected launchctl', async () => {
    const f = fakeExec()
    const env = envFor('darwin', { exec: f.exec })
    env.cliPath = path.join(env.home, 'dist', 'cli.js')
    await expect(installDaemon({ env })).rejects.toThrow(/npm run build/)
    write(env.cliPath, '// built\n')
    const r = await installDaemon({ env })
    expect(readFileSync(r.file, 'utf8')).toBe(r.content)
    expect(f.calls).toEqual(r.commands)
    const s = await daemonStatus({ env })
    expect(s).toMatchObject({ supported: true, installed: true, loaded: true, running: false })
    f.calls.length = 0
    expect(await uninstallDaemon({ env })).toMatchObject({ removed: true })
    expect(existsSync(r.file)).toBe(false)
    expect(f.calls).toEqual([['launchctl', 'bootout', 'gui/501/com.agentsdotsync.daemon']])
    expect((await daemonStatus({ env })).installed).toBe(false)
  })

  it('a failing bootstrap is reported', async () => {
    const f = fakeExec({ 'launchctl bootstrap': 5 })
    const env = envFor('darwin', { exec: f.exec })
    env.cliPath = path.join(env.home, 'cli.js')
    write(env.cliPath, '')
    await expect(installDaemon({ env })).rejects.toThrow(/launchctl bootstrap failed/)
  })
})

// Each run derives keys with scrypt (setup + unlock); on slow CI runners (Windows) that alone can pass 5 s.
describe('one daemon run', { timeout: 30_000 }, () => {
  const storage = new MemoryStorage()
  const A = device('a', 'aaaaaaaaaa', storage, makeHomeA)
  const B = device('b', 'bbbbbbbbbb', storage, makeHomeB)
  const C = device('c', 'cccccccccc', storage, () => {})

  it('applies a change that needs no decision, and writes the status file', async () => {
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: PASS })
    await B.engine.unlock({ folder: FOLDER, passphrase: PASS })
    await sync(A)
    const r = await runnerFor(B).runOnce()
    expect(r.outcome).toBe('applied')
    expect(r.counts.downloads).toBeGreaterThan(0)
    expect(readFileSync(path.join(projDir(B.home), `${SID}.jsonl`), 'utf8')).toContain(MARKER)
    const st = (await readDaemonStatus(B.cache))!
    expect(st).toMatchObject({ pid: process.pid, state: 'idle', autoSync: true, folder: FOLDER, lastRun: { outcome: 'applied' }, needsAttention: { conflicts: 0, locked: false, paused: null, errors: [] } })
    expect(st.lastApplied).toBe(st.lastRun!.at)
    // nothing left: the next run doesn't apply (no needless device-list rewrite)
    expect((await runnerFor(B).runOnce()).outcome).toBe('up-to-date')
  })

  it('leaves conflicts for the user', async () => {
    await sync(A)
    writeFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), '# edited on A\n')
    writeFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), '# edited on B\n')
    await sync(A)
    const r = await runnerFor(B).runOnce()
    expect(r.outcome).toBe('conflicts')
    expect(r.counts.conflicts).toBe(1)
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# edited on B\n')
    expect((await readDaemonStatus(B.cache))!.needsAttention.conflicts).toBe(1)
    // the user resolves it on the Sync page (A's version); after that the daemon goes on
    await sync(B, { 'default:CLAUDE.md': 'aaaaaaaaaa' })
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# edited on A\n')
    expect((await runnerFor(B).runOnce()).outcome).not.toBe('conflicts')
  })

  it('skips while another sync holds the lock', async () => {
    writeFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), '# again on A\n')
    await sync(A)
    mkdirSync(B.cache, { recursive: true })
    writeFileSync(path.join(B.cache, 'sync.lock'), '123 0 x')
    const r = await runnerFor(B).runOnce()
    expect(r.outcome).toBe('busy')
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# edited on A\n')
    rmSync(path.join(B.cache, 'sync.lock'))
    expect((await runnerFor(B).runOnce()).outcome).toBe('applied')
    expect(readFileSync(path.join(B.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# again on A\n')
  })

  it('a lock taken during the preview (UI "Sync now") is retried, not an error', async () => {
    writeFileSync(path.join(A.home, '.claude', 'CLAUDE.md'), '# third on A\n')
    await sync(A)
    const busyEngine: SyncEngine = {
      ...B.engine,
      syncApply: async () => {
        const { SyncBusyError } = await import('../src/core/sync/lock.js')
        throw new SyncBusyError('1')
      },
    }
    expect((await runnerFor(B, settingsWith({}), busyEngine).runOnce()).outcome).toBe('busy')
  })

  it('never applies when paused', async () => {
    let applied = false
    const pausedEngine: SyncEngine = {
      ...B.engine,
      syncPreview: async (a) => ({ ...(await B.engine.syncPreview(a)), paused: { reason: 'encryption-switch', by: { id: 'aaaaaaaaaa', name: 'a' }, self: false, message: 'Paused: encryption is being changed on a.' } }),
      syncApply: async () => {
        applied = true
        return { profiles: [], settings: null }
      },
    }
    const r = await runnerFor(B, settingsWith({}), pausedEngine).runOnce()
    expect(r.outcome).toBe('paused')
    expect(applied).toBe(false)
    expect((await readDaemonStatus(B.cache))!.needsAttention.paused).toMatch(/Paused/)
  })

  it('records "locked" when this computer has no key, and does nothing when auto sync is off', async () => {
    const r = await runnerFor(C).runOnce()
    expect(r.outcome).toBe('locked')
    expect((await readDaemonStatus(C.cache))!.needsAttention.locked).toBe(true)
    let previewed = false
    const spy: SyncEngine = { ...B.engine, syncPreview: async (a) => ((previewed = true), B.engine.syncPreview(a)) }
    expect((await runnerFor(B, settingsWith({ autoSync: false }), spy).runOnce()).outcome).toBe('off')
    expect((await runnerFor(B, settingsWith({ mode: 'none' }), spy).runOnce()).outcome).toBe('not-set-up')
    expect(previewed).toBe(false)
  })

  it('writes tails for open sessions', async () => {
    const runner = runnerFor(A)
    expect((await runner.runOnce()).outcome).not.toBe('error')
    A.live.add(SID)
    expect(await runner.writeTails()).toBe(1)
    A.live.clear()
    expect(await runner.writeTails()).toBe(0)
  })

  it('the log never holds file contents, passphrases or keys', async () => {
    const folderId = JSON.parse(Buffer.from((await storage.get('meta.json'))!).toString('utf8')).folderId as string
    const key = (await A.keys.loadKey(folderId))!
    const leaky: SyncEngine = {
      ...B.engine,
      syncPreview: async () => {
        throw new Error(`could not read ${key.toString('hex')} / ${key.toString('base64')}`)
      },
    }
    const r = await runnerFor(B, settingsWith({}), leaky).runOnce()
    expect(r.outcome).toBe('error')
    await runnerFor(A).runOnce()
    await runnerFor(B).runOnce()
    const logs = [readFileSync(daemonLogFile(A.cache), 'utf8'), readFileSync(daemonLogFile(B.cache), 'utf8'), readFileSync(path.join(B.cache, 'daemon-status.json'), 'utf8')].join('\n')
    expect(logs).toContain('sync error')
    for (const secret of [MARKER, PASS, key.toString('hex'), key.toString('base64'), '# third on A']) expect(logs).not.toContain(secret)
  })
})

describe('daemon process', () => {
  it('only one daemon per cache folder; a dead pid is taken over', async () => {
    const dir = mkdtempSync(path.join(tmp, 'lock-'))
    const release = await acquireDaemonLock(dir)
    await expect(acquireDaemonLock(dir)).rejects.toBeInstanceOf(DaemonRunningError)
    await expect(runDaemon({ cacheDir: dir, settings: async () => settingsWith({ autoSync: false }), watch: false })).rejects.toBeInstanceOf(DaemonRunningError)
    await release()
    writeFileSync(daemonPidFile(dir), '999999')
    const again = await acquireDaemonLock(dir)
    expect(readFileSync(daemonPidFile(dir), 'utf8')).toBe(String(process.pid))
    await again()
    expect(existsSync(daemonPidFile(dir))).toBe(false)
  })

  it('runs, reports the next run, and stops cleanly', async () => {
    const dir = mkdtempSync(path.join(tmp, 'run-'))
    const ac = new AbortController()
    const done = runDaemon({ cacheDir: dir, signal: ac.signal, intervalMs: 60_000, watch: false, settings: async () => settingsWith({ autoSync: false }), engine: createSyncEngine({ cacheDir: dir, keyStore: memoryKeyStore(), settings: null, storageFor: () => new MemoryStorage() }) })
    for (let i = 0; i < 100 && !(await readDaemonStatus(dir))?.nextRun; i++) await new Promise((r) => setTimeout(r, 20))
    const st = (await readDaemonStatus(dir))!
    expect(st).toMatchObject({ state: 'idle', lastRun: { outcome: 'off' } })
    expect(Date.parse(st.nextRun!)).toBeGreaterThan(Date.now())
    ac.abort()
    await done
    expect((await readDaemonStatus(dir))!).toMatchObject({ state: 'stopped', nextRun: null })
    expect(existsSync(daemonPidFile(dir))).toBe(false)
    expect(readFileSync(daemonLogFile(dir), 'utf8')).toMatch(/started[\s\S]*sync off[\s\S]*stopped/)
  })

  it('the log rotates at its size limit', async () => {
    const file = path.join(mkdtempSync(path.join(tmp, 'log-')), 'daemon.log')
    const log = new DaemonLog(file, 400)
    for (let i = 0; i < 20; i++) await log.info(`line ${i} ${'x'.repeat(30)}`)
    expect(readFileSync(file, 'utf8').length).toBeLessThanOrEqual(400)
    expect(existsSync(`${file}.1`)).toBe(true)
  })
})

describe('daemon routes', () => {
  const PORT = 4992
  const f = fakeExec()
  const env = envFor('darwin', { exec: f.exec })
  env.cliPath = path.join(env.home, 'dist', 'cli.js')
  write(env.cliPath, '')
  const api = createApp({ port: PORT, key: 'k', profileDirs: [path.join(env.home, '.claude')], home: env.home, sync: { keyStore: memoryKeyStore(), cacheDir: env.cacheDir, settings: null }, daemon: env })
  const headers = { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k`, 'content-type': 'application/json' }
  const req = (url: string, method = 'GET', h: Record<string, string> = headers) => api.request(url, { method, headers: h, body: method === 'GET' ? undefined : '{}' })

  it('need the key and the right Host', async () => {
    for (const [method, url] of [
      ['GET', '/api/sync/daemon'],
      ['POST', '/api/sync/daemon/install'],
      ['POST', '/api/sync/daemon/uninstall'],
      ['POST', '/api/sync/daemon/open-log'],
    ] as const) {
      expect((await req(url, method, { host: headers.host })).status).toBe(401)
      expect((await req(url, method, { ...headers, host: 'evil.com' })).status).toBe(403)
    }
    expect(f.calls).toEqual([])
    expect(existsSync(path.join(env.home, 'Library'))).toBe(false)
  })

  it('install and uninstall are POST only', async () => {
    expect((await req('/api/sync/daemon/install', 'GET')).status).toBe(404)
    expect((await req('/api/sync/daemon/uninstall', 'GET')).status).toBe(404)
    expect(f.calls).toEqual([])
  })

  it('install turns auto sync on; uninstall turns it off', async () => {
    forgetSettings()
    const s0 = await (await req('/api/sync/daemon')).json()
    expect(s0).toMatchObject({ supported: true, installed: false, running: false, autoSync: false })
    const s1 = await (await req('/api/sync/daemon/install', 'POST')).json()
    expect(s1).toMatchObject({ installed: true, autoSync: true })
    expect(existsSync(path.join(env.home, 'Library', 'LaunchAgents', 'com.agentsdotsync.daemon.plist'))).toBe(true)
    forgetSettings()
    expect((await loadSettings()).cloud.autoSync).toBe(true)
    const s2 = await (await req('/api/sync/daemon/uninstall', 'POST')).json()
    expect(s2).toMatchObject({ installed: false, autoSync: false })
    expect(f.calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['launchctl bootout', 'launchctl bootstrap', 'launchctl print', 'launchctl bootout'])
    expect(settingsFile().startsWith(os.homedir() + '/.config')).toBe(false)
  })
})

describe('adsync sync (CLI)', () => {
  const root = mkdtempSync(path.join(tmp, 'cli-'))
  const home = path.join(root, 'home')
  const cloud = path.join(root, 'cloud')
  const config = path.join(root, 'config')
  const cache = path.join(root, 'cache')
  const claude = path.join(home, '.claude')
  const repo = path.resolve(__dirname, '..')

  const run = (args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(process.execPath, ['--import', 'tsx', path.join(repo, 'src', 'cli.ts'), ...args], { cwd: repo, env: { ...process.env, HOME: home, ADS_CONFIG_DIR: config, ADS_CACHE_DIR: cache }, timeout: 60_000 }, (e, out, err) =>
        resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: String(out), err: String(err) }),
      )
    })

  it('--preview prints the summary and changes nothing; without it, applies', async () => {
    makeHomeA(home)
    mkdirSync(cloud, { recursive: true })
    write(path.join(config, 'settings.json'), JSON.stringify({ cloud: { mode: 'folder', folder: cloud } }))
    await createSyncEngine({ home, cacheDir: cache, settings: null, keyStore: memoryKeyStore() }).setupCloud({ folder: cloud, encrypt: false })
    const p = await run(['sync', '--preview', '--profile', claude])
    expect(p.err).toBe('')
    expect(p.code).toBe(0)
    expect(p.out).toContain(`Cloud folder: ${cloud}`)
    expect(p.out).toMatch(/To upload: [1-9]/)
    expect(existsSync(path.join(cloud, 'AgentsDotSync', 'claude'))).toBe(false)
    const a = await run(['sync', '--profile', claude])
    expect(a.code).toBe(0)
    expect(a.out).toMatch(/Synced: /)
    expect(existsSync(path.join(cloud, 'AgentsDotSync', 'claude'))).toBe(true)
    const again = await run(['sync', '--preview', '--profile', claude])
    expect(again.out).toContain('To upload: 0')
  }, 120_000)

  it('daemon install --dry-run only prints', async () => {
    const r = await run(['daemon', 'install', '--dry-run'])
    expect(r.code).toBe(0)
    if (process.platform === 'darwin') expect(r.out).toContain('<string>daemon</string>')
    expect(existsSync(path.join(home, 'Library', 'LaunchAgents'))).toBe(false)
  }, 60_000)
})
