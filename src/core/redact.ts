// Masks secrets before anything leaves the server. Redaction is on by default and there is no "reveal".

export const MASK = '••••••'

const SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|apikey|private[-_]?key|credential|auth|oauth|cookie|session[-_]?key|custom[-_]?headers|^userid$|^machineid$)/i
// Keys whose values are hidden but whose names are kept, e.g. MCP server env vars and headers.
const MASK_VALUES = /^(env|headers)$/i
// Keys hidden completely, names included (account details).
const MASK_ALL = /^(oauthAccount|primaryApiKey|customApiKeyResponses)$/i
// Command-line flags whose value is a secret: --api-key X, --token=X, -p X is not covered on purpose (too broad).
const SECRET_FLAG = /^--?[\w-]*(key|token|secret|password|passwd|auth|credential)[\w-]*$/i
// Keys that look secret but are harmless flags or counters.
const SAFE_KEY = /^(hasTrustDialogAccepted|autoUpdates|authorUrl|.*(Count|At|Cache|Shown|Seen|Dismissed|Enabled|Disabled|Complete|Completed|Status)|.*-auth-status)$/i

const SECRET_TEXT: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // Anthropic/OpenAI style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth access tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

// From the user's settings: extra text patterns to mask, and env names whose values may be shown.
let extraText: RegExp[] = []
let safeEnv = new Set<string>()

/** Applies the privacy settings. Built-in rules always stay on; these can only add masking (or unmask named env vars). */
export function configureRedaction(opts: { textPatterns: string[]; safeEnvNames: string[] }) {
  extraText = opts.textPatterns.flatMap((p) => {
    try {
      return [new RegExp(p, 'g')]
    } catch {
      return []
    }
  })
  safeEnv = new Set(opts.safeEnvNames)
}

export function redactText(text: string): string {
  // A flag starts a word: "--api-key X" is masked, "Re-authenticate the" is not.
  let out = text.replace(/(^|\s)(--?[\w-]*(?:key|token|secret|password|passwd|auth|credential)[\w-]*)(=|\s+)(?!-)(\S+)/gi, `$1$2$3${MASK}`)
  for (const re of SECRET_TEXT) {
    out = out.replace(re, (m, bearer?: string) => (typeof bearer === 'string' && /^Bearer/i.test(bearer) ? bearer + MASK : MASK))
  }
  for (const re of extraText) out = out.replace(re, MASK)
  return out
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key) && !SAFE_KEY.test(key)
}

/** Masks the value after a secret-looking flag in an argument list: ["--api-key", "X"] → ["--api-key", MASK]. */
function redactArgs(args: unknown[]): unknown[] {
  return args.map((a, i) => {
    const prev = args[i - 1]
    if (typeof a === 'string' && typeof prev === 'string' && SECRET_FLAG.test(prev) && !a.startsWith('-')) return MASK
    return redactJson(a)
  })
}

export function redactJson(value: unknown, key = ''): unknown {
  if (key && MASK_ALL.test(key) && value != null) return MASK
  if (key === 'args' && Array.isArray(value)) return redactArgs(value)
  if (key && MASK_VALUES.test(key) && value != null) {
    if (typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, key.toLowerCase() === 'env' && safeEnv.has(k) && typeof v === 'string' ? redactText(v) : MASK]),
      )
    }
    return MASK
  }
  if (key && isSecretKey(key) && (typeof value === 'string' || typeof value === 'number')) return MASK
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map((v) => redactJson(v))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJson(v, k)]))
  }
  return value
}
