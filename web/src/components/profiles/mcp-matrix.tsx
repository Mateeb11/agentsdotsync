// MCP servers across profiles: server × profile (✓ / differs / — / removed on purpose). Pick empty cells to copy a server
// there; keys (env / headers) stay behind unless "include keys" is on for that server. Preview → apply.

import { useQuery } from '@tanstack/react-query'
import { Ban, Check, CircleDashed, Copy, KeyRound, MinusCircle, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { PreviewDialog, usePlanDialog } from '@/components/profiles/dialogs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { profilesApi, type McpCopyRequest, type McpMatrix as Matrix } from '@/lib/profiles'
import { cn } from '@/lib/utils'

type Row = Matrix['servers'][number]

/** The config most profiles share: the source for copies. */
function sourceOf(row: Row): string {
  const counts = new Map<string, { n: number; profile: string }>()
  for (const [p, c] of Object.entries(row.cells)) if (c.present && c.hash) counts.set(c.hash, { n: (counts.get(c.hash)?.n ?? 0) + 1, profile: counts.get(c.hash)?.profile ?? p })
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]!.profile
}

export function McpMatrix({ readOnly }: { readOnly: boolean }) {
  const { data, isLoading, error } = useQuery({ queryKey: ['profiles-mcp'], queryFn: profilesApi.mcp })
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [keys, setKeys] = useState<Record<string, boolean>>({})
  const dialog = usePlanDialog()
  if (isLoading) return <Skeleton className="h-64 w-full" />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message}</p>
  if (!data.servers.length) return <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">No MCP servers (user scope) in any profile.</p>

  const blocked = data.profiles.filter((p) => p.openSessions > 0)
  const toggle = (server: string, profile: string) => setPicked((s) => ({ ...s, [server]: s[server]?.includes(profile) ? s[server]!.filter((x) => x !== profile) : [...(s[server] ?? []), profile] }))
  const requests: McpCopyRequest[] = data.servers.filter((r) => picked[r.name]?.length).map((r) => ({ server: r.name, from: sourceOf(r), to: picked[r.name]!, includeSecrets: !!keys[r.name], reAddRemoved: picked[r.name]!.some((t) => r.cells[t]?.removedOnPurpose) }))
  const count = requests.reduce((n, r) => n + r.to.length, 0)

  return (
    <div className="space-y-4">
      {blocked.length > 0 && (
        <p className="flex items-start gap-2 rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_35%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_8%,transparent)] p-3 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-[var(--status-idle)]" />
          {blocked.map((p) => `${p.name} (${p.openSessions} open)`).join(', ')}: Claude rewrites .claude.json while running, so changes there wait until those sessions close.
        </p>
      )}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Server</th>
              {data.profiles.map((p) => (
                <th key={p.name} className="px-3 py-2 text-center font-medium">
                  {p.name}
                  {p.openSessions > 0 && <span className="ml-1 inline-block size-1.5 rounded-full bg-[var(--status-working)]" aria-label="open sessions" />}
                </th>
              ))}
              <th className="px-3 py-2 text-left font-medium">Keys</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {data.servers.map((r) => {
              const src = sourceOf(r)
              const srcHash = r.cells[src]?.hash
              const secrets = Object.values(r.cells).some((c) => c.hasSecrets)
              return (
                <tr key={r.name}>
                  <td className="px-3 py-1.5 font-mono text-xs">{r.name}</td>
                  {data.profiles.map((p) => {
                    const c = r.cells[p.name]!
                    const on = picked[r.name]?.includes(p.name)
                    const label = `${r.name} in ${p.name}`
                    if (c.present)
                      return (
                        <td key={p.name} className="px-3 py-1.5 text-center">
                          {c.hash === srcHash ? (
                            <Check className="mx-auto size-4 text-[var(--status-working)]" aria-label={`${label}: present`} />
                          ) : (
                            <button type="button" onClick={() => toggle(r.name, p.name)} aria-pressed={on} className={cn('rounded-full px-2 py-0.5 text-xs transition-colors', on ? 'bg-primary text-primary-foreground' : 'bg-[color-mix(in_oklch,var(--status-idle)_15%,transparent)] text-[var(--status-idle)] hover:bg-[color-mix(in_oklch,var(--status-idle)_25%,transparent)]')} title={`Differs from ${src}. Click to replace it with ${src}'s version.`}>
                              {on ? 'update' : 'differs'}
                            </button>
                          )}
                        </td>
                      )
                    return (
                      <td key={p.name} className="px-3 py-1.5 text-center">
                        <button
                          type="button"
                          onClick={() => toggle(r.name, p.name)}
                          aria-pressed={on}
                          aria-label={`${on ? 'Do not copy' : 'Copy'} ${r.name} to ${p.name}`}
                          title={c.removedOnPurpose ? 'Removed on purpose; click to add it back anyway' : `Copy from ${src}`}
                          className={cn('mx-auto flex size-7 items-center justify-center rounded-md border border-dashed text-muted-foreground transition-colors hover:border-primary hover:text-primary', on && 'border-solid border-primary bg-primary/10 text-primary')}
                        >
                          {on ? <Copy className="size-3.5" /> : c.removedOnPurpose ? <Ban className="size-3.5" /> : <MinusCircle className="size-3.5 opacity-50" />}
                        </button>
                      </td>
                    )
                  })}
                  <td className="px-3 py-1.5">
                    {secrets ? (
                      <label className="flex items-center gap-1.5 text-xs whitespace-nowrap">
                        <Switch size="sm" checked={!!keys[r.name]} onCheckedChange={(v) => setKeys((k) => ({ ...k, [r.name]: v }))} aria-label={`Include keys for ${r.name}`} />
                        <KeyRound className="size-3 text-muted-foreground" /> include
                      </label>
                    ) : (
                      <span className="text-xs text-muted-foreground">none</span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <Check className="size-3 text-[var(--status-working)]" /> present
        </span>
        <span className="flex items-center gap-1">
          <Badge variant="outline" className="h-4 px-1.5 text-[10px]">differs</Badge> another config
        </span>
        <span className="flex items-center gap-1">
          <MinusCircle className="size-3" /> missing (click to copy)
        </span>
        <span className="flex items-center gap-1">
          <Ban className="size-3" /> removed on purpose
        </span>
        <span className="flex items-center gap-1">
          <CircleDashed className="size-3" /> keys stay behind unless included
        </span>
      </div>
      <Button size="sm" disabled={!count} onClick={() => dialog.start(`Copy ${count} MCP server${count === 1 ? '' : 's'}`, () => profilesApi.mcpPlan(requests))}>
        Preview {count ? `${count} change${count === 1 ? '' : 's'}` : 'changes'}
      </Button>
      <PreviewDialog
        {...dialog.props}
        readOnly={readOnly}
        apply={profilesApi.mcpApply}
        onApplied={() => setPicked({})}
        description="Per server and profile, before and after (keys masked). Profiles with open sessions block the change."
      />
    </div>
  )
}
