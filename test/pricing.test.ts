import { describe, expect, it } from 'vitest'
import { baseModel, replyCost } from '../src/core/pricing.js'

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }

describe('pricing', () => {
  it('normalizes model ids from every platform', () => {
    expect(baseModel('claude-opus-4-5-20251101')).toBe('claude-opus-4-5')
    expect(baseModel('claude-opus-4-5@20251101')).toBe('claude-opus-4-5')
    expect(baseModel('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('claude-haiku-4-5')
    expect(baseModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5')
  })

  it('prices each kind of token at its own rate', () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 / $8 cache writes (5 min / 1 h), per million
    expect(replyCost('claude-opus-5-5', { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6 })).toBeCloseTo(4 + 20 + 0.2 + 5 + 8, 9)
    expect(replyCost('claude-sonnet-5-5', { ...zero, cacheRead: 1e6 })).toBeCloseTo(0.1, 9)
  })

  it('uses the large-prompt rate for Claude Haiku 5.5 above 100K tokens', () => {
    expect(replyCost('claude-haiku-5-5', { ...zero, input: 100_000, output: 1e6 })).toBeCloseTo(0.01 + 0.5, 9)
    expect(replyCost('claude-haiku-5-5', { ...zero, input: 100_001, output: 1e6 })).toBeCloseTo(100_001 * 0.5e-6 + 2.5, 9)
  })

  it('returns null for a model without a known price', () => {
    expect(replyCost('some-other-model', { ...zero, output: 10 })).toBeNull()
  })
})
