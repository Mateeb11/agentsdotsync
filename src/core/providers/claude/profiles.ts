// Finds Claude Code profiles on this machine.
// Default profile: ~/.claude with its app state in ~/.claude.json (next to the folder).
// Extra profiles (CLAUDE_CONFIG_DIR layout, e.g. ~/.claude-work): app state is .claude.json inside the folder.

import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Profile } from '../../provider.js'
import { expandConfigDir } from '../../profiles/paths.js'

interface RegistryProfile {
  name: string
  config_dir: string
}

function expandHome(p: string, home: string): string {
  return expandConfigDir(p, home) // ~ and $HOME/${HOME}, as the launcher expands them
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Profile for an explicit folder (used by --profile and tests). */
export function profileFromDir(dir: string, home = os.homedir()): Profile {
  const root = path.resolve(dir)
  const base = path.basename(root)
  // A folder named exactly ".claude" uses the default layout, wherever it is (real home or a test fixture).
  const isDefault = root === path.join(home, '.claude') || base === '.claude'
  const inside = path.join(root, '.claude.json')
  const beside = path.join(path.dirname(root), '.claude.json')
  const appStateFile = existsSync(inside) ? inside : isDefault && existsSync(beside) ? beside : null
  return {
    id: isDefault ? 'default' : base.replace(/^\./, ''),
    name: isDefault ? 'Default' : base.replace(/^\.claude-?/, '') || base,
    root,
    appStateFile,
    isDefault,
  }
}

export async function detectClaudeProfiles(home = os.homedir()): Promise<Profile[]> {
  const dirs = new Set<string>()
  const names = new Map<string, string>()

  // 1. The registry written by the claude-profiles skill, when present.
  try {
    const reg = JSON.parse(await readFile(path.join(home, '.claude-profiles.json'), 'utf8')) as { profiles?: RegistryProfile[] }
    for (const p of reg.profiles ?? []) {
      const dir = path.resolve(expandHome(p.config_dir, home))
      if (isDir(dir)) {
        dirs.add(dir)
        names.set(dir, p.name)
      }
    }
  } catch {
    // no registry: fall back to scanning
  }

  // 2. The default folder and the CLAUDE_CONFIG_DIR of this shell.
  const def = path.join(home, '.claude')
  if (isDir(def)) dirs.add(def)
  const envDir = process.env.CLAUDE_CONFIG_DIR
  if (envDir && isDir(envDir)) dirs.add(path.resolve(expandHome(envDir, home)))

  // 3. Any ~/.claude-<name> folder that looks like a Claude config folder.
  for (const e of await readdir(home, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !/^\.claude-[\w.-]+$/.test(e.name)) continue
    const dir = path.join(home, e.name)
    if (['projects', 'settings.json', '.claude.json'].some((f) => existsSync(path.join(dir, f)))) dirs.add(dir)
  }

  return [...dirs]
    .map((d) => {
      const p = profileFromDir(d, home)
      const label = names.get(d)
      return label ? { ...p, name: label } : p
    })
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
}
