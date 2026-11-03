// Where a set-up device keeps the data key: the system keychain (macOS Keychain, Windows Credential Manager,
// Secret Service on Linux) via @napi-rs/keyring. Injectable so tests never touch the real keychain.

export const KEYCHAIN_SERVICE = 'agentsdotsync'

export interface KeyStore {
  saveKey(folderId: string, key: Uint8Array): Promise<void>
  loadKey(folderId: string): Promise<Buffer | null>
  /** True if a key was removed. */
  deleteKey(folderId: string): Promise<boolean>
}

export class KeychainUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`The system keychain isn't available on this machine (${cause instanceof Error ? cause.message : String(cause)}). The passphrase will be needed each time.`)
    this.name = 'KeychainUnavailableError'
  }
}

const account = (folderId: string) => `datakey:${folderId}`

/** In-memory store for tests (and as a fallback when there is no keychain). */
export function memoryKeyStore(): KeyStore & { size(): number } {
  const keys = new Map<string, Buffer>()
  return {
    async saveKey(folderId, key) {
      keys.set(account(folderId), Buffer.from(key))
    },
    async loadKey(folderId) {
      const k = keys.get(account(folderId))
      return k ? Buffer.from(k) : null
    },
    async deleteKey(folderId) {
      return keys.delete(account(folderId))
    },
    size: () => keys.size,
  }
}

type KeyringModule = typeof import('@napi-rs/keyring')
let keyringModule: Promise<KeyringModule> | null = null

async function keyring(): Promise<KeyringModule> {
  keyringModule ??= import('@napi-rs/keyring')
  try {
    return await keyringModule
  } catch (err) {
    keyringModule = null
    throw new KeychainUnavailableError(err)
  }
}

/** The system keychain. The key is stored base64-encoded as the entry's password. */
export function systemKeyStore(service = KEYCHAIN_SERVICE): KeyStore {
  const entry = async (folderId: string) => new (await keyring()).AsyncEntry(service, account(folderId))
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      throw err instanceof KeychainUnavailableError ? err : new KeychainUnavailableError(err)
    }
  }
  return {
    saveKey: (folderId, key) => wrap(async () => (await entry(folderId)).setPassword(Buffer.from(key).toString('base64'))),
    loadKey: (folderId) =>
      wrap(async () => {
        const v = await (await entry(folderId)).getPassword()
        return v ? Buffer.from(v, 'base64') : null
      }),
    deleteKey: (folderId) => wrap(async () => (await entry(folderId)).deletePassword()),
  }
}
