// Anthropic list prices in USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
// (checked 2026-11-03). Used for cost *estimates* only: subscriptions are flat-rate, partner platforms
// (Vertex AI, Bedrock) set their own prices (regional endpoints about 10% above global), and discounts are ignored.

export const PRICES_CHECKED = '2026-11-03'

interface Price {
  input: number
  write5m: number
  write1h: number
  read: number
  output: number
}

const p = (input: number, write5m: number, write1h: number, read: number, output: number): Price => ({ input, write5m, write1h, read, output })

const PRICES: Record<string, Price> = {
  'claude-fable-5-1': p(10, 12.5, 20, 0.25, 50),
  'claude-mythos-5-1': p(10, 12.5, 20, 0.25, 50),
  'claude-fable-5': p(10, 12.5, 20, 1, 50),
  'claude-mythos-5': p(10, 12.5, 20, 1, 50),
  'claude-opus-5-5': p(4, 5, 8, 0.2, 20),
  'claude-opus-5': p(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-8': p(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-7': p(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-6': p(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-5': p(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-1': p(15, 18.75, 30, 1.5, 75),
  'claude-opus-4': p(15, 18.75, 30, 1.5, 75),
  'claude-sonnet-5-5': p(2, 2.5, 4, 0.1, 10),
  'claude-sonnet-5': p(2, 2.5, 4, 0.2, 10),
  'claude-sonnet-4-6': p(3, 3.75, 6, 0.3, 15),
  'claude-sonnet-4-5': p(3, 3.75, 6, 0.3, 15),
  'claude-sonnet-4': p(3, 3.75, 6, 0.3, 15),
  'claude-haiku-4-5': p(1, 1.25, 2, 0.1, 5),
}
// Claude Haiku 5.5 is priced by prompt size.
const HAIKU_5_5_SMALL = p(0.1, 0.125, 0.2, 0.01, 0.5)
const HAIKU_5_5_LARGE = p(0.5, 0.625, 1, 0.05, 2.5)
const HAIKU_5_5_LIMIT = 100_000

/** Model ids with a known price, newest families first (suggestions for pinned models). */
export const PRICED_MODELS: string[] = [...Object.keys(PRICES), 'claude-haiku-5-5']

/** "claude-opus-4-5-20251101", "claude-opus-4-5@20251101", "us.anthropic.claude-haiku-4-5", "claude-opus-5-5[1m]" → base id */
export function baseModel(model: string): string {
  return model
    .replace(/^([a-z]{2}\.)?anthropic\./, '')
    .replace(/\[.*\]$/, '')
    .replace(/[@-]\d{8}(-v\d+(:\d+)?)?$/, '')
}

export interface ReplyTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

/** Estimated USD for one reply, or null when the model has no known price. */
export function replyCost(model: string, t: ReplyTokens): number | null {
  const id = baseModel(model)
  const price = id === 'claude-haiku-5-5' ? (t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h > HAIKU_5_5_LIMIT ? HAIKU_5_5_LARGE : HAIKU_5_5_SMALL) : PRICES[id]
  if (!price) return null
  return (t.input * price.input + t.output * price.output + t.cacheRead * price.read + t.cacheWrite5m * price.write5m + t.cacheWrite1h * price.write1h) / 1e6
}

/**
 * Context window in tokens. Claude 4.6+ and every 5.x model have 1M; older models 200K. A "[1m]" suffix means 1M.
 * Settings can lower it (e.g. a smaller auto-compact window), which this can't see.
 */
export function contextWindow(model: string | null): number {
  if (!model) return 1_000_000
  if (/\[1m\]$/.test(model)) return 1_000_000
  const id = baseModel(model)
  const m = id.match(/^claude-[a-z]+-(\d+)(?:-(\d+))?$/)
  if (!m) return 200_000
  const major = Number(m[1])
  const minor = m[2] && m[2].length <= 2 ? Number(m[2]) : 0
  return major >= 5 || (major === 4 && minor >= 6) ? 1_000_000 : 200_000
}
