/** An agent's own conversation page. */
export const sessionAgentPath = (dir: string, sessionId: string, agentId: string) => `/sessions/${encodeURIComponent(dir)}/${sessionId}/agents/${encodeURIComponent(agentId)}`

/** The session's Agents tab, optionally with an agent selected (and centered). */
export const sessionAgentsTab = (dir: string, sessionId: string, agentId?: string | null) =>
  `/sessions/${encodeURIComponent(dir)}/${sessionId}?tab=agents${agentId ? `&agent=${encodeURIComponent(agentId)}` : ''}`
