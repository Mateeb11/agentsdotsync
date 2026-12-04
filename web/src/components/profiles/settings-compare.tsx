// Settings across profiles: each profile's settings.json side by side (differences highlighted, account keys locked),
// and one change for all or chosen profiles: set a value, unset it, or add permission allow rules → preview → apply.

import { useQuery } from '@tanstack/react-query'
import { Eye, Lock, Plus, Search, Trash2 } from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import { PreviewDialog, usePlanDialog } from '@/components/profiles/dialogs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { profilesApi, type SettingsChange, type SettingsRow } from '@/lib/profiles'
import { cn } from '@/lib/utils'

const show = (v: unknown) => (v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v))

/** The server's mask for hidden values (src/core/redact.ts MASK). */
const MASKED = '••••••'

export function SettingsCompare({ readOnly }: { readOnly: boolean }) {
  const { data, isLoading, error } = useQuery({ queryKey: ['profiles-settings'], queryFn: profilesApi.settings })
  const [onlyDiff, setOnlyDiff] = useState(true)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<SettingsRow | null>(null)
  const [targets, setTargets] = useState<string[] | null>(null)
  const dialog = usePlanDialog()
  const ids = { diff: useId(), allow: useId(), value: useId() }
  const [allow, setAllow] = useState('')
  const [value, setValue] = useState('')

  const rows = useMemo(() => (data?.rows ?? []).filter((r) => (!onlyDiff || r.differs || r.missingIn.length) && (!filter || r.key.toLowerCase().includes(filter.toLowerCase()))), [data, onlyDiff, filter])
  if (isLoading) return <Skeleton className="h-64 w-full" />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message}</p>
  const names = data.profiles.map((p) => p.name)
  const chosen = targets ?? names
  const toggle = (n: string) => setTargets(chosen.includes(n) ? chosen.filter((x) => x !== n) : [...chosen, n])

  const preview = (change: SettingsChange, title: string) => dialog.start(title, () => profilesApi.settingsPlan(change, chosen.length === names.length ? undefined : chosen))
  const pick = (r: SettingsRow) => {
    setSelected(r)
    // Hidden (masked) values are never pre-filled: applying them would write the mask into settings.json.
    const first = names.map((n) => r.values[n]).find((v) => v !== undefined)
    const text = first === undefined ? '' : JSON.stringify(first)
    setValue(text.includes(MASKED) ? '' : text)
  }
  const setChange = (): SettingsChange | null => {
    if (!selected) return null
    let v: unknown
    try {
      v = JSON.parse(value)
    } catch {
      v = value
    }
    const obj: Record<string, unknown> = {}
    let cur = obj
    selected.path.forEach((seg, i) => {
      if (i === selected.path.length - 1) cur[seg] = v
      else cur = cur[seg] = {} as Record<string, unknown>
    })
    return { op: 'set', value: obj }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter keys" aria-label="Filter keys" className="pl-8" />
        </div>
        <label htmlFor={ids.diff} className="flex items-center gap-2 text-sm">
          <Switch id={ids.diff} checked={onlyDiff} onCheckedChange={setOnlyDiff} /> Only differences
        </label>
      </div>

      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th className="sticky left-0 bg-muted/50 px-3 py-2 text-left font-medium">Key</th>
              {data.profiles.map((p) => (
                <th key={p.name} className="px-3 py-2 text-left font-medium">
                  {p.name}
                  {p.symlink && (
                    <Badge variant="destructive" className="ml-1.5">
                      shared file
                    </Badge>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr
                key={r.key}
                className={cn('cursor-pointer transition-colors hover:bg-accent/40', r.differs && 'bg-accent/20', selected?.key === r.key && 'bg-accent/60')}
                onClick={() => pick(r)}
                aria-selected={selected?.key === r.key}
              >
                <td className="sticky left-0 bg-inherit px-3 py-1.5 font-mono text-xs">
                  <span className="flex items-center gap-1.5">
                    {r.account && <Lock className="size-3 text-muted-foreground" aria-label="account setting, per profile only" />}
                    {r.key}
                  </span>
                </td>
                {names.map((n) => (
                  <td key={n} className={cn('max-w-64 truncate px-3 py-1.5 font-mono text-xs', r.values[n] === undefined && 'text-muted-foreground')} title={show(r.values[n])}>
                    {show(r.values[n])}
                  </td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={names.length + 1} className="px-3 py-6 text-center text-sm text-muted-foreground">
                  {onlyDiff ? 'All profiles have the same settings.' : 'No settings.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Lock className="size-3" /> Account settings (provider, project, region, pinned models, keys) differ on purpose and are changed in one profile at a time.
      </p>

      <div className="space-y-4 rounded-lg border p-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">Change in</span>
          {names.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={chosen.includes(n)}
              onClick={() => toggle(n)}
              className={cn('rounded-full border px-2.5 py-0.5 text-xs transition-colors hover:border-primary/50', chosen.includes(n) && 'border-primary bg-primary/10 text-primary')}
            >
              {n}
            </button>
          ))}
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor={ids.value} className="text-sm font-medium">
              {selected ? (
                <>
                  Set <code className="font-mono">{selected.key}</code>
                </>
              ) : (
                'Set a value'
              )}
            </label>
            {selected ? (
              <>
                <Input id={ids.value} value={value} onChange={(e) => setValue(e.target.value)} className="font-mono" placeholder='"dark", 30, true or JSON' />
                {selected.account && chosen.length > 1 && <p className="text-xs text-[var(--status-idle)]">Account setting: choose one profile.</p>}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={!value.trim() || value.includes(MASKED) || !chosen.length} onClick={() => preview(setChange()!, `Set ${selected.key}`)}>
                    <Eye /> Preview set
                  </Button>
                  <Button size="sm" variant="outline" disabled={!chosen.length} onClick={() => preview({ op: 'unset', path: selected.path }, `Remove ${selected.key}`)}>
                    <Trash2 /> Preview unset
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">Click a row above to set or remove that key.</p>
            )}
          </div>
          <div className="space-y-2">
            <label htmlFor={ids.allow} className="text-sm font-medium">
              Add allow rules
            </label>
            <Textarea id={ids.allow} value={allow} onChange={(e) => setAllow(e.target.value)} rows={3} className="font-mono text-xs" placeholder={'Bash(git status:*)\nWebFetch(domain:docs.anthropic.com)'} />
            <Button
              size="sm"
              variant="outline"
              disabled={!allow.trim() || !chosen.length}
              onClick={() => preview({ op: 'addAllow', rules: allow.split('\n').map((s) => s.trim()).filter(Boolean) }, 'Add allow rules')}
            >
              <Plus /> Preview
            </Button>
          </div>
        </div>
      </div>

      <PreviewDialog {...dialog.props} readOnly={readOnly} apply={profilesApi.settingsApply} description="Before and after, per profile. Settings reload live in open sessions." />
    </div>
  )
}
