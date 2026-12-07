// Control-socket handlers for the menu bar actions that do real work: start a profile (in a recent folder or one
// picked in a macOS folder dialog) and pause/resume background sync. The glance host wires these into its handler map.

import path from 'node:path'
import { realExec, type ExecFn } from '../profiles/paths.js'
import { updateSettings } from '../settings.js'
import { sendNotification } from './notify.js'
import { expandHome, launchInTerminal, LaunchError, type LaunchResult } from './terminals.js'
import type { ControlRequest, GlanceSnapshot, TerminalId } from './types.js'

export interface ActionContext {
  service: { current(): GlanceSnapshot | null; refresh(): Promise<GlanceSnapshot>; refreshSoon(): void }
  launch?: typeof launchInTerminal
  /** Runs osascript (folder picker, notifications). Default: the real one. */
  exec?: ExecFn
  settings?: { update(patch: { cloud: { autoSync: boolean } }): Promise<unknown> }
  /** Shows a notification. Default: macOS notification through `exec`. */
  notify?: (message: string) => void | Promise<void>
  log?: (line: string) => void
  /** For a `~` / `~/…` cwd. Default os.homedir(). */
  home?: string
}

type Req<K extends ControlRequest['op']> = Extract<ControlRequest, { op: K }>

/** Starts `profile`'s start command in `cwd` (a leading `~` is the user's home; terminal: the request's, else the
 *  chosen one, else the first found). */
export async function startProfile(ctx: ActionContext, profile: string, requestedCwd: string, terminal?: TerminalId): Promise<LaunchResult> {
  const cwd = expandHome(requestedCwd, ctx.home)
  const s = ctx.service.current() ?? (await ctx.service.refresh())
  const prof = s.profiles.find((x) => x.name === profile)
  if (!prof) throw new Error(`No profile named "${profile}".`)
  const term = terminal ?? s.terminals.chosen ?? s.terminals.available[0]
  if (!term) throw new Error('No terminal app found.')
  if (!s.terminals.available.includes(term)) throw new Error(`${term} is not installed.`)
  let r: LaunchResult
  try {
    r = await (ctx.launch ?? launchInTerminal)({ terminal: term, cwd, command: prof.startCommand, title: `${prof.name} · ${path.basename(cwd)}` })
  } catch (e) {
    throw new Error(e instanceof LaunchError ? e.message : `Could not open ${term}: ${(e as Error).message}`)
  }
  if (r.warning) await notifyVia(ctx, r.warning)
  ctx.log?.(`started ${prof.startCommand} in ${term} (${cwd})${r.warning ? ` (warning: ${r.warning})` : ''}`)
  return r
}

async function notifyVia(ctx: ActionContext, message: string) {
  try {
    await (ctx.notify ?? ((m: string) => sendNotification(m, { exec: ctx.exec })))(message)
  } catch {
    // a notification is best effort
  }
}

// The dialog is shown by System Events so it comes to the front even though we run in the background. A long AppleEvent
// timeout: the default (2 min) would end the dialog while the user is still choosing.
const PICKER_SCRIPT = [
  'on run argv',
  'with timeout of 3600 seconds',
  'tell application "System Events"',
  'activate',
  'set f to choose folder with prompt (item 1 of argv)',
  'end tell',
  'end timeout',
  'return POSIX path of f',
  'end run',
]
// Used when macOS refuses control of System Events (-1743): the dialog from osascript itself.
const PICKER_SCRIPT_PLAIN = ['on run argv', 'tell me to activate', 'return POSIX path of (choose folder with prompt (item 1 of argv))', 'end run']

const CANCELLED = /-128\b|user cancel/i
const NOT_ALLOWED = /-1743\b|not authori[sz]ed/i

/** Asks for a folder. Resolves with its absolute path, or null when the user cancelled. */
export async function chooseFolder(exec: ExecFn, prompt: string): Promise<string | null> {
  const run = (script: string[]) => exec('osascript', [...script.flatMap((l) => ['-e', l]), prompt])
  let r = await run(PICKER_SCRIPT)
  if (r.code !== 0 && NOT_ALLOWED.test(r.stderr + r.stdout)) r = await run(PICKER_SCRIPT_PLAIN)
  if (r.code !== 0) {
    if (CANCELLED.test(r.stderr + r.stdout)) return null
    throw new Error(`Could not show the folder picker: ${(r.stderr || r.stdout).trim().split('\n')[0] || `osascript exited with ${r.code}`}`)
  }
  const p = r.stdout.replace(/\r?\n$/, '')
  if (!path.isAbsolute(p)) throw new Error(`The folder picker returned an unexpected path: ${p.slice(0, 200)}`)
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

const NOT_CONFIGURED = 'Cloud sync is not set up on this Mac. Set it up in AgentsDotSync → Sync first.'

export function actionHandlers(ctx: ActionContext) {
  const exec = ctx.exec ?? realExec
  const update = ctx.settings?.update ?? ((patch) => updateSettings(patch))
  let picking = false

  const setAutoSync = async (on: boolean) => {
    const s = ctx.service.current() ?? (await ctx.service.refresh())
    if (!s.sync.configured) throw new Error(NOT_CONFIGURED)
    await update({ cloud: { autoSync: on } })
    ctx.service.refreshSoon()
    ctx.log?.(`background sync ${on ? 'resumed' : 'paused'}`)
    return { autoSync: on }
  }

  return {
    startClaude: (req: Req<'startClaude'>) => startProfile(ctx, req.profile, req.cwd, req.terminal),

    chooseFolderAndStart: async (req: Req<'chooseFolderAndStart'>): Promise<LaunchResult | { cancelled: true }> => {
      const s = ctx.service.current() ?? (await ctx.service.refresh())
      if (!s.profiles.some((p) => p.name === req.profile)) throw new Error(`No profile named "${req.profile}".`)
      if (picking) throw new Error('A folder picker is already open.')
      picking = true
      let cwd: string | null
      try {
        cwd = await chooseFolder(exec, `Start ${req.profile} in…`)
      } finally {
        picking = false
      }
      if (cwd === null) return { cancelled: true }
      return startProfile(ctx, req.profile, cwd, req.terminal)
    },

    pauseSync: (_req: Req<'pauseSync'>) => setAutoSync(false),
    resumeSync: (_req: Req<'resumeSync'>) => setAutoSync(true),
  }
}
