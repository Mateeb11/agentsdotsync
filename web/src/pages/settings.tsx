import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, Cloud, CloudOff, HardDrive, Laptop, Lock, Package, RefreshCw, RotateCcw, Triangle, type LucideIcon } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { toast } from 'sonner'
import { BackgroundSync } from '@/components/background-sync'
import { CloudKeys, useCloudStatus } from '@/components/cloud-keys'
import { OpenInMenu } from '@/components/open-in-menu'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api, type CloudKind, type Settings, type SettingsSection } from '@/lib/api'
import { useProfile } from '@/lib/profile-context'
import { useSettings } from '@/lib/settings'

type Patch = Partial<{ [S in SettingsSection]: Partial<Settings[S]> }>

export function SettingsPage() {
  const { data, update } = useSettings()
  const qc = useQueryClient()
  const { hash } = useLocation()
  const loaded = !!data
  useEffect(() => {
    if (loaded && hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' })
  }, [loaded, hash])
  if (!data) return null
  const s = data.settings
  const machine = (key: string) => data.machineOnly.includes(key)
  const fileOnly = (key: string) => data.fileOnly.includes(key)

  const reset = async (sections: SettingsSection[]) => {
    try {
      qc.setQueryData(['settings'], await api.resetSettings(sections))
      toast.success('Back to the defaults')
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  const reload = async () => {
    qc.setQueryData(['settings'], await api.reloadSettings())
    qc.invalidateQueries()
    toast.success('Settings reloaded from the file')
  }
  const field = (section: SettingsSection, key: string) => ({ machine: machine(`${section}.${key}`), fileOnly: fileOnly(`${section}.${key}`) })
  const set = (patch: Patch) => update(patch)

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 text-sm">
          <div className="min-w-0 flex-1">
            <div className="font-medium">Settings file</div>
            <code className="block truncate font-mono text-xs text-muted-foreground" title={data.file}>
              {data.file}
            </code>
          </div>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={reload}>
            <RefreshCw className="size-3.5" /> Reload from file
          </Button>
          <OpenInMenu target={{ scope: 'settings' }} path={data.file} />
          <p className="w-full text-xs text-muted-foreground">
            Changes save on their own. Settings marked <Lock className="inline size-3" /> can only be changed in the file, because they let
            AgentsDotSync do more (run a command, read another folder, show a hidden value). After editing the file, press Reload.
          </p>
        </CardContent>
      </Card>

      <Section title="General" onReset={() => reset(['general'])}>
        <Row label="Start page" hint="The page that opens when you start AgentsDotSync." {...field('general', 'startPage')}>
          <Select
            value={s.general.startPage}
            options={[
              ['/', 'Overview'],
              ['/usage', 'Usage'],
              ['/sessions', 'Sessions'],
              ['/skills', 'Skills'],
              ['/plans', 'Plans'],
            ]}
            onChange={(v) => set({ general: { startPage: v as Settings['general']['startPage'] } })}
          />
        </Row>
        <Row label="Clock" hint="How times are shown." {...field('general', 'clock')}>
          <Select
            value={s.general.clock}
            options={[
              ['auto', 'Like my system'],
              ['12h', '12-hour'],
              ['24h', '24-hour'],
            ]}
            onChange={(v) => set({ general: { clock: v as Settings['general']['clock'] } })}
          />
        </Row>
        <Row label="Open the browser on start" hint="Off: the link is only printed in the terminal." {...field('general', 'openBrowser')}>
          <Switch checked={s.general.openBrowser} onCheckedChange={(v) => set({ general: { openBrowser: v } })} />
        </Row>
        <Row label="Port" hint="Used the next time you start AgentsDotSync. The --port flag still wins." {...field('general', 'port')}>
          <NumberInput value={s.general.port} min={1024} max={65535} onChange={(v) => set({ general: { port: v } })} />
        </Row>
      </Section>

      <CloudSection onReset={() => reset(['cloud'])} />

      <Section title="Sessions" onReset={() => reset(['sessions'])}>
        <Row label="Projects open by default" hint="On the Sessions page." {...field('sessions', 'projectsOpen')}>
          <Switch checked={s.sessions.projectsOpen} onCheckedChange={(v) => set({ sessions: { projectsOpen: v } })} />
        </Row>
        <Row label="Sessions shown per project" hint='Before "Show all".' {...field('sessions', 'previewRows')}>
          <NumberInput value={s.sessions.previewRows} min={1} max={50} onChange={(v) => set({ sessions: { previewRows: v } })} />
        </Row>
        <Row label="Live status refresh (seconds)" hint="How often open sessions are checked." {...field('sessions', 'liveRefreshSeconds')}>
          <NumberInput value={s.sessions.liveRefreshSeconds} min={1} max={60} onChange={(v) => set({ sessions: { liveRefreshSeconds: v } })} />
        </Row>
      </Section>

      <Section title="Warnings" onReset={() => reset(['warnings'])}>
        <Row label="Context near the limit (%)" hint="A conversation is flagged when its context passes this share of the window." {...field('warnings', 'contextNearLimit')}>
          <NumberInput value={s.warnings.contextNearLimit} min={10} max={100} onChange={(v) => set({ warnings: { contextNearLimit: v } })} />
        </Row>
        <Row label="Plan limit warning (%)" hint={'Shows "Close to the limit" on the 5-hour and weekly meters.'} {...field('warnings', 'planLimit')}>
          <NumberInput value={s.warnings.planLimit} min={10} max={100} onChange={(v) => set({ warnings: { planLimit: v } })} />
        </Row>
        <Row label="Cleanup warning (days before)" hint="Warns about sessions this many days before Claude's cleanup removes them." {...field('warnings', 'cleanupWarningDays')}>
          <NumberInput value={s.warnings.cleanupWarningDays} min={0} max={30} onChange={(v) => set({ warnings: { cleanupWarningDays: v } })} />
        </Row>
        <Row label="Tool failures flagged at (%)" hint="Tools and MCP servers failing more often than this get a warning icon." {...field('warnings', 'toolFailure')}>
          <NumberInput value={s.warnings.toolFailure} min={1} max={100} onChange={(v) => set({ warnings: { toolFailure: v } })} />
        </Row>
      </Section>

      <Section title="Cost" onReset={() => reset(['cost'])}>
        <Row label="Show estimated costs" hint="Off: only tokens are shown." {...field('cost', 'show')}>
          <Switch checked={s.cost.show} onCheckedChange={(v) => set({ cost: { show: v } })} />
        </Row>
        <Row
          label="Price adjustment (%)"
          hint="Added to every estimate, e.g. 10 for a regional Vertex endpoint, or -15 for a company discount."
          {...field('cost', 'adjustmentPercent')}
        >
          <NumberInput value={s.cost.adjustmentPercent} min={-90} max={200} onChange={(v) => set({ cost: { adjustmentPercent: v } })} />
        </Row>
      </Section>

      <OpenInSection onReset={() => reset(['openIn'])} />
      <ProfilesSection onReset={() => reset(['profiles'])} />

      <Section title="Privacy" onReset={() => reset(['privacy'])}>
        <p className="text-xs text-muted-foreground">
          These are added to the built-in rules, which always stay on. Patterns are regular expressions, one per line.
        </p>
        <Row label="Secret files" hint="Paths inside the profile folder that are never opened, e.g. ^private/ or \.pem$" {...field('privacy', 'secretFilePatterns')}>
          <PatternList value={s.privacy.secretFilePatterns} onChange={(v) => set({ privacy: { secretFilePatterns: v } })} />
        </Row>
        <Row label="Secret text" hint="Text masked everywhere it appears, e.g. your company's token format: acme_[A-Za-z0-9]{24}" {...field('privacy', 'secretTextPatterns')}>
          <PatternList value={s.privacy.secretTextPatterns} onChange={(v) => set({ privacy: { secretTextPatterns: v } })} />
        </Row>
        <Row label="Env values that may be shown" hint="Names of settings env variables whose values aren't secret, e.g. CLOUD_ML_REGION." {...field('privacy', 'safeEnvNames')}>
          <FileValue values={s.privacy.safeEnvNames} />
        </Row>
      </Section>

      <Section title="Dismissed" onReset={() => reset(['dismissed'])} resetLabel="Show all again">
        <Row label="Needs attention" hint="Items hidden on the Overview." machine={false} fileOnly={false}>
          <span className="text-sm text-muted-foreground">{s.dismissed.attention.length} hidden</span>
        </Row>
        <Row label="Unused MCP servers" hint="Hidden on the Usage page." machine={false} fileOnly={false}>
          <span className="text-sm text-muted-foreground">{s.dismissed.mcpServers.length} hidden</span>
        </Row>
        <Row label="Unused skills" hint="Hidden on the Usage page." machine={false} fileOnly={false}>
          <span className="text-sm text-muted-foreground">{s.dismissed.skills.length} hidden</span>
        </Row>
      </Section>

      <Section title="Remembered choices" onReset={() => reset(['ui'])} resetLabel="Forget them">
        <p className="text-xs text-muted-foreground">
          Saved as you use the app: theme ({s.ui.theme}), message order ({s.ui.messageOrder}), ended-recently window ({s.ui.endedWindow}h), usage period (
          {s.ui.usagePeriod}), plans filter ({s.ui.plansFilter}), empty projects ({s.ui.showEmptyProjects ? 'shown' : 'hidden'}), deleted plans (
          {s.ui.showDeletedPlans ? 'shown' : 'hidden'}), missing folders ({s.ui.hideMissingFolders ? 'hidden' : 'shown'}), last profile (
          {s.ui.lastProfile ?? 'none'}).
        </p>
      </Section>
    </div>
  )
}

// ---------- pieces ----------

function Section({ id, title, children, onReset, resetLabel = 'Reset' }: { id?: string; title: string; children: ReactNode; onReset: () => void; resetLabel?: string }) {
  return (
    <Card id={id} className="scroll-mt-16">
      <CardHeader className="flex flex-row items-center">
        <CardTitle className="text-base">{title}</CardTitle>
        <Button size="sm" variant="ghost" className="ml-auto gap-1.5 text-muted-foreground" onClick={onReset}>
          <RotateCcw className="size-3.5" /> {resetLabel}
        </Button>
      </CardHeader>
      <CardContent className="divide-y">{children}</CardContent>
    </Card>
  )
}

function Row({ label, hint, machine, fileOnly, children }: { label: string; hint: string; machine: boolean; fileOnly: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 basis-64">
        <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          {label}
          <Scope machine={machine} />
          {fileOnly && (
            <Tooltip>
              <TooltipTrigger render={<Badge variant="outline" className="gap-1 font-normal text-muted-foreground" />}>
                <Lock className="size-3" /> file only
              </TooltipTrigger>
              <TooltipContent>Change it in the settings file, then press Reload.</TooltipContent>
            </Tooltip>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

function Scope({ machine }: { machine: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="secondary" className="gap-1 font-normal" />}>
        {machine ? <Laptop className="size-3" /> : <Cloud className="size-3" />}
        {machine ? 'this machine' : 'follows you'}
      </TooltipTrigger>
      <TooltipContent>{machine ? 'Stays on this computer, even when sync is on.' : 'Syncs to your other devices when cloud sync is on.'}</TooltipContent>
    </Tooltip>
  )
}

function Select({ value, options, onChange }: { value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className="h-8 rounded-md border bg-background px-2 text-sm">
      {options.map(([v, label]) => (
        <option key={v} value={v}>
          {label}
        </option>
      ))}
    </select>
  )
}

/** Saves when the value is a whole number in range and the field loses focus or Enter is pressed. */
function NumberInput({ value, min, max, onChange }: { value: number; min: number; max: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(value))
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(String(value))
  }
  const commit = () => {
    const n = Number(text)
    if (Number.isInteger(n) && n >= min && n <= max) {
      if (n !== value) onChange(n)
    } else {
      toast.error(`Use a whole number from ${min} to ${max}`)
      setText(String(value))
    }
  }
  return (
    <Input
      type="number"
      className="h-8 w-28"
      value={text}
      min={min}
      max={max}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
    />
  )
}

/** One regular expression per line; invalid lines are pointed out instead of saved. */
function PatternList({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join('\n'))
  const commit = () => {
    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const bad = lines.filter((l) => {
      try {
        new RegExp(l)
        return false
      } catch {
        return true
      }
    })
    if (bad.length) return toast.error(`Not a valid pattern: ${bad[0]}`)
    if (lines.join('\n') !== value.join('\n')) onChange(lines)
  }
  return <Textarea className="h-20 w-72 font-mono text-xs" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} placeholder="one per line" />
}

function FileValue({ values }: { values: string[] }) {
  return values.length ? (
    <code className="block max-w-72 truncate font-mono text-xs" title={values.join(', ')}>
      {values.join(', ')}
    </code>
  ) : (
    <span className="text-sm text-muted-foreground">none</span>
  )
}

function OpenInSection({ onReset }: { onReset: () => void }) {
  const { data, update } = useSettings()
  if (!data) return null
  const s = data.settings.openIn
  const rank = (id: string) => (s.order.includes(id) ? s.order.indexOf(id) : s.order.length + data.openers.findIndex((o) => o.id === id))
  const apps = [...data.openers].sort((a, b) => rank(a.id) - rank(b.id))
  const moveUp = (id: string) => {
    const ids = apps.map((a) => a.id)
    const i = ids.indexOf(id)
    if (i > 0) [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]
    update({ openIn: { order: ids } })
  }
  return (
    <Section title="Open in" onReset={onReset}>
      <Row label="Read-only mode" hint="Turns Open in off everywhere, so AgentsDotSync never starts another app." machine={false} fileOnly={false}>
        <Switch checked={s.readOnly} onCheckedChange={(v) => update({ openIn: { readOnly: v } })} />
      </Row>
      <div className="space-y-2 py-3">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          Apps <Scope machine />
        </div>
        <p className="text-xs text-muted-foreground">Order and visibility in the Open in menu.</p>
        <ul className="divide-y rounded-lg border">
          {apps.map((a, i) => (
            <li key={a.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span className="flex-1">{a.label}</span>
              <span className="text-xs text-muted-foreground">{a.kind}</span>
              <Button size="icon-xs" variant="ghost" aria-label={`Move ${a.label} up`} disabled={i === 0} onClick={() => moveUp(a.id)}>
                <ArrowUp />
              </Button>
              <Switch
                checked={!s.hidden.includes(a.id)}
                aria-label={`Show ${a.label}`}
                onCheckedChange={(v) => update({ openIn: { hidden: v ? s.hidden.filter((h) => h !== a.id) : [...s.hidden, a.id] } })}
              />
            </li>
          ))}
        </ul>
      </div>
      <Row label="Custom apps" hint={'Your own commands, e.g. a JetBrains IDE. Each has a label, kind, command and args with {path} or {dir}.'} machine fileOnly>
        <FileValue values={s.custom.map((c) => c.label)} />
      </Row>
    </Section>
  )
}

function ProfilesSection({ onReset }: { onReset: () => void }) {
  const { data, update } = useSettings()
  const { provider } = useProfile()
  const qc = useQueryClient()
  const { data: profiles = [] } = useQuery({ queryKey: ['profiles-all', provider, data?.settings.profiles], queryFn: () => api.allProfiles(provider) })
  if (!data) return null
  const s = data.settings.profiles
  const save = (patch: Partial<Settings['profiles']>) => {
    update({ profiles: patch })
    setTimeout(() => qc.invalidateQueries({ queryKey: ['profiles'] }), 600)
  }
  return (
    <Section title="Profiles" onReset={onReset}>
      {profiles.map((p) => (
        <div key={p.id} className="flex flex-wrap items-center gap-3 py-3 first:pt-0">
          <div className="min-w-0 flex-1 basis-64">
            <div className="text-sm font-medium">{p.id}</div>
            <code className="block truncate font-mono text-xs text-muted-foreground">{p.root}</code>
          </div>
          <Input
            className="h-8 w-40"
            placeholder="Display name"
            defaultValue={s.names[p.id] ?? ''}
            onBlur={(e) => {
              const v = e.target.value.trim().slice(0, 60)
              const names = { ...s.names }
              if (v) names[p.id] = v
              else delete names[p.id]
              if (JSON.stringify(names) !== JSON.stringify(s.names)) save({ names })
            }}
          />
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <Switch checked={!s.hidden.includes(p.id)} onCheckedChange={(v) => save({ hidden: v ? s.hidden.filter((h) => h !== p.id) : [...s.hidden, p.id] })} />
            shown
          </label>
        </div>
      ))}
      <Row label="Extra profile folders" hint="Other Claude Code folders to show, e.g. a profile kept somewhere else." machine fileOnly>
        <FileValue values={s.extraFolders} />
      </Row>
    </Section>
  )
}

const CLOUD_ICONS: Record<CloudKind, LucideIcon> = { 'google-drive': Triangle, dropbox: Package, onedrive: Cloud, icloud: Cloud }

/** Picks the synced folder (Google Drive, Dropbox, OneDrive, iCloud Drive) that cloud sync uses, and this device's name. */
function CloudSection({ onReset }: { onReset: () => void }) {
  const { data, update } = useSettings()
  const qc = useQueryClient()
  const { data: cloud } = useQuery({ queryKey: ['cloud-folders', data?.settings.cloud.folder, data?.settings.cloud.mode], queryFn: api.cloudFolders })
  const [picked, setPicked] = useState<string | null>(null)
  const { data: status } = useCloudStatus()
  if (!data) return null
  const s = data.settings.cloud
  const active = s.mode === 'folder' && s.folder ? s.folder : null
  const selected = picked ?? active ?? cloud?.folders[0]?.path ?? null
  const root = cloud?.rootName ?? 'AgentsDotSync'
  const use = (folder: string) => {
    update({ cloud: { mode: 'folder', folder } })
    setPicked(null)
    setTimeout(() => {
      qc.invalidateQueries({ queryKey: ['cloud-folders'] })
      qc.invalidateQueries({ queryKey: ['cloud-status'] })
    }, 600)
  }
  const setUp = !!status?.status?.setUp
  return (
    <Section id="cloud" title="Cloud" onReset={onReset}>
      <div className="space-y-3 py-3 first:pt-0">
        <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          Cloud folder <Scope machine />
        </div>
        <p className="text-xs text-muted-foreground">
          Sync goes through a folder your cloud app already keeps in sync. AgentsDotSync only writes inside{' '}
          <code className="font-mono">{selected ? `${selected}/${root}` : `<folder>/${root}`}</code>. Tip: in Google Drive, right-click the {root} folder →
          Available offline.
        </p>
        {cloud && cloud.folders.length === 0 && (
          <p className="flex items-center gap-2 rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
            <CloudOff className="size-4" /> No Google Drive, Dropbox, OneDrive or iCloud Drive folder found on this computer.
          </p>
        )}
        <div role="radiogroup" aria-label="Cloud folder" className="grid gap-2">
          {cloud?.folders.map((f) => {
            const Icon = CLOUD_ICONS[f.kind] ?? HardDrive
            const isSelected = selected === f.path
            return (
              <button
                key={f.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => setPicked(f.path)}
                className={`flex items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/50 ${isSelected ? 'border-primary ring-1 ring-primary' : ''}`}
              >
                <Icon className="size-5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    {f.label}
                    {active === f.path && <Badge>In use</Badge>}
                    {f.hasData && <Badge variant="secondary">Has AgentsDotSync data</Badge>}
                  </div>
                  <code className="block truncate font-mono text-xs text-muted-foreground" title={f.path}>
                    {f.path}
                  </code>
                </div>
              </button>
            )
          })}
        </div>
        {active && cloud && !cloud.current.detected && (
          <p className="text-xs text-muted-foreground">
            In use: <code className="font-mono">{active}</code> (set in the settings file).
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={!selected || selected === active} onClick={() => selected && use(selected)}>
            Use this folder
          </Button>
          {active && !setUp && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                update({ cloud: { mode: 'none' } })
                setTimeout(() => qc.invalidateQueries({ queryKey: ['cloud-status'] }), 600)
              }}
            >
              Stop using it
            </Button>
          )}
          <span className="text-xs text-muted-foreground">
            Other folders: set <code className="font-mono">cloud.folder</code> in the settings file.
          </span>
        </div>
      </div>
      {active && <CloudKeys root={root} />}
      {active && setUp && <BackgroundSync />}
      <Row label="Device name" hint="How this computer is shown on your other devices." machine fileOnly={false}>
        <DeviceName value={s.deviceName} onChange={(v) => update({ cloud: { deviceName: v } })} />
      </Row>
    </Section>
  )
}

function DeviceName({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [text, setText] = useState(value)
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(value)
  }
  const commit = () => {
    const v = text.trim().slice(0, 60)
    if (!v) {
      toast.error('Give this device a name')
      setText(value)
    } else if (v !== value) onChange(v)
  }
  return <Input className="h-8 w-48" value={text} maxLength={60} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
}
