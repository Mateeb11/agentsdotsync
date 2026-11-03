import { describe, expect, it } from 'vitest'
import { RecoveryWordsError, WrongSecretError, openBlob, sealBlob } from '../src/core/sync/crypto.js'
import { memoryKeyStore } from '../src/core/sync/keychain.js'
import {
  type KeyFileStorage,
  KeysMissingError,
  PASSPHRASE_FILE,
  RECOVERY_FILE,
  changePassphrase,
  checkConfirmWords,
  newRecoveryKey,
  pickConfirmIndexes,
  setupEncryption,
  unlockFromDevice,
  unlockWithPassphrase,
  unlockWithRecovery,
} from '../src/core/sync/keys.js'

const FAST = { N: 1024 } // tests only; the default is 2^17

function memStorage(): KeyFileStorage & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>()
  return {
    files,
    async get(name) {
      return files.get(name) ?? null
    },
    async replace(name, bytes) {
      files.set(name, Buffer.from(bytes))
    },
  }
}

describe('keys', () => {
  it('sets up encryption: both wraps written, key in keychain', async () => {
    const storage = memStorage()
    const store = memoryKeyStore()
    const { dataKey, recoveryWords, keyCheck } = await setupEncryption(storage, 'pass one', store, 'f1', FAST)
    expect(recoveryWords).toHaveLength(24)
    const pass = JSON.parse(storage.files.get(PASSPHRASE_FILE)!.toString())
    const rec = JSON.parse(storage.files.get(RECOVERY_FILE)!.toString())
    expect(pass).toMatchObject({ v: 1, kdf: 'scrypt', keyCheck })
    expect(rec).toMatchObject({ v: 1, kdf: 'hkdf', keyCheck })
    expect(JSON.stringify(pass) + JSON.stringify(rec)).not.toContain(dataKey.toString('base64'))
    expect((await store.loadKey('f1'))!.equals(dataKey)).toBe(true)
    expect(await store.loadKey('other')).toBeNull()
  })

  it('unlocks a new device with the passphrase or recovery words', async () => {
    const storage = memStorage()
    const { dataKey, recoveryWords } = await setupEncryption(storage, 'pass one', memoryKeyStore(), 'f1', FAST)

    const dev2 = memoryKeyStore()
    expect(await unlockFromDevice(dev2, 'f1')).toBeNull()
    await expect(unlockWithPassphrase(storage, 'wrong', dev2, 'f1')).rejects.toBeInstanceOf(WrongSecretError)
    expect(dev2.size()).toBe(0)
    expect((await unlockWithPassphrase(storage, 'pass one', dev2, 'f1')).equals(dataKey)).toBe(true)
    expect((await unlockFromDevice(dev2, 'f1', storage))!.equals(dataKey)).toBe(true)

    const dev3 = memoryKeyStore()
    const typo = [...recoveryWords]
    typo[3] = 'notaword'
    await expect(unlockWithRecovery(storage, typo, dev3, 'f1')).rejects.toBeInstanceOf(RecoveryWordsError)
    expect((await unlockWithRecovery(storage, recoveryWords.join(' '), dev3, 'f1')).equals(dataKey)).toBe(true)
    expect((await dev3.loadKey('f1'))!.equals(dataKey)).toBe(true)
  })

  it('reports missing key files and ignores a stale device key', async () => {
    const empty = memStorage()
    await expect(unlockWithPassphrase(empty, 'x', memoryKeyStore(), 'f1')).rejects.toBeInstanceOf(KeysMissingError)
    const storage = memStorage()
    const dev = memoryKeyStore()
    await setupEncryption(storage, 'a', dev, 'f1', FAST)
    // folder started over with a new key: the old device key no longer matches
    await setupEncryption(storage, 'b', memoryKeyStore(), 'f1', FAST)
    expect(await unlockFromDevice(dev, 'f1', storage)).toBeNull()
    expect(await unlockFromDevice(dev, 'f1')).not.toBeNull()
  })

  it('changing the passphrase re-wraps only: blobs stay readable, old passphrase stops working', async () => {
    const storage = memStorage()
    const { dataKey, recoveryWords } = await setupEncryption(storage, 'old pass', memoryKeyStore(), 'f1', FAST)
    const blob = sealBlob('session line', dataKey)
    const recoveryBefore = storage.files.get(RECOVERY_FILE)
    await changePassphrase(storage, dataKey, 'new pass', FAST)
    await expect(unlockWithPassphrase(storage, 'old pass', memoryKeyStore(), 'f1')).rejects.toBeInstanceOf(WrongSecretError)
    const k = await unlockWithPassphrase(storage, 'new pass', memoryKeyStore(), 'f1')
    expect(openBlob(blob, k).toString()).toBe('session line')
    expect(storage.files.get(RECOVERY_FILE)).toBe(recoveryBefore)
    expect((await unlockWithRecovery(storage, recoveryWords, memoryKeyStore(), 'f1')).equals(dataKey)).toBe(true)
  })

  it('a new recovery key invalidates the old words', async () => {
    const storage = memStorage()
    const { dataKey, recoveryWords } = await setupEncryption(storage, 'p', memoryKeyStore(), 'f1', FAST)
    const fresh = await newRecoveryKey(storage, dataKey)
    expect(fresh).not.toEqual(recoveryWords)
    await expect(unlockWithRecovery(storage, recoveryWords, memoryKeyStore(), 'f1')).rejects.toBeInstanceOf(WrongSecretError)
    expect((await unlockWithRecovery(storage, fresh, memoryKeyStore(), 'f1')).equals(dataKey)).toBe(true)
    expect((await unlockWithPassphrase(storage, 'p', memoryKeyStore(), 'f1')).equals(dataKey)).toBe(true)
  })

  it('confirm words: 3 distinct positions, checked leniently for case and spaces', () => {
    for (let i = 0; i < 50; i++) {
      const idx = pickConfirmIndexes()
      expect(idx).toHaveLength(3)
      expect(new Set(idx).size).toBe(3)
      for (const n of idx) expect(n >= 0 && n < 24).toBe(true)
    }
    const words = Array.from({ length: 24 }, (_, i) => ['apple', 'banana', 'cherry'][i % 3]!)
    expect(checkConfirmWords(words, [{ index: 0, word: ' Apple ' }, { index: 4, word: 'banana' }])).toEqual({ ok: true, wrong: [] })
    expect(checkConfirmWords(words, [{ index: 0, word: 'apple' }, { index: 5, word: 'banana' }])).toEqual({ ok: false, wrong: [5] })
    expect(checkConfirmWords(words, [{ index: 30, word: 'apple' }])).toEqual({ ok: false, wrong: [30] })
    expect(checkConfirmWords(words, []).ok).toBe(false)
  })
})

describe('memoryKeyStore', () => {
  it('saves, loads copies, deletes', async () => {
    const s = memoryKeyStore()
    const k = Buffer.alloc(32, 7)
    await s.saveKey('f', k)
    k.fill(0)
    expect((await s.loadKey('f'))!.equals(Buffer.alloc(32, 7))).toBe(true)
    expect(await s.deleteKey('f')).toBe(true)
    expect(await s.deleteKey('f')).toBe(false)
    expect(await s.loadKey('f')).toBeNull()
  })
})
