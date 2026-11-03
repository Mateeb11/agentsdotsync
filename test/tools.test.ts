import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'

process.env.ADS_CACHE_DIR = mkdtempSync(path.join(os.tmpdir(), 'ads-cache-'))

it('counts tool calls once, matches failures to their call, and groups MCP tools by server', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'ads-tools-'))
  const root = path.join(home, '.claude')
  const dir = path.join(root, 'projects', '-tmp-demo')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'used-one': { command: 'x' }, 'never-called': { command: 'y' } } }))
  const id = '33333333-3333-3333-3333-333333333333'
  const now = new Date().toISOString()
  const toolUse = (uuid: string, msgId: string, blocks: object[]) =>
    JSON.stringify({ type: 'assistant', uuid, sessionId: id, cwd: '/tmp/demo', timestamp: now, message: { id: msgId, role: 'assistant', model: 'claude-opus-5-5', content: blocks } })
  const result = (uuid: string, toolId: string, isError: boolean) =>
    JSON.stringify({ type: 'user', uuid, sessionId: id, cwd: '/tmp/demo', timestamp: now, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'x', is_error: isError }] } })
  writeFileSync(
    path.join(dir, `${id}.jsonl`),
    [
      toolUse('a', 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'false' } }]),
      toolUse('a2', 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'false' } }]), // the same call written twice
      result('r1', 't1', true),
      toolUse('b', 'm2', [{ type: 'tool_use', id: 't2', name: 'mcp__used-one__do_thing', input: {} }]),
      result('r2', 't2', false),
    ].join('\n') + '\n',
  )
  const PORT = 4992
  const app = createApp({ port: PORT, key: 'k', profileDirs: [root] })
  const get = async (url: string) => (await app.request(url, { headers: { host: `127.0.0.1:${PORT}`, cookie: `ads_key_${PORT}=k` } })).json()

  const d = await get(`/api/claude/default/sessions/-tmp-demo/${id}`)
  expect(d.tools.map((t: { name: string; calls: number; errors: number }) => [t.name, t.calls, t.errors])).toEqual([
    ['Bash', 1, 1],
    ['mcp__used-one__do_thing', 1, 0],
  ])

  const u = await get('/api/claude/default/usage')
  expect(u.tools).toEqual([expect.objectContaining({ name: 'Bash', calls: 1, errors: 1 })])
  expect(u.mcp).toEqual([expect.objectContaining({ name: 'used-one', calls: 1, errors: 0, tools: 1 })])
  expect(u.mcpUnused).toEqual([{ name: 'never-called', scope: 'user', project: null }])
})
