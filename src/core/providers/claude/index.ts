import type { Provider } from '../../provider.js'
import { classify, isSecretPath } from './classify.js'
import { liveSessions } from './live.js'
import { detectClaudeProfiles } from './profiles.js'
import { listSessions, readSession, searchSessions } from './sessions.js'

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
}
