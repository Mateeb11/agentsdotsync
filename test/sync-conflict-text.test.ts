// Conflicts carry each version's redacted text for small text files, so the Sync page can show a line diff.
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONFLICT_TEXT_LIMIT, conflictText } from '../src/core/sync/apply.js'
import { MemoryStorage } from '../src/core/sync/memory.js'
import { MASK } from '../src/core/redact.js'
import { FOLDER, device, makeHomeA, makeHomeB, sync, write } from './sync-m5-harness.js'

const GH_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
const API_KEY = 'sk-ant-PLANTED0123456789abcdef'

describe('conflict text', () => {
  const storage = new MemoryStorage()
  const A = device('a', 'aaaaaaaaaa', storage, makeHomeA)
  const B = device('b', 'bbbbbbbbbb', storage, makeHomeB)
  const both = (rel: string, a: string | Buffer, b: string | Buffer) => {
    write(path.join(A.home, '.claude', rel), a as string)
    write(path.join(B.home, '.claude', rel), b as string)
  }

  it('config conflicts carry redacted text; large and binary files carry none', async () => {
    await A.engine.setupCloud({ folder: FOLDER, encrypt: true, passphrase: 'pw' })
    await B.engine.unlock({ folder: FOLDER, passphrase: 'pw' })
    write(path.join(A.home, '.claude', 'skills', 'hello', 'big.md'), 'x\n')
    write(path.join(A.home, '.claude', 'skills', 'hello', 'icon.bin'), 'v0')
    await sync(A)
    await sync(B)

    both(
      'settings.json',
      JSON.stringify({ model: 'opus', env: { ANTHROPIC_API_KEY: API_KEY }, theme: 'dark' }),
      JSON.stringify({ model: 'sonnet', env: { ANTHROPIC_API_KEY: API_KEY }, theme: 'dark' }),
    )
    both('CLAUDE.md', `# Rules\nToken: ${GH_TOKEN}\nedited on A\n`, `# Rules\nToken: ${GH_TOKEN}\nedited on B\n`)
    both('skills/hello/big.md', 'a'.repeat(CONFLICT_TEXT_LIMIT + 10), 'b'.repeat(CONFLICT_TEXT_LIMIT + 10))
    both('skills/hello/icon.bin', Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x01]), Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x02]))
    await sync(A)
    const { preview } = await sync(B)
    const byName = Object.fromEntries(preview.conflicts.map((c) => [c.name, c]))
    expect(Object.keys(byName).sort()).toEqual(['CLAUDE.md', 'settings.json', 'skills/hello/big.md', 'skills/hello/icon.bin'])

    const settings = byName['settings.json']!.options
    expect(settings.map((o) => typeof o.text)).toEqual(['string', 'string'])
    const local = settings.find((o) => o.source === 'local')!.text!
    const remote = settings.find((o) => o.source === 'aaaaaaaaaa')!.text!
    expect(local).toContain('"model": "sonnet"')
    expect(remote).toContain('"model": "opus"')
    expect(remote).toContain(`"ANTHROPIC_API_KEY": "${MASK}"`)

    const md = byName['CLAUDE.md']!.options
    expect(md.find((o) => o.source === 'aaaaaaaaaa')!.text).toBe(`# Rules\nToken: ${MASK}\nedited on A\n`)

    // planted secrets never reach the preview
    const json = JSON.stringify(preview)
    expect(json).not.toContain(API_KEY)
    expect(json).not.toContain(GH_TOKEN)

    for (const name of ['skills/hello/big.md', 'skills/hello/icon.bin']) for (const o of byName[name]!.options) expect(o.text, name).toBeUndefined()
  })

  it('conflictText: secret files, binary and oversized content give no text', () => {
    expect(conflictText('.credentials.json', Buffer.from('{"a":1}'))).toBeNull()
    expect(conflictText('x.bin', Buffer.from([0xc3, 0x28]))).toBeNull()
    expect(conflictText('x.txt', Buffer.from('a\0b'))).toBeNull()
    expect(conflictText('x.md', Buffer.alloc(CONFLICT_TEXT_LIMIT + 1, 0x61))).toBeNull()
    expect(conflictText('x.md', Buffer.from(`key ${API_KEY}`))).toBe(`key ${MASK}`)
  })
})
