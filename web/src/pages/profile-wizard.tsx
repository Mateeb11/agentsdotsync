// New profile / edit profile: name → command → folder → account → models → permissions → sharing → MCP → preview →
// apply → "open a new terminal and run it". Edit uses the same steps, prefilled; the folder of an existing profile is
// never changed (its login and history are tied to the exact folder), and the preview shows only the differences.

import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, Check, Cloud, Copy, Server, ShieldAlert, Stethoscope, Terminal, UserRound } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { ChangePreview } from '@/components/profiles/change-preview'
import { ApplyBar, CheckDialog, useApplyPlan } from '@/components/profiles/dialogs'
import { Chip, CommandField, FolderField, useDebounced } from '@/components/profiles/fields'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { modelName } from '@/lib/format'
import { accountLabel, copyText, profilesApi, useManage, type Account, type AccountType, type AppliedChange, type ManageResponse, type ProfileInput, type RegistryProfile, type ShareItem } from '@/lib/profiles'
import { cn } from '@/lib/utils'

type StepId = 'name' | 'command' | 'folder' | 'account' | 'models' | 'permissions' | 'share' | 'mcp' | 'preview'
const STEPS: { id: StepId; label: string }[] = [
  { id: 'name', label: 'Name' },
  { id: 'command', label: 'Command' },
  { id: 'folder', label: 'Folder' },
  { id: 'account', label: 'Account' },
  { id: 'models', label: 'Models' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'share', label: 'Sharing' },
  { id: 'mcp', label: 'MCP' },
  { id: 'preview', label: 'Preview' },
]
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

interface McpPick {
  server: string
  from: string
  includeSecrets: boolean
}

/** Prefill from another device's profile ("Create here"): passed as router state. */
export interface WizardPrefill {
  entry: RegistryProfile
  from: string
}

function inputFrom(p: RegistryProfile, account: Account, models: ProfileInput['models']): ProfileInput {
  return { name: p.name, command: p.command, config_dir: p.config_dir, account, models, skip_permissions: p.skip_permissions }
}

function accountFromEnv(p: RegistryProfile): Account {
  if (p.account?.type) return p.account
  const e = p.env
  if (e.CLAUDE_CODE_USE_VERTEX) return { type: 'vertex', project: e.ANTHROPIC_VERTEX_PROJECT_ID, region: e.CLOUD_ML_REGION }
  if (e.CLAUDE_CODE_USE_BEDROCK) return { type: 'bedrock', region: e.AWS_REGION, awsProfile: e.AWS_PROFILE }
  return { type: 'claude-ai' }
}

export function ProfileWizardPage() {
  const { name: editName } = useParams()
  const { data, isLoading } = useManage()
  if (isLoading || !data) return <Skeleton className="mx-auto h-96 max-w-3xl" />
  const current = editName ? data.profiles.find((p) => p.profile.name === editName) : undefined
  if (editName && !current) return <p className="mx-auto max-w-3xl text-sm text-destructive">No profile named "{editName}".</p>
  return <Wizard key={editName ?? 'new'} data={data} edit={current} />
}

function Wizard({ data, edit }: { data: ManageResponse; edit?: ManageResponse['profiles'][number] }) {
  const navigate = useNavigate()
  const prefill = (useLocation().state as WizardPrefill | null) ?? null
  const primary = !!edit?.primary
  const [draft, setDraft] = useState<ProfileInput>(() => {
    if (edit) return inputFrom(edit.profile, edit.account, edit.models)
    if (prefill) {
      const e = prefill.entry.env
      return inputFrom(prefill.entry, accountFromEnv(prefill.entry), { opus: e.ANTHROPIC_DEFAULT_OPUS_MODEL, sonnet: e.ANTHROPIC_DEFAULT_SONNET_MODEL, haiku: e.ANTHROPIC_DEFAULT_HAIKU_MODEL })
    }
    return { name: '', command: '', config_dir: '', account: { type: 'claude-ai' }, models: {}, skip_permissions: false }
  })
  const registryShared = data.profiles.find((p) => !p.primary)?.shared ?? []
  const [shared, setShared] = useState<ShareItem[]>(registryShared)
  const [mcp, setMcp] = useState<McpPick[]>([])
  const [step, setStep] = useState<StepId>(edit ? 'command' : 'name')
  const [cmdOk, setCmdOk] = useState(!!edit)
  const [folderOk, setFolderOk] = useState(!!edit)
  const [done, setDone] = useState<AppliedChange | null>(null)
  const set = (patch: Partial<ProfileInput>) => setDraft((d) => ({ ...d, ...patch }))
  const onCmdValid = useCallback((ok: boolean) => setCmdOk(ok), [])
  const onFolderValid = useCallback((ok: boolean) => setFolderOk(ok), [])

  // Suggestions follow the name until the user types their own.
  const setName = (name: string) =>
    setDraft((d) => ({
      ...d,
      name,
      command: !d.command || d.command === `claude-${d.name}` ? (name ? `claude-${name}` : '') : d.command,
      config_dir: !d.config_dir || d.config_dir === `~/.claude-${d.name}` ? (name ? `~/.claude-${name}` : '') : d.config_dir,
    }))

  const names = data.profiles.map((p) => p.profile.name)
  const nameError = !draft.name ? null : !NAME_RE.test(draft.name) ? 'Use lowercase letters, digits or "-" (up to 32), starting with a letter or digit.' : !edit && names.includes(draft.name) ? `A profile named "${draft.name}" already exists.` : null
  const valid: Record<StepId, boolean> = {
    name: !!draft.name && !nameError,
    command: primary || cmdOk,
    folder: !!edit || folderOk,
    account: draft.account.type !== 'vertex' || !!draft.account.project?.trim(),
    models: true,
    permissions: true,
    share: true,
    mcp: true,
    preview: true,
  }
  const steps = STEPS.filter((s) => !(primary && (s.id === 'command' || s.id === 'account')))
  const at = steps.findIndex((s) => s.id === step)
  const go = (d: 1 | -1) => setStep(steps[Math.min(steps.length - 1, Math.max(0, at + d))]!.id)
  const planBody = useMemo(
    () => ({
      intent: edit ? 'edit' : 'create',
      name: edit?.profile.name,
      profile: { ...draft, config_dir: edit ? undefined : draft.config_dir, ...(prefill && !edit ? { env: Object.fromEntries(Object.entries(prefill.entry.env).filter(([k]) => !/^(CLAUDE_CODE_USE_|ANTHROPIC_VERTEX|CLOUD_ML|AWS_|ANTHROPIC_DEFAULT_)/.test(k))) } : {}) },
      shared,
      mcp,
    }),
    [draft, shared, mcp, edit, prefill],
  )

  const title = edit ? `Edit ${edit.profile.name}` : prefill ? `Create ${draft.name || 'profile'} here` : 'New profile'
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Button variant="ghost" size="sm" render={<Link to="/profiles" />} nativeButton={false}>
        <ArrowLeft /> Profiles
      </Button>
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            {title}
            {primary && <Badge variant="secondary">Primary · plain claude</Badge>}
            {prefill && <Badge variant="outline">from {prefill.from}</Badge>}
          </CardTitle>
          <CardDescription>{done ? 'Applied.' : 'Nothing is written until you apply the preview at the end.'}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {!done && <Progress steps={steps} at={at} valid={valid} onPick={(id) => setStep(id)} />}
          {done ? (
            <Finish applied={done} draft={draft} edit={!!edit} />
          ) : (
            <div key={step} className="animate-in duration-200 fade-in-0 slide-in-from-right-2 motion-reduce:animate-none">
              {step === 'name' && <NameStep value={draft.name} onChange={setName} error={nameError} readOnly={!!edit} />}
              {step === 'command' && (
                <CommandField
                  value={draft.command}
                  onChange={(v) => set({ command: v })}
                  onValid={onCmdValid}
                  profile={edit?.profile.name}
                  replacing={edit?.profile.command ? [edit.profile.command] : []}
                  suggestions={draft.name ? [`claude-${draft.name}`, `c${draft.name}`] : []}
                />
              )}
              {step === 'folder' &&
                (edit ? (
                  <div className="space-y-2">
                    <p className="text-sm font-medium">Folder</p>
                    <code className="block rounded-lg bg-muted/60 px-3 py-2 font-mono text-sm">{edit.storedDir}</code>
                    <p className="text-sm text-muted-foreground">
                      The folder of an existing profile can't be changed here: its login (keychain entry) and history belong to this exact folder, so moving it
                      would log the profile out. Create a new profile instead if you need another folder.
                    </p>
                  </div>
                ) : (
                  <FolderField value={draft.config_dir} onChange={(v) => set({ config_dir: v })} onValid={onFolderValid} />
                ))}
              {step === 'account' && <AccountStep value={draft.account} onChange={(account) => set({ account })} />}
              {step === 'models' && <ModelsStep value={draft.models} onChange={(models) => set({ models })} suggestions={data.modelSuggestions} />}
              {step === 'permissions' && <PermissionsStep value={draft.skip_permissions} onChange={(skip_permissions) => set({ skip_permissions })} />}
              {step === 'share' && <ShareStep items={data.shareItems} value={shared} onChange={setShared} body={planBody} primary={primary} registryShared={registryShared} />}
              {step === 'mcp' && <McpStep value={mcp} onChange={setMcp} self={edit?.profile.name ?? null} registryExists={data.registryExists} />}
              {step === 'preview' && <PreviewStep body={planBody} readOnly={data.readOnly} onDone={setDone} />}
            </div>
          )}
          {!done && step !== 'preview' && (
            <div className="flex items-center gap-2 border-t pt-4">
              <Button variant="outline" size="sm" disabled={at === 0} onClick={() => go(-1)}>
                <ArrowLeft /> Back
              </Button>
              <Button size="sm" className="ml-auto" disabled={!valid[step]} onClick={() => go(1)}>
                {steps[at + 1]?.id === 'preview' ? 'Preview' : 'Next'} <ArrowRight />
              </Button>
            </div>
          )}
          {!done && step === 'preview' && (
            <Button variant="outline" size="sm" onClick={() => go(-1)}>
              <ArrowLeft /> Back
            </Button>
          )}
          {done && (
            <div className="flex gap-2 border-t pt-4">
              <Button size="sm" onClick={() => navigate('/profiles')}>
                Back to profiles
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function Progress({ steps, at, valid, onPick }: { steps: { id: StepId; label: string }[]; at: number; valid: Record<StepId, boolean>; onPick: (id: StepId) => void }) {
  // a step can be revisited, or jumped to when every step before it is filled in
  const reachable = (i: number) => steps.slice(0, i).every((s) => valid[s.id])
  return (
    <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-2 text-xs text-muted-foreground" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={s.id} className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!reachable(i)}
            onClick={() => onPick(s.id)}
            aria-current={i === at ? 'step' : undefined}
            className="flex items-center gap-1.5 rounded-md px-1 py-0.5 hover:text-foreground disabled:pointer-events-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <span
              className={cn(
                'flex size-5 items-center justify-center rounded-full border text-[0.7rem] tabular-nums transition-colors',
                i < at && 'border-primary bg-primary text-primary-foreground',
                i === at && 'border-primary text-primary',
              )}
            >
              {i < at ? <Check className="size-3" /> : i + 1}
            </span>
            <span className={cn('hidden sm:inline', i === at && 'font-medium text-foreground')}>{s.label}</span>
          </button>
          {i < steps.length - 1 && <span className="h-px w-3 bg-border" />}
        </li>
      ))}
    </ol>
  )
}

function Field({ label, hint, children, id }: { label: string; hint?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function NameStep({ value, onChange, error, readOnly }: { value: string; onChange: (v: string) => void; error: string | null; readOnly: boolean }) {
  const id = useId()
  return (
    <Field id={id} label="Profile name" hint={error ? <span className="text-destructive">{error}</span> : 'Short and lowercase, e.g. work, client-a. Used in ads <name> and the suggested command.'}>
      <Input id={id} value={value} autoFocus readOnly={readOnly} spellCheck={false} placeholder="work" className="font-mono" aria-invalid={error ? true : undefined} onChange={(e) => onChange(e.target.value.toLowerCase().replace(/\s/g, '-'))} />
    </Field>
  )
}

const ACCOUNTS: { type: AccountType; title: string; hint: string; icon: typeof Cloud }[] = [
  { type: 'claude-ai', title: 'claude.ai account', hint: 'Pro / Max / Team. Run /login once in the new profile.', icon: UserRound },
  { type: 'api-key', title: 'Anthropic API key', hint: 'Console billing. Run /login once and choose the API key; the key is never stored here.', icon: Terminal },
  { type: 'vertex', title: 'Google Vertex AI', hint: 'Uses your gcloud login (application default credentials).', icon: Cloud },
  { type: 'bedrock', title: 'Amazon Bedrock', hint: 'Uses your AWS credentials (profile or environment).', icon: Server },
]

function AccountStep({ value, onChange }: { value: Account; onChange: (a: Account) => void }) {
  const ids = { project: useId(), region: useId(), aws: useId() }
  return (
    <div className="space-y-4">
      <div role="radiogroup" aria-label="Account" className="grid gap-2 sm:grid-cols-2">
        {ACCOUNTS.map((a) => {
          const checked = value.type === a.type
          return (
            <button
              key={a.type}
              type="button"
              role="radio"
              aria-checked={checked}
              onClick={() => onChange({ type: a.type, ...(a.type === value.type ? value : {}) })}
              className={cn('flex gap-3 rounded-lg border p-3 text-left transition-colors hover:border-primary/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none', checked && 'border-primary bg-accent/40')}
            >
              <a.icon className={cn('mt-0.5 size-5 shrink-0', checked ? 'text-primary' : 'text-muted-foreground')} />
              <span className="space-y-0.5">
                <span className="block text-sm font-medium">{a.title}</span>
                <span className="block text-xs text-muted-foreground">{a.hint}</span>
              </span>
            </button>
          )
        })}
      </div>
      {value.type === 'vertex' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={ids.project} label="Google Cloud project id">
            <Input id={ids.project} value={value.project ?? ''} placeholder="my-project" className="font-mono" onChange={(e) => onChange({ ...value, project: e.target.value.trim() })} />
          </Field>
          <Field id={ids.region} label="Region" hint="global, or a region like us-east5">
            <Input id={ids.region} value={value.region ?? 'global'} className="font-mono" onChange={(e) => onChange({ ...value, region: e.target.value.trim() })} />
          </Field>
        </div>
      )}
      {value.type === 'bedrock' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={ids.region} label="AWS region">
            <Input id={ids.region} value={value.region ?? 'us-east-1'} className="font-mono" onChange={(e) => onChange({ ...value, region: e.target.value.trim() })} />
          </Field>
          <Field id={ids.aws} label="AWS profile (optional)">
            <Input id={ids.aws} value={value.awsProfile ?? ''} placeholder="default" className="font-mono" onChange={(e) => onChange({ ...value, awsProfile: e.target.value.trim() })} />
          </Field>
        </div>
      )}
    </div>
  )
}

function ModelsStep({ value, onChange, suggestions }: { value: ProfileInput['models']; onChange: (m: ProfileInput['models']) => void; suggestions: string[] }) {
  const listId = useId()
  const fam = (f: string) => suggestions.filter((m) => m.includes(`-${f}-`)).slice(0, 4)
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">Optional. Pins what "opus", "sonnet" and "haiku" mean in this profile, e.g. a 1M-context version. Leave empty for Claude's defaults.</p>
      {(['opus', 'sonnet', 'haiku'] as const).map((f) => (
        <div key={f} className="space-y-1.5">
          <label htmlFor={`${listId}-${f}`} className="text-sm font-medium capitalize">
            {f}
          </label>
          <Input id={`${listId}-${f}`} list={`${listId}-${f}-list`} value={value[f] ?? ''} placeholder="Claude's default" className="font-mono" onChange={(e) => onChange({ ...value, [f]: e.target.value.trim() || undefined })} />
          <datalist id={`${listId}-${f}-list`}>
            {fam(f).flatMap((m) => [m, `${m}[1m]`]).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <div className="flex flex-wrap gap-1.5">
            {fam(f)
              .slice(0, 2)
              .flatMap((m) => [m, `${m}[1m]`])
              .map((m) => (
                <Chip key={m} active={value[f] === m} onClick={() => onChange({ ...value, [f]: value[f] === m ? undefined : m })}>
                  {modelName(m)}
                  {m.endsWith('[1m]') ? ' · 1M' : ''}
                </Chip>
              ))}
          </div>
        </div>
      ))}
    </div>
  )
}

function PermissionsStep({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  const id = useId()
  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
        <div className="space-y-1">
          <label htmlFor={id} className="text-sm font-medium">
            Skip permission prompts
          </label>
          <p className="text-xs text-muted-foreground">Starts claude with --dangerously-skip-permissions.</p>
        </div>
        <Switch id={id} checked={value} onCheckedChange={onChange} />
      </div>
      {value && (
        <p className="flex gap-2 rounded-lg border border-[color-mix(in_oklch,var(--status-idle)_40%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_8%,transparent)] p-3 text-sm">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[var(--status-idle)]" />
          Claude will edit files and run commands in this profile without asking first. Use it only where you'd be fine with that.
        </p>
      )}
    </div>
  )
}

function ShareStep(props: { items: ShareItem[]; value: ShareItem[]; onChange: (v: ShareItem[]) => void; body: Record<string, unknown>; primary: boolean; registryShared: ShareItem[] }) {
  const body = useDebounced(props.body, 400)
  const { data: plan, isFetching, error } = useQuery({ queryKey: ['profiles-share-preview', body], queryFn: () => profilesApi.plan(body), enabled: !props.primary, staleTime: 0, gcTime: 0 })
  if (props.primary) return <p className="text-sm text-muted-foreground">The primary is where shared items live; other profiles link to its copy.</p>
  const merges = plan?.actions.filter((a) => a.kind === 'merge-into-shared') ?? []
  const toggle = (s: ShareItem) => props.onChange(props.value.includes(s) ? props.value.filter((x) => x !== s) : [...props.value, s])
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Shared items are links to the primary's copy (~/.claude), so a skill added in one profile shows up in the others. settings.json, the login and MCP servers are never
        shared. This choice applies to every profile.
      </p>
      <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="Share with the primary">
        {props.items.map((s) => (
          <label key={s} className={cn('flex cursor-pointer items-center gap-2.5 rounded-lg border p-2.5 text-sm transition-colors hover:border-primary/40', props.value.includes(s) && 'border-primary bg-accent/40')}>
            <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={props.value.includes(s)} onChange={() => toggle(s)} />
            <span className="font-mono text-xs">{s}</span>
            {props.registryShared.includes(s) && <span className="ml-auto text-xs text-muted-foreground">shared now</span>}
          </label>
        ))}
      </div>
      <div className={cn('rounded-lg border p-3 text-sm transition-opacity', isFetching && 'opacity-60')} aria-live="polite">
        <p className="mb-1 font-medium">Merge preview</p>
        {error ? (
          <p className="text-destructive">{(error as Error).message}</p>
        ) : !plan ? (
          <Skeleton className="h-5 w-2/3" />
        ) : merges.length ? (
          <ul className="space-y-1 text-muted-foreground">
            {merges.map((m, i) => (
              <li key={i}>
                Only in <span className="font-mono text-foreground">{m.from}</span>, so merged into the shared copy (nothing is hidden): <span className="font-mono text-foreground">{m.entries?.join(', ')}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">Nothing exists only in a profile's own copy, so nothing needs merging.</p>
        )}
        {plan?.warnings.filter((w) => /differ|share/.test(w)).map((w) => (
          <p key={w} className="mt-1 text-xs text-[var(--status-idle)]">
            {w}
          </p>
        ))}
      </div>
    </div>
  )
}

function McpStep({ value, onChange, self, registryExists }: { value: McpPick[]; onChange: (v: McpPick[]) => void; self: string | null; registryExists: boolean }) {
  const { data, isLoading, error } = useQuery({ queryKey: ['profiles-mcp'], queryFn: profilesApi.mcp, enabled: registryExists })
  if (!registryExists) return <p className="text-sm text-muted-foreground">No other profiles to copy MCP servers from yet. You can copy them later on the MCP servers tab.</p>
  if (isLoading) return <Skeleton className="h-32 w-full" />
  if (error || !data) return <p className="text-sm text-destructive">{(error as Error | null)?.message}</p>
  const servers = data.servers.filter((s) => !self || !s.cells[self]?.present)
  const pick = (server: string) => value.find((v) => v.server === server)
  const update = (server: string, patch: Partial<McpPick> | null) => {
    const rest = value.filter((v) => v.server !== server)
    if (!patch) return onChange(rest)
    const cur = pick(server) ?? { server, from: Object.keys(data.servers.find((s) => s.name === server)!.cells).find((p) => data.servers.find((s) => s.name === server)!.cells[p]!.present)!, includeSecrets: false }
    onChange([...rest, { ...cur, ...patch }])
  }
  if (!servers.length) return <p className="text-sm text-muted-foreground">Every MCP server your other profiles have is already here.</p>
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">MCP servers live next to each profile's login, so they are copied, not linked. Keys and headers stay behind unless you tick them: they often belong to the other account.</p>
      <ul className="divide-y rounded-lg border">
        {servers.map((s) => {
          const p = pick(s.name)
          const sources = Object.entries(s.cells).filter(([, c]) => c.present).map(([n]) => n)
          const src = p?.from ?? sources[0]!
          const secrets = s.cells[src]?.hasSecrets
          return (
            <li key={s.name} className="flex flex-wrap items-center gap-3 p-3 text-sm">
              <label className="flex min-w-40 flex-1 cursor-pointer items-center gap-2.5">
                <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={!!p} onChange={(e) => update(s.name, e.target.checked ? {} : null)} />
                <span className="font-mono text-xs">{s.name}</span>
              </label>
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                from
                <select className="rounded-md border bg-background px-1.5 py-1 text-xs text-foreground" value={src} disabled={!p} onChange={(e) => update(s.name, { from: e.target.value })}>
                  {sources.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <span className="w-28 text-xs">
                {secrets ? (
                  <label className="flex items-center gap-1.5">
                    <Switch size="sm" checked={!!p?.includeSecrets} disabled={!p} onCheckedChange={(v) => update(s.name, { includeSecrets: v })} />
                    include keys
                  </label>
                ) : (
                  <span className="text-muted-foreground">no keys</span>
                )}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function PreviewStep({ body, readOnly, onDone }: { body: Record<string, unknown>; readOnly: boolean; onDone: (r: AppliedChange) => void }) {
  const { data: plan, error, isFetching, refetch } = useQuery({ queryKey: ['profiles-wizard-plan', body], queryFn: () => profilesApi.plan(body), staleTime: 0, gcTime: 0 })
  const { run, busy } = useApplyPlan()
  if (error) return <p className="text-sm text-destructive">{(error as Error).message}</p>
  if (!plan) return <Skeleton className="h-48 w-full" />
  return (
    <div className={cn('space-y-4 transition-opacity', isFetching && 'opacity-60')}>
      <p className="text-sm font-medium">{plan.title}</p>
      <ChangePreview plan={plan} />
      <ApplyBar
        plan={plan}
        readOnly={readOnly}
        busy={busy}
        onApply={async () => {
          const r = await run(plan)
          if (r) onDone(r)
          else refetch()
        }}
      />
    </div>
  )
}

function Finish({ applied, draft, edit }: { applied: AppliedChange; draft: ProfileInput; edit: boolean }) {
  const [check, setCheck] = useState(false)
  const cmd = applied.finish?.command || 'claude'
  const login = applied.finish?.login
  useEffect(() => window.scrollTo({ top: 0, behavior: 'smooth' }), [])
  return (
    <div className="space-y-4">
      <div className="flex gap-3 rounded-lg border border-[color-mix(in_oklch,var(--status-working)_35%,transparent)] bg-[color-mix(in_oklch,var(--status-working)_8%,transparent)] p-4 text-sm">
        <Check className="mt-0.5 size-5 shrink-0 text-[var(--status-working)]" />
        <div className="space-y-2">
          <p className="font-medium">{edit ? `${draft.name} is updated.` : `${draft.name} is ready.`}</p>
          <p>
            Open a <span className="font-medium">new terminal</span> and run <code className="rounded bg-muted px-1 font-mono">{cmd}</code>
            {login && !edit ? (
              <>
                , then <code className="rounded bg-muted px-1 font-mono">/login</code> once
              </>
            ) : null}
            . <code className="rounded bg-muted px-1 font-mono">/status</code> should show {accountLabel(draft.account)}.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => copyText(cmd, `Copied ${cmd}`)}>
          <Copy /> Copy {cmd}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setCheck(true)}>
          <Stethoscope /> Check
        </Button>
      </div>
      <CheckDialog name={draft.name} open={check} onOpenChange={setCheck} />
    </div>
  )
}
