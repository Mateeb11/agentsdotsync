// Profiles: every Claude Code profile on this computer (one card each), the adopt banner for hand-written launchers,
// folders you chose to ignore, profiles from your other devices, and the across-profiles tabs (settings, MCP servers).

import { ArrowRight, CircleCheck, Download, EyeOff, Eye, FileJson, FolderSearch, Laptop, Plus, Route, Sparkles, TriangleAlert, Wrench } from 'lucide-react'
import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { OpenInMenu } from '@/components/open-in-menu'
import { AdoptDialog } from '@/components/profiles/adopt-flow'
import { PreviewDialog, UndoButton, usePlanDialog } from '@/components/profiles/dialogs'
import { McpMatrix } from '@/components/profiles/mcp-matrix'
import { ProfileCard } from '@/components/profiles/profile-card'
import { SettingsCompare } from '@/components/profiles/settings-compare'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { formatBytes, timeAgo } from '@/lib/format'
import { profilesApi, useManage, type Adoptable, type FromOtherDevice, type HealthItem, type ManageResponse } from '@/lib/profiles'
import type { WizardPrefill } from '@/pages/profile-wizard'

const OS_NAME = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' } as const
type Tab = 'profiles' | 'settings' | 'mcp'

export function ProfilesPage() {
  const { data, isLoading, error } = useManage()
  const [params, setParams] = useSearchParams()
  // Kept here (not in the banner), so the dialog stays open after adopting removes the banner.
  const [adopting, setAdopting] = useState<Adoptable | null>(null)
  const tab = (['settings', 'mcp'].includes(params.get('tab') ?? '') ? params.get('tab') : 'profiles') as Tab
  if (isLoading) return <Skeleton className="mx-auto h-96 max-w-6xl" />
  if (error || !data) return <p className="mx-auto max-w-6xl text-sm text-destructive">{(error as Error | null)?.message}</p>
  const managed = data.registryExists && data.profiles.length > 0
  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <Header data={data} />
      {data.adoptable.map((a) => (
        <AdoptBanner key={a.id} a={a} onOpen={() => setAdopting(a)} />
      ))}
      {data.registryErrors.length > 0 && (
        <p className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" /> {data.registryPath}: {data.registryErrors.join('; ')}
        </p>
      )}
      <Tabs value={tab} onValueChange={(v) => setParams((p) => (v === 'profiles' ? (p.delete('tab'), p) : (p.set('tab', String(v)), p)), { replace: true })}>
        <TabsList>
          <TabsTrigger value="profiles">Profiles</TabsTrigger>
          <TabsTrigger value="settings" disabled={!managed}>
            Settings across profiles
          </TabsTrigger>
          <TabsTrigger value="mcp" disabled={!managed}>
            MCP servers
          </TabsTrigger>
        </TabsList>
        <TabsContent value="profiles" className="space-y-6 pt-2">
          <ProfilesTab data={data} onAdopt={setAdopting} />
        </TabsContent>
        <TabsContent value="settings" className="pt-2">
          {tab === 'settings' && <SettingsCompare readOnly={data.readOnly} />}
        </TabsContent>
        <TabsContent value="mcp" className="pt-2">
          {tab === 'mcp' && <McpMatrix readOnly={data.readOnly} />}
        </TabsContent>
      </Tabs>
      {adopting && <AdoptDialog candidate={adopting} open onOpenChange={(o) => !o && setAdopting(null)} readOnly={data.readOnly} />}
    </div>
  )
}

function Header({ data }: { data: ManageResponse }) {
  const dialog = usePlanDialog()
  return (
    <Card>
      <CardHeader className="max-sm:grid-cols-1!">
        <CardTitle className="text-base">Profiles on this {OS_NAME[data.os]} computer</CardTitle>
        <CardDescription>Each profile is its own Claude Code folder, login and command. Plain claude stays your primary and is never replaced.</CardDescription>
        <CardAction className="hidden sm:block">
          <HeaderActions data={data} />
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="sm:hidden">
          <HeaderActions data={data} />
        </div>
        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div className="min-w-0 space-y-1">
            <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <FileJson className="size-3.5" /> Profiles list
            </dt>
            <dd className="flex items-center gap-2">
              <code className="truncate font-mono text-xs">{data.registryPath}</code>
              {data.registryExists ? (
                <OpenInMenu size="xs" target={{ scope: 'root' }} path={data.registryPath} onOpen={(app) => profilesApi.open(app, 'registry')} />
              ) : (
                <Badge variant="secondary">not created yet</Badge>
              )}
            </dd>
          </div>
          <div className="min-w-0 space-y-1">
            <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Route className="size-3.5" /> Command folder
            </dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code className="font-mono text-xs">{data.shimDir}</code>
              {data.pathState === 'on-path' ? (
                <span className="flex items-center gap-1 text-xs text-[var(--status-working)]">
                  <CircleCheck className="size-3.5" /> on PATH
                </span>
              ) : data.pathState === 'added' ? (
                <span className="text-xs text-muted-foreground">added to {data.rcFile}; open a new terminal</span>
              ) : (
                <Button variant="outline" size="xs" disabled={data.readOnly} onClick={() => dialog.start('Add the command folder to PATH', () => profilesApi.plan({ intent: 'path' }), 'Appended after everything else, so the real claude always comes first.')}>
                  Add to PATH
                </Button>
              )}
            </dd>
          </div>
          <div className="min-w-0 space-y-1">
            <dt className="text-xs text-muted-foreground">Real claude</dt>
            <dd>{data.realClaude ? <code className="truncate font-mono text-xs">{data.realClaude}</code> : <span className="text-xs text-destructive">not found on PATH</span>}</dd>
          </div>
        </dl>
        {data.lastChange && (
          <p className="text-xs text-muted-foreground">
            Last change: {data.lastChange.title} · {timeAgo(data.lastChange.appliedAt)}
          </p>
        )}
      </CardContent>
      <PreviewDialog {...dialog.props} readOnly={data.readOnly} />
    </Card>
  )
}

function HeaderActions({ data }: { data: ManageResponse }) {
  return (
    <div className="flex flex-wrap gap-2 sm:justify-end">
      <UndoButton last={data.lastChange} readOnly={data.readOnly} />
      {data.registryExists && (
        <Button variant="outline" size="sm" render={<a href="/api/profiles/export" download />} nativeButton={false}>
          <Download /> Export
        </Button>
      )}
    </div>
  )
}

function AdoptBanner({ a, onOpen }: { a: Adoptable; onOpen: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/30 bg-accent/40 p-4">
      <Sparkles className="size-5 shrink-0 text-primary" />
      <p className="min-w-0 flex-1 text-sm">
        Found <code className="rounded bg-background/70 px-1 font-mono">{a.name}</code> in {a.file} (line {a.line}) → it starts {a.configDirValue}
        {a.env.ANTHROPIC_VERTEX_PROJECT_ID ? ` on Vertex ${a.env.ANTHROPIC_VERTEX_PROJECT_ID}` : ''}.
        {a.problems.length > 0 && <span className="block text-xs text-destructive">{a.problems.join('; ')}</span>}
      </p>
      <Button size="sm" disabled={a.problems.length > 0} onClick={onOpen}>
        Manage it here <ArrowRight />
      </Button>
    </div>
  )
}

function ProfilesTab({ data, onAdopt }: { data: ManageResponse; onAdopt: (a: Adoptable) => void }) {
  const navigate = useNavigate()
  const dialog = usePlanDialog()
  const fix = (h: HealthItem) => {
    if (h.code === 'not-on-path') return dialog.start('Add the command folder to PATH', () => profilesApi.plan({ intent: 'path' }))
    if (h.code === 'alias-shadows-shim') {
      const a = data.adoptable.find((x) => x.name === data.profiles.find((p) => p.profile.name === h.profile)?.profile.command)
      if (a) return onAdopt(a)
    }
    return dialog.start('Repair command files and shared items', () => profilesApi.plan({ intent: 'repair' }))
  }
  const remove = (name: string) =>
    dialog.start(`Remove ${name} from the list`, () => profilesApi.plan({ intent: 'remove', name }), 'Its folder, login and conversations are kept; only the list entry and its command file go. Undo brings them back.')
  const global = data.health.filter((h) => !h.profile && h.level !== 'ok')
  return (
    <>
      {global.length > 0 && (
        <ul className="space-y-1.5">
          {global.map((h, i) => (
            <li key={i} className="flex items-start gap-2 rounded-lg border p-2.5 text-sm">
              <TriangleAlert className={h.level === 'error' ? 'mt-0.5 size-4 shrink-0 text-destructive' : 'mt-0.5 size-4 shrink-0 text-[var(--status-idle)]'} />
              <span className="min-w-0 flex-1">{h.message}</span>
              {h.code === 'not-on-path' && (
                <Button variant="outline" size="xs" disabled={data.readOnly} onClick={() => fix(h)}>
                  <Wrench /> Fix
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-medium">{data.profiles.length ? `${data.profiles.length} profile${data.profiles.length === 1 ? '' : 's'}` : 'No profiles managed yet'}</h2>
        {data.beforeStart.length > 0 && (
          <span className="text-xs text-muted-foreground">
            Runs first for every profile: <code className="font-mono">{data.beforeStart.map((s) => s.run).join(', ')}</code>
          </span>
        )}
        <Button size="sm" className="ml-auto" disabled={data.readOnly} onClick={() => navigate('/profiles/new')}>
          <Plus /> New profile
        </Button>
      </div>
      {data.profiles.length ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {data.profiles.map((v) => (
            <ProfileCard key={v.profile.name} v={v} actions={{ onRemove: remove, onFix: fix, readOnly: data.readOnly, cloudConfigured: data.cloudConfigured }} />
          ))}
        </div>
      ) : (
        <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
          {data.adoptable.length ? 'Adopt the launcher above, or create a new profile.' : 'Create a profile to run Claude Code with another account side by side.'}
        </p>
      )}

      <FoldersSection data={data} />
      {data.fromOtherDevices.length > 0 && <OtherDevices items={data.fromOtherDevices} />}
      <PreviewDialog {...dialog.props} readOnly={data.readOnly} />
    </>
  )
}

function FoldersSection({ data }: { data: ManageResponse }) {
  const dialog = usePlanDialog()
  if (!data.folders.length) return null
  const ignored = data.folders.filter((f) => f.ignored)
  const other = data.folders.filter((f) => !f.ignored)
  const toggle = (folder: string, ignore: boolean) =>
    dialog.start(
      `${ignore ? 'Ignore' : 'Stop ignoring'} ${folder}`,
      () => profilesApi.ignore(folder, ignore),
      ignore ? 'It will not be offered for adoption. Nothing in the folder changes.' : 'It can be offered for adoption again.',
    )
  const list = (items: typeof data.folders) => (
    <ul className="divide-y rounded-lg border">
      {items.map((f) => (
        <li key={f.path} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-sm">
          <code className="font-mono text-xs">{f.path}</code>
          {f.adoptable && <Badge variant="outline">has a launcher you can adopt</Badge>}
          <span className="text-xs text-muted-foreground tabular-nums">
            {f.sessions} sessions · {formatBytes(f.sizeBytes)} · {f.hasLogin ? 'has a login' : 'no login'} · used {timeAgo(f.lastUsed)}
          </span>
          <Button variant="ghost" size="xs" className="ml-auto" disabled={data.readOnly} onClick={() => toggle(f.path, !f.ignored)}>
            {f.ignored ? <Eye /> : <EyeOff />} {f.ignored ? 'Un-ignore' : 'Ignore'}
          </Button>
        </li>
      ))}
    </ul>
  )
  return (
    <section className="space-y-3">
      {other.length > 0 && (
        <div className="space-y-2">
          <h2 className="flex items-center gap-2 text-sm font-medium">
            <FolderSearch className="size-4 text-muted-foreground" /> Other Claude folders found
          </h2>
          <p className="text-xs text-muted-foreground">Not managed here. Ignore the ones you don't want offered.</p>
          {list(other)}
        </div>
      )}
      {ignored.length > 0 && (
        <div className="space-y-2">
          <h2 className="flex items-center gap-2 text-sm font-medium">
            <EyeOff className="size-4 text-muted-foreground" /> Ignored folders
          </h2>
          {list(ignored)}
        </div>
      )}
      <PreviewDialog {...dialog.props} readOnly={data.readOnly} />
    </section>
  )
}

function OtherDevices({ items }: { items: FromOtherDevice[] }) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  // Env outside the known provider/model keys is only used here when ticked (rule 9).
  const [confirmed, setConfirmed] = useState<Record<string, string[]>>({})
  const keyOf = (x: FromOtherDevice) => x.deviceId + x.profile.name
  const toggleEnv = (x: FromOtherDevice, k: string) =>
    setConfirmed((c) => {
      const cur = c[keyOf(x)] ?? []
      return { ...c, [keyOf(x)]: cur.includes(k) ? cur.filter((y) => y !== k) : [...cur, k] }
    })
  const create = async (x: FromOtherDevice) => {
    setBusy(x.device + x.profile.name)
    setErr(null)
    try {
      const r = await profilesApi.fromDevicePlan({ device: x.deviceId, name: x.profile.name, confirmEnv: confirmed[keyOf(x)] ?? [] })
      navigate('/profiles/new', { state: { entry: r.entry, from: x.device } satisfies WizardPrefill })
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  return (
    <section className="space-y-2">
      <h2 className="flex items-center gap-2 text-sm font-medium">
        <Laptop className="size-4 text-muted-foreground" /> Profiles from your other devices
      </h2>
      <p className="text-xs text-muted-foreground">Suggestions only: nothing is created here until you go through the preview. Logins and keys never travel.</p>
      <ul className="divide-y rounded-lg border">
        {items.map((x) => (
          <li key={x.deviceId + x.profile.name} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 p-3 text-sm">
            <span className="font-medium">{x.profile.name}</span>
            <code className="font-mono text-xs text-muted-foreground">{x.profile.command}</code>
            <span className="text-xs text-muted-foreground">on {x.device}</span>
            {x.existsHere && (x.differences.length ? <Badge variant="outline">differs: {x.differences.join(', ')}</Badge> : <Badge variant="secondary">same here</Badge>)}
            {x.needsConfirmation.length > 0 && !x.existsHere && (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="text-[var(--status-idle)]">Not used unless ticked:</span>
                {x.needsConfirmation.map((k) => (
                  <label key={k} className="inline-flex items-center gap-1.5">
                    <input type="checkbox" className="size-3.5 accent-primary" checked={(confirmed[keyOf(x)] ?? []).includes(k)} onChange={() => toggleEnv(x, k)} />
                    <code className="font-mono">{k}</code>
                  </label>
                ))}
              </span>
            )}
            {!x.existsHere && (
              <Button size="xs" variant="outline" className="ml-auto" disabled={busy !== null} onClick={() => create(x)}>
                Create here <ArrowRight />
              </Button>
            )}
          </li>
        ))}
      </ul>
      {err && <p className="text-sm text-destructive">{err}</p>}
    </section>
  )
}
