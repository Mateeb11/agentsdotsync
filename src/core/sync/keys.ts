// Key setup and unlock over the sync folder: keys/passphrase.json and keys/recovery.json hold the data key wrapped
// by the passphrase and by the recovery words; each set-up device also keeps the key in its keychain.

import { randomInt } from 'node:crypto'
import {
  type RecoveryWrap,
  type ScryptOptions,
  type ScryptWrap,
  keyCheck,
  matchesKeyCheck,
  newDataKey,
  newRecoveryWords,
  normalizeRecoveryWords,
  unwrapWithPassphrase,
  unwrapWithRecovery,
  wrapWithPassphrase,
  wrapWithRecovery,
} from './crypto.js'
import type { KeyStore } from './keychain.js'

/** The bit of the storage adapter key handling needs. `get` resolves null when the file doesn't exist. */
export interface KeyFileStorage {
  get(name: string): Promise<Uint8Array | null>
  replace(name: string, bytes: Uint8Array): Promise<void>
}

export const PASSPHRASE_FILE = 'keys/passphrase.json'
export const RECOVERY_FILE = 'keys/recovery.json'

export type PassphraseFile = ScryptWrap & { keyCheck: string }
export type RecoveryFile = RecoveryWrap & { keyCheck: string }

export class KeysMissingError extends Error {
  constructor(file: string) {
    super(`Encryption keys are missing from the sync folder (${file}).`)
    this.name = 'KeysMissingError'
  }
}

async function readJson<T>(storage: KeyFileStorage, name: string): Promise<T> {
  const bytes = await storage.get(name)
  if (!bytes) throw new KeysMissingError(name)
  return JSON.parse(Buffer.from(bytes).toString('utf8')) as T
}

async function writeJson(storage: KeyFileStorage, name: string, data: unknown): Promise<void> {
  await storage.replace(name, Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8'))
}

/** Create a data key, write both wraps, save it in this device's keychain. Show `recoveryWords` once. */
export async function setupEncryption(storage: KeyFileStorage, passphrase: string, keyStore: KeyStore, folderId: string, opts: ScryptOptions = {}) {
  const dataKey = newDataKey()
  const check = keyCheck(dataKey)
  const recoveryWords = newRecoveryWords()
  const pass: PassphraseFile = { ...(await wrapWithPassphrase(dataKey, passphrase, opts)), keyCheck: check }
  const rec: RecoveryFile = { ...wrapWithRecovery(dataKey, recoveryWords), keyCheck: check }
  await writeJson(storage, PASSPHRASE_FILE, pass)
  await writeJson(storage, RECOVERY_FILE, rec)
  await keyStore.saveKey(folderId, dataKey)
  return { dataKey, recoveryWords, keyCheck: check }
}

/** Throws WrongSecretError for a wrong passphrase, KeysMissingError if the folder has no passphrase wrap. */
export async function unlockWithPassphrase(storage: KeyFileStorage, passphrase: string, keyStore: KeyStore, folderId: string): Promise<Buffer> {
  const dataKey = await unwrapWithPassphrase(await readJson<PassphraseFile>(storage, PASSPHRASE_FILE), passphrase)
  await keyStore.saveKey(folderId, dataKey)
  return dataKey
}

/** Throws RecoveryWordsError (typo / checksum) or WrongSecretError (words of another key). */
export async function unlockWithRecovery(storage: KeyFileStorage, words: string | string[], keyStore: KeyStore, folderId: string): Promise<Buffer> {
  const dataKey = unwrapWithRecovery(await readJson<RecoveryFile>(storage, RECOVERY_FILE), words)
  await keyStore.saveKey(folderId, dataKey)
  return dataKey
}

/**
 * The key this device saved earlier, or null. With `storage`, a saved key that no longer matches the folder's
 * keys (the folder was started over) is treated as absent.
 */
export async function unlockFromDevice(keyStore: KeyStore, folderId: string, storage?: KeyFileStorage): Promise<Buffer | null> {
  const dataKey = await keyStore.loadKey(folderId)
  if (!dataKey || dataKey.length !== 32) return null
  if (storage) {
    const bytes = await storage.get(PASSPHRASE_FILE)
    if (bytes) {
      const file = JSON.parse(Buffer.from(bytes).toString('utf8')) as Partial<PassphraseFile>
      if (file.keyCheck && !matchesKeyCheck(dataKey, file.keyCheck)) return null
    }
  }
  return dataKey
}

/** Re-wrap the data key with a new passphrase. Blobs stay as they are; the old passphrase stops working. */
export async function changePassphrase(storage: KeyFileStorage, dataKey: Uint8Array, newPassphrase: string, opts: ScryptOptions = {}): Promise<void> {
  const pass: PassphraseFile = { ...(await wrapWithPassphrase(dataKey, newPassphrase, opts)), keyCheck: keyCheck(dataKey) }
  await writeJson(storage, PASSPHRASE_FILE, pass)
}

/** Replace the recovery wrap with a new one; the old words stop working. Returns the new words (show once). */
export async function newRecoveryKey(storage: KeyFileStorage, dataKey: Uint8Array): Promise<string[]> {
  const words = newRecoveryWords()
  const rec: RecoveryFile = { ...wrapWithRecovery(dataKey, words), keyCheck: keyCheck(dataKey) }
  await writeJson(storage, RECOVERY_FILE, rec)
  return words
}

/** `count` distinct random word positions (0-based, sorted) for the user to type back. */
export function pickConfirmIndexes(count = 3, total = 24): number[] {
  const picked = new Set<number>()
  while (picked.size < Math.min(count, total)) picked.add(randomInt(total))
  return [...picked].sort((a, b) => a - b)
}

/** Check typed-back words. Returns the positions that were wrong (empty = all correct). */
export function checkConfirmWords(words: string[], answers: { index: number; word: string }[]): { ok: boolean; wrong: number[] } {
  const wrong = answers
    .filter(({ index, word }) => {
      const typed = normalizeRecoveryWords(word)
      return typed.length !== 1 || typed[0] !== words[index]?.toLowerCase()
    })
    .map((a) => a.index)
  return { ok: answers.length > 0 && wrong.length === 0, wrong }
}
