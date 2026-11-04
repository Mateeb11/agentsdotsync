// Settings → Cloud: turn encryption on or off (a migration of every file in the folder, with progress), finish a switch
// that waits for other devices, and Start over (danger zone). Recovery words live only in this component's memory.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, LockOpen, RefreshCw, ShieldCheck, ShieldOff, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ConfirmWords, RecoveryWords } from '@/components/cloud-keys'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api, type CloudStatusResponse, type DeviceInfo, type EncryptionSwitchResult, type Migrating } from '@/lib/api'
import { cn } from '@/lib/utils'

const TRASH_NOTE =
  "Old copies are deleted from the folder, and your cloud service keeps deleted files in its trash for a while (Google Drive: 30 days). Empty the trash afterwards for a clean switch."

function useRefresh() {
  const qc = useQueryClient()
  return () => {
    for (const k of ['cloud-status', 'cloud-folders', 'sync-sessions', 'sync-devices', 'sync-live']) qc.invalidateQueries({ queryKey: [k] })
  }
}

/** Cloud status, polled every second while a switch is running on this computer (to show done / total). */
function useStatusWhile(running: boolean) {
  return useQuery({ queryKey: ['cloud-status'], queryFn: api.cloudStatus, refetchInterval: running ? 1000 : false })
}

export function Progress({ done, total, className }: { done: number; total: number; className?: string }) {
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
  return (
    <div className={cn('space-y-1', className)}>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
        <div className={cn('h-full rounded-full bg-primary transition-[width]', total === 0 && 'w-1/3 animate-pulse')} style={total > 0 ? { width: `${pct}%` } : undefined} />
      </div>
      <p className="text-xs text-muted-foreground tabular-nums">{total > 0 ? `${done.toLocaleString()} of ${total.toLocaleString()} files rewritten` : 'Counting files…'}</p>
    </div>
  )
}

export function migratingText(m: Migrating, selfId: string) {
  const who = m.by === selfId ? 'this computer' : (m.byName ?? m.by)
  return `Encryption is being turned ${m.to === 'encrypted' ? 'on' : 'off'} on ${who}`
}

function Block({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-3 py-3">
      <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">{title}</div>
      {children}
    </div>
  )
}

/** Current mode, the on / off switch, and the progress of a switch in progress. */
export function EncryptionBlock({ data }: { data: CloudStatusResponse }) {
  const st = data.status!
  const [running, setRunning] = useState(false)
  const [dialog, setDialog] = useState<'on' | 'off' | null>(null)
  const [words, setWords] = useState<{ words: string[]; indexes: number[] } | null>(null)
  const live = useStatusWhile(running)
  const mig = live.data?.status?.migrating ?? st.migrating
  const refresh = useRefresh()

  /** Runs (or continues) a switch; the request returns once the copy is done. */
  const run = async (body: { to: 'encrypted' | 'plain'; passphrase?: string; confirm?: string }) => {
    setRunning(true)
    try {
      const r = await api.cloudEncryption(body)
      if (r.recoveryWords) setWords({ words: r.recoveryWords, indexes: r.confirmIndexes ?? [] })
      announce(r)
      return true
    } catch (e) {
      toast.error((e as Error).message)
      return false
    } finally {
      setRunning(false)
      refresh()
    }
  }

  return (
    <Block
      title={
        <>
          Encryption
          {st.encrypted ? (
            <Badge className="gap-1">
              <ShieldCheck className="size-3" /> On
            </Badge>
          ) : (
            <Badge variant="secondary" className="gap-1">
              <LockOpen className="size-3" /> Off
            </Badge>
          )}
        </>
      }
    >
      {mig ? (
        <SwitchProgress mig={mig} selfId={st.device.id} running={running} onContinue={() => run({ to: mig.to })} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {st.encrypted
              ? 'Files and file names in the cloud folder are encrypted. Only computers with the passphrase or recovery key can read them.'
              : 'Files in the cloud folder are compressed but not encrypted: anyone who can open the folder can read your conversations and settings.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {st.encrypted ? (
              <Button size="sm" variant="outline" onClick={() => setDialog('off')}>
                <ShieldOff /> Turn encryption off
              </Button>
            ) : (
              <Button size="sm" onClick={() => setDialog('on')}>
                <ShieldCheck /> Turn encryption on
              </Button>
            )}
            <span className="text-xs text-muted-foreground">Every file is rewritten; other computers pause sync until they have followed.</span>
          </div>
        </>
      )}
      <OffDialog open={dialog === 'off'} running={running} done={live.data?.status?.migrating?.done ?? 0} total={live.data?.status?.migrating?.total ?? 0} onClose={() => setDialog(null)} onRun={run} />
      <OnDialog
        open={dialog === 'on'}
        min={data.minPassphrase}
        running={running}
        done={live.data?.status?.migrating?.done ?? 0}
        total={live.data?.status?.migrating?.total ?? 0}
        onClose={() => setDialog(null)}
        onRun={run}
      />
      <WordsDialog value={words} onClose={() => setWords(null)} />
    </Block>
  )
}

function announce(r: EncryptionSwitchResult) {
  const what = r.to === 'encrypted' ? 'Encryption is on' : 'Encryption is off'
  if (r.phase === 'done') toast.success(`${what}.`, { description: TRASH_NOTE, duration: 10_000 })
  else if (r.phase === 'following')
    toast.success(`Files rewritten. ${what} once your other computers have synced.`, {
      description: r.pending.length ? `Waiting for: ${r.pending.map((d) => d.name).join(', ')}` : undefined,
      duration: 10_000,
    })
}

function SwitchProgress({ mig, selfId, running, onContinue }: { mig: Migrating; selfId: string; running: boolean; onContinue: () => void }) {
  const self = mig.by === selfId
  const following = mig.phase === 'following'
  const [pending, setPending] = useState<DeviceInfo[] | null>(null)
  const [busy, setBusy] = useState(false)
  const refresh = useRefresh()

  const check = async (force: boolean) => {
    setBusy(true)
    try {
      const r = await api.cloudEncryptionFinish(force)
      setPending(r.pending)
      if (r.phase === 'done') {
        announce(r)
        refresh()
      } else if (!force) toast.message(`Still waiting for ${r.pending.map((d) => d.name).join(', ') || 'other computers'}.`)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  // the devices still pending, once, when this computer is waiting on them
  useEffect(() => {
    if (!self || !following) return
    api
      .cloudEncryptionFinish(false)
      .then((r) => {
        setPending(r.pending)
        if (r.phase === 'done') refresh()
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [self, following])

  return (
    <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <p className="flex items-center gap-2 text-sm font-medium">
        <RefreshCw className={cn('size-4 text-primary', (running || !following) && 'animate-spin')} />
        {migratingText(mig, selfId)}
      </p>
      {!following && <Progress done={mig.done ?? 0} total={mig.total ?? 0} />}
      {!following && self && !running && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={onContinue}>
            Continue the switch
          </Button>
          <span className="text-xs text-muted-foreground">The switch was interrupted. It continues where it stopped.</span>
        </div>
      )}
      {!following && !self && <p className="text-xs text-muted-foreground">Sync is paused on this computer until that finishes.</p>}
      {following && self && (
        <>
          <p className="text-xs text-muted-foreground">
            Every file is rewritten. Other computers switch over the next time they sync; then the old copies are removed.
            {pending && pending.length > 0 && (
              <>
                {' '}
                Still waiting for: <span className="font-medium text-foreground">{pending.map((d) => d.name).join(', ')}</span>.
              </>
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => check(false)}>
              <RefreshCw className={cn(busy && 'animate-spin')} /> Check again
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => check(true)}>
              Finish now (other devices will re-upload)
            </Button>
          </div>
        </>
      )}
      {following && !self && <p className="text-xs text-muted-foreground">Sync once on this computer (Sync page) to switch over.</p>}
      <p className="text-xs text-muted-foreground">{TRASH_NOTE}</p>
    </div>
  )
}

type RunFn = (body: { to: 'encrypted' | 'plain'; passphrase?: string; confirm?: string }) => Promise<boolean>

function OffDialog({ open, running, done, total, onClose, onRun }: { open: boolean; running: boolean; done: number; total: number; onClose: () => void; onRun: RunFn }) {
  const [typed, setTyped] = useState('')
  const close = () => {
    setTyped('')
    onClose()
  }
  const go = async () => {
    if (await onRun({ to: 'plain', confirm: typed })) close()
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !running && close()}>
      <DialogContent showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>Turn encryption off?</DialogTitle>
          <DialogDescription>Every file in the cloud folder is rewritten without encryption.</DialogDescription>
        </DialogHeader>
        {running ? (
          <Progress done={done} total={total} />
        ) : (
          <div className="space-y-3">
            <p className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
              <span>
                Anyone with access to your Drive (or the folder's cloud account) could then read your conversations, prompts, tool output and settings. File names
                stay hashed, but the contents are only compressed.
              </span>
            </p>
            <p className="text-xs text-muted-foreground">{TRASH_NOTE}</p>
            <div className="space-y-1.5">
              <Label htmlFor="ads-decrypt">
                Type <span className="font-mono font-semibold">DECRYPT</span> to confirm
              </Label>
              <Input id="ads-decrypt" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && typed === 'DECRYPT' && go()} />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={running} onClick={close}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={running || typed !== 'DECRYPT'} onClick={go}>
            {running ? <RefreshCw className="animate-spin" /> : <ShieldOff />} Turn encryption off
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function OnDialog({ open, min, running, done, total, onClose, onRun }: { open: boolean; min: number; running: boolean; done: number; total: number; onClose: () => void; onRun: RunFn }) {
  const [pass, setPass] = useState('')
  const [pass2, setPass2] = useState('')
  const close = () => {
    setPass('')
    setPass2('')
    onClose()
  }
  const go = async () => {
    if (await onRun({ to: 'encrypted', passphrase: pass })) close()
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !running && close()}>
      <DialogContent showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>Turn encryption on</DialogTitle>
          <DialogDescription>Every file in the cloud folder is rewritten, encrypted. Then you get a recovery key to save.</DialogDescription>
        </DialogHeader>
        {running ? (
          <Progress done={done} total={total} />
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="ads-on-pass">Passphrase</Label>
              <Input id="ads-on-pass" type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} />
              <p className={cn('text-xs', pass && pass.length < min ? 'text-destructive' : 'text-muted-foreground')}>At least {min} characters. Other computers ask for it once.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ads-on-pass2">Type it again</Label>
              <Input id="ads-on-pass2" type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} />
              {pass2 && pass !== pass2 && <p className="text-xs text-destructive">The two don't match.</p>}
            </div>
            <p className="text-xs text-muted-foreground">{TRASH_NOTE}</p>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={running} onClick={close}>
            Cancel
          </Button>
          <Button disabled={running || pass.length < min || pass !== pass2} onClick={go}>
            {running ? <RefreshCw className="animate-spin" /> : <ShieldCheck />} Encrypt everything
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The new recovery key after turning encryption on: words, then type a few back (same steps as setup). */
function WordsDialog({ value, onClose }: { value: { words: string[]; indexes: number[] } | null; onClose: () => void }) {
  const [step, setStep] = useState<'words' | 'confirm'>('words')
  const done = () => {
    setStep('words')
    onClose()
  }
  return (
    <Dialog open={!!value}>
      <DialogContent className="sm:max-w-xl" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Your recovery key</DialogTitle>
          <DialogDescription>
            {step === 'words' ? 'It opens your synced data if you forget the passphrase. Shown only now: save it in your password manager.' : 'Type these words from the recovery key.'}
          </DialogDescription>
        </DialogHeader>
        {value && step === 'words' && <RecoveryWords words={value.words} />}
        {value && step === 'confirm' && (
          <ConfirmWords
            words={value.words}
            indexes={value.indexes}
            onBack={() => setStep('words')}
            onOk={() => {
              toast.success('Recovery key saved')
              done()
            }}
          />
        )}
        {step === 'words' && (
          <DialogFooter>
            <Button onClick={() => setStep('confirm')}>I saved it</Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Danger zone: empty the AgentsDotSync folder in the cloud. Shown when set up (also when locked: lost both secrets). */
export function StartOverBlock({ folder, root }: { folder: string; root: string }) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = useRefresh()
  const close = () => {
    setTyped('')
    setOpen(false)
  }
  const go = async () => {
    setBusy(true)
    try {
      const r = await api.cloudStartOver(typed)
      toast.success(`Started over: ${r.removed.toLocaleString()} files removed from the cloud folder.`, { description: TRASH_NOTE, duration: 10_000 })
      close()
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3 py-3">
      <div className="rounded-lg border border-destructive/40 p-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-destructive">Danger zone · Start over</p>
            <p className="text-xs text-muted-foreground">
              Deletes everything AgentsDotSync keeps in the cloud folder, for every computer. For when the passphrase and recovery key are both lost, or to begin
              again from this computer's files.
            </p>
          </div>
          <Button size="sm" variant="destructive" onClick={() => setOpen(true)}>
            <Trash2 /> Start over…
          </Button>
        </div>
      </div>
      <Dialog open={open} onOpenChange={(o) => !o && !busy && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Start over?</DialogTitle>
            <DialogDescription>This can't be undone from AgentsDotSync.</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>
              Everything in <code className="font-mono text-xs break-all">{`${folder}/${root}`}</code> is deleted: synced sessions and settings of all your
              computers, version history, the keys.
            </li>
            <li>Local files are not touched, on this or any other computer.</li>
            <li>This computer forgets the key. You then set up sync again here (it uploads again from local files); other computers set up or unlock again.</li>
            <li>{TRASH_NOTE}</li>
          </ul>
          <div className="space-y-1.5">
            <Label htmlFor="ads-start-over">
              Type <span className="font-mono font-semibold">START OVER</span> to confirm
            </Label>
            <Input id="ads-start-over" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={busy || typed !== 'START OVER'} onClick={go}>
              {busy ? <RefreshCw className="animate-spin" /> : <Trash2 />} Delete and start over
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
