// Settings → Cloud, after a folder is chosen: set up (encrypted or not), unlock on another computer, and the keys
// (change passphrase, new recovery key, disconnect). Recovery words live only in this component's memory.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Download, KeyRound, Lock, LockOpen, LogOut, RefreshCw, ShieldAlert, ShieldCheck, Unplug } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { EncryptionBlock, StartOverBlock } from '@/components/cloud-encryption'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { api, type CloudStatusResponse } from '@/lib/api'
import { formatDate } from '@/lib/format'
import { cn } from '@/lib/utils'

export function useCloudStatus() {
  return useQuery({ queryKey: ['cloud-status'], queryFn: api.cloudStatus })
}

/** Everything about the chosen folder's sync setup. Rendered under the folder picker once a folder is in use. */
export function CloudKeys({ root }: { root: string }) {
  const { data, isLoading } = useCloudStatus()
  const qc = useQueryClient()
  // Set while the setup wizard runs, so a status refresh (now "set up") doesn't hide the recovery words.
  const [wizard, setWizard] = useState(false)
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['cloud-status'] })
    qc.invalidateQueries({ queryKey: ['cloud-folders'] })
    qc.invalidateQueries({ queryKey: ['sync-sessions'] })
  }
  if (isLoading || !data?.status) return null
  const st = data.status
  if (st.error)
    return (
      <Block>
        <p className="flex items-center gap-2 text-sm text-destructive">
          <ShieldAlert className="size-4" /> {st.error}
        </p>
      </Block>
    )
  if (wizard || !st.setUp)
    return (
      <SetupWizard
        data={data}
        root={root}
        onStarted={() => setWizard(true)}
        onDone={() => {
          setWizard(false)
          refresh()
        }}
      />
    )
  if (!st.unlocked)
    return (
      <>
        <UnlockCard onDone={refresh} />
        <StartOverBlock folder={st.folder} root={root} />
      </>
    )
  return (
    <>
      <CloudReady data={data} root={root} onChange={refresh} />
      <EncryptionBlock data={data} />
      <StartOverBlock folder={st.folder} root={root} />
    </>
  )
}

function Block({ title, children }: { title?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-3 py-3">
      {title && <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">{title}</div>}
      {children}
    </div>
  )
}

// ---------- setup ----------

type Step = 'choose' | 'words' | 'confirm' | 'done'

function SetupWizard({ data, root, onStarted, onDone }: { data: CloudStatusResponse; root: string; onStarted: () => void; onDone: () => void }) {
  const [step, setStep] = useState<Step>('choose')
  const [encrypt, setEncrypt] = useState(true)
  const [pass, setPass] = useState('')
  const [pass2, setPass2] = useState('')
  const [busy, setBusy] = useState(false)
  const [words, setWords] = useState<string[]>([])
  const [confirm, setConfirm] = useState<number[]>([])
  const min = data.minPassphrase
  const passOk = pass.length >= min && pass === pass2

  const start = async () => {
    setBusy(true)
    try {
      const r = await api.cloudSetup(encrypt ? { encrypt, passphrase: pass } : { encrypt })
      onStarted()
      setPass('')
      setPass2('')
      if (r.recoveryWords) {
        setWords(r.recoveryWords)
        setConfirm(r.confirmIndexes)
        setStep('words')
      } else setStep('done')
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const steps = encrypt ? ['Encryption', 'Recovery key', 'Check', 'Done'] : ['Encryption', 'Done']
  const at = { choose: 0, words: 1, confirm: 2, done: steps.length }[step]

  return (
    <Block title="Set up sync">
      <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {steps.map((s, i) => (
          <li key={s} className="flex items-center gap-2">
            <span
              className={cn(
                'flex size-5 items-center justify-center rounded-full border text-[0.7rem] tabular-nums',
                i < at && 'border-primary bg-primary text-primary-foreground',
                i === at && 'border-primary text-primary',
              )}
            >
              {i < at ? <Check className="size-3" /> : i + 1}
            </span>
            <span className={cn(i === at && 'font-medium text-foreground')}>{s}</span>
            {i < steps.length - 1 && <span className="h-px w-4 bg-border" />}
          </li>
        ))}
      </ol>

      {step === 'choose' && (
        <div className="space-y-3">
          <div role="radiogroup" aria-label="Encryption" className="grid gap-2">
            <Choice
              checked={encrypt}
              onClick={() => setEncrypt(true)}
              icon={<ShieldCheck className="size-5 text-primary" />}
              title={
                <>
                  Encrypt everything <Badge variant="secondary">Recommended</Badge>
                </>
              }
              hint="Files and file names in the cloud are unreadable without your passphrase or recovery key. Each new computer asks for the passphrase once."
            />
            <Choice
              checked={!encrypt}
              onClick={() => setEncrypt(false)}
              icon={<LockOpen className="size-5 text-muted-foreground" />}
              title="Store without encryption — I can browse the files in my Drive"
              hint="Anyone who can open your cloud folder can read your sessions and settings (compressed, but not secret)."
            />
          </div>
          {encrypt && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ads-pass">Passphrase</Label>
                <Input id="ads-pass" type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} />
                <p className={cn('text-xs', pass && pass.length < min ? 'text-destructive' : 'text-muted-foreground')}>At least {min} characters. A few random words work well.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ads-pass2">Type it again</Label>
                <Input id="ads-pass2" type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} />
                {pass2 && pass !== pass2 && <p className="text-xs text-destructive">The two don't match.</p>}
              </div>
            </div>
          )}
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={busy || (encrypt && !passOk)} onClick={start}>
              {busy && <RefreshCw className="animate-spin" />}
              {encrypt ? 'Create keys' : 'Set up without encryption'}
            </Button>
            {encrypt && <span className="text-xs text-muted-foreground">There are no hints: keep the passphrase in your password manager.</span>}
          </div>
        </div>
      )}

      {step === 'words' && (
        <div className="space-y-3">
          <p className="text-sm">
            This is your <span className="font-medium">recovery key</span>. It opens your synced data if you forget the passphrase. It is shown only now:
            save it in your password manager.
          </p>
          <RecoveryWords words={words} />
          <Button size="sm" onClick={() => setStep('confirm')}>
            I saved it
          </Button>
        </div>
      )}

      {step === 'confirm' && <ConfirmWords words={words} indexes={confirm} onBack={() => setStep('words')} onOk={() => setStep('done')} />}

      {step === 'done' && (
        <div className="space-y-3">
          <p className="flex items-center gap-2 text-sm">
            <Check className="size-4 text-[var(--status-working)]" /> Sync is set up{encrypt ? ' and encrypted' : ''}. Next: preview what would sync.
          </p>
          <GoogleDriveTip root={root} />
          <div className="flex gap-2">
            <Button size="sm" render={<Link to="/sync" />} nativeButton={false} onClick={() => setWords([])}>
              Go to Sync
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setWords([])
                onDone()
              }}
            >
              Finish
            </Button>
          </div>
        </div>
      )}
    </Block>
  )
}

function Choice({ checked, onClick, icon, title, hint }: { checked: boolean; onClick: () => void; icon: ReactNode; title: ReactNode; hint: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onClick}
      className={cn('flex items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/50', checked && 'border-primary ring-1 ring-primary')}
    >
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">{title}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
      <span className={cn('mt-1 size-4 shrink-0 rounded-full border', checked && 'border-[5px] border-primary')} />
    </button>
  )
}

export function GoogleDriveTip({ root }: { root: string }) {
  return (
    <p className="rounded-lg bg-muted/60 p-3 text-xs text-muted-foreground">
      Tip for Google Drive: right-click <span className="font-medium text-foreground">{root}</span> → <span className="font-medium text-foreground">Available offline</span>, so
      files are on this computer when AgentsDotSync reads them.
    </p>
  )
}

/** The 24 words in a numbered grid, with Copy and Download (.txt). */
export function RecoveryWords({ words }: { words: string[] }) {
  const text = words.map((w, i) => `${i + 1}. ${w}`).join('\n')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(words.join(' '))
      toast.success('Recovery key copied')
    } catch {
      toast.error("Couldn't copy; select the words instead")
    }
  }
  const download = () => {
    const body = `AgentsDotSync recovery key\nCreated ${new Date().toLocaleString()}\n\nKeep this secret. It opens your synced data if you forget the passphrase.\n\n${text}\n`
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'agentsdotsync-recovery-key.txt'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <div className="space-y-2">
      <ol className="grid grid-cols-2 gap-1.5 rounded-lg border bg-muted/30 p-3 font-mono text-sm sm:grid-cols-4">
        {words.map((w, i) => (
          <li key={i} className="flex items-baseline gap-2 rounded-md bg-background px-2 py-1">
            <span className="w-5 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
            <span>{w}</span>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={copy}>
          <Copy /> Copy
        </Button>
        <Button size="sm" variant="outline" onClick={download}>
          <Download /> Download .txt
        </Button>
        <span className="text-xs text-muted-foreground">Save it in your password manager, then delete any downloaded copy.</span>
      </div>
    </div>
  )
}

const norm = (s: string) => s.trim().toLowerCase()

/** Type back a few of the words (checked here, against the words in memory). */
export function ConfirmWords({ words, indexes, onOk, onBack }: { words: string[]; indexes: number[]; onOk: () => void; onBack: () => void }) {
  const [answers, setAnswers] = useState<Record<number, string>>({})
  const [wrong, setWrong] = useState<number[]>([])
  const check = () => {
    const bad = indexes.filter((i) => norm(answers[i] ?? '') !== words[i])
    setWrong(bad)
    if (!bad.length) onOk()
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">To be sure it's saved, type these words from your recovery key.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {indexes.map((i) => (
          <div key={i} className="space-y-1.5">
            <Label htmlFor={`ads-w${i}`}>Word {i + 1}</Label>
            <Input
              id={`ads-w${i}`}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={wrong.includes(i)}
              value={answers[i] ?? ''}
              onChange={(e) => setAnswers({ ...answers, [i]: e.target.value })}
              onKeyDown={(e) => e.key === 'Enter' && check()}
            />
          </div>
        ))}
      </div>
      {wrong.length > 0 && <p className="text-xs text-destructive">Word {wrong.map((i) => i + 1).join(', ')} doesn't match. Check your saved copy.</p>}
      <div className="flex gap-2">
        <Button size="sm" disabled={indexes.some((i) => !norm(answers[i] ?? ''))} onClick={check}>
          Check
        </Button>
        <Button size="sm" variant="ghost" onClick={onBack}>
          Show the words again
        </Button>
      </div>
    </div>
  )
}

// ---------- unlock ----------

function UnlockCard({ onDone }: { onDone: () => void }) {
  const [useRecovery, setUseRecovery] = useState(false)
  const [pass, setPass] = useState('')
  const [words, setWords] = useState('')
  const [busy, setBusy] = useState(false)
  const unlock = async () => {
    setBusy(true)
    try {
      await api.cloudUnlock(useRecovery ? { recoveryWords: words } : { passphrase: pass })
      setPass('')
      setWords('')
      toast.success('Unlocked. The key is kept in this computer\'s keychain.')
      onDone()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Block
      title={
        <>
          <Lock className="size-4 text-primary" /> Unlock sync on this computer
        </>
      }
    >
      <p className="text-xs text-muted-foreground">
        This folder was set up on another computer and is encrypted. Enter the passphrase once; the key is then kept in this computer's keychain.
      </p>
      {useRecovery ? (
        <div className="space-y-1.5">
          <Label htmlFor="ads-rk">Recovery key</Label>
          <Textarea id="ads-rk" className="h-24 font-mono text-sm" spellCheck={false} placeholder="24 words, separated by spaces" value={words} onChange={(e) => setWords(e.target.value)} />
        </div>
      ) : (
        <div className="max-w-sm space-y-1.5">
          <Label htmlFor="ads-unlock">Passphrase</Label>
          <Input id="ads-unlock" type="password" autoComplete="current-password" value={pass} onChange={(e) => setPass(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && pass && unlock()} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || (useRecovery ? !words.trim() : !pass)} onClick={unlock}>
          {busy ? <RefreshCw className="animate-spin" /> : <LockOpen />} Unlock
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setUseRecovery(!useRecovery)}>
          {useRecovery ? 'Use the passphrase' : 'Use recovery key'}
        </Button>
      </div>
    </Block>
  )
}

// ---------- set up and unlocked ----------

function CloudReady({ data, root, onChange }: { data: CloudStatusResponse; root: string; onChange: () => void }) {
  const st = data.status!
  const [dialog, setDialog] = useState<'passphrase' | 'recovery' | 'disconnect' | null>(null)
  const close = () => setDialog(null)
  return (
    <Block
      title={
        <>
          Sync {st.encrypted ? <Badge className="gap-1"><ShieldCheck className="size-3" /> Encrypted</Badge> : <Badge variant="secondary" className="gap-1"><LockOpen className="size-3" /> Not encrypted</Badge>}
        </>
      }
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">This device</dt>
        <dd>{st.device.name}</dd>
        <dt className="text-muted-foreground">Folder</dt>
        <dd className="min-w-0">
          <code className="block truncate font-mono text-xs" title={`${st.folder}/${root}`}>
            {st.folder}/{root}
          </code>
        </dd>
        {st.createdAt && (
          <>
            <dt className="text-muted-foreground">Set up</dt>
            <dd>{formatDate(Date.parse(st.createdAt))}</dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" render={<Link to="/sync" />} nativeButton={false}>
          <RefreshCw /> Open Sync
        </Button>
        {st.encrypted && !st.migrating && (
          <>
            <Button size="sm" variant="outline" onClick={() => setDialog('passphrase')}>
              <KeyRound /> Change passphrase
            </Button>
            <Button size="sm" variant="outline" onClick={() => setDialog('recovery')}>
              <ShieldCheck /> New recovery key
            </Button>
          </>
        )}
        <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setDialog('disconnect')}>
          <Unplug /> Disconnect
        </Button>
      </div>
      <GoogleDriveTip root={root} />
      <PassphraseDialog open={dialog === 'passphrase'} min={data.minPassphrase} onClose={close} />
      <RecoveryDialog open={dialog === 'recovery'} onClose={close} />
      <DisconnectDialog open={dialog === 'disconnect'} encrypted={!!st.encrypted} onClose={close} onDone={onChange} />
    </Block>
  )
}

function PassphraseDialog({ open, min, onClose }: { open: boolean; min: number; onClose: () => void }) {
  const [pass, setPass] = useState('')
  const [pass2, setPass2] = useState('')
  const [busy, setBusy] = useState(false)
  const done = () => {
    setPass('')
    setPass2('')
    onClose()
  }
  const save = async () => {
    setBusy(true)
    try {
      await api.cloudPassphrase(pass)
      toast.success('Passphrase changed. Use the new one on your other computers.')
      done()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && done()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change passphrase</DialogTitle>
          <DialogDescription>Your data isn't re-encrypted; only the passphrase changes. The old one stops working. Computers already unlocked keep working.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="ads-np">New passphrase</Label>
            <Input id="ads-np" type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} />
            <p className={cn('text-xs', pass && pass.length < min ? 'text-destructive' : 'text-muted-foreground')}>At least {min} characters.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ads-np2">Type it again</Label>
            <Input id="ads-np2" type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} />
            {pass2 && pass !== pass2 && <p className="text-xs text-destructive">The two don't match.</p>}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={done}>
            Cancel
          </Button>
          <Button disabled={busy || pass.length < min || pass !== pass2} onClick={save}>
            Change passphrase
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RecoveryDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [words, setWords] = useState<string[]>([])
  const [indexes, setIndexes] = useState<number[]>([])
  const [step, setStep] = useState<'warn' | 'words' | 'confirm'>('warn')
  const [busy, setBusy] = useState(false)
  const done = () => {
    setWords([])
    setStep('warn')
    onClose()
  }
  const create = async () => {
    setBusy(true)
    try {
      const r = await api.cloudRecovery()
      setWords(r.recoveryWords)
      setIndexes(r.confirmIndexes)
      setStep('words')
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && step === 'warn' && done()}>
      <DialogContent className="sm:max-w-xl" showCloseButton={step === 'warn'}>
        <DialogHeader>
          <DialogTitle>New recovery key</DialogTitle>
          <DialogDescription>
            {step === 'warn' && 'Creates a new recovery key. The old one stops working right away.'}
            {step === 'words' && 'Shown only now. Save it in your password manager. The old recovery key no longer works.'}
            {step === 'confirm' && 'Type these words from the new recovery key.'}
          </DialogDescription>
        </DialogHeader>
        {step === 'words' && <RecoveryWords words={words} />}
        {step === 'confirm' && (
          <ConfirmWords
            words={words}
            indexes={indexes}
            onBack={() => setStep('words')}
            onOk={() => {
              toast.success('New recovery key saved')
              done()
            }}
          />
        )}
        {step !== 'confirm' && (
          <DialogFooter>
            {step === 'warn' ? (
              <>
                <Button variant="outline" onClick={done}>
                  Cancel
                </Button>
                <Button disabled={busy} onClick={create}>
                  Create new recovery key
                </Button>
              </>
            ) : (
              <Button onClick={() => setStep('confirm')}>I saved it</Button>
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

function DisconnectDialog({ open, encrypted, onClose, onDone }: { open: boolean; encrypted: boolean; onClose: () => void; onDone: () => void }) {
  const [forget, setForget] = useState(false)
  const qc = useQueryClient()
  const go = async () => {
    try {
      const r = await api.cloudDisconnect(forget)
      toast.success(r.forgotKey ? 'Disconnected, and the key was removed from this computer' : 'Disconnected. Your data stays in the cloud folder.')
      qc.invalidateQueries({ queryKey: ['settings'] })
      onClose()
      onDone()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Disconnect this computer?</DialogTitle>
          <DialogDescription>Sync stops on this computer. Nothing is deleted: your files here and the data in the cloud folder stay as they are.</DialogDescription>
        </DialogHeader>
        {encrypted && (
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={forget} onCheckedChange={setForget} />
            <span>
              Also forget the key on this computer
              <span className="block text-xs text-muted-foreground">You'll need the passphrase or recovery key to connect again.</span>
            </span>
          </label>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={go}>
            <LogOut /> Disconnect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
