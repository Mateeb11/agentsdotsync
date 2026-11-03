import type { Provider } from '../../provider.js'
import { classify, isSecretPath } from './classify.js'
import { liveSessions } from './live.js'
import { listPlans } from './plans.js'
import { detectClaudeProfiles } from './profiles.js'
import { listSessions, readSession, searchSessions } from './sessions.js'
import { listSkills } from './skills.js'

export const claudeProvider: Provider = {
  id: 'claude',
  displayName: 'Claude Code',
  detectProfiles: () => detectClaudeProfiles(),
  classify,
  isSecretPath,
  listSessions,
  readSession,
  searchSessions,
  liveSessions,
  listSkills,
  listPlans,
}
