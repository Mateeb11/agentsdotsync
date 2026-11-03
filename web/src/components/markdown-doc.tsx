import { useState } from 'react'
import { Markdown } from '@/components/markdown'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'

/** A Markdown file: its front matter (e.g. a skill's name and description) as a table, then the rendered body. */
export function MarkdownDoc({ text, frontmatter, truncated }: { text: string; frontmatter: Record<string, string>; truncated?: boolean }) {
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered')
  const meta = Object.entries(frontmatter)
  const source = meta.length ? `---\n${meta.map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n${text}` : text
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Tabs value={mode} onValueChange={(v) => setMode(v as 'rendered' | 'source')}>
          <TabsList>
            <TabsTrigger value="rendered">Rendered</TabsTrigger>
            <TabsTrigger value="source">Source</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      {mode === 'source' ? (
        <pre className="rounded-lg bg-muted/60 p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">{source}</pre>
      ) : (
        <>
          {meta.length > 0 && (
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 rounded-lg border bg-muted/30 p-3 text-sm">
              {meta.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="font-medium text-muted-foreground">{k}</dt>
                  <dd className="break-words">{v || '—'}</dd>
                </div>
              ))}
            </dl>
          )}
          <Markdown>{text}</Markdown>
        </>
      )}
      {truncated && <p className="text-xs text-muted-foreground">Showing the first 512 KB.</p>}
    </div>
  )
}
