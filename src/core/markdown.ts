// Splits the YAML front matter (--- … ---) from a Markdown file, e.g. a skill's name and description.
// Only simple top-level "key: value" pairs and indented/folded continuation lines are read; that covers SKILL.md files.

export interface MarkdownDoc {
  frontmatter: Record<string, string>
  body: string
}

const unquote = (v: string) => v.replace(/^(['"])([\s\S]*)\1$/, '$2')

export function parseFrontmatter(text: string): MarkdownDoc {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { frontmatter: {}, body: text }
  const frontmatter: Record<string, string> = {}
  let key: string | null = null
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (kv) {
      key = kv[1]
      const v = kv[2].trim()
      frontmatter[key] = /^[|>][+-]?$/.test(v) ? '' : unquote(v)
    } else if (key && /^\s+\S/.test(line)) {
      frontmatter[key] = `${frontmatter[key]} ${line.trim()}`.trim()
    }
  }
  return { frontmatter, body: text.slice(m[0].length) }
}

/** First "# Heading" of a Markdown body, if any. */
export function firstHeading(body: string): string | null {
  return body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? null
}
