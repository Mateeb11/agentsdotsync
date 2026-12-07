// CLI for profiles: `ads <profile> [claude args…]`, `ads <profile> --check`, `adsync run <profile>`, and
// `adsync profile list | check | adopt | add | edit | remove | undo`. Every change is previewed first and needs a yes
// (interactive) or --yes (automation/tests). Output goes through `io` so tests can capture it.

import { createInterface } from 'node:readline/promises'
import type { GlanceSnapshot } from '../glance/types.js'
import { adoptCandidates, planAdopt } from './adopt.js'
import { applyChangeSet, undo } from './apply.js'
import { detectSetup, existingCommandNames } from './detect.js'
import { doctor } from './doctor.js'
import { buildLaunch, checkLaunch, exitLike, formatSpec, ProfileNotFoundError, runLaunch } from './launcher.js'
import { displayPath, isPrimaryConfigDir, profilesEnv, type ProfilesEnv } from './paths.js'
import { planRegistry } from './plan.js'
import { accountOf, findProfile, modelsOf, readRegistry, SHARE_ITEMS, suggestCommand, suggestFolder, validateCommandName, validateProfileName, WIZARD_ENV_KEYS } from './registry.js'
import type { AccountType, Action, ChangeSet, Registry, RegistryProfile, ShareItem } from './types.js'

export interface CliIO {
  out: (line: string) => void
  err: (line: string) => void
  /** Ask a question; resolves with the answer (tests inject answers). */
  ask?: (question: string) => Promise<string>
  interactive?: boolean
}

const consoleIO = (): CliIO => ({
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  interactive: !!process.stdin.isTTY,
  ask: async (q) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(q)
    } finally {
      rl.close()
    }
  },
})

export const ADS_HELP = `ads — start Claude Code with one of your profiles

Usage: ads <profile> [claude args…]   Start claude as that profile (e.g. ads work --resume <id>)
       ads <profile> --check          Show what it would do and whether the login exists; starts nothing
       ads status [--json]            Profiles, open sessions, usage today, sync and what needs attention
       ads tray [stop]                Menu bar app (macOS): profiles, open sessions, sync, usage, Start
       ads                            List profiles

Manage profiles with: adsync profile list | check | adopt | add | edit | remove | undo`

export const PROFILE_HELP = `adsync profile list [--json]               Profiles, folders found, launchers that can be adopted
adsync profile check [<profile>]           Health check (and the launch spec for one profile)
adsync profile adopt [<command>…] [--dry-run] [--yes] [--ignore <folder>]
                                           Manage a hand-written alias/function here (old lines are
                                           commented out, never deleted; Undo restores them)
adsync profile add [--dry-run] [--yes]     New profile (asks: name, command, folder, account, models, …)
adsync profile edit <profile> [--dry-run] [--yes]
adsync profile remove <profile> [--yes]    Remove from the list (folders and logins are kept)
adsync profile undo [--yes]                Undo the last profile change
adsync run <profile> [claude args…]        Same as: ads <profile> …`

// ---- formatting ----------------------------------------------------------------------------------------

export function describeAction(a: Action, home: string): string {
  const d = (p: string) => displayPath(p, home)
  switch (a.kind) {
    case 'mkdir':
      return `create folder ${d(a.path)}`
    case 'write-file':
      return `write ${d(a.path)} (${a.reason})`
    case 'remove-file':
      return `remove ${d(a.path)} (${a.reason})`
    case 'link':
      return `share ${d(a.path)} → ${d(a.target)} (${a.method})`
    case 'unlink-to-copy':
      return `stop sharing ${d(a.path)} (keep a separate copy)`
    case 'merge-into-shared':
      return `merge into ${d(a.into)}: ${a.entries.join(', ')}`
    case 'edit-json':
      return `edit ${d(a.path)} ${a.pointer} (${a.reason})`
    case 'comment-rc-lines':
      return `comment out ${d(a.file)} line${a.lines.length > 1 ? 's' : ''} ${a.lines.join(', ')} (kept, not deleted)`
    case 'path-entry':
      if (a.how === 'rc-line') return `add to ${d(a.file!)}: ${a.line}`
      if (a.how === 'user-path') return `add ${a.dir} to your user PATH`
      return `${d(a.dir)} is already on PATH`
    case 'copy-session':
      return `${a.move ? 'move' : 'copy'} ${d(a.from)} → ${d(a.to)}`
  }
}

export function printChangeSet(cs: ChangeSet, home: string, io: CliIO) {
  io.out(`${cs.title}`)
  if (!cs.actions.length) io.out('  Nothing to change.')
  for (const a of cs.actions) io.out(`  • ${describeAction(a, home)}`)
  for (const w of cs.warnings) io.out(`  ! ${w}`)
  for (const b of cs.blockedBy) io.out(`  ✗ blocked — ${b.profile}: ${b.reason}`)
}

async function confirm(io: CliIO, yes: boolean, question = 'Apply these changes? [y/N] '): Promise<boolean> {
  if (yes) return true
  if (!io.interactive || !io.ask) {
    io.err('Not applied: run in a terminal to confirm, or pass --yes.')
    return false
  }
  return /^y(es)?$/i.test((await io.ask(question)).trim())
}

async function applyWithPreview(cs: ChangeSet, e: ProfilesEnv, io: CliIO, flags: { dryRun?: boolean; yes?: boolean }): Promise<number> {
  printChangeSet(cs, e.home, io)
  if (!cs.actions.length) return 0
  if (cs.blockedBy.length) {
    io.err('Not applied: close the open sessions first (or fix what blocks it), then run this again.')
    return 1
  }
  if (flags.dryRun) {
    io.out('Dry run: nothing was changed.')
    return 0
  }
  if (!(await confirm(io, !!flags.yes))) return 1
  const applied = await applyChangeSet(cs, e)
  io.out(`Done. Backups: ${displayPath(applied.backupDir, e.home)}. Undo with: adsync profile undo`)
  return 0
}

// ---- ads status ------------------------------------------------------------------------------------------

export function ago(iso: string | null, now: number): string {
  if (!iso) return 'never'
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

const tokens = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))
const usd = (n: number | null) => (n === null ? '' : ` · $${n.toFixed(2)}`)

/** Short human summary of a glance snapshot. */
export function formatStatus(s: GlanceSnapshot, now: number): string[] {
  const out: string[] = [`AgentsDotSync · ${s.device}`, '', 'Profiles']
  const w = Math.max(...s.profiles.map((p) => p.name.length), 4)
  const c = Math.max(...s.profiles.map((p) => p.command.length), 6)
  for (const p of s.profiles) {
    const open = p.openSessions ? `${p.openSessions} open (${p.openProjects.join(', ') || '?'})` : 'no open sessions'
    const acct = p.account.type === 'vertex' ? `vertex${p.account.project ? ` ${p.account.project}` : ''}` : p.account.type
    out.push(`  ${p.name.padEnd(w)}  ${p.command.padEnd(c)}  ${acct.padEnd(10)}  ${open} · today ${tokens(p.today.total)} tokens${usd(p.today.costUSD)}${p.managed ? '' : ' · unmanaged'}`)
  }
  out.push(`  ${'total'.padEnd(w)}  today ${tokens(s.usage.today.total)} tokens${usd(s.usage.today.costUSD)} · 7 days ${tokens(s.usage.week.total)} tokens${usd(s.usage.week.costUSD)}`)
  out.push('')
  const sy = s.sync
  if (!sy.configured) out.push('Sync: not set up')
  else out.push(`Sync: ${sy.state} · last sync ${ago(sy.lastRunAt, now)}${sy.lastOutcome ? ` (${sy.lastOutcome})` : ''} · background sync ${sy.daemonRunning ? 'on' : 'off'}`)
  if (s.attention.length) {
    out.push('', 'Needs attention')
    for (const a of s.attention) out.push(`  ${a.level === 'error' ? '✗' : '!'} ${a.profile ? `${a.profile}: ` : ''}${a.message}`)
  }
  return out
}

async function statusMain(args: string[], e: ProfilesEnv, io: CliIO): Promise<number> {
  const unknown = args.filter((a) => a !== '--json')
  if (unknown.length) {
    io.err(`Unknown option: ${unknown[0]}. Usage: ads status [--json]`)
    return 2
  }
  // Loaded only here: starting claude (`ads <profile>`) stays fast.
  const { buildGlanceSnapshot } = await import('../glance/snapshot.js')
  const s = await buildGlanceSnapshot({ env: e })
  if (args.includes('--json')) io.out(JSON.stringify(s, null, 2))
  else for (const l of formatStatus(s, e.now())) io.out(l)
  return 0
}

// ---- ads / run -------------------------------------------------------------------------------------------

export async function adsMain(argv: string[], opts: { env?: ProfilesEnv; io?: CliIO } = {}): Promise<number> {
  const e = opts.env ?? profilesEnv()
  const io = opts.io ?? consoleIO()
  const [name, ...rest] = argv
  if (!name || name === '--help' || name === '-h') {
    io.out(ADS_HELP)
    const r = await readRegistry(e)
    if (r.registry) {
      io.out('')
      for (const p of r.registry.profiles) io.out(`  ${p.name.padEnd(12)} ${p.command || 'claude'}  ${p.config_dir}`)
    }
    return 0
  }
  if (name === 'status') return statusMain(rest, e, io)
  if (name === 'tray') return (await import('../glance/tray.js')).trayMain(rest, io)
  const r = await readRegistry(e)
  if (!r.registry) {
    io.err(r.exists ? `The registry has problems: ${r.errors.join('; ')}` : `No profiles yet (${displayPath(e.registryPath, e.home)}). Set them up with: adsync profile adopt  or  adsync profile add`)
    return 1
  }
  let spec
  try {
    spec = buildLaunch(r.registry, name, rest[0] === '--check' ? [] : rest, e.env, e.os, { home: e.home })
  } catch (err) {
    if (err instanceof ProfileNotFoundError) {
      io.err(err.message)
      return 1
    }
    throw err
  }
  if (rest[0] === '--check') {
    const checked = await checkLaunch(r.registry, spec, e)
    for (const l of formatSpec(checked, r.registry, e)) io.out(l)
    return checked.problems.length ? 1 : 0
  }
  if (!spec.claude) {
    io.err(spec.problems.join('; '))
    return 127
  }
  if (spec.unexpandable) {
    io.err(spec.problems.join('; '))
    return 1
  }
  const res = await runLaunch(spec, { registry: r.registry, env: e, baseEnv: e.env })
  if (opts.io) return res.code ?? 1
  exitLike(res)
}

// ---- adsync profile … ------------------------------------------------------------------------------------

export interface ProfileFlags {
  dryRun?: boolean
  yes?: boolean
  json?: boolean
  ignore?: string[]
}

export async function profileCommand(sub: string | undefined, args: string[], flags: ProfileFlags, opts: { env?: ProfilesEnv; io?: CliIO } = {}): Promise<number> {
  const e = opts.env ?? profilesEnv()
  const io = opts.io ?? consoleIO()
  try {
    switch (sub) {
      case undefined:
      case 'list':
        return await listCommand(e, io, flags)
      case 'check':
        return await checkCommand(e, io, args[0])
      case 'adopt': {
        const plan = await planAdopt(e, { names: args, ignore: flags.ignore })
        for (const a of plan.adopted) {
          const c = a.comparison
          io.out(`${a.candidate.definition.name} (${displayPath(a.candidate.definition.file, e.home)}:${a.candidate.definition.line}) → profile "${a.candidate.profile.name}"`)
          io.out(`  old: ${a.candidate.definition.text.split('\n')[0]}`)
          io.out(`  new: ads ${a.candidate.profile.name}  (CLAUDE_CONFIG_DIR=${c.new.configDir}; stored as ${a.candidate.profile.config_dir})`)
          io.out(c.equal ? '  Same account, folder, env and flags: ✓' : '  Differences:')
          for (const d of c.differences) io.out(`    - ${d}`)
          for (const n of c.notes) io.out(`  note: ${n}`)
        }
        for (const s of plan.skipped) io.out(`Skipped ${s.name}: ${s.reason}`)
        for (const k of plan.keptAsIs) io.out(`Kept as is: ${k.name} (${displayPath(k.file, e.home)}:${k.line}) — ${k.reason}`)
        if (!plan.adopted.length && !plan.changeSet.actions.length) {
          io.out('Nothing to adopt.')
          return 0
        }
        if (plan.adopted.some((a) => !a.comparison.equal) && !flags.yes) io.out('The new command would behave differently (above). Review before applying.')
        io.out('')
        return await applyWithPreview(plan.changeSet, e, io, flags)
      }
      case 'add':
      case 'edit': {
        const r = await readRegistry(e)
        if (r.exists && r.errors.length) throw new Error(`Fix the registry first: ${r.errors.join('; ')}`)
        const reg: Registry = r.registry ? structuredClone(r.registry) : { launcher: 'shims', shared: [], profiles: [{ name: 'personal', command: '', config_dir: '~/.claude', skip_permissions: false, env: {} }] }
        const current = sub === 'edit' ? findProfile(reg, args[0] ?? '') : null
        if (sub === 'edit' && !current) throw new Error(`No profile named "${args[0] ?? ''}".`)
        const profile = await askProfile(reg, current, e, io)
        if (!profile) return 1
        const at = current ? reg.profiles.findIndex((p) => p.name === current.name) : -1
        if (at >= 0) reg.profiles[at] = profile
        else reg.profiles.push(profile)
        reg.launcher = 'shims'
        const cs = await planRegistry(e, reg, { title: `${current ? 'Edit' : 'Add'} profile ${profile.name}` })
        const code = await applyWithPreview(cs, e, io, flags)
        if (code === 0 && !flags.dryRun && cs.actions.length && profile.command) io.out(`Open a new terminal and run ${profile.command}${accountOf(profile).type === 'claude-ai' ? ', then /login' : ''}.`)
        return code
      }
      case 'remove': {
        const r = await readRegistry(e)
        const p = findProfile(r.registry, args[0] ?? '')
        if (!r.registry || !p) throw new Error(`No profile named "${args[0] ?? ''}".`)
        if (isPrimaryConfigDir(p.config_dir, e.home, e.os)) throw new Error('The primary profile (plain claude) stays in the list.')
        const reg = { ...r.registry, profiles: r.registry.profiles.filter((x) => x !== p) }
        const cs = await planRegistry(e, reg, { title: `Remove ${p.name} from the list (${p.config_dir} and its login are kept)` })
        return await applyWithPreview(cs, e, io, flags)
      }
      case 'undo': {
        if (!(await confirm(io, !!flags.yes, 'Undo the last profile change? [y/N] '))) return 1
        const res = await undo(e)
        io.out(`Undone: ${res.change.title}`)
        for (const k of res.kept) io.out(`  kept (changed since): ${displayPath(k, e.home)}`)
        return 0
      }
      default:
        io.err(`Unknown profile command: ${sub}.\n\n${PROFILE_HELP}`)
        return 1
    }
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err))
    return 1
  }
}

async function listCommand(e: ProfilesEnv, io: CliIO, flags: ProfileFlags): Promise<number> {
  const r = await readRegistry(e)
  const det = await detectSetup(e, { registry: r.registry })
  const adoptable = adoptCandidates(det, r.registry, e)
  const health = await doctor(e, det)
  if (flags.json) {
    io.out(JSON.stringify({ registryPath: e.registryPath, registryExists: r.exists, registry: r.registry, detected: det, adoptable: adoptable.map((c) => ({ ...c.definition, profile: c.profile, problems: c.problems })), health }, null, 2))
    return 0
  }
  io.out(`Registry: ${displayPath(e.registryPath, e.home)}${r.exists ? '' : ' (not created yet)'}`)
  for (const err of r.errors) io.out(`  ! ${err}`)
  if (r.registry) {
    io.out('Profiles:')
    for (const p of r.registry.profiles) {
      const a = accountOf(p)
      const m = Object.values(modelsOf(p))
      io.out(`  ${p.name.padEnd(12)} ${(p.command || 'claude').padEnd(16)} ${p.config_dir}  ${a.type}${a.project ? ` ${a.project}` : ''}${m.length ? `  models: ${m.join(', ')}` : ''}${p.skip_permissions ? '  skip-permissions' : ''}`)
    }
  }
  io.out('Folders:')
  for (const f of det.folders) {
    const mb = (f.sizeBytes / 1024 / 1024).toFixed(0)
    io.out(`  ${displayPath(f.path, e.home).padEnd(22)} login: ${f.hasLogin === null ? 'unknown' : f.hasLogin ? 'yes' : 'no'}  .claude.json: ${f.hasClaudeJson ? 'yes' : 'no'}  sessions: ${f.sessions}  ${mb} MB${f.openSessions ? `  open: ${f.openSessions}` : ''}${f.ignored ? '  (ignored)' : ''}`)
  }
  io.out(`Real claude: ${det.realClaude ?? 'not found'}`)
  if (adoptable.length) {
    io.out('Can be adopted (adsync profile adopt):')
    for (const c of adoptable) io.out(`  ${c.definition.name} in ${displayPath(c.definition.file, e.home)}:${c.definition.line} → profile "${c.profile.name}" (${c.profile.config_dir})${c.problems.length ? `  — ${c.problems.join('; ')}` : ''}`)
  }
  if (health.length) {
    io.out('Health:')
    for (const h of health) io.out(`  ${h.level === 'ok' ? '✓' : h.level === 'warn' ? '!' : '✗'} ${h.profile ? `${h.profile}: ` : ''}${h.message}${h.fix ? ` — ${h.fix}` : ''}`)
  }
  return 0
}

async function checkCommand(e: ProfilesEnv, io: CliIO, name?: string): Promise<number> {
  const health = await doctor(e)
  for (const h of health) io.out(`${h.level === 'ok' ? '✓' : h.level === 'warn' ? '!' : '✗'} ${h.profile ? `${h.profile}: ` : ''}${h.message}${h.fix ? ` — ${h.fix}` : ''}`)
  if (!health.length) io.out('All good.')
  if (name) {
    const r = await readRegistry(e)
    if (!r.registry) throw new Error('No registry yet.')
    const spec = await checkLaunch(r.registry, buildLaunch(r.registry, name, [], e.env, e.os, { home: e.home }), e)
    io.out('')
    for (const l of formatSpec(spec, r.registry, e)) io.out(l)
  }
  return health.some((h) => h.level === 'error') ? 1 : 0
}

async function askProfile(reg: Registry, current: RegistryProfile | null, e: ProfilesEnv, io: CliIO): Promise<RegistryProfile | null> {
  if (!io.ask) {
    io.err('Adding or editing a profile asks questions; run it in a terminal.')
    return null
  }
  const ask = async (q: string, def: string, check?: (v: string) => string | null): Promise<string> => {
    for (;;) {
      const v = ((await io.ask!(`${q}${def ? ` [${def}]` : ''}: `)).trim() || def).trim()
      const bad = check?.(v)
      if (!bad) return v
      io.err(`  ${bad}`)
    }
  }
  const name = current?.name ?? (await ask('Profile name', '', (v) => validateProfileName(v, reg)))
  const existing = await existingCommandNames(e)
  // The primary is started with plain `claude`; it gets a command only when one is typed ("-" = none).
  const isPrimary = !!current && isPrimaryConfigDir(current.config_dir, e.home, e.os)
  const cmdAnswer = await ask(
    isPrimary ? 'Command (plain claude always works; "-" for none)' : 'Command',
    isPrimary ? current!.command || '-' : current?.command || suggestCommand(name),
    (v) => (isPrimary && v === '-' ? null : validateCommandName(v, { registry: reg, current: current?.name, existing, replacing: current?.command ? [current.command] : [] })),
  )
  const command = cmdAnswer === '-' ? '' : cmdAnswer
  const config_dir = current ? current.config_dir : await ask('Folder', suggestFolder(name), (v) => (isPrimaryConfigDir(v, e.home, e.os) ? '~/.claude is the primary; pick another folder' : reg.profiles.some((p) => p.config_dir === v) ? 'Another profile uses this folder' : null))
  if (current && current.config_dir) io.out(`  Folder stays ${current.config_dir} (moving it would lose its login and history).`)
  const types: AccountType[] = ['claude-ai', 'api-key', 'vertex', 'bedrock']
  const type = (await ask(`Account (${types.join(' / ')})`, current ? accountOf(current).type : 'claude-ai', (v) => (types.includes(v as AccountType) ? null : `one of ${types.join(', ')}`))) as AccountType
  // Keep env the questions don't cover (e.g. ANTHROPIC_MODEL); account and pinned-model keys come from the answers.
  const env: Record<string, string> = Object.fromEntries(Object.entries(current?.env ?? {}).filter(([k]) => !WIZARD_ENV_KEYS.includes(k)))
  if (type === 'vertex') {
    env.CLAUDE_CODE_USE_VERTEX = '1'
    env.ANTHROPIC_VERTEX_PROJECT_ID = await ask('GCP project id', current?.env.ANTHROPIC_VERTEX_PROJECT_ID ?? '', (v) => (v ? null : 'required'))
    env.CLOUD_ML_REGION = await ask('Region', current?.env.CLOUD_ML_REGION ?? 'global')
  } else if (type === 'bedrock') {
    env.CLAUDE_CODE_USE_BEDROCK = '1'
    env.AWS_REGION = await ask('AWS region', current?.env.AWS_REGION ?? 'us-east-1')
    const prof = await ask('AWS profile (optional, "-" for none)', current?.env.AWS_PROFILE ?? '')
    if (prof && prof !== '-') env.AWS_PROFILE = prof
  }
  for (const [label, key] of [['Opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL'], ['Sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL'], ['Haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']] as const) {
    const v = await ask(`Pinned ${label} model (optional, "-" for none)`, current?.env[key] ?? '')
    if (v && v !== '-') env[key] = v
  }
  const skip = /^y/i.test(await ask('Skip permission prompts (--dangerously-skip-permissions)? Yes = no approval for edits or commands (y/n)', current?.skip_permissions ? 'y' : 'n'))
  const sharedNow = (reg.shared ?? []).join(',')
  const shared = await ask(`Share with the primary (comma list of ${SHARE_ITEMS.join(', ')}; applies to all profiles)`, sharedNow || '-', (v) => (v === '-' || v.split(',').every((s) => SHARE_ITEMS.includes(s.trim() as ShareItem)) ? null : 'unknown item'))
  reg.shared = shared === '-' ? [] : (shared.split(',').map((s) => s.trim()) as ShareItem[])
  const account = { type, ...(type === 'vertex' ? { project: env.ANTHROPIC_VERTEX_PROJECT_ID, region: env.CLOUD_ML_REGION } : {}), ...(type === 'bedrock' ? { region: env.AWS_REGION, ...(env.AWS_PROFILE ? { awsProfile: env.AWS_PROFILE } : {}) } : {}) }
  return { ...(current ?? {}), name, command, config_dir, skip_permissions: skip, env, account }
}
