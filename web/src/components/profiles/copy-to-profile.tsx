// Session page: copy (or move) this conversation into another profile so it can be resumed there.

import { useQuery } from '@tanstack/react-query'
import { ArrowRightLeft, Check, Copy, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ChangePreview } from '@/components/profiles/change-preview'
import { WIDE_DIALOG, useApplyPlan } from '@/components/profiles/dialogs'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { accountLabel, copyText, profilesApi, useManage } from '@/lib/profiles'
import { cn } from '@/lib/utils'

export function CopyToProfileButton({ dir, id, root }: { dir: string; id: string; root: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <ArrowRightLeft /> Copy to profile…
      </Button>
      {open && <CopyToProfileDialog dir={dir} id={id} root={root} open={open} onOpenChange={setOpen} />}
    </>
  )
}

function CopyToProfileDialog({ dir, id, root, open, onOpenChange }: { dir: string; id: string; root: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const { data, isLoading } = useManage()
  const here = data?.profiles.find((p) => root.endsWith(p.dir.replace(/^~/, '')))?.profile.name
  const targets = (data?.profiles ?? []).filter((p) => p.profile.name !== here)
  const [to, setTo] = useState<string | null>(null)
  const [move, setMove] = useState(false)
  const [force, setForce] = useState(false)
  const [resume, setResume] = useState<string | null>(null)
  const target = to ?? targets[0]?.profile.name ?? null
  const plan = useQuery({
    queryKey: ['profiles-copy-plan', dir, id, target, move, force],
    queryFn: () => profilesApi.copyPlan(dir, id, { to: target!, move, force }),
    enabled: !!target && !resume,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  const { run, busy } = useApplyPlan((planId) => profilesApi.copyApply(dir, id, planId))
  const exists = /already has this conversation/.test((plan.error as Error | null)?.message ?? '')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={WIDE_DIALOG}>
        <DialogHeader>
          <DialogTitle>Copy this conversation to another profile</DialogTitle>
          <DialogDescription>The transcript and its sub-agents are copied into the other profile's folder (and checked), so you can resume it there.</DialogDescription>
        </DialogHeader>
        {resume ? (
          <div className="space-y-3">
            <p className="flex items-center gap-2 text-sm font-medium">
              <Check className="size-4 text-[var(--status-working)]" /> {move ? 'Moved' : 'Copied'} to {target}. Resume it in a new terminal:
            </p>
            <div className="flex items-center gap-2 rounded-lg bg-muted/60 p-2 pl-3">
              <code className="min-w-0 flex-1 font-mono text-xs break-all">{resume}</code>
              <Button size="sm" variant="secondary" onClick={() => copyText(resume, 'Resume command copied')}>
                <Copy /> Copy
              </Button>
            </div>
          </div>
        ) : isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : !data?.registryExists || !targets.length ? (
          <p className="text-sm text-muted-foreground">
            There's no other profile yet. Set one up on the{' '}
            <Link to="/profiles" className="text-primary hover:underline">
              Profiles
            </Link>{' '}
            page.
          </p>
        ) : (
          <div className="space-y-4">
            <div role="radiogroup" aria-label="Target profile" className="grid gap-2 sm:grid-cols-2">
              {targets.map((p) => (
                <button
                  key={p.profile.name}
                  type="button"
                  role="radio"
                  aria-checked={target === p.profile.name}
                  onClick={() => {
                    setTo(p.profile.name)
                    setForce(false)
                  }}
                  className={cn('rounded-lg border p-3 text-left transition-colors hover:border-primary/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', target === p.profile.name && 'border-primary bg-accent/40')}
                >
                  <span className="block text-sm font-medium">{p.profile.name}</span>
                  <span className="block text-xs text-muted-foreground">
                    {p.primary ? 'claude' : p.profile.command} · {accountLabel(p.account)}
                  </span>
                </button>
              ))}
            </div>
            <div role="radiogroup" aria-label="Copy or move" className="flex gap-2">
              {[false, true].map((m) => (
                <button
                  key={String(m)}
                  type="button"
                  role="radio"
                  aria-checked={move === m}
                  onClick={() => setMove(m)}
                  className={cn('rounded-full border px-3 py-1 text-xs transition-colors hover:border-primary/40', move === m && 'border-primary bg-primary/10 text-primary')}
                >
                  {m ? 'Move (remove it here after a verified copy)' : 'Copy (keep it here too)'}
                </button>
              ))}
            </div>
            {plan.error ? (
              <div className="space-y-2 text-sm">
                <p className="text-destructive">{(plan.error as Error).message}</p>
                {exists && (
                  <label className="flex items-center gap-2">
                    <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={force} onChange={(e) => setForce(e.target.checked)} /> Overwrite the copy in {target}
                  </label>
                )}
              </div>
            ) : plan.data ? (
              <>
                <ChangePreview plan={{ ...plan.data.changeSet, warnings: plan.data.changeSet.warnings.filter((w) => !w.startsWith('Resume it in a new terminal')) }} />
                <div className="space-y-1">
                  <p className="text-xs text-muted-foreground">Then resume it in a new terminal with:</p>
                  <code className="block rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs break-all">{plan.data.resume}</code>
                </div>
              </>
            ) : (
              <Skeleton className="h-24 w-full" />
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {resume ? 'Close' : 'Cancel'}
          </Button>
          {!resume && plan.data && (
            <Button
              size="sm"
              disabled={busy || data?.readOnly || plan.data.changeSet.blockedBy.length > 0}
              onClick={async () => {
                const r = await run(plan.data!.changeSet)
                if (r) setResume(r.finish?.resume ?? plan.data!.resume)
              }}
            >
              {busy ? <RefreshCw className="animate-spin" /> : <Check />}
              {move ? 'Move' : 'Copy'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
