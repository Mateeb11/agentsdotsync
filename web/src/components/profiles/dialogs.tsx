// Shared dialogs: preview → apply for any profile change, and the launch check (`ads <profile> --check`).

import { useQuery } from '@tanstack/react-query'
import { Check, CircleAlert, RefreshCw, Undo2, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ChangePreview } from '@/components/profiles/change-preview'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { accountLabel, profilesApi, useRefreshProfiles, type AppliedChange, type ChangeSetView } from '@/lib/profiles'
import { cn } from '@/lib/utils'

export const WIDE_DIALOG = 'max-h-[88vh] overflow-y-auto sm:max-w-2xl'

/** Apply a previewed plan; shows a toast with Undo. */
export function useApplyPlan(apply: (planId: string) => Promise<AppliedChange> = profilesApi.apply) {
  const refresh = useRefreshProfiles()
  const [busy, setBusy] = useState(false)
  const run = async (plan: ChangeSetView): Promise<AppliedChange | null> => {
    setBusy(true)
    try {
      const r = await apply(plan.id)
      refresh()
      toast.success(`Done: ${r.title}`, {
        description: 'Backups were made of every file it changed.',
        action: {
          label: 'Undo',
          onClick: () =>
            profilesApi
              .undo(r.id)
              .then((u) => {
                toast.success(`Undone: ${u.change.title}`)
                refresh()
              })
              .catch((e: Error) => toast.error(e.message)),
        },
        duration: 10_000,
      })
      return r
    } catch (e) {
      toast.error((e as Error).message)
      return null
    } finally {
      setBusy(false)
    }
  }
  return { run, busy }
}

export function ApplyBar({ plan, readOnly, busy, onApply, label = 'Apply', children }: { plan: ChangeSetView; readOnly?: boolean; busy: boolean; onApply: () => void; label?: string; children?: ReactNode }) {
  const blocked = plan.blockedBy.length > 0
  const empty = plan.actions.length === 0
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy || blocked || empty || readOnly} onClick={onApply}>
        {busy ? <RefreshCw className="animate-spin" /> : <Check />}
        {label}
      </Button>
      {children}
      <span className="text-xs text-muted-foreground">
        {readOnly ? 'Read-only mode is on (Settings → Open in).' : blocked ? 'Blocked until the open sessions close.' : empty ? '' : `Preview valid until ${new Date(plan.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`}
      </span>
    </div>
  )
}

/** Dialog that shows a plan (loading → preview → apply). */
export function PreviewDialog(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  plan: ChangeSetView | null
  error?: string | null
  readOnly?: boolean
  applyLabel?: string
  apply?: (planId: string) => Promise<AppliedChange>
  onApplied?: (r: AppliedChange) => void
  children?: ReactNode
}) {
  const { run, busy } = useApplyPlan(props.apply)
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className={WIDE_DIALOG}>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          {props.description && <DialogDescription>{props.description}</DialogDescription>}
        </DialogHeader>
        {props.children}
        {props.error ? (
          <p className="flex gap-2 text-sm text-destructive">
            <CircleAlert className="mt-0.5 size-4 shrink-0" /> {props.error}
          </p>
        ) : props.plan ? (
          <ChangePreview plan={props.plan} />
        ) : (
          <Skeleton className="h-32 w-full" />
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => props.onOpenChange(false)}>
            Cancel
          </Button>
          {props.plan && (
            <Button
              size="sm"
              disabled={busy || props.readOnly || props.plan.blockedBy.length > 0 || props.plan.actions.length === 0}
              onClick={async () => {
                const r = await run(props.plan!)
                if (r) {
                  props.onApplied?.(r)
                  props.onOpenChange(false)
                }
              }}
            >
              {busy ? <RefreshCw className="animate-spin" /> : <Check />}
              {props.applyLabel ?? 'Apply'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** State for a PreviewDialog opened from a plan request. */
export function usePlanDialog() {
  const [state, setState] = useState<{ open: boolean; title: ReactNode; description?: ReactNode; plan: ChangeSetView | null; error: string | null }>({ open: false, title: '', plan: null, error: null })
  const start = async (title: ReactNode, make: () => Promise<ChangeSetView>, description?: ReactNode) => {
    setState({ open: true, title, description, plan: null, error: null })
    try {
      const plan = await make()
      setState((s) => ({ ...s, plan }))
    } catch (e) {
      setState((s) => ({ ...s, error: (e as Error).message }))
    }
  }
  const props = { ...state, onOpenChange: (open: boolean) => setState((s) => ({ ...s, open })) }
  return { start, props }
}

// ---------- check ----------

export function CheckDialog({ name, open, onOpenChange }: { name: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const { data, isLoading, error, refetch, isFetching } = useQuery({ queryKey: ['profiles-check', name], queryFn: () => profilesApi.check(name), enabled: open, staleTime: 0 })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={WIDE_DIALOG}>
        <DialogHeader>
          <DialogTitle>Check {data?.command || name}</DialogTitle>
          <DialogDescription>What starting this profile does. Nothing is started; secret values are hidden.</DialogDescription>
        </DialogHeader>
        {error ? <p className="text-sm text-destructive">{(error as Error).message}</p> : isLoading || !data ? <Skeleton className="h-48 w-full" /> : <LaunchSpecView spec={data} />}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
            <RefreshCw className={cn(isFetching && 'animate-spin')} /> Check again
          </Button>
          <Button size="sm" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-2 sm:grid-cols-[9rem_1fr] sm:gap-3">
      <dt className="text-xs text-muted-foreground sm:pt-0.5">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  )
}

export function LaunchSpecView({ spec }: { spec: import('@/lib/profiles').LaunchSpec }) {
  const set = Object.entries(spec.set).filter(([k]) => k !== 'CLAUDE_CONFIG_DIR')
  return (
    <div className="space-y-3">
      <dl className="divide-y">
        <Row label="Account">{accountLabel(spec.account)}</Row>
        <Row label="CLAUDE_CONFIG_DIR">
          {spec.configDir === null ? (
            <span>
              Not set <span className="text-muted-foreground">(primary: plain claude, ~/.claude and ~/.claude.json)</span>
            </span>
          ) : (
            <>
              <code className="font-mono text-xs">{spec.configDir}</code>
              {spec.storedConfigDir !== spec.configDir && <span className="block text-xs text-muted-foreground">stored as {spec.storedConfigDir} (kept exactly; the login depends on it)</span>}
            </>
          )}
        </Row>
        <Row label="Sets">
          {set.length ? (
            <ul className="space-y-0.5 font-mono text-xs">
              {set.map(([k, v]) => (
                <li key={k} className="break-all">
                  {k}=<span className="text-primary">{v}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">Nothing</span>
          )}
        </Row>
        <Row label="Clears first">{spec.unset.length ? <span className="font-mono text-xs break-all">{spec.unset.join(' ')}</span> : <span className="text-muted-foreground">Nothing</span>}</Row>
        <Row label="Flags">{spec.args.length ? <code className="font-mono text-xs">{spec.args.join(' ')}</code> : <span className="text-muted-foreground">None</span>}</Row>
        {!!spec.beforeStart?.length && (
          <Row label="Runs first">
            <ul className="space-y-0.5 font-mono text-xs">
              {spec.beforeStart.map((s) => (
                <li key={s.run} className="break-all">
                  {s.run}
                </li>
              ))}
            </ul>
          </Row>
        )}
        <Row label="Real claude">{spec.claude ? <code className="font-mono text-xs">{spec.claude}</code> : <span className="text-destructive">Not found on PATH</span>}</Row>
        <Row label="Login">
          {spec.loginFound === null ? (
            <Badge variant="secondary">Unknown</Badge>
          ) : spec.loginFound ? (
            <Badge className="gap-1 bg-[color-mix(in_oklch,var(--status-working)_15%,transparent)] text-[var(--status-working)]">
              <Check /> Found
            </Badge>
          ) : (
            <Badge variant="destructive" className="gap-1">
              <X /> Not found
            </Badge>
          )}
        </Row>
      </dl>
      {spec.problems.length > 0 && (
        <ul className="space-y-1 text-sm">
          {spec.problems.map((p) => (
            <li key={p} className="flex gap-2 text-[var(--status-idle)]">
              <CircleAlert className="mt-0.5 size-4 shrink-0" />
              <span className="text-foreground">{p}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function UndoButton({ last, readOnly, size = 'sm' }: { last: { id: string; title: string; appliedAt: number } | null; readOnly?: boolean; size?: 'sm' | 'xs' }) {
  const refresh = useRefreshProfiles()
  const [busy, setBusy] = useState(false)
  if (!last) return null
  return (
    <Button
      variant="outline"
      size={size}
      disabled={busy || readOnly}
      title={`Undo "${last.title}" (${new Date(last.appliedAt).toLocaleString()})`}
      onClick={async () => {
        setBusy(true)
        try {
          const u = await profilesApi.undo(last.id)
          toast.success(`Undone: ${u.change.title}`, { description: u.kept.length ? `Kept (changed since): ${u.kept.join(', ')}` : undefined })
          refresh()
        } catch (e) {
          toast.error((e as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      <Undo2 /> Undo last change
    </Button>
  )
}
