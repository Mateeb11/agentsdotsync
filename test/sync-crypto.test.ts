import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  BlobError,
  RecoveryWordsError,
  WrongSecretError,
  blobId,
  keyCheck,
  matchesKeyCheck,
  nameId,
  newDataKey,
  newRecoveryWords,
  openBlob,
  recoveryWordsToKey,
  sealBlob,
  unwrapWithPassphrase,
  unwrapWithRecovery,
  wrapWithPassphrase,
  wrapWithRecovery,
} from '../src/core/sync/crypto.js'
import { WORDLIST } from '../src/core/sync/wordlist.js'

const FAST = { N: 1024 }

function blobCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    if (err instanceof BlobError) return err.code
    throw err
  }
  return undefined
}

describe('wordlist', () => {
  it('is the BIP-39 English list', () => {
    expect(WORDLIST).toHaveLength(2048)
    expect(new Set(WORDLIST).size).toBe(2048)
    const sha = createHash('sha256').update(WORDLIST.join('\n') + '\n').digest('hex')
    expect(sha).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda')
    // unique in the first 4 letters, which the prefix lookup relies on
    expect(new Set(WORDLIST.map((w) => w.slice(0, 4))).size).toBe(2048)
  })
})

describe('blobs', () => {
  const key = newDataKey()

  it('round-trips plain and encrypted content, including empty and 5 MB', () => {
    const big = randomBytes(5 * 1024 * 1024)
    for (const content of [Buffer.from('hello world'), Buffer.alloc(0), big]) {
      const plain = sealBlob(content, null)
      expect(plain.subarray(0, 4).toString()).toBe('ADS0')
      expect(openBlob(plain, null).equals(content)).toBe(true)
      expect(openBlob(plain, key).equals(content)).toBe(true)
      const enc = sealBlob(content, key)
      expect(enc.subarray(0, 4).toString()).toBe('ADS1')
      expect(openBlob(enc, key).equals(content)).toBe(true)
    }
    expect(openBlob(sealBlob('text ✓', key), key).toString('utf8')).toBe('text ✓')
  })

  it('uses a fresh nonce each time', () => {
    expect(sealBlob('same', key).equals(sealBlob('same', key))).toBe(false)
  })

  it('rejects wrong key, tampering, truncation, missing key and unknown files', () => {
    const enc = sealBlob('secret session', key)
    expect(blobCode(() => openBlob(enc, newDataKey()))).toBe('tampered')
    for (const at of [0, 5, 20, enc.length - 1]) {
      const bad = Buffer.from(enc)
      bad[at]! ^= 1
      expect(blobCode(() => openBlob(bad, key))).toBe(at === 0 ? 'bad-magic' : 'tampered')
    }
    expect(blobCode(() => openBlob(enc.subarray(0, enc.length - 3), key))).toBe('tampered')
    expect(blobCode(() => openBlob(enc.subarray(0, 10), key))).toBe('truncated')
    expect(blobCode(() => openBlob(enc.subarray(0, 2), key))).toBe('truncated')
    expect(blobCode(() => openBlob(enc, null))).toBe('needs-key')
    expect(blobCode(() => openBlob(Buffer.from('{"json":true}'), key))).toBe('bad-magic')
    const plain = sealBlob(randomBytes(4096), null)
    expect(blobCode(() => openBlob(plain.subarray(0, plain.length - 100), null))).toBe('truncated')
  })

  it('names blobs stably, differently per mode and per key', () => {
    const other = newDataKey()
    expect(blobId('abc', key)).toBe(blobId(Buffer.from('abc'), key))
    expect(blobId('abc', null)).toBe(createHash('sha256').update('abc').digest('hex'))
    expect(blobId('abc', key)).not.toBe(blobId('abc', null))
    expect(blobId('abc', key)).not.toBe(blobId('abc', other))
    expect(blobId('abc', key)).toMatch(/^[0-9a-f]{64}$/)
    expect(nameId('-Users-me-proj/123.jsonl', key)).toBe(nameId('-Users-me-proj/123.jsonl', key))
    expect(nameId('x', key)).not.toBe(nameId('x', other))
    expect(nameId('x', key)).not.toBe(blobId('x', key))
  })

  it('key check identifies the key', () => {
    const other = newDataKey()
    expect(keyCheck(key)).toBe(keyCheck(Buffer.from(key)))
    expect(matchesKeyCheck(key, keyCheck(key))).toBe(true)
    expect(matchesKeyCheck(other, keyCheck(key))).toBe(false)
  })
})

describe('passphrase wrap', () => {
  it('defaults to scrypt N=2^17 and round-trips', async () => {
    const key = newDataKey()
    const wrap = await wrapWithPassphrase(key, 'correct horse')
    expect(wrap).toMatchObject({ v: 1, kdf: 'scrypt', N: 131072, r: 8, p: 1 })
    expect(JSON.parse(JSON.stringify(wrap))).toEqual(wrap)
    expect((await unwrapWithPassphrase(wrap, 'correct horse')).equals(key)).toBe(true)
  })

  it('rejects a wrong passphrase and edited wraps', async () => {
    const key = newDataKey()
    const wrap = await wrapWithPassphrase(key, 'pw', FAST)
    await expect(unwrapWithPassphrase(wrap, 'pW')).rejects.toBeInstanceOf(WrongSecretError)
    const ct = Buffer.from(wrap.ct, 'base64')
    ct[0]! ^= 1
    await expect(unwrapWithPassphrase({ ...wrap, ct: ct.toString('base64') }, 'pw')).rejects.toBeInstanceOf(WrongSecretError)
    await expect(unwrapWithPassphrase({ ...wrap, N: 2 ** 30 }, 'pw')).rejects.toThrow(/unsupported/)
  })
})

describe('recovery words', () => {
  it('makes 24 list words that decode back', () => {
    const words = newRecoveryWords()
    expect(words).toHaveLength(24)
    for (const w of words) expect(WORDLIST).toContain(w)
    const entropy = recoveryWordsToKey(words)
    expect(entropy).toHaveLength(32)
    expect(recoveryWordsToKey(`  ${words.join('\n').toUpperCase()} `).equals(entropy)).toBe(true)
    expect(recoveryWordsToKey(words.map((w) => w.slice(0, 4))).equals(entropy)).toBe(true)
  })

  it('matches the BIP-39 test vector', () => {
    const words = 'abandon '.repeat(23) + 'art'
    expect(recoveryWordsToKey(words).equals(Buffer.alloc(32))).toBe(true)
    expect(recoveryWordsToKey(Array(23).fill('zoo').concat('vote')).equals(Buffer.alloc(32, 0xff))).toBe(true)
  })

  it('names the problem with bad words', () => {
    const words = newRecoveryWords()
    expect(() => recoveryWordsToKey(words.slice(0, 23))).toThrow(/24 words; this has 23/)
    expect(() => recoveryWordsToKey([...words.slice(0, 5), 'notaword', ...words.slice(6)])).toThrow(/Word 6 \("notaword"\)/)
    // change one word: the checksum catches it (unless it lands on the 1/256 valid case — try until it doesn't)
    let caught = 0
    for (let i = 0; i < 20; i++) {
      const bad = [...words]
      bad[i] = WORDLIST[(WORDLIST.indexOf(bad[i]!) + 1) % 2048]!
      try {
        recoveryWordsToKey(bad)
      } catch (err) {
        expect(err).toBeInstanceOf(RecoveryWordsError)
        caught++
      }
    }
    expect(caught).toBeGreaterThan(15)
    // swapping two words is caught (fixed BIP-39 vector so the 1-in-256 lucky case can't flake)
    const vector = 'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length'.split(' ')
    expect(recoveryWordsToKey(vector).toString('hex')).toBe('68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c')
    const swapped = [...vector]
    ;[swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!]
    expect(() => recoveryWordsToKey(swapped)).toThrow(/two are swapped/)
    expect(() => recoveryWordsToKey('abandon '.repeat(24))).toThrow(RecoveryWordsError)
  })

  it('wraps and unwraps with recovery words', () => {
    const key = newDataKey()
    const words = newRecoveryWords()
    const wrap = wrapWithRecovery(key, words)
    expect(wrap).toMatchObject({ v: 1, kdf: 'hkdf' })
    expect(unwrapWithRecovery(wrap, words.join(' ')).equals(key)).toBe(true)
    expect(() => unwrapWithRecovery(wrap, newRecoveryWords())).toThrow(WrongSecretError)
  })
})
