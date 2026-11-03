import type { Provider } from '../../provider.js'
import { classify, isSecretPath } from './classify.js'
import { detectClaudeProfiles } from './profiles.js'

export const claudeProvider: Provider = {
  id: 'claude',
  displayName: 'Claude Code',
  detectProfiles: () => detectClaudeProfiles(),
  classify,
  isSecretPath,
}
