// A provider knows how one AI coding agent (Claude Code, later Codex, Gemini…) lays out its files.
// Everything the UI shows goes through this interface, so new agents plug in without UI changes.

export type Category = 'config' | 'sessions' | 'rebuildable' | 'machine' | 'secret' | 'unknown'

export interface Profile {
  id: string // stable id used in URLs, e.g. "default" or "claude-work"
  name: string // human label
  root: string // the agent's folder, e.g. ~/.claude
  appStateFile: string | null // e.g. ~/.claude.json; null when the agent has none
  isDefault: boolean
}

export interface Provider {
  id: string
  displayName: string
  detectProfiles(): Promise<Profile[]>
  /** Category of a path relative to the profile root ("" = the root itself). */
  classify(relPath: string, isDir: boolean): Category
  /** Relative paths (or basename patterns) whose contents must never be read. */
  isSecretPath(relPath: string): boolean
}

const providers = new Map<string, Provider>()

export function registerProvider(p: Provider) {
  providers.set(p.id, p)
}

export function getProvider(id: string): Provider | undefined {
  return providers.get(id)
}

export function listProviders(): Provider[] {
  return [...providers.values()]
}
