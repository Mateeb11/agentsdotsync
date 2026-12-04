import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronRight,
  CircleSlash,
  Clock,
  Cloud,
  Copy,
  FileWarning,
  GitMerge,
  Laptop,
  Lock,
  LockOpen,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Swords,
  Trash2,
  Undo2,
  UserX,
  type LucideIcon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { Progress, migratingText } from '@/components/cloud-encryption'
import { useCloudStatus } from '@/components/cloud-keys'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type CleanupPreview, type SyncDevice, type ConflictOption, type SkipReason, type SyncChange, type SyncConflict, type SyncPreview, type SyncSkipped, type SyncStaleInUse } from '@/lib/api'
import { formatBytes, formatDate, timeAgo } from '@/lib/format'
import { cn } from '@/lib/utils'

export function SyncPage() {
  const { data, isLoading } = useCloudStatus()
  if (isLoading) return <Skeleton className="mx-auto h-40 max-w-4xl" />
  const st = data?.status
  if (!st || !st.setUp || !st.unlocked || st.error) {
    const [title, text] = !st
      ? ['Sync is not set up', 'Choose a cloud folder (Google Drive, Dropbox, OneDrive or iCloud Drive) and set up sync in Settings → Cloud.']
      : st.error
        ? ["Can't read the cloud folder", st.error]
        : !st.setUp
          ? ['Sync is not set up yet', 'The cloud folder is chosen. Finish setting up sync (encryption and recovery key) in Settings → Cloud.']
          : ['Sync is locked on this computer', 'This folder is encrypted. Enter the passphrase or recovery key in Settings → Cloud.']
    return (
      <div className="mx-auto max-w-4xl">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              {st?.setUp && !st.unlocked ? <Lock className="size-4 text-primary" /> : <Cloud className="size-4 text-primary" />} {title}
            </CardTitle>
            <CardDescription>{text}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button size="sm" render={<Link to="/settings#cloud" />} nativeButton={false}>
              <Settings2 /> Settings → Cloud
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }
  return <SyncReady />
}

function SyncReady() {
  const { data: polled } = useQuery({ queryKey: ['cloud-status'], queryFn: api.cloudStatus, refetchInterval: (q) => (q.state.data?.status?.migrating ? 3000 : false) })
  const { data: first } = useCloudStatus()
  const data = polled ?? first
  const st = data!.status!
  const qc = useQueryClient()
  const [preview, setPreview] = useState<SyncPreview | null>(null)
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<'preview' | 'apply' | null>(null)
  const devices = useQuery({ queryKey: ['sync-devices'], queryFn: api.syncDevices })

  const runPreview = async () => {
    setBusy('preview')
    try {
      const p = await api.syncPreview()
      setPreview(p)
      setChoices(Object.fromEntries(p.conflicts.map((c) => [c.id, c.selected])))
      qc.invalidateQueries({ queryKey: ['sync-sessions'] })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const apply = async () => {
    if (!preview) return
    setBusy('apply')
    try {
      const r = await api.syncApply(preview.id, choices)
      const written = r.profiles.reduce((n, p) => n + p.written.length, 0)
      const uploaded = r.profiles.reduce((n, p) => n + p.uploaded, 0)
      const left = r.profiles.reduce((n, p) => n + p.skipped.length + p.conflictsLeft.length, 0)
      toast.success(`Synced: ${uploaded} uploaded, ${written} written here${left ? `, ${left} left for later` : ''}`, {
        description: r.backupDir ? `Backups of changed files: ${r.backupDir}` : 'No local file was changed, so no backup was needed.',
        duration: 10_000,
      })
      setPreview(null)
      for (const k of ['cloud-status', 'sync-devices', 'sync-sessions', 'sessions', 'settings']) qc.invalidateQueries({ queryKey: [k] })
    } catch (e) {
      toast.error((e as Error).message)
      if ((e as { status?: number }).status === 409) setPreview(null)
    } finally {
      setBusy(null)
    }
  }

  const lastSync = Object.entries(st.lastSync)
  const stale = staleNotes(preview?.staleInUse ?? [])
  const changes = preview ? preview.uploads.length + preview.downloads.length + preview.updates.length + preview.merges.length + preview.conflicts.length : 0

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            Cloud folder
            {st.encrypted ? (
              <Badge className="gap-1">
                <ShieldCheck className="size-3" /> Encrypted
              </Badge>
            ) : (
              <Badge variant="secondary" className="gap-1">
                <LockOpen className="size-3" /> Not encrypted
              </Badge>
            )}
          </CardTitle>
          <CardDescription className="min-w-0">
            <code className="block truncate font-mono text-xs" title={st.folder}>
              {st.folder}
            </code>
          </CardDescription>
          <CardAction>
            <Button size="sm" variant="ghost" className="text-muted-foreground" render={<Link to="/settings#cloud" />} nativeButton={false}>
              <Settings2 /> Settings
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-muted-foreground">
            <span>
              This device: <span className="text-foreground">{st.device.name}</span>
            </span>
            {lastSync.length === 0 ? (
              <span>Never synced from this computer</span>
            ) : (
              lastSync.map(([profile, at]) => (
                <span key={profile} title={formatDate(Date.parse(at))}>
                  Last sync{lastSync.length > 1 ? ` (${profile})` : ''}: <span className="text-foreground">{timeAgo(Date.parse(at))}</span>
                </span>
              ))
            )}
          </div>
          {st.migrating && <MigrationNote mig={st.migrating} selfId={st.device.id} />}
          {preview?.paused && !st.migrating && <Warning icon={RefreshCw}>{preview.paused.message}</Warning>}
          <ConflictedCopies names={[...new Set([...st.conflictedCopies, ...(preview?.conflictedCopies ?? [])])]} />
          {preview?.duplicateDevice && (
            <Warning icon={Copy}>
              Another computer is writing this device's file in the cloud folder (same device id, e.g. a cloned disk or copied cache folder). Delete{' '}
              <code className="font-mono">device-id</code> in the cache folder on one of them, then sync again.
            </Warning>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button size="sm" variant={preview ? 'outline' : 'default'} disabled={!!busy} onClick={runPreview}>
              <RefreshCw className={cn(busy === 'preview' && 'animate-spin')} /> {preview ? 'Preview again' : 'Preview changes'}
            </Button>
            {preview && !preview.paused && (
              <Button size="sm" disabled={!!busy} onClick={apply}>
                <Cloud className={cn(busy === 'apply' && 'animate-pulse')} /> Sync now
              </Button>
            )}
            <span className="text-xs text-muted-foreground">
              {preview
                ? `Previewed ${timeAgo(Date.parse(preview.createdAt))}. Every local file that changes is backed up first; nothing is deleted.`
                : 'Nothing is written until you press Sync now.'}
            </span>
          </div>
        </CardContent>
      </Card>

      {preview && !preview.paused && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Changes</CardTitle>
            <CardDescription>{changes === 0 ? 'Everything is in sync.' : `${changes} change${changes === 1 ? '' : 's'}. Sync now applies them.`}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {preview.staleInUse.length > 0 && (
              <Warning icon={Clock}>
                {preview.staleInUse.length === 1 ? 'A session was' : `${preview.staleInUse.length} sessions were`} open on{' '}
                {[...new Set(preview.staleInUse.map((x) => x.from.name))].join(', ')}, which hasn't been seen for a day or more.{' '}
                {preview.staleInUse.length === 1 ? 'It syncs' : 'They sync'} as usual; local files are backed up first.
              </Warning>
            )}
            {preview.conflicts.length > 0 && <Conflicts items={preview.conflicts} choices={choices} stale={stale} onChoose={(id, v) => setChoices({ ...choices, [id]: v })} />}
            <Group icon={ArrowUpFromLine} title="Uploads" hint="From this computer to the cloud folder" items={preview.uploads} />
            <Group icon={ArrowDownToLine} title="Downloads" hint="New here, from your other devices" items={preview.downloads} stale={stale} />
            <Group icon={RefreshCw} title="Updates" hint="Newer on another device; replaces the copy here (backed up first)" items={preview.updates} stale={stale} />
            <Group icon={GitMerge} title="Merges" hint="Changed on both sides and combined; sessions that continued on both are kept as two" items={preview.merges} stale={stale} />
            <Skipped items={preview.skipped} />
            <Errors items={preview.errors} />
            {Object.keys(preview.settings).length > 0 && (
              <p className="pt-1 text-xs text-muted-foreground">
                Settings from other devices:{' '}
                {Object.entries(preview.settings)
                  .map(([k, d]) => `${k} (${d.name})`)
                  .join(', ')}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <CleanupCard disabled={!!st.migrating} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Devices</CardTitle>
          <CardDescription>
            Computers that sync through this folder. Forget one you no longer use (sold, wiped, renamed): this computer then ignores its files when merging and
            when cleaning up old versions. Only this computer's choice; Undo any time.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {devices.isLoading ? (
            <Skeleton className="mx-4 h-16" />
          ) : devices.error ? (
            <p className="px-4 text-sm text-muted-foreground">{(devices.error as Error).message}</p>
          ) : !devices.data?.length ? (
            <p className="px-4 text-sm text-muted-foreground">No device has synced yet. Preview and sync to add this one.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Name</TableHead>
                  <TableHead>Last update</TableHead>
                  <TableHead>Profiles</TableHead>
                  <TableHead className="text-right">Files</TableHead>
                  <TableHead className="text-right">Sessions in use</TableHead>
                  <TableHead className="pr-4 text-right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {devices.data.map((d) => (
                  <TableRow key={d.id} className={cn(d.forgotten && 'text-muted-foreground')}>
                    <TableCell className="pl-4">
                      <span className="flex items-center gap-2">
                        <Laptop className="size-4 text-muted-foreground" />
                        {d.name}
                        {d.self && <Badge variant="secondary">This computer</Badge>}
                        {d.forgotten && (
                          <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
                            <UserX className="size-3" /> Forgotten
                          </Badge>
                        )}
                      </span>
                    </TableCell>
                    <TableCell className="text-muted-foreground" title={d.updatedAt ? formatDate(Date.parse(d.updatedAt)) : undefined}>
                      {d.updatedAt ? timeAgo(Date.parse(d.updatedAt)) : '—'}
                    </TableCell>
                    <TableCell className="text-muted-foreground">{d.profiles.join(', ') || '—'}</TableCell>
                    <TableCell className="text-right tabular-nums">{d.files}</TableCell>
                    <TableCell className="text-right tabular-nums">{d.inUse || '—'}</TableCell>
                    <TableCell className="pr-4 text-right">{!d.self && <ForgetButton device={d} />}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ---------- pieces ----------

function MigrationNote({ mig, selfId }: { mig: NonNullable<import('@/lib/api').CloudStatus['migrating']>; selfId: string }) {
  const self = mig.by === selfId
  const following = mig.phase === 'following'
  return (
    <div className="space-y-2 rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_40%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_10%,transparent)] p-3 text-xs">
      <p className="flex items-center gap-2">
        <RefreshCw className={cn('size-4 shrink-0 text-[var(--status-idle)]', !following && 'animate-spin')} />
        <span>
          {self ? (
            <>
              {migratingText(mig, selfId)}. {following ? 'Waiting for your other computers to sync.' : 'Continue or finish it in '}
              {!following && (
                <Link to="/settings#cloud" className="underline underline-offset-2">
                  Settings → Cloud
                </Link>
              )}
              {following && (
                <>
                  {' '}
                  <Link to="/settings#cloud" className="underline underline-offset-2">
                    Finish it in Settings → Cloud
                  </Link>
                </>
              )}
            </>
          ) : following ? (
            <>{migratingText(mig, selfId)}. The copy is done: Preview and Sync now to switch this computer over.</>
          ) : (
            <>
              Paused: encryption is being changed on {mig.byName ?? mig.by}
              {mig.total ? ` — ${(mig.done ?? 0).toLocaleString()}/${mig.total.toLocaleString()}` : ''}. Sync resumes when that finishes.
            </>
          )}
        </span>
      </p>
      {!following && <Progress done={mig.done ?? 0} total={mig.total ?? 0} className="pl-6" />}
    </div>
  )
}

function CleanupCard({ disabled }: { disabled: boolean }) {
  const [preview, setPreview] = useState<CleanupPreview | null>(null)
  const [busy, setBusy] = useState<'preview' | 'remove' | null>(null)
  const qc = useQueryClient()
  const look = async () => {
    setBusy('preview')
    try {
      setPreview(await api.cleanupPreview())
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const remove = async () => {
    if (!preview) return
    setBusy('remove')
    try {
      const r = await api.cleanup(preview.id)
      toast.success(`Removed ${r.removed.toLocaleString()} old version${r.removed === 1 ? '' : 's'} (${formatBytes(r.bytes)}).`, {
        description: 'Your cloud service keeps deleted files in its trash for a while (Google Drive: 30 days); empty it to free the space now.',
        duration: 10_000,
      })
      setPreview(null)
      qc.invalidateQueries({ queryKey: ['sync-devices'] })
    } catch (e) {
      toast.error((e as Error).message)
      if ((e as { status?: number }).status === 409) setPreview(null)
    } finally {
      setBusy(null)
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Clean up old versions</CardTitle>
        <CardDescription>
          Files in the cloud folder that no device uses any more (earlier versions of settings and sessions). They are your version history until you remove
          them. Files from the last hour and anything a device still lists are kept.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {preview && (
          <div className="rounded-lg border bg-muted/30 p-3">
            {preview.count === 0 ? (
              <p className="text-muted-foreground">Nothing to clean up.</p>
            ) : (
              <p>
                <span className="font-medium tabular-nums">{preview.count.toLocaleString()}</span> old version{preview.count === 1 ? '' : 's'},{' '}
                <span className="font-medium tabular-nums">{formatBytes(preview.bytes)}</span>
                {Object.keys(preview.profiles).length > 1 &&
                  ` (${Object.entries(preview.profiles)
                    .map(([p, v]) => `${p}: ${v.count}`)
                    .join(', ')})`}
              </p>
            )}
            {preview.skippedProfiles.length > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                Not checked: {preview.skippedProfiles.map((s) => `${s.profile} (${s.reason})`).join(', ')}
              </p>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={disabled || !!busy} onClick={look}>
            <RefreshCw className={cn(busy === 'preview' && 'animate-spin')} /> {preview ? 'Check again' : 'Check'}
          </Button>
          {preview && preview.count > 0 && (
            <Button size="sm" variant="destructive" disabled={!!busy} onClick={remove}>
              <Trash2 /> Remove {preview.count.toLocaleString()}
            </Button>
          )}
          <span className="text-xs text-muted-foreground">
            {disabled ? 'Not while encryption is being changed.' : 'Removed files go to your cloud service\'s trash (Google Drive keeps them 30 days).'}
          </span>
        </div>
      </CardContent>
    </Card>
  )
}

function ForgetButton({ device }: { device: SyncDevice }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const qc = useQueryClient()
  const run = async (undo: boolean) => {
    setBusy(true)
    try {
      await api.forgetDevice(device.id, undo)
      toast.success(undo ? `${device.name} is back: its files are used again.` : `Forgot ${device.name}.`)
      setOpen(false)
      for (const k of ['sync-devices', 'sync-sessions', 'sync-live']) qc.invalidateQueries({ queryKey: [k] })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (device.forgotten)
    return (
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(true)}>
        <Undo2 /> Undo
      </Button>
    )
  return (
    <>
      <Tooltip>
        <TooltipTrigger render={<Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setOpen(true)} />}>
          <UserX /> Forget
        </TooltipTrigger>
        <TooltipContent>Ignore this device's files from now on (this computer only)</TooltipContent>
      </Tooltip>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Forget {device.name}?</DialogTitle>
            <DialogDescription>For a computer you no longer use. Nothing is deleted now.</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>This computer stops taking sessions and settings from {device.name}, and stops waiting for it.</li>
            <li>Clean up old versions may then remove files only {device.name} still used.</li>
            <li>If {device.name} syncs again, its files are still ignored here until you press Undo.</li>
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={busy} onClick={() => run(false)}>
              <UserX /> Forget {device.name}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

function Warning({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <p className="flex gap-2 rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_40%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_10%,transparent)] p-3 text-xs">
      <Icon className="mt-0.5 size-4 shrink-0 text-[var(--status-idle)]" />
      <span>{children}</span>
    </p>
  )
}

function ConflictedCopies({ names }: { names: string[] }) {
  if (!names.length) return null
  return (
    <Warning icon={FileWarning}>
      Your cloud app made {names.length} "conflicted copy" file{names.length === 1 ? '' : 's'} in the folder. AgentsDotSync ignores them; you can delete them in
      your cloud app: <code className="font-mono">{names.slice(0, 3).join(', ')}</code>
      {names.length > 3 ? ` and ${names.length - 3} more` : ''}.
    </Warning>
  )
}

/** "project:$HOME/Code/app//<id>.jsonl" → ["~/Code/app", "<id>.jsonl"]; other names as they are. */
function prettyName(name: string): [string, string | null] {
  if (name === 'appstate:.claude.json') return ['.claude.json', 'MCP servers and project settings']
  const m = name.match(/^project(?:dir)?:(.+?)\/\/(.+)$/)
  if (m) return [m[2]!, m[1]!.replace(/^\$HOME/, '~')]
  return [name, null]
}

function NameCell({ name, profile, extra }: { name: string; profile: string; extra?: ReactNode }) {
  const [file, where] = prettyName(name)
  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate font-mono text-xs" title={name}>
          {file}
        </span>
        {profile !== 'default' && (
          <Badge variant="outline" className="font-normal">
            {profile}
          </Badge>
        )}
      </div>
      {(where || extra) && (
        <div className="truncate text-xs text-muted-foreground">
          {where}
          {where && extra ? ' · ' : ''}
          {extra}
        </div>
      )}
    </div>
  )
}

const KIND: Record<NonNullable<SyncChange['kind']>, string> = {
  history: 'prompt history, lines combined',
  appstate: 'merged key by key',
  fork: 'continued on both: kept as two sessions',
  'fast-forward': 'continued on the other device',
  restore: 'restored',
}

const DAY_MS = 24 * 60 * 60_000

/** "<profile>:<name>" → "was in use on <device> (not seen for N days)", for in-use marks the engine found stale. */
function staleNotes(items: SyncStaleInUse[]): Map<string, string> {
  const now = Date.now()
  return new Map(
    items.map((x) => {
      const days = Math.max(1, Math.floor((now - Date.parse(x.lastSeen)) / DAY_MS))
      return [`${x.profile}:${x.name}`, `was in use on ${x.from.name} (not seen for ${days} day${days === 1 ? '' : 's'})`]
    }),
  )
}

function Group({ icon: Icon, title, hint, items, stale }: { icon: LucideIcon; title: string; hint: string; items: SyncChange[]; stale?: Map<string, string> }) {
  if (!items.length) return null
  const size = items.reduce((n, i) => n + i.size, 0)
  return (
    <Collapsible className="rounded-lg border">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50">
        <ChevronRight className="size-4 text-muted-foreground transition-transform group-data-[panel-open]:rotate-90" />
        <Icon className="size-4 text-primary" />
        <span className="font-medium">{title}</span>
        <Badge variant="secondary" className="tabular-nums">
          {items.length}
        </Badge>
        <span className="hidden truncate text-xs text-muted-foreground sm:inline">{hint}</span>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{formatBytes(size)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="divide-y border-t">
          {items.map((i) => (
            <li key={`${i.profile}:${i.name}`} className="flex items-center gap-3 px-3 py-1.5">
              <NameCell
                name={i.name}
                profile={i.profile}
                extra={
                  [i.from && `from ${i.from.name}`, i.kind && KIND[i.kind], i.forkName && `other copy: ${prettyName(i.forkName)[0]}`, stale?.get(`${i.profile}:${i.name}`)].filter(Boolean).join(' · ') ||
                  undefined
                }
              />
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatBytes(i.size)}</span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

const REASONS: Record<SkipReason, string> = {
  'in-use': 'open on another device; comes over once it has ended there',
  'not-ended': 'open on this computer; waits until the session has ended here',
  'not-arrived': "the cloud app hasn't finished downloading it yet",
  'changed-since-preview': 'changed after the preview; preview again',
  'unsafe-name': 'a file name that is not safe to write here',
  unresolved: 'conflict left for later',
}

function Skipped({ items }: { items: SyncSkipped[] }) {
  if (!items.length) return null
  return (
    <Collapsible className="rounded-lg border">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50">
        <ChevronRight className="size-4 text-muted-foreground transition-transform group-data-[panel-open]:rotate-90" />
        <CircleSlash className="size-4 text-muted-foreground" />
        <span className="font-medium">Skipped</span>
        <Badge variant="secondary" className="tabular-nums">
          {items.length}
        </Badge>
        <span className="hidden truncate text-xs text-muted-foreground sm:inline">Left as they are this time</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="divide-y border-t">
          {items.map((i) => (
            <li key={`${i.profile}:${i.name}:${i.reason}`} className="flex items-center gap-3 px-3 py-1.5">
              <NameCell name={i.name} profile={i.profile} extra={[i.from && i.reason === 'in-use' ? `in use on ${i.from.name}` : null, REASONS[i.reason], i.detail].filter(Boolean).join(' · ')} />
              {i.reason === 'in-use' && <Lock className="size-3.5 shrink-0 text-muted-foreground" />}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

function Errors({ items }: { items: SyncPreview['errors'] }) {
  if (!items.length) return null
  return (
    <div className="rounded-lg border border-destructive/30">
      <div className="flex items-center gap-2 px-3 py-2 text-sm">
        <AlertTriangle className="size-4 text-destructive" />
        <span className="font-medium">Errors</span>
        <Badge variant="destructive" className="tabular-nums">
          {items.length}
        </Badge>
        <span className="hidden text-xs text-muted-foreground sm:inline">Device files that couldn't be read; retried on the next sync</span>
      </div>
      <ul className="divide-y border-t border-destructive/20">
        {items.map((e) => (
          <li key={e.name} className="px-3 py-1.5 text-xs">
            <span className="font-mono">{e.name}</span> <span className="text-muted-foreground">· {e.error}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Conflicts({ items, choices, stale, onChoose }: { items: SyncConflict[]; choices: Record<string, string>; stale: Map<string, string>; onChoose: (id: string, source: string) => void }) {
  return (
    <div className="rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_45%,transparent)]">
      <div className="flex items-center gap-2 px-3 py-2 text-sm">
        <Swords className="size-4 text-[var(--status-idle)]" />
        <span className="font-medium">Conflicts</span>
        <Badge variant="secondary" className="tabular-nums">
          {items.length}
        </Badge>
        <span className="hidden text-xs text-muted-foreground sm:inline">Changed on more than one device: pick the version to keep (the newest is picked)</span>
      </div>
      <ul className="divide-y border-t">
        {items.map((c) => {
          const chosen = choices[c.id] ?? c.selected
          // this computer's version against the chosen one (or the first other one when this computer's is chosen)
          const withText = c.options.filter((o) => typeof o.text === 'string')
          const mine = withText.find((o) => o.source === 'local')
          const other = withText.find((o) => o.source !== 'local' && o.source === chosen) ?? withText.find((o) => o.source !== 'local')
          return (
            <li key={c.id} className="space-y-2 px-3 py-2">
              <NameCell name={c.name} profile={c.profile} extra={stale.get(`${c.profile}:${c.name}`)} />
              <div role="radiogroup" aria-label={`Version of ${c.name}`} className="grid gap-2 sm:grid-cols-2">
                {c.options.map((o) => (
                  <ConflictChoice key={o.source} option={o} checked={chosen === o.source} onClick={() => onChoose(c.id, o.source)} />
                ))}
              </div>
              {mine && other ? (
                <Diff a={mine.text!} b={other.text!} aLabel={mine.deviceName} bLabel={other.deviceName} />
              ) : (
                <p className="text-xs text-muted-foreground">The version not kept stays in the cloud folder's history, and local files are backed up before they change.</p>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ConflictChoice({ option, checked, onClick }: { option: ConflictOption; checked: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onClick}
      className={cn('flex items-center gap-3 rounded-lg border p-2 text-left text-sm transition-colors hover:bg-muted/50', checked && 'border-primary ring-1 ring-primary')}
    >
      <span className={cn('size-4 shrink-0 rounded-full border', checked && 'border-[5px] border-primary')} />
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{option.source === 'local' ? 'This computer' : option.deviceName}</span>
        <span className="block text-xs text-muted-foreground">
          {formatDate(option.mtimeMs)} · {formatBytes(option.size)}
        </span>
      </span>
    </button>
  )
}

/** A small line diff (longest common subsequence), for text versions when the preview carries them. */
function Diff({ a, b, aLabel, bLabel }: { a: string; b: string; aLabel: string; bLabel: string }) {
  const lines = (t: string) => t.replace(/\n$/, '').split('\n').slice(0, 400)
  const x = lines(a)
  const y = lines(b)
  const dp = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0))
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
  const out: { t: ' ' | '-' | '+'; s: string }[] = []
  let i = 0
  let j = 0
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ t: ' ', s: x[i++]! })
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ t: '-', s: x[i++]! })
    else out.push({ t: '+', s: y[j++]! })
  }
  while (i < x.length) out.push({ t: '-', s: x[i++]! })
  while (j < y.length) out.push({ t: '+', s: y[j++]! })
  return (
    <div className="overflow-hidden rounded-md border">
      <div className="flex gap-4 border-b bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
        <span className="text-destructive">− {aLabel}</span>
        <span className="text-[var(--status-working)]">+ {bLabel}</span>
      </div>
      <pre className="max-h-64 overflow-auto p-2 font-mono text-xs leading-5">
        {out.map((l, k) => (
          <div key={k} className={cn(l.t === '-' && 'bg-destructive/10 text-destructive', l.t === '+' && 'bg-[color-mix(in_oklch,var(--status-working)_12%,transparent)]')}>
            {l.t} {l.s}
          </div>
        ))}
      </pre>
    </div>
  )
}
