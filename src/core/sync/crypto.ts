// Encryption for cloud sync: the data key, its wraps (passphrase, recovery words), sealed blobs and hidden names.
// Node's own crypto + zlib only. See the plan's "Encryption and keys" section.

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { brotliCompressSync, brotliDecompressSync, constants as zc } from 'node:zlib'
import { WORDLIST } from './wordlist.js'

export type Bytes = Uint8Array

const MAGIC_ENC = Buffer.from('ADS1')
const MAGIC_PLAIN = Buffer.from('ADS0')
const NONCE = 12
const TAG = 16
const KEY_LEN = 32

// ---------- errors ----------

export type BlobErrorCode = 'tampered' | 'truncated' | 'needs-key' | 'bad-magic'

export class BlobError extends Error {
  constructor(readonly code: BlobErrorCode, message: string) {
    super(message)
    this.name = 'BlobError'
  }
}

/** The passphrase or recovery words don't open this wrap. */
export class WrongSecretError extends Error {
  constructor(message = 'That passphrase or recovery key is not right.') {
    super(message)
    this.name = 'WrongSecretError'
  }
}

/** Recovery words that can't be a recovery key (count, unknown word, checksum). */
export class RecoveryWordsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecoveryWordsError'
  }
}

// ---------- keys ----------

/** A fresh 32-byte data key. */
export function newDataKey(): Buffer {
  return randomBytes(KEY_LEN)
}

function hkdf(ikm: Bytes, info: string, salt: Bytes = Buffer.alloc(0)): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, KEY_LEN))
}

interface SubKeys { encKey: Buffer; nameKey: Buffer; checkKey: Buffer }
const subKeyCache = new WeakMap<Bytes, SubKeys>()

/** Subkeys derived from the data key with HKDF-SHA256 (cached per key object). */
export function subKeys(dataKey: Bytes): SubKeys {
  if (dataKey.length !== KEY_LEN) throw new Error(`Data key must be ${KEY_LEN} bytes`)
  let s = subKeyCache.get(dataKey)
  if (!s) {
    s = { encKey: hkdf(dataKey, 'ads-enc-v1'), nameKey: hkdf(dataKey, 'ads-name-v1'), checkKey: hkdf(dataKey, 'ads-check-v1') }
    subKeyCache.set(dataKey, s)
  }
  return s
}

/** A value that identifies the data key without revealing it, so a device can confirm it holds the right key. */
export function keyCheck(dataKey: Bytes): string {
  return createHmac('sha256', subKeys(dataKey).checkKey).update('agentsdotsync key check v1').digest('hex')
}

/** Constant-time comparison of a data key against a stored keyCheck value. */
export function matchesKeyCheck(dataKey: Bytes, check: string): boolean {
  const a = Buffer.from(keyCheck(dataKey), 'hex')
  const b = Buffer.from(check, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

// ---------- blobs ----------

const toBuf = (content: Bytes | string): Buffer => (typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content.buffer, content.byteOffset, content.byteLength))

function compress(data: Buffer): Buffer {
  return brotliCompressSync(data, { params: { [zc.BROTLI_PARAM_QUALITY]: 5, [zc.BROTLI_PARAM_SIZE_HINT]: data.length } })
}

function decompress(data: Buffer): Buffer {
  try {
    return brotliDecompressSync(data)
  } catch {
    throw new BlobError('truncated', 'The file is incomplete or damaged.')
  }
}

/**
 * Seal content for storage. With a key: `ADS1` | nonce | AES-256-GCM(brotli(content)) | tag, with the magic as AAD.
 * Without: `ADS0` | brotli(content).
 */
export function sealBlob(content: Bytes | string, key: Bytes | null): Buffer {
  const packed = compress(toBuf(content))
  if (!key) return Buffer.concat([MAGIC_PLAIN, packed])
  const nonce = randomBytes(NONCE)
  const c = createCipheriv('aes-256-gcm', subKeys(key).encKey, nonce)
  c.setAAD(MAGIC_ENC)
  const ct = Buffer.concat([c.update(packed), c.final()])
  return Buffer.concat([MAGIC_ENC, nonce, ct, c.getAuthTag()])
}

/** Reverse of sealBlob. Plain blobs open with or without a key. Throws BlobError. */
export function openBlob(bytes: Bytes, key: Bytes | null): Buffer {
  const buf = toBuf(bytes)
  if (buf.length < 4) throw new BlobError('truncated', 'The file is incomplete.')
  const magic = buf.subarray(0, 4)
  if (magic.equals(MAGIC_PLAIN)) return decompress(buf.subarray(4))
  if (!magic.equals(MAGIC_ENC)) throw new BlobError('bad-magic', 'This is not an AgentsDotSync file.')
  if (!key) throw new BlobError('needs-key', 'This file is encrypted; unlock sync first.')
  if (buf.length < 4 + NONCE + TAG) throw new BlobError('truncated', 'The file is incomplete.')
  const nonce = buf.subarray(4, 4 + NONCE)
  const tag = buf.subarray(buf.length - TAG)
  const d = createDecipheriv('aes-256-gcm', subKeys(key).encKey, nonce)
  d.setAAD(MAGIC_ENC)
  d.setAuthTag(tag)
  let packed: Buffer
  try {
    packed = Buffer.concat([d.update(buf.subarray(4 + NONCE, buf.length - TAG)), d.final()])
  } catch {
    throw new BlobError('tampered', 'The file was changed, damaged, or sealed with a different key.')
  }
  return decompress(packed)
}

/** Storage name for content: HMAC-SHA256(nameKey, content) with a key, SHA-256(content) without (hex). */
export function blobId(content: Bytes | string, key: Bytes | null): string {
  const data = toBuf(content)
  return key ? createHmac('sha256', subKeys(key).nameKey).update(data).digest('hex') : createHash('sha256').update(data).digest('hex')
}

/** Hide a name (path, session id) the same way as blobId; a domain prefix keeps it apart from content ids. */
export function nameId(text: string, key: Bytes | null): string {
  return blobId(`ads-name\0${text}`, key)
}

// ---------- wraps ----------

export interface ScryptWrap {
  v: 1
  kdf: 'scrypt'
  N: number
  r: number
  p: number
  salt: string
  nonce: string
  ct: string
  tag: string
  createdAt: string
}

export interface RecoveryWrap {
  v: 1
  kdf: 'hkdf'
  salt: string
  nonce: string
  ct: string
  tag: string
  createdAt: string
}

export type KeyWrap = ScryptWrap | RecoveryWrap

const SCRYPT_N = 131072
const SCRYPT_R = 8
const SCRYPT_P = 1

function scryptKey(passphrase: string, salt: Bytes, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // scrypt needs 128 * N * r bytes; leave headroom.
    scrypt(passphrase.normalize('NFKC'), salt, KEY_LEN, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

function aad(kdf: string): Buffer {
  return Buffer.from(`ads-wrap-v1:${kdf}`)
}

function seal(wrapKey: Bytes, kdf: string, dataKey: Bytes) {
  const nonce = randomBytes(NONCE)
  const c = createCipheriv('aes-256-gcm', wrapKey, nonce)
  c.setAAD(aad(kdf))
  const ct = Buffer.concat([c.update(dataKey), c.final()])
  return { nonce: nonce.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') }
}

function unseal(wrapKey: Bytes, wrap: KeyWrap): Buffer {
  try {
    const d = createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(wrap.nonce, 'base64'))
    d.setAAD(aad(wrap.kdf))
    d.setAuthTag(Buffer.from(wrap.tag, 'base64'))
    const key = Buffer.concat([d.update(Buffer.from(wrap.ct, 'base64')), d.final()])
    if (key.length !== KEY_LEN) throw new Error('bad length')
    return key
  } catch {
    throw new WrongSecretError()
  }
}

/** Internal knobs; tests pass a small N to stay fast. The default is always 2^17. */
export interface ScryptOptions { N?: number }

export async function wrapWithPassphrase(dataKey: Bytes, passphrase: string, opts: ScryptOptions = {}): Promise<ScryptWrap> {
  if (!passphrase) throw new Error('A passphrase is required')
  const N = opts.N ?? SCRYPT_N
  const salt = randomBytes(16)
  const wrapKey = await scryptKey(passphrase, salt, N, SCRYPT_R, SCRYPT_P)
  return { v: 1, kdf: 'scrypt', N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString('base64'), ...seal(wrapKey, 'scrypt', dataKey), createdAt: new Date().toISOString() }
}

export async function unwrapWithPassphrase(wrap: ScryptWrap, passphrase: string): Promise<Buffer> {
  if (wrap?.v !== 1 || wrap.kdf !== 'scrypt') throw new Error('Unknown passphrase wrap format')
  // Refuse absurd parameters from a file someone else could edit.
  if (!Number.isInteger(wrap.N) || wrap.N < 2 || wrap.N > 2 ** 20 || (wrap.N & (wrap.N - 1)) !== 0 || wrap.r < 1 || wrap.r > 32 || wrap.p < 1 || wrap.p > 16) {
    throw new Error('Passphrase wrap has unsupported parameters')
  }
  const wrapKey = await scryptKey(passphrase, Buffer.from(wrap.salt, 'base64'), wrap.N, wrap.r, wrap.p)
  return unseal(wrapKey, wrap)
}

// ---------- recovery words (BIP-39: 256-bit entropy + 8-bit checksum = 24 words) ----------

const WORD_INDEX = new Map(WORDLIST.map((w, i) => [w, i]))

function wordsFromEntropy(entropy: Bytes): string[] {
  const checksum = createHash('sha256').update(entropy).digest()[0]!
  let bits = ''
  for (const b of entropy) bits += b.toString(2).padStart(8, '0')
  bits += checksum.toString(2).padStart(8, '0')
  const words: string[] = []
  for (let i = 0; i < bits.length; i += 11) words.push(WORDLIST[parseInt(bits.slice(i, i + 11), 2)]!)
  return words
}

/** 24 fresh recovery words (256 random bits). */
export function newRecoveryWords(): string[] {
  return wordsFromEntropy(randomBytes(32))
}

/** Split typed/pasted words: any case, spaces, commas, newlines, and "1." style numbering are fine. */
export function normalizeRecoveryWords(words: string | string[]): string[] {
  const text = Array.isArray(words) ? words.join(' ') : words
  return text
    .toLowerCase()
    .split(/[\s,;]+/)
    .map((w) => w.replace(/^\d+[.)]?/, ''))
    .filter(Boolean)
}

function lookupWord(word: string): number | undefined {
  const exact = WORD_INDEX.get(word)
  if (exact !== undefined) return exact
  // BIP-39 words are unique in their first 4 letters, so a 4+ letter prefix is enough.
  if (word.length >= 4) {
    const hits = WORDLIST.filter((w) => w.startsWith(word))
    if (hits.length === 1) return WORD_INDEX.get(hits[0]!)
  }
  return undefined
}

/** The 32 bytes of entropy behind recovery words. Throws RecoveryWordsError naming the problem. */
export function recoveryWordsToKey(words: string | string[]): Buffer {
  const list = normalizeRecoveryWords(words)
  if (list.length !== 24) throw new RecoveryWordsError(`A recovery key has 24 words; this has ${list.length}.`)
  let bits = ''
  list.forEach((w, i) => {
    const idx = lookupWord(w)
    if (idx === undefined) throw new RecoveryWordsError(`Word ${i + 1} ("${w}") is not a recovery-key word. Check the spelling.`)
    bits += idx.toString(2).padStart(11, '0')
  })
  const entropy = Buffer.alloc(32)
  for (let i = 0; i < 32; i++) entropy[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2)
  const checksum = parseInt(bits.slice(256, 264), 2)
  if (createHash('sha256').update(entropy).digest()[0] !== checksum) {
    throw new RecoveryWordsError('These words don\'t form a valid recovery key: one word is wrong or two are swapped.')
  }
  return entropy
}

function recoveryWrapKey(words: string | string[], salt: Bytes): Buffer {
  return hkdf(recoveryWordsToKey(words), 'ads-recovery-wrap-v1', salt)
}

export function wrapWithRecovery(dataKey: Bytes, words: string | string[]): RecoveryWrap {
  const salt = randomBytes(16)
  return { v: 1, kdf: 'hkdf', salt: salt.toString('base64'), ...seal(recoveryWrapKey(words, salt), 'hkdf', dataKey), createdAt: new Date().toISOString() }
}

/** Throws RecoveryWordsError for malformed words, WrongSecretError for valid words of another key. */
export function unwrapWithRecovery(wrap: RecoveryWrap, words: string | string[]): Buffer {
  if (wrap?.v !== 1 || wrap.kdf !== 'hkdf') throw new Error('Unknown recovery wrap format')
  return unseal(recoveryWrapKey(words, Buffer.from(wrap.salt, 'base64')), wrap)
}
