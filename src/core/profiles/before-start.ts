// Pre-launch steps ("before_start"): commands run before claude starts, e.g. the MCP sync script a hand-written
// `claude()` shell wrapper ran. Adopt carries the wrapper's steps into the registry so `ads <profile>` (and the shim
// fallback) behave the same; the wrapper itself is never touched, so plain `claude` keeps using it.

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import path from 'node:path'
import { displayPath, expandConfigDir } from './paths.js'
import { shellWords, type Dialect, type RcDefinition, type Word } from './rcparse.js'
import type { BeforeStartStep, OS, Registry, RegistryProfile } from './types.js'

/** The steps for one profile: its own list when it has one, else the registry-wide list. */
export function stepsFor(reg: Registry, profile: RegistryProfile): BeforeStartStep[] {
  const own = profile.before_start
  if (Array.isArray(own)) return own.filter(isStep)
  return Array.isArray(reg.before_start) ? reg.before_start.filter(isStep) : []
}

function isStep(s: unknown): s is BeforeStartStep {
  return !!s && typeof s === 'object' && typeof (s as BeforeStartStep).run === 'string' && (s as BeforeStartStep).run.trim() !== ''
}

/** "$HOME/x/sync.sh --flag ~/y" → the program and its arguments (a leading $HOME/~ expanded in each, like a shell). */
export function splitRun(run: string, home: string, os: OS): { program: string; args: string[] } {
  const words = shellWords(run, os === 'win32' ? 'powershell' : 'sh').map((w) => w.value)
  return { program: expandConfigDir(words[0] ?? '', home, os), args: words.slice(1).map((a) => expandConfigDir(a, home, os)) }
}

const WIN_RUNNABLE = /\.(exe|com|cmd|bat|ps1)$/i

/** A file that can be started on this OS (on Windows: .exe/.com/.cmd/.bat/.ps1 only). */
export function isRunnable(file: string, os: OS): boolean {
  try {
    const st = statSync(file)
    if (!st.isFile()) return false
    return os === 'win32' ? WIN_RUNNABLE.test(file) : (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** The file a step's program refers to: itself when it has a path, else the first match on PATH. */
export function resolveProgram(program: string, os: OS, env: Record<string, string | undefined>): string | null {
  if (!program) return null
  if (/[\\/]/.test(program)) return isRunnable(program, os) ? program : null
  const p = os === 'win32' ? path.win32 : path.posix
  const dirs = (env.PATH ?? env.Path ?? '').split(os === 'win32' ? ';' : ':').filter(Boolean)
  const exts = os === 'win32' && !WIN_RUNNABLE.test(program) ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  for (const d of dirs) for (const x of exts) if (isRunnable(p.join(d, program + x), os)) return p.join(d, program + x)
  return null
}

const quoteCmd = (a: string) => (/^[\w./:=@\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`)

/** How to start one program on this OS without a shell re-reading its arguments (except .cmd/.bat, which need cmd). */
export function stepCommand(file: string, args: string[], os: OS): { cmd: string; args: string[]; shell: boolean } {
  if (os === 'win32' && /\.ps1$/i.test(file)) return { cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], shell: false }
  if (os === 'win32' && /\.(cmd|bat)$/i.test(file)) return { cmd: [file, ...args].map(quoteCmd).join(' '), args: [], shell: true }
  return { cmd: file, args, shell: false }
}

export interface StepsResult {
  ok: boolean
  ran: string[]
  skipped: { run: string; why: string }[]
  failed: { run: string; code: number | null }[]
}

/**
 * Runs the steps in order with the launch env, terminal attached. A step whose program doesn't exist or isn't
 * executable is skipped (like the wrapper's `-x` test). A failure prints a message; it stops the launch only when
 * `continueOnError` is false.
 */
export async function runBeforeStart(
  steps: BeforeStartStep[],
  opts: { env: Record<string, string>; home: string; os: OS; notice: (line: string) => void; spawnImpl?: typeof spawn },
): Promise<StepsResult> {
  const out: StepsResult = { ok: true, ran: [], skipped: [], failed: [] }
  for (const s of steps) {
    if (s.skipInsideSession && opts.env.CLAUDECODE) {
      out.skipped.push({ run: s.run, why: 'inside a Claude session' })
      continue
    }
    const { program, args } = splitRun(s.run, opts.home, opts.os)
    const file = resolveProgram(program, opts.os, opts.env)
    if (!file) {
      out.skipped.push({ run: s.run, why: `${program} is not an executable file` })
      continue
    }
    const c = stepCommand(file, args, opts.os)
    const code = await new Promise<number | null>((resolve) => {
      const child = (opts.spawnImpl ?? spawn)(c.cmd, c.args, { stdio: 'inherit', env: opts.env, shell: c.shell })
      child.on('error', () => resolve(127))
      child.on('exit', (c) => resolve(c))
    })
    out.ran.push(s.run)
    if (code === 0) continue
    out.failed.push({ run: s.run, code })
    if (s.continueOnError) {
      opts.notice(`pre-launch step ${s.run} failed${code === null ? '' : ` (exit ${code})`}, continuing`)
    } else {
      opts.notice(`pre-launch step ${s.run} failed${code === null ? '' : ` (exit ${code})`}; not starting claude`)
      out.ok = false
      return out
    }
  }
  return out
}

// ---- reading a `claude()` wrapper ------------------------------------------------------------------------

export interface WrapperAnalysis {
  steps: BeforeStartStep[]
  /** What the wrapper does that can't be carried over (empty = fully carried over). */
  problems: string[]
}

const PASSTHRU = new Set(['$@', '$*', '$argv'])
const isOp = (w: Word, op?: string) => w.dynamic.includes('__op__') && (op === undefined || w.value === op)

/** Body statements of a function definition, split at `;` and line ends. */
function statements(def: RcDefinition, dialect: Dialect): Word[][] {
  const lines = def.text.split(/\r?\n/)
  if (dialect === 'fish') {
    lines.shift() // function claude …
    if (lines.length && lines[lines.length - 1].trim() === 'end') lines.pop()
  } else {
    lines[0] = lines[0].slice(lines[0].indexOf('{') + 1)
    const last = lines.length - 1
    lines[last] = lines[last].replace(/\}\s*;?\s*$/, '')
  }
  const out: Word[][] = []
  for (const line of lines) {
    let cur: Word[] = []
    for (const w of shellWords(line, dialect)) {
      if (isOp(w, ';')) {
        if (cur.length) out.push(cur)
        cur = []
      } else cur.push(w)
    }
    if (cur.length) out.push(cur)
  }
  return out
}

/** `[[ -z "$CLAUDECODE" && -x "$path" ]]` / `test -z "$CLAUDECODE"` → skip-inside-session; anything else is a problem. */
function readCondition(words: Word[], problems: string[]): { skipInside: boolean } {
  let skipInside = false
  const rest = words.filter((w) => !['[[', ']]', '[', ']', 'test', 'and'].includes(w.value) && !isOp(w, '&&'))
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i].value
    const arg = rest[i + 1]?.value
    if (t === '-z' && (arg === '$CLAUDECODE' || arg === '${CLAUDECODE}')) {
      skipInside = true
      i++
    } else if ((t === '-x' || t === '-f' || t === '-e') && arg) {
      i++ // existence/executable test: the launcher checks the program the same way
    } else {
      problems.push(`the wrapper's condition "${words.map((w) => w.value).join(' ')}" can't be carried over`)
      return { skipInside }
    }
  }
  return { skipInside }
}

/**
 * Reads a `claude()` wrapper (zsh/bash/fish): the commands it runs before `command claude "$@"` become before_start
 * steps. Anything else it does (exports, cd, extra flags, commands after claude) is listed in `problems`.
 */
export function analyzeWrapper(def: RcDefinition, home?: string): WrapperAnalysis {
  const dialect: Dialect = /\.fish$/i.test(def.file) ? 'fish' : 'sh'
  const steps: BeforeStartStep[] = []
  const problems: string[] = []
  const from = `rc:${home ? displayPath(def.file, home) : def.file}:${def.line}`
  if (def.kind === 'alias') {
    if (def.flags.length || Object.keys(def.env).length || def.configDir) problems.push('the `claude` alias adds flags or env of its own')
    return { steps, problems }
  }
  let cond: { skipInside: boolean } | null = null
  let inCond = false
  let condWords: Word[] = []
  let seenClaude = false
  for (const st of statements(def, dialect)) {
    let words = st
    const head = words[0].value
    if (head === 'local' || head.startsWith('#')) continue
    if (head === 'if') {
      if (cond) problems.push('nested if blocks are not carried over')
      inCond = true
      condWords = words.slice(1)
      continue
    }
    if (inCond && dialect === 'fish' && head === 'and') {
      condWords = [...condWords, ...words]
      continue
    }
    if (inCond) {
      cond = readCondition(condWords, problems)
      inCond = false
      if (head === 'then') words = words.slice(1)
      if (!words.length) continue
    }
    const h = words[0].value
    if (h === 'fi' || (dialect === 'fish' && h === 'end')) {
      cond = null
      continue
    }
    if (h === 'else' || h === 'elif') {
      problems.push('if/else branches are not carried over')
      continue
    }
    if (dialect === 'fish' && h === 'or') {
      // fish: `cmd; or echo …` — the fallback of the previous step
      const last = steps[steps.length - 1]
      if (last && words.some((w) => w.value === 'return' || w.value === 'exit')) last.continueOnError = false
      continue
    }
    const isClaude = (h === 'command' && words[1]?.value === 'claude') || h === 'claude'
    if (isClaude) {
      seenClaude = true
      const extra = words.slice(h === 'command' ? 2 : 1).filter((w) => !PASSTHRU.has(w.value) && !isOp(w))
      if (extra.length) problems.push(`the wrapper adds ${extra.map((w) => w.value).join(' ')} to claude`)
      continue
    }
    if (seenClaude) {
      problems.push(`the wrapper runs "${words.map((w) => w.value).join(' ')}" after claude exits`)
      continue
    }
    const cut = words.findIndex((w) => isOp(w))
    const left = cut < 0 ? words : words.slice(0, cut)
    const right = cut < 0 ? [] : words.slice(cut)
    if (cut >= 0 && !isOp(words[cut], '||')) {
      problems.push(`"${words.map((w) => w.value).join(' ')}" can't be carried over`)
      continue
    }
    if (['export', 'cd', 'set', 'unset', 'source', '.', 'eval', 'alias'].includes(left[0].value) || left.some((w) => w.dynamic.length) || left.some((w) => /\s/.test(w.value))) {
      problems.push(`"${words.map((w) => w.value).join(' ')}" changes the shell or uses variables; it can't be carried over`)
      continue
    }
    steps.push({
      run: left.map((w) => w.value).join(' '),
      skipInsideSession: cond?.skipInside ?? false,
      // Without `set -e` a failing command doesn't stop the function; only `|| return/exit` does.
      continueOnError: !right.some((w) => w.value === 'return' || w.value === 'exit'),
      from,
    })
  }
  if (!seenClaude) problems.push('the wrapper never runs `command claude`')
  return { steps, problems }
}

/** Same steps (ignoring where they came from)? */
export function sameSteps(a: BeforeStartStep[], b: BeforeStartStep[]): boolean {
  const key = (s: BeforeStartStep[]) => JSON.stringify(s.map(({ run, skipInsideSession, continueOnError }) => [run, skipInsideSession, continueOnError]))
  return key(a) === key(b)
}

export function describeStep(s: BeforeStartStep): string {
  const bits = [s.skipInsideSession ? 'skipped inside a session' : null, s.continueOnError ? 'failures continue' : 'failure stops the launch'].filter(Boolean)
  return `${s.run} (${bits.join('; ')})`
}
