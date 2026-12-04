// Shared shapes for Phase 3 (profiles). Plan: ~/.claude/plans/phase3-profiles.md
// Core modules, routes and the web UI are built against these; change them only in a backward-compatible way.

export type AccountType = 'claude-ai' | 'api-key' | 'vertex' | 'bedrock'
export type OS = 'darwin' | 'linux' | 'win32'
export type ShareItem = 'skills' | 'agents' | 'commands' | 'CLAUDE.md' | 'settings.local.json' | 'statusline-command.sh'

/**
 * A command run before claude starts (e.g. an MCP sync script carried over from a `claude()` shell wrapper).
 * `run` is stored as written ("$HOME/.claude/sync-mcp-servers.sh"); only a leading $HOME/~ is expanded.
 */
export interface BeforeStartStep {
  run: string
  skipInsideSession: boolean // CLAUDECODE set (started from inside a Claude session) → skipped
  continueOnError: boolean // failure prints a message and claude still starts
  from?: string // where it came from, e.g. "rc:~/.zshrc:79"
}

/** One entry of `~/.claude-profiles.json` (the claude-profiles skill's format; unknown keys are kept on write). */
export interface RegistryProfile {
  name: string // [a-z0-9][a-z0-9-]{0,31}
  command: string // e.g. "claude-work"; never "claude" (the real command is never shadowed)
  config_dir: string // EXACT string used for CLAUDE_CONFIG_DIR (login keychain entry depends on it); "~/.claude" = primary
  skip_permissions: boolean
  env: Record<string, string> // account + model env (no secrets)
  account?: { type: AccountType; project?: string; region?: string; awsProfile?: string } // app field, derived from env when missing
  before_start?: BeforeStartStep[] // overrides the registry-wide list for this profile ([] = none)
  [extra: string]: unknown
}

export interface Registry {
  rc_file?: string
  sync_mcp?: boolean
  shared?: ShareItem[]
  profiles: RegistryProfile[]
  launcher?: 'shims' | 'rc' // app writes "shims"; the skill (unchanged) uses its rc block
  before_start?: BeforeStartStep[] // run before claude for every profile (unless a profile overrides it)
  [extra: string]: unknown
}

/** What exists on disk / in the shell, independent of the registry. */
export interface DetectedSetup {
  folders: { path: string; hasLogin: boolean | null; hasClaudeJson: boolean; sessions: number; sizeBytes: number; lastUsed: number | null; ignored: boolean }[]
  rcDefinitions: {
    file: string
    line: number
    kind: 'alias' | 'function' | 'skill-block' | 'path-line' | 'export' // 'export': a top-level CLAUDE_CONFIG_DIR export
    name: string
    text: string
    configDir: string | null
    env: Record<string, string>
    flags: string[]
    endLine?: number // last line of a multi-line function (= line for one-liners)
    problems?: string[] // why it can't be adopted as-is (other variables, command substitution, quoted ~)
  }[]
  pathCommands: { name: string; path: string; managedByApp: boolean }[] // claude-* commands found on PATH
  realClaude: string | null // resolved path of the real `claude`
  os: OS
}

export type HealthLevel = 'ok' | 'warn' | 'error'
export interface HealthItem {
  level: HealthLevel
  profile: string | null
  code: string // e.g. 'env-in-primary', 'shared-settings', 'broken-link', 'shim-missing', 'not-on-path', 'alias-shadows-shim', 'duplicate-command', 'mcp-drift', 'folder-missing', 'login-missing', 'skill-block-conflict', 'claude-shadowed'
  message: string
  fix?: string // plain instruction or the name of an app action
}

/** One file-system or shell change. Every apply is a list of these, previewed first. */
export type Action =
  | { kind: 'mkdir'; path: string }
  | { kind: 'link'; path: string; target: string; method: 'symlink' | 'junction' | 'copy-in-step' }
  | { kind: 'unlink-to-copy'; path: string; from: string } // stop sharing: keep a separate copy
  | { kind: 'merge-into-shared'; item: ShareItem; from: string; into: string; entries: string[] } // items only in the profile
  | { kind: 'write-file'; path: string; content: string; mode?: number; reason: string; beforeHash?: string | null } // shims, seeded settings.json, registry; beforeHash: sha256 at preview (null = absent), apply refuses if it changed
  | { kind: 'edit-json'; path: string; pointer: string; before: unknown; after: unknown; reason: string } // settings.json / .claude.json MCP part
  | { kind: 'comment-rc-lines'; file: string; lines: number[]; text: string[]; note?: string } // adopt: old alias lines commented out; note e.g. "replaced by ~/.local/bin/claude-work"
  | { kind: 'path-entry'; os: OS; dir: string; how: 'rc-line' | 'user-path' | 'already'; file?: string; line?: string } // rc-line: file + exact line appended
  | { kind: 'copy-session'; from: string; to: string; move: boolean }
  | { kind: 'remove-file'; path: string; reason: string } // only files the app created (shims), e.g. on undo/remove

export interface ChangeSet {
  id: string // plan id; apply requires it
  title: string
  actions: Action[]
  warnings: string[]
  blockedBy: { profile: string; reason: string }[] // e.g. open sessions
  createdAt: number
}

export interface AppliedChange {
  id: string
  title: string
  appliedAt: number
  backupDir: string
  actions: Action[]
  undone: boolean
}

/** What `ads <profile> --check` reports, and what the launcher does. */
export interface LaunchSpec {
  profile: string
  primary: boolean
  configDir: string | null // null for the primary (CLAUDE_CONFIG_DIR unset)
  set: Record<string, string>
  unset: string[]
  args: string[] // e.g. ['--dangerously-skip-permissions']
  claude: string | null // resolved real claude binary
  loginFound: boolean | null
  problems: string[]
  beforeStart?: BeforeStartStep[] // pre-launch steps, in order
  notes?: string[] // informational (--check), not problems
  unexpandable?: boolean // config_dir has a variable the launcher can't expand → refuse to start
}

export interface ProfileView {
  profile: RegistryProfile
  primary: boolean
  managed: boolean // in the registry
  account: { type: AccountType; project?: string; region?: string; awsProfile?: string }
  models: { opus?: string; sonnet?: string; haiku?: string }
  shared: ShareItem[]
  sessions: number
  sizeBytes: number
  lastUsed: number | null
  openSessions: number
  health: HealthItem[]
  backup: { followsYou: boolean; lastBackupAt: string | null; devices: number } | null
}

export interface ProfilesOverview {
  os: OS
  registryPath: string
  registryExists: boolean
  profiles: ProfileView[]
  adoptable: DetectedSetup['rcDefinitions'] // unmanaged setups to offer
  fromOtherDevices: { device: string; profile: RegistryProfile; existsHere: boolean }[]
  health: HealthItem[]
  shimDir: string
  shimDirOnPath: boolean
  lastChange: AppliedChange | null
}
