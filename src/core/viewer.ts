// Turns one file into something safe to show in the UI: redacted, size-limited, typed by content.

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { looksBinary, readHead } from './fs-readonly.js'
import { parseFrontmatter } from './markdown.js'
import { redactJson, redactText } from './redact.js'

const TEXT_LIMIT = 512 * 1024
const JSON_LIMIT = 5 * 1024 * 1024
const JSONL_PREVIEW_LINES = 20
const JSONL_LINE_LIMIT = 2000

export type FileView =
  | { kind: 'secret'; size: number }
  | { kind: 'binary'; size: number }
  | { kind: 'json'; size: number; data: unknown }
  | { kind: 'markdown'; size: number; text: string; frontmatter: Record<string, string>; truncated: boolean }
  | { kind: 'text'; size: number; text: string; truncated: boolean }
  | { kind: 'jsonl'; size: number; lines: number; types: Record<string, number>; preview: unknown[] }

export async function viewFile(file: string, isSecret: boolean): Promise<FileView> {
  const { size } = await stat(file)
  if (isSecret) return { kind: 'secret', size }
  if (await looksBinary(file)) return { kind: 'binary', size }
  const ext = path.extname(file).toLowerCase()

  if (ext === '.jsonl') return viewJsonl(file, size)

  if (ext === '.json' && size <= JSON_LIMIT) {
    const { text } = await readHead(file, JSON_LIMIT)
    try {
      return { kind: 'json', size, data: redactJson(JSON.parse(text)) }
    } catch {
      // not valid JSON (e.g. being written right now): fall through to text
    }
  }

  const { text, truncated } = await readHead(file, TEXT_LIMIT)
  if (ext === '.md' || ext === '.mdx') {
    const doc = parseFrontmatter(redactText(text))
    return { kind: 'markdown', size, text: doc.body, frontmatter: doc.frontmatter, truncated }
  }
  return { kind: 'text', size, text: redactText(text), truncated }
}

async function viewJsonl(file: string, size: number): Promise<FileView> {
  const types: Record<string, number> = {}
  const preview: unknown[] = []
  let lines = 0
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    lines++
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      types['(unreadable line)'] = (types['(unreadable line)'] ?? 0) + 1
      continue
    }
    const t = obj && typeof obj === 'object' && 'type' in obj ? String((obj as { type: unknown }).type) : '(no type)'
    types[t] = (types[t] ?? 0) + 1
    if (preview.length < JSONL_PREVIEW_LINES) {
      preview.push(line.length > JSONL_LINE_LIMIT ? redactText(line.slice(0, JSONL_LINE_LIMIT)) + ' …' : redactJson(obj))
    }
  }
  return { kind: 'jsonl', size, lines, types, preview }
}
