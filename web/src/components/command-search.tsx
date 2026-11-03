import { useQuery } from '@tanstack/react-query'
import { MessagesSquare, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { CommandDialog, Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { api } from '@/lib/api'
import { timeAgo } from '@/lib/format'
import { useProfile } from '@/lib/profile-context'
import { sessionPath } from '@/pages/sessions'

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

/** ⌘K: search titles and prompts across every session of the current profile. */
export function CommandSearch() {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const query = useDebounced(text.trim(), 200)
  const { provider, profile } = useProfile()
  const navigate = useNavigate()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const { data = [], isFetching } = useQuery({
    queryKey: ['search', provider, profile?.id, query],
    queryFn: () => api.search(provider, profile!.id, query),
    enabled: !!profile && query.length >= 2,
  })

  return (
    <>
      <Button variant="outline" size="sm" className="gap-2 text-muted-foreground" onClick={() => setOpen(true)}>
        <Search className="size-4" />
        <span className="hidden sm:inline">Search sessions</span>
        <kbd className="rounded border px-1 text-[10px]">⌘K</kbd>
      </Button>
      <CommandDialog open={open} onOpenChange={setOpen} title="Search sessions" description="Search titles and prompts across all sessions">
        <Command shouldFilter={false}>
          <CommandInput value={text} onValueChange={setText} placeholder="Search what you asked Claude…" />
          <CommandList>
            <CommandEmpty>{query.length < 2 ? 'Type at least 2 characters.' : isFetching ? 'Searching…' : 'No sessions match.'}</CommandEmpty>
            {data.length > 0 && (
              <CommandGroup heading={`${data.length} sessions`}>
                {data.map((h) => (
                  <CommandItem
                    key={h.session.id}
                    value={h.session.id}
                    onSelect={() => {
                      setOpen(false)
                      navigate(sessionPath(h.session.projectDir, h.session.id))
                    }}
                    className="flex-col items-start gap-0.5"
                  >
                    <div className="flex w-full items-center gap-2">
                      <MessagesSquare className="size-4 text-primary" />
                      <span className="truncate font-medium">{h.session.title}</span>
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">{timeAgo(h.session.lastAt)}</span>
                    </div>
                    <span className="line-clamp-2 pl-6 text-xs text-muted-foreground">{h.snippet}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </CommandDialog>
    </>
  )
}
