import type { Provider } from '../../provider.js'
import { agentsDashboard, readAgentConversation, readSessionAgents } from './agents.js'
import { readAppState } from './appstate.js'
import { sessionCommandCosts } from './commands.js'
import { classify, isSecretPath } from './classify.js'
import { readConfig } from './config.js'
import { listMemory, readHistory } from './history.js'
import { liveSessions } from './live.js'
import { listPlans, readPlan } from './plans.js'
import { detectClaudeProfiles } from './profiles.js'
import { listSessions, readSession, searchSessions } from './sessions.js'
import { listSkills } from './skills.js'
import { readUsage } from './usage.js'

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
  readPlan,
  readConfig,
  readAppState,
  readHistory,
  listMemory,
  readUsage,
  readSessionAgents: (profile, dir, id) => readSessionAgents(profile, dir, id),
  readAgentConversation: (profile, dir, id, agentId) => readAgentConversation(profile, dir, id, agentId),
  agentsDashboard: (profile, period) => agentsDashboard(profile, period),
  sessionCommands: (profile, dir, id) => sessionCommandCosts(profile, dir, id),
}
