// How a profile reaches Claude: a Claude subscription login, an API key, Vertex AI, Bedrock, Foundry or a gateway.
// Decided from setting *names* (CLAUDE_CODE_USE_VERTEX…) and the non-secret plan fields of the signed-in account.
// The login token, email and ids are never read. Only the region value is read, because it holds no secret.

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AccountView, Profile, ProviderId, TokenCounts } from '../../provider.js'

type Json = Record<string, unknown>

async function readJson(file: string): Promise<Json | null> {
  try {
    const v = JSON.parse(await readFile(file, 'utf8'))
    return v && typeof v === 'object' ? (v as Json) : null
  } catch {
    return null
  }
}

const LABEL: Record<ProviderId, string> = {
  subscription: 'Claude subscription',
  'api-key': 'Anthropic API key',
  vertex: 'Google Vertex AI',
  bedrock: 'Amazon Bedrock',
  foundry: 'Microsoft Foundry',
  gateway: 'A custom gateway',
  unknown: 'Not known',
}

const PLAN: Record<string, string> = {
  claude_max: 'Claude Max',
  claude_pro: 'Claude Pro',
  claude_team: 'Claude Team',
  claude_enterprise: 'Claude Enterprise',
}

const on = (v: unknown) => v !== undefined && v !== null && !/^(0|false|no|)$/i.test(String(v).trim())

/** Env settings for this profile: settings.json, settings.local.json, and the claude-profiles registry launcher. */
async function profileEnv(profile: Profile): Promise<Record<string, unknown>> {
  const env: Record<string, unknown> = {}
  const reg = await readJson(path.join(os.homedir(), '.claude-profiles.json'))
  for (const p of ((reg?.profiles ?? []) as { config_dir?: string; env?: Json }[])) {
    const dir = p.config_dir?.replace(/^~(?=$|\/)/, os.homedir())
    if (dir && path.resolve(dir) === profile.root) Object.assign(env, p.env ?? {})
  }
  for (const f of ['settings.json', 'settings.local.json']) Object.assign(env, ((await readJson(path.join(profile.root, f)))?.env ?? {}) as Json)
  return env
}

export async function readAccount(profile: Profile, via30d: TokenCounts['via']): Promise<AccountView> {
  const env = await profileEnv(profile)
  const settings = { ...((await readJson(path.join(profile.root, 'settings.json'))) ?? {}), ...((await readJson(path.join(profile.root, 'settings.local.json'))) ?? {}) }
  const app = profile.appStateFile ? ((await readJson(profile.appStateFile)) ?? {}) : {}
  const account = (app.oauthAccount && typeof app.oauthAccount === 'object' ? app.oauthAccount : null) as Json | null

  // Same order Claude Code uses: a third-party platform switch wins over a key, a key over the login.
  let provider: ProviderId = 'unknown'
  if (on(env.CLAUDE_CODE_USE_VERTEX)) provider = 'vertex'
  else if (on(env.CLAUDE_CODE_USE_BEDROCK)) provider = 'bedrock'
  else if (on(env.CLAUDE_CODE_USE_FOUNDRY)) provider = 'foundry'
  else if (env.ANTHROPIC_BASE_URL) provider = 'gateway'
  else if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || settings.apiKeyHelper || app.primaryApiKey) provider = 'api-key'
  else if (account) provider = 'subscription'

  // Nothing in the files, but the conversations say who answered (e.g. the provider is set in the shell).
  if (provider === 'unknown' || provider === 'subscription') {
    const total = via30d.anthropic + via30d.vertex + via30d.other
    if (total && via30d.vertex / total > 0.5) provider = 'vertex'
  }

  const region = provider === 'vertex' ? env.CLOUD_ML_REGION : provider === 'bedrock' ? (env.AWS_REGION ?? env.AWS_DEFAULT_REGION) : undefined
  const orgType = typeof account?.organizationType === 'string' ? account.organizationType : null
  return {
    provider,
    providerLabel: LABEL[provider],
    region: typeof region === 'string' && /^[\w-]{1,40}$/.test(region) ? region : null,
    hasPlanLimits: provider === 'subscription',
    signedIn: !!account,
    plan: orgType ? (PLAN[orgType] ?? orgType.replace(/_/g, ' ')) : null,
    role: typeof account?.organizationRole === 'string' ? account.organizationRole : null,
    via30d,
  }
}
