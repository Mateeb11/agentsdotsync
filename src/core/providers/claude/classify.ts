// Sorts every path in a Claude Code folder into a category.
// Phase 1 shows these as badges; Phase 2 uses them as the sync rules.

import type { Category } from '../../provider.js'

const SECRET_FILES = /(^|\/)(\.credentials\.json|[^/]+\.key|[^/]*\.env|\.env\.[\w.-]+|auth\.json|oauth_creds\.json)$/

// The status line's usage cache: plan-limit percentages and reset times only (see usage.ts), not a secret.
const USAGE_CACHE = /(^|\/)usage-cache\.env$/

let extraSecretFiles: RegExp[] = []

/** Extra secret file patterns from the user's settings, on top of the built-in ones. */
export function configureSecretFiles(patterns: string[]) {
  extraSecretFiles = patterns.flatMap((p) => {
    try {
      return [new RegExp(p)]
    } catch {
      return []
    }
  })
}

export function isSecretPath(rel: string): boolean {
  return (SECRET_FILES.test(rel) && !USAGE_CACHE.test(rel)) || extraSecretFiles.some((re) => re.test(rel))
}

const CONFIG_TOP = new Set([
  'settings.json',
  'settings.local.json',
  'CLAUDE.md',
  'keybindings.json',
  'skills',
  'agents',
  'commands',
  'output-styles',
  'hooks',
  'statusline-command.sh',
  '.claude.json',
])

const MACHINE_TOP = new Set([
  'sessions',
  'session-env',
  'shell-snapshots',
  'file-history',
  'ide',
  'chrome',
  'cache',
  'debug',
  'statsig',
  'todos',
  'tasks',
  'jobs',
  'state',
  'paste-cache',
  'backups',
  'downloads',
  'telemetry',
  'feedback',
  'daemon',
  'external-repos',
])

export function classify(rel: string, isDir: boolean): Category {
  const p = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!p) return 'unknown'
  if (isSecretPath(p)) return 'secret'
  const [top, ...rest] = p.split('/')

  if (/\.(tmp|lock|log)$/.test(p) || /\.tmp\.[\w.]+$/.test(p) || /^daemon/.test(top) || top.startsWith('.last-') || top === '.DS_Store') {
    return 'machine'
  }
  if (top === 'projects') {
    // projects/<dir>/<id>.jsonl, projects/<dir>/memory/…, and sub-agent transcripts under projects/<dir>/<id>/…
    return 'sessions'
  }
  if (top === 'plans' || top === 'history.jsonl') return 'sessions'
  if (USAGE_CACHE.test(p)) return 'machine' // each machine fetches its own plan usage
  if (top === 'plugins') {
    if (rest.length === 0) return isDir ? 'rebuildable' : 'unknown'
    return rest[0] === 'installed_plugins.json' || rest[0] === 'known_marketplaces.json' ? 'config' : 'rebuildable'
  }
  if (CONFIG_TOP.has(top)) return 'config'
  // Your own scripts next to the settings (status line, usage refresh, MCP sync…) are part of your setup.
  if (rest.length === 0 && !isDir && /\.(sh|zsh|bash|py|js|mjs)$/.test(top)) return 'config'
  if (MACHINE_TOP.has(top) || /-cache\.json$|^stats-cache\.json$|^mcp-needs-auth-cache\.json$/.test(top) || /\.bak(-[\w-]+)?$/.test(top)) {
    return 'machine'
  }
  return 'unknown'
}
