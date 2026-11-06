import { ArrowDownWideNarrow, ArrowUpNarrowWide, ArrowUpRight, Brain, ChevronRight, Info, Search, User, Wrench, XCircle } from 'lucide-react'
import { createContext, useContext, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Markdown } from '@/components/markdown'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { SessionItem } from '@/lib/api'
import { formatDate, modelName } from '@/lib/format'
import { cn } from '@/lib/utils'

// The conversation list shared by the session page and an agent's conversation page.

/** Agent tool call id → that agent's page, for "Open agent" links on Agent / Task calls. */
export const AgentLinks = createContext<Map<string, string> | null>(null)

/** Search and order over a conversation; each item keeps its position as key, so reordering doesn't remount items. */
export function useConversationItems(all: SessionItem[], query: string, order: Order) {
  return useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const indexed = all.map((item, pos) => ({ item, pos }))
    const matched = words.length
      ? indexed.filter(({ item: it }) => {
          const hay = (it.kind === 'tool' ? `${it.name} ${it.input} ${it.result ?? ''}` : it.kind === 'event' ? `${it.label} ${it.text ?? ''}` : it.text).toLowerCase()
          return words.every((w) => hay.includes(w))
        })
      : indexed
    return order === 'newest' ? matched.reverse() : matched
  }, [all, query, order])
}

export type Order = 'newest' | 'oldest'

export function Conversation(props: {
  items: { item: SessionItem; pos: number }[]
  total: number
  thinking: number
  query: string
  setQuery: (q: string) => void
  order: Order
  setOrder: (o: Order) => void
  loading?: boolean
}) {
  const { items, total, thinking, query, setQuery, order, setOrder, loading } = props
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search in this conversation…" className="pl-8" />
        </div>
        <span className="text-sm text-muted-foreground">
          {query ? `${items.length} matches` : `${total} items`}
          {thinking > 0 && ` · ${thinking} thinking blocks hidden`}
        </span>
        <Tabs value={order} onValueChange={(v) => setOrder(v as Order)} className="ml-auto">
          <TabsList>
            <TabsTrigger value="newest">
              <ArrowDownWideNarrow className="size-3.5" /> Newest first
            </TabsTrigger>
            <TabsTrigger value="oldest">
              <ArrowUpNarrowWide className="size-3.5" /> Oldest first
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="space-y-3">
        {items.map(({ item, pos }) => (
          <Item key={pos} item={item} open={!!query} />
        ))}
        {loading && !items.length && <Skeleton className="h-24" />}
        {!loading && !items.length && <p className="py-8 text-center text-sm text-muted-foreground">{query ? 'Nothing matches.' : 'This conversation is empty.'}</p>}
      </div>
    </>
  )
}

function Item({ item, open }: { item: SessionItem; open: boolean }) {
  switch (item.kind) {
    case 'prompt':
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl rounded-br-md bg-primary/10 px-4 py-2.5">
            <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <User className="size-3" /> You {item.at && `· ${formatDate(item.at)}`}
            </div>
            {item.command ? <code className="font-mono text-sm">{item.text}</code> : <p className="text-sm whitespace-pre-wrap break-words">{item.text}</p>}
          </div>
        </div>
      )
    case 'text':
      return (
        <div className="max-w-[92%] rounded-2xl rounded-bl-md border bg-card px-4 py-3">
          <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Brain className="size-3 text-primary" /> Claude {item.model && `· ${modelName(item.model)}`}
          </div>
          <Markdown>{item.text}</Markdown>
        </div>
      )
    case 'tool':
      return <ToolItem item={item} open={open} />
    case 'event':
      return (
        <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
          <div className="h-px flex-1 bg-border" />
          <Info className="size-3" />
          <span>{item.label}</span>
          {item.text && <span className="max-w-[50%] truncate">· {item.text}</span>}
          <div className="h-px flex-1 bg-border" />
        </div>
      )
  }
}

function ToolItem({ item, open }: { item: Extract<SessionItem, { kind: 'tool' }>; open: boolean }) {
  const [isOpen, setOpen] = useState(open)
  // JSON inputs start with "{"; show them squashed onto one line instead.
  const firstLine = item.input.startsWith('{') ? item.input.replace(/\s+/g, ' ').slice(0, 300) : item.input.split('\n')[0]
  const agentHref = useContext(AgentLinks)?.get(item.id)
  const trigger = (
      <CollapsibleTrigger className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent">
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', (isOpen || open) && 'rotate-90')} />
        <Wrench className="size-3.5 shrink-0 text-primary" />
        <Badge variant="secondary" className="shrink-0 font-mono font-normal">
          {item.name}
        </Badge>
        <span className="truncate font-mono text-muted-foreground">{firstLine}</span>
        {item.isError && <XCircle className="ml-auto size-3.5 shrink-0 text-destructive" />}
      </CollapsibleTrigger>
  )
  return (
    <Collapsible open={isOpen || open} onOpenChange={setOpen} className="ml-4">
      {agentHref ? (
        <div className="flex items-center gap-1">
          {trigger}
          <Link to={agentHref} className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-accent">
            Open agent <ArrowUpRight className="size-3" />
          </Link>
        </div>
      ) : (
        trigger
      )}
      <CollapsibleContent className="space-y-2 py-2 pl-8">
        <pre className="max-h-80 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs whitespace-pre-wrap break-words">{item.input}</pre>
        {item.result != null && (
          <pre className={cn('max-h-80 overflow-auto rounded-lg border p-3 font-mono text-xs whitespace-pre-wrap break-words', item.isError && 'border-destructive/40 text-destructive')}>
            {item.result || '(no output)'}
          </pre>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
