// Inputs with live server-side validation: command names (never `claude`, no clashes) and profile folders.

import { useQuery } from '@tanstack/react-query'
import { CircleAlert, CircleCheck, Loader2, TriangleAlert } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { Input } from '@/components/ui/input'
import { profilesApi } from '@/lib/profiles'
import { cn } from '@/lib/utils'

export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

export function Chip({ active, onClick, children }: { active?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-full border px-2.5 py-0.5 font-mono text-xs transition-colors hover:border-primary/50 hover:bg-accent/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
        active && 'border-primary bg-primary/10 text-primary',
      )}
    >
      {children}
    </button>
  )
}

export function CommandField(props: {
  value: string
  onChange: (v: string) => void
  onValid?: (ok: boolean) => void
  profile?: string
  replacing?: string[]
  suggestions?: string[]
  className?: string
}) {
  const id = useId()
  const name = useDebounced(props.value.trim())
  const { data, isFetching } = useQuery({
    queryKey: ['profiles-validate-command', name, props.profile, props.replacing],
    queryFn: () => profilesApi.validateCommand(name, props.profile, props.replacing),
    enabled: !!name,
    staleTime: 10_000,
  })
  const settled = name === props.value.trim() && !isFetching
  const ok = !!name && settled && !!data?.ok
  const { onValid } = props
  useEffect(() => onValid?.(ok), [ok, onValid])
  return (
    <div className={cn('space-y-1.5', props.className)}>
      <label htmlFor={id} className="text-sm font-medium">
        Command
      </label>
      {!!props.suggestions?.length && (
        <div className="flex flex-wrap gap-1.5" aria-label="Suggestions">
          {props.suggestions.map((s) => (
            <Chip key={s} active={props.value === s} onClick={() => props.onChange(s)}>
              {s}
            </Chip>
          ))}
        </div>
      )}
      <div className="relative">
        <Input
          id={id}
          value={props.value}
          spellCheck={false}
          autoComplete="off"
          className="pr-8 font-mono"
          aria-invalid={settled && !!name && data ? !data.ok : undefined}
          aria-describedby={`${id}-hint`}
          onChange={(e) => props.onChange(e.target.value.replace(/\s/g, ''))}
        />
        <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2">
          {!settled ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : ok ? <CircleCheck className="size-4 text-[var(--status-working)]" /> : name ? <CircleAlert className="size-4 text-destructive" /> : null}
        </span>
      </div>
      <p id={`${id}-hint`} className={cn('min-h-4 text-xs', settled && data && !data.ok ? 'text-destructive' : 'text-muted-foreground')} aria-live="polite">
        {settled && data && !data.ok ? (
          <>
            {data.reason}{' '}
            {data.suggestion && (
              <button type="button" className="font-medium text-primary hover:underline" onClick={() => props.onChange(data.suggestion!)}>
                Use {data.suggestion}
              </button>
            )}
          </>
        ) : (
          'What you type in a terminal to start this profile. Plain claude stays your primary.'
        )}
      </p>
    </div>
  )
}

export function FolderField({ value, onChange, onValid }: { value: string; onChange: (v: string) => void; onValid?: (ok: boolean) => void }) {
  const id = useId()
  const folder = useDebounced(value.trim())
  const { data, error, isFetching } = useQuery({ queryKey: ['profiles-validate-folder', folder], queryFn: () => profilesApi.validateFolder(folder), enabled: !!folder, staleTime: 5_000 })
  const settled = folder === value.trim() && !isFetching
  const bad = !!data && (data.primary || !!data.usedBy || !!data.problem)
  const ok = settled && !!data && !bad
  useEffect(() => onValid?.(ok), [ok, onValid])
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        Folder (CLAUDE_CONFIG_DIR)
      </label>
      <Input id={id} value={value} spellCheck={false} autoComplete="off" className="font-mono" aria-invalid={settled && bad ? true : undefined} onChange={(e) => onChange(e.target.value)} />
      <div className="min-h-4 text-xs" aria-live="polite">
        {error ? (
          <p className="text-destructive">{(error as Error).message}</p>
        ) : !data || !settled ? (
          <p className="text-muted-foreground">Where this profile keeps its login, settings, sessions and MCP servers.</p>
        ) : data.primary ? (
          <p className="text-destructive">~/.claude is the primary (plain claude). Pick another folder.</p>
        ) : data.usedBy ? (
          <p className="text-destructive">Profile "{data.usedBy}" already uses this folder.</p>
        ) : data.problem ? (
          <p className="text-destructive">{data.problem}</p>
        ) : data.exists ? (
          <p className="flex items-start gap-1.5 text-[var(--status-idle)]">
            <TriangleAlert className="mt-px size-3.5 shrink-0" />
            <span className="text-foreground">
              {data.value} already exists{data.hasLogin ? ' and has a login' : ''}. It is used as is: nothing in it is deleted{data.hasSettings ? ', its settings.json is kept' : ''}.
            </span>
          </p>
        ) : (
          <p className="text-muted-foreground">New folder: {data.value}. Created when you apply.</p>
        )}
      </div>
    </div>
  )
}
