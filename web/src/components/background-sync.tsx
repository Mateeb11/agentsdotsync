// Settings → Cloud → Background sync: installs / removes the `adsync daemon` service (which also turns cloud.autoSync
// on / off) and shows what it did last and what needs you. Shown only once cloud sync is set up.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Copy, FileText, Lock, PauseCircle } from 'lucide-react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { api, daemonApi, type DaemonInfo, type DaemonRunOutcome } from '@/lib/api'
import { formatDate, timeAgo, timeUntil } from '@/lib/format'

const OUTCOME: Record<DaemonRunOutcome, string> = {
  applied: 'synced',
  'up-to-date': 'up to date',
  conflicts: 'waiting for you (conflicts)',
  paused: 'paused',
  locked: 'locked on this computer',
  busy: 'another sync was running; retrying',
  'duplicate-device': 'needs you (duplicate device)',
  off: 'off',
  'not-set-up': 'not set up',
  error: 'error',
}

export function BackgroundSync() {
  const qc = useQueryClient()
  const { data, error } = useQuery({ queryKey: ['daemon'], queryFn: daemonApi.status, refetchInterval: 15_000 })
  const { data: openers = [] } = useQuery({ queryKey: ['openers'], queryFn: api.openers, staleTime: Infinity })
  const toggle = useMutation({
    mutationFn: (on: boolean) => (on ? daemonApi.install() : daemonApi.uninstall()),
    onSuccess: (d: DaemonInfo) => {
      qc.setQueryData(['daemon'], d)
      qc.invalidateQueries({ queryKey: ['settings'] })
      toast.success(d.installed ? 'Background sync is on' : 'Background sync is off')
    },
    onError: (e: Error) => toast.error(e.message),
  })

  if (error) return <p className="py-3 text-sm text-destructive">Background sync: {(error as Error).message}</p>
  if (!data) return null
  const on = data.installed && data.autoSync
  const st = data.status
  const na = st && data.running ? st.needsAttention : null
  const fileOpener = openers.find((o) => o.kind === 'files')
  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(data.logFile)
      toast.success('Path copied')
    } catch {
      toast.error('Could not copy the path')
    }
  }
  const openLog = async () => {
    try {
      await daemonApi.openLog(fileOpener!.id)
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  return (
    <div className="space-y-3 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
            Background sync
            {data.running ? <Badge>Running</Badge> : data.installed ? <Badge variant="secondary">Not running</Badge> : null}
          </div>
          <p className="text-xs text-muted-foreground">
            Syncs every few minutes and soon after changes, even when this page is closed. Changes that need a decision (conflicts) are left for you
            on the Sync page; nothing is overwritten without a backup.
          </p>
        </div>
        <Switch
          checked={on}
          disabled={!data.supported || toggle.isPending}
          onCheckedChange={(v) => toggle.mutate(v)}
          aria-label="Background sync"
        />
      </div>

      {!data.supported && <p className="text-xs text-muted-foreground">Not available on this system yet. Use Sync now, or run <code className="font-mono">adsync daemon</code> in a terminal.</p>}
      {data.supported && data.autoSync && !data.installed && (
        <p className="text-xs text-muted-foreground">Background sync is on for your other devices but not installed on this computer. Turn it on here to install it.</p>
      )}
      {data.installed && !data.autoSync && <p className="text-xs text-muted-foreground">Installed, but auto sync was turned off (maybe on another device): it waits until it's on again.</p>}

      {data.running && st && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Last run</dt>
          <dd>
            {st.lastRun ? (
              <span title={formatDate(Date.parse(st.lastRun.at))}>
                {timeAgo(Date.parse(st.lastRun.at))} — {OUTCOME[st.lastRun.outcome]}
                {st.lastRun.outcome === 'applied' && ` (${st.lastRun.written} written here, ${st.lastRun.counts.uploads} uploaded)`}
              </span>
            ) : (
              'not yet'
            )}
          </dd>
          <dt className="text-muted-foreground">Next run</dt>
          <dd>{st.state === 'syncing' ? 'syncing now…' : st.nextRun ? `in ${timeUntil(Date.parse(st.nextRun))}` : '—'}</dd>
          {st.lastApplied && (
            <>
              <dt className="text-muted-foreground">Last change synced</dt>
              <dd>{timeAgo(Date.parse(st.lastApplied))}</dd>
            </>
          )}
        </dl>
      )}

      {na && na.conflicts > 0 && (
        <p className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-sm">
          <AlertTriangle className="size-4 text-amber-600" /> Needs you: {na.conflicts} conflict{na.conflicts === 1 ? '' : 's'}.
          <Button size="xs" variant="outline" render={<Link to="/sync" />} nativeButton={false}>
            Open Sync page
          </Button>
        </p>
      )}
      {na?.locked && (
        <p className="flex items-center gap-2 text-sm">
          <Lock className="size-4 text-amber-600" /> Needs you: unlock sync on this computer (above).
        </p>
      )}
      {na?.paused && (
        <p className="flex items-center gap-2 text-sm">
          <PauseCircle className="size-4 text-muted-foreground" /> {na.paused}
        </p>
      )}
      {na?.errors.map((e, i) => (
        <p key={i} className="text-xs text-destructive">
          {e}
        </p>
      ))}

      {(data.installed || st) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <FileText className="size-3.5" /> Log: <code className="truncate font-mono" title={data.logFile}>{data.logFile}</code>
          <Button size="xs" variant="ghost" className="gap-1" onClick={copyLog}>
            <Copy className="size-3" /> Copy
          </Button>
          {fileOpener && (
            <Button size="xs" variant="ghost" onClick={openLog}>
              Show in {fileOpener.label}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
