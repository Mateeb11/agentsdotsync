// In-memory StorageAdapter for tests: same rules as the folder adapter, no disk.

import { checkName, checkPrefix, sameBytes, StorageError, underPrefix, WriteOnceError, type StorageAdapter, type StorageEntry } from './storage.js'

export class MemoryStorage implements StorageAdapter {
  private files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
  private listeners = new Set<() => void>()

  async list(prefix = ''): Promise<StorageEntry[]> {
    const p = checkPrefix(prefix)
    return [...this.files.entries()]
      .filter(([name]) => underPrefix(name, p))
      .map(([name, f]) => ({ name, size: f.bytes.length, mtimeMs: f.mtimeMs }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  async put(name: string, bytes: Uint8Array): Promise<void> {
    checkName(name)
    const existing = this.files.get(name)
    if (existing) {
      if (sameBytes(existing.bytes, bytes)) return
      throw new WriteOnceError(name)
    }
    this.set(name, bytes)
  }

  async get(name: string): Promise<Uint8Array | null> {
    checkName(name)
    const f = this.files.get(name)
    return f ? new Uint8Array(f.bytes) : null
  }

  async replace(name: string, bytes: Uint8Array): Promise<void> {
    checkName(name)
    this.set(name, bytes)
  }

  async remove(name: string): Promise<void> {
    checkName(name)
    if (this.files.delete(name)) this.notify()
  }

  watch(onChange: () => void): () => void {
    this.listeners.add(onChange)
    return () => void this.listeners.delete(onChange)
  }

  async conflictedCopies(): Promise<string[]> {
    return []
  }

  private set(name: string, bytes: Uint8Array) {
    // a file can't also be a folder, like on disk
    for (const other of this.files.keys()) if (other.startsWith(name + '/') || name.startsWith(other + '/')) throw new StorageError(`${name} conflicts with ${other}`)
    this.files.set(name, { bytes: new Uint8Array(bytes), mtimeMs: Date.now() })
    this.notify()
  }

  private notify() {
    for (const fn of this.listeners) queueMicrotask(fn)
  }
}
