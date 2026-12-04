// Reads Claude launchers out of shell startup files: aliases, functions and exports in zsh/bash, fish, PowerShell,
// and the claude-profiles skill's managed block. Values are kept as written ($HOME stays $HOME) so an adopted
// profile uses the exact CLAUDE_CONFIG_DIR string the old alias produced.

import type { DetectedSetup } from './types.js'

export type RcDefinition = DetectedSetup['rcDefinitions'][number]
export type Dialect = 'sh' | 'fish' | 'powershell'

export const SKILL_BEGIN = '# >>> claude-profiles >>>'
export const SKILL_END = '# <<< claude-profiles <<<'
export const PATH_MARKER = '# added by agentsdotsync'
export const REPLACED_PREFIX = '# agentsdotsync: replaced by '
/** Problem of an alias/function that sets CLAUDE_CONFIG_DIR but never runs claude (a helper, not a launcher). */
export const NOT_A_LAUNCHER = 'does not start claude (it only sets variables); not a launcher'

export interface Word {
  value: string // quotes removed; $HOME / ${HOME} / ~ kept as written
  dynamic: string[] // problems: other variables, command substitution, literal (quoted) ~
}

/** Splits shell code into words. Stops at an unquoted `#` that starts a word. Handles ', ", \ like sh/zsh. */
export function shellWords(src: string, dialect: Dialect = 'sh'): Word[] {
  const words: Word[] = []
  let i = 0
  const n = src.length
  while (i < n) {
    while (i < n && /\s/.test(src[i])) i++
    if (i >= n) break
    if (src[i] === '#') break
    const ops = dialect === 'powershell' ? ';|' : ';|&'
    if (ops.includes(src[i])) {
      let op = src[i++]
      while (i < n && ops.includes(src[i])) op += src[i++]
      words.push({ value: op, dynamic: ['__op__'] })
      continue
    }
    let value = ''
    const dynamic: string[] = []
    let first = true
    while (i < n && !/\s/.test(src[i]) && !ops.includes(src[i])) {
      const c = src[i]
      if (c === "'") {
        const end = src.indexOf("'", i + 1)
        const body = end < 0 ? src.slice(i + 1) : src.slice(i + 1, end)
        if ((first || ASSIGN_HEAD.test(value)) && body.startsWith('~')) dynamic.push('quoted ~ is not expanded by the shell')
        value += dialect === 'fish' ? body.replace(/\\(['\\])/g, '$1') : body
        i = end < 0 ? n : end + 1
      } else if (c === '"') {
        i++
        let body = ''
        while (i < n && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < n && (dialect === 'powershell' ? false : '$`"\\\n'.includes(src[i + 1]))) {
            body += src[i + 1]
            i += 2
            continue
          }
          if (dialect === 'powershell' && src[i] === '`' && i + 1 < n) {
            body += src[i + 1]
            i += 2
            continue
          }
          if (src[i] === '$' || src[i] === '`') noteDollar(src, i, dynamic, dialect)
          body += src[i++]
        }
        if ((first || ASSIGN_HEAD.test(value)) && body.startsWith('~')) dynamic.push('quoted ~ is not expanded by the shell')
        value += body
        i++
      } else if (c === '\\' && dialect !== 'powershell') {
        value += src[i + 1] ?? ''
        i += 2
      } else {
        if (c === '$' || c === '`') noteDollar(src, i, dynamic, dialect)
        value += c
        i++
      }
      first = false
    }
    words.push({ value, dynamic })
  }
  return words
}

function noteDollar(src: string, i: number, out: string[], dialect: Dialect) {
  if (src[i] === '`') {
    if (dialect !== 'powershell') out.push('command substitution')
    return
  }
  const rest = src.slice(i + 1)
  if (/^(HOME\b|\{HOME\})/.test(rest)) return
  if (dialect === 'powershell' && /^(env:USERPROFILE\b|\{env:USERPROFILE\}|args\b)/i.test(rest)) return
  if (/^[@*]/.test(rest) || /^argv\b/.test(rest) || /^args\b/.test(rest)) return
  if (rest.startsWith('(')) out.push('command substitution')
  else out.push(`variable $${rest.match(/^\{?([\w:]+)/)?.[1] ?? ''}`)
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/
const ASSIGN_HEAD = /^[A-Za-z_][A-Za-z0-9_]*=$/ // NAME= right before a quote: NAME="~/x" keeps the ~ literal
const PASSTHRU = new Set(['"$@"', '$@', '$*', '"$*"', '$argv', '@args', '$args'])

export interface Invocation {
  env: Record<string, string>
  flags: string[]
  problems: string[]
  claude: boolean // the command run is `claude`
}

/** `[env] [A=B …] [command|exec|noglob|&] claude [flags…] ["$@"]` → env + flags. */
export function parseInvocation(words: Word[]): Invocation {
  const env: Record<string, string> = {}
  const problems: string[] = []
  let k = 0
  const skip = new Set(['env', 'command', 'exec', 'noglob', 'builtin', '&', 'nocorrect'])
  while (k < words.length) {
    const w = words[k]
    const m = w.value.match(ASSIGN)
    if (skip.has(w.value)) k++
    else if (m) {
      env[m[1]] = m[2]
      for (const d of w.dynamic) problems.push(`${m[1]}: ${d}`)
      k++
    } else break
  }
  const cmd = words[k]?.value ?? ''
  const claude = /(^|[/\\])claude(\.exe|\.cmd|\.ps1)?$/i.test(cmd)
  const flags: string[] = []
  for (const w of words.slice(k + 1)) {
    if (w.dynamic.includes('__op__')) break
    if (PASSTHRU.has(w.value) || w.value === '$@' || w.value === '@args') continue
    flags.push(w.value)
  }
  return { env, flags, problems, claude }
}

interface Body {
  env: Record<string, string>
  flags: string[]
  problems: string[]
  invokesClaude: boolean
}

/** Statements of a function body (any dialect): exports/sets plus the claude invocation. */
function parseBody(lines: string[], dialect: Dialect): Body {
  const env: Record<string, string> = {}
  const problems: string[] = []
  let flags: string[] = []
  let invokesClaude = false
  const bare = new Set<string>() // NAME=value statements without export: claude does not get them
  for (const raw of lines) {
    const line = raw.trim().replace(/^[({]\s*/, '').replace(/\s*[)}]$/, '')
    if (!line || line.startsWith('#')) continue
    const statements = splitStatements(shellWords(line, dialect))
    for (let words of statements) {
      // `then claude`, `do …`, `else …`, `{ …`, a case pattern `yolo) …`: the command comes after
      while (words.length > 1 && (STMT_HEADS.has(words[0].value) || /^[^=]*\)$/.test(words[0].value))) words = words.slice(1)
      if (!words.length) continue
      const head = words[0].value
      const ps = dialect === 'powershell' ? head.match(/^\$env:([A-Za-z_]\w*)(=?)(.*)$/i) : null
      if (ps) {
        // $env:NAME = "value"  |  $env:NAME="value"
        const w = ps[2] ? (ps[3] ? shellWords(ps[3], 'powershell')[0] : words[1]) : words[1]?.value === '=' ? words[2] : undefined
        if (w) {
          env[ps[1]] = w.value
          for (const d of w.dynamic) problems.push(`${ps[1]}: ${d}`)
        }
        continue
      }
      if (head === 'unset' || head === 'local' || head === 'unalias' || head === 'Remove-Item' || head === 'return') continue
      if (head === 'export') {
        for (const w of words.slice(1)) {
          const m = w.value.match(ASSIGN)
          if (m) {
            env[m[1]] = m[2]
            for (const d of w.dynamic) problems.push(`${m[1]}: ${d}`)
          }
          bare.delete(m ? m[1] : w.value)
        }
        continue
      }
      if (dialect === 'fish' && head === 'set') {
        const rest = words.slice(1).filter((w) => !w.value.startsWith('-'))
        const isExport = words.slice(1).some((w) => /^-\w*x/.test(w.value) || w.value === '--export')
        if (rest.length >= 2 && isExport) {
          env[rest[0].value] = rest.slice(1).map((w) => w.value).join(' ')
          for (const w of rest.slice(1)) for (const d of w.dynamic) problems.push(`${rest[0].value}: ${d}`)
        }
        continue
      }
      const inv = parseInvocation(words)
      if (inv.claude) {
        if (invokesClaude) problems.push('runs claude more than once; which one is the launcher is unclear')
        invokesClaude = true
        Object.assign(env, inv.env)
        flags = inv.flags
        problems.push(...inv.problems)
      } else if (Object.keys(inv.env).length && words.every((w) => ASSIGN.test(w.value))) {
        Object.assign(env, inv.env) // bare assignment: recorded, but claude only sees it when exported
        for (const k of Object.keys(inv.env)) bare.add(k)
        problems.push(...inv.problems)
      }
    }
  }
  if (dialect === 'sh') for (const k of bare) problems.push(`${k}: set without export, so claude does not get it`)
  return { env, flags, problems, invokesClaude }
}

const STMT_HEADS = new Set(['then', 'do', 'else', '{', '(', '!'])

function splitStatements(words: Word[]): Word[][] {
  const out: Word[][] = [[]]
  for (const w of words) {
    if (w.dynamic.includes('__op__')) out.push([])
    else out[out.length - 1].push(w)
  }
  return out
}

function definition(file: string, startLine: number, endLine: number, kind: RcDefinition['kind'], name: string, lines: string[], b: Body): RcDefinition {
  const env = { ...b.env }
  const configDir = env.CLAUDE_CONFIG_DIR ?? null
  delete env.CLAUDE_CONFIG_DIR
  return { file, line: startLine, endLine, kind, name, text: lines.join('\n'), configDir, env, flags: b.flags, problems: b.problems }
}

export function dialectOf(file: string): Dialect {
  if (/\.fish$/i.test(file)) return 'fish'
  if (/\.ps1$/i.test(file)) return 'powershell'
  return 'sh'
}

/**
 * Claude-related definitions in one rc file: aliases/functions that run `claude` or set CLAUDE_CONFIG_DIR, top-level
 * exports of CLAUDE_CONFIG_DIR, the skill's block (one entry per command it defines) and the app's PATH line.
 */
export function parseRc(file: string, text: string, dialect: Dialect = dialectOf(file)): RcDefinition[] {
  const raw = text.split(/\r?\n/)
  const lines = logicalLines(raw, dialect)
  const out: RcDefinition[] = []
  let inSkill = false
  const def = (from: number, to: number, kind: RcDefinition['kind'], name: string, b: Body) => {
    if (!b.invokesClaude && (kind === 'alias' || kind === 'function' || kind === 'skill-block')) b.problems.push(NOT_A_LAUNCHER)
    return definition(file, lines[from].start + 1, lines[to].end + 1, kind, name, raw.slice(lines[from].start, lines[to].end + 1), b)
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].text
    const t = line.trim()
    if (t === SKILL_BEGIN) {
      inSkill = true
      continue
    }
    if (t === SKILL_END) {
      inSkill = false
      continue
    }
    if (t.includes(PATH_MARKER) && !t.startsWith('#')) {
      out.push({ file, line: lines[i].start + 1, endLine: lines[i].end + 1, kind: 'path-line', name: 'PATH', text: raw[lines[i].start], configDir: null, env: {}, flags: [], problems: [] })
      continue
    }
    if (!t || t.startsWith('#')) continue

    // --- aliases
    let m: RegExpMatchArray | null
    if (dialect === 'sh' && (m = t.match(/^alias\s+(?:--\s+)?([^=\s]+)=(.*)$/))) {
      const body = shellWords(m[2])[0]?.value ?? ''
      const b = parseBody([body], 'sh')
      if (b.invokesClaude || 'CLAUDE_CONFIG_DIR' in b.env) out.push(def(i, i, inSkill ? 'skill-block' : 'alias', m[1], b))
      continue
    }
    if (dialect === 'fish' && (m = t.match(/^alias\s+([^=\s]+)(?:=|\s+)(.*)$/))) {
      const body = shellWords(m[2], 'fish')[0]?.value ?? ''
      const b = parseBody([body], 'fish')
      if (b.invokesClaude || 'CLAUDE_CONFIG_DIR' in b.env) out.push(def(i, i, 'alias', m[1], b))
      continue
    }
    if (dialect === 'powershell' && (m = t.match(/^(?:Set-Alias|New-Alias)\s+(?:-Name\s+)?(\S+)\s+(?:-Value\s+)?(\S+)/i))) {
      const target = m[2].replace(/^['"]|['"]$/g, '')
      if (/(^|[/\\])claude(\.exe|\.cmd|\.ps1)?$/i.test(target)) out.push(def(i, i, 'alias', m[1], { env: {}, flags: [], problems: [], invokesClaude: true }))
      continue
    }

    // --- functions
    const fn =
      dialect === 'sh'
        ? t.match(/^(?:function\s+)?([A-Za-z_][\w.-]*)\s*\(\)\s*(\{|\()?(.*)$/) ?? t.match(/^function\s+([A-Za-z_][\w.-]*)\s*(\{)(.*)$/)
        : dialect === 'powershell'
          ? t.match(/^function\s+([A-Za-z_][\w.-]*)\s*(\{)?(.*)$/i)
          : t.match(/^function\s+([A-Za-z_][\w.-]*)(.*)$/)
    if (fn) {
      const name = fn[1]
      let end = i
      const bodyLines: string[] = []
      let unsure = false
      if (dialect === 'fish') {
        // `end` closes the innermost block (if/for/while/switch/begin), so count them.
        const after = (fn[2] ?? '').replace(/^\s*(--?\S+\s+\S+\s*)*/, '')
        let depth = 1
        const take = (stmt: string) => {
          if (/^(if|for|while|switch|begin|function)\b/.test(stmt)) depth++
          if (stmt === 'end') depth--
          if (depth > 0 && stmt) bodyLines.push(stmt)
        }
        for (const p of after.split(';').map((x) => x.trim())) take(p)
        while (depth > 0 && end + 1 < lines.length) {
          end++
          for (const p of lines[end].text.split(';').map((x) => x.trim())) if (depth > 0) take(p)
        }
        unsure = depth > 0
      } else {
        let depth = 0
        const scan: Scan = { opener: null, caseDepth: 0 }
        unsure = true
        for (let j = i; j < lines.length; j++) {
          const s = j === i ? (fn[2] ?? '') + (fn[3] ?? '') : lines[j].text
          depth += braceDelta(s, scan)
          bodyLines.push(j === i ? (fn[3] ?? '') : lines[j].text)
          end = j
          if (depth <= 0 && (j > i || /[})]\s*;?\s*$/.test(s))) {
            unsure = depth < 0 || scan.caseDepth !== 0
            break
          }
        }
      }
      const b = parseBody(bodyLines, dialect)
      if (unsure) b.problems.push('could not tell where this function ends; left as is')
      if (b.invokesClaude || 'CLAUDE_CONFIG_DIR' in b.env) out.push(def(i, end, inSkill ? 'skill-block' : 'function', name, b))
      i = end
      continue
    }

    // --- top-level CLAUDE_CONFIG_DIR exports (an old hand-made setup that leaks into every shell)
    if (!inSkill && /CLAUDE_CONFIG_DIR\s*=/.test(t) && /^(export\s+|set\s+-\w*x\w*\s+|\$env:)/i.test(t)) {
      const b = dialect === 'powershell' ? parseBody([t], 'powershell') : parseBody([t.replace(/^set\s+-\w+\s+CLAUDE_CONFIG_DIR\s+/, 'export CLAUDE_CONFIG_DIR=')], 'sh')
      out.push(def(i, i, 'export', 'CLAUDE_CONFIG_DIR', b))
    }
  }
  return out
}

/** One shell statement line as the shell reads it: `\`-newline continuations joined, here-document bodies skipped. */
interface LogicalLine {
  text: string
  start: number // first physical line (0-based)
  end: number // last physical line, including a here-document body
}

function logicalLines(raw: string[], dialect: Dialect): LogicalLine[] {
  const out: LogicalLine[] = []
  for (let i = 0; i < raw.length; i++) {
    const start = i
    let text = raw[i]
    if (dialect !== 'powershell') {
      while (i + 1 < raw.length && !text.trim().startsWith('#') && /(^|[^\\])(\\\\)*\\$/.test(text)) text = text.slice(0, -1) + raw[++i]
      for (const m of text.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/g)) {
        while (i + 1 < raw.length && raw[++i].trim() !== m[2]) {
          // here-document body: not shell code
        }
      }
    }
    out.push({ text, start, end: i })
  }
  return out
}

/** Which bracket closes the function body, and whether we are inside `case … esac` (whose `)` close patterns). */
interface Scan {
  opener: '{' | '(' | null
  caseDepth: number
}

function braceDelta(s: string, scan: Scan): number {
  let d = 0
  let q: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '\\' && q === '"') i++
      else if (c === q) q = null
      continue
    }
    if (c === '\\') {
      i++
      continue
    }
    const wordStart = i === 0 || /[\s;&|(]/.test(s[i - 1])
    if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) break
    if (wordStart && /^case\b/.test(s.slice(i))) scan.caseDepth++
    else if (wordStart && /^esac\b/.test(s.slice(i))) scan.caseDepth = Math.max(0, scan.caseDepth - 1)
    if (c === "'" || c === '"') q = c
    else if (c === '{' || c === '(') {
      scan.opener ??= c
      if (c === scan.opener && !(c === '(' && scan.caseDepth)) d++
    } else if ((c === '}' && scan.opener === '{') || (c === ')' && scan.opener === '(' && !scan.caseDepth)) d--
  }
  return d
}
