// Profiles (Phase 3): types and calls for /api/profiles/*. Every change is a plan (preview) first, then an apply by id.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'

export type AccountType = 'claude-ai' | 'api-key' | 'vertex' | 'bedrock'
export type ShareItem = 'skills' | 'agents' | 'commands' | 'CLAUDE.md' | 'settings.local.json' | 'statusline-command.sh'
export type HealthLevel = 'ok' | 'warn' | 'error'

export interface Account {
  type: AccountType
  project?: string
  region?: string
  awsProfile?: string
}

export interface RegistryProfile {
  name: string
  command: string
  config_dir: string
  skip_permissions: boolean
  env: Record<string, string>
  account?: Account
  [extra: string]: unknown
}

export interface HealthItem {
  level: HealthLevel
  profile: string | null
  code: string
  message: string
  fix?: string
}

export interface BackupStatus {
  followsYou: boolean
  lastBackupAt: string | null
  devices: number
}

export interface BeforeStartStep {
  run: string
  skipInsideSession: boolean
  continueOnError: boolean
  from?: string
}

export interface ProfileCardData {
  profile: RegistryProfile
  primary: boolean
  account: Account
  models: { opus?: string; sonnet?: string; haiku?: string }
  shared: ShareItem[]
  sessions: number
  sizeBytes: number
  lastUsed: number | null
  openSessions: number
  health: HealthItem[]
  backup: BackupStatus | null
  dir: string
  storedDir: string
  commandOnPath: boolean
  beforeStart: BeforeStartStep[]
  beforeStartOwn: boolean
}

export interface Adoptable {
  id: string
  file: string
  line: number
  kind: string
  name: string
  text: string
  configDir: string | null
  env: Record<string, string>
  flags: string[]
  profile: RegistryProfile
  configDirValue: string
  problems: string[]
}

export interface DetectedFolder {
  path: string
  ignored: boolean
  hasLogin: boolean | null
  sessions: number
  sizeBytes: number
  lastUsed: number | null
  openSessions: number
  adoptable: boolean
}

export interface FromOtherDevice {
  device: string
  deviceId: string
  updatedAt: string
  profile: RegistryProfile & { config_dir: string | null; primary: boolean; extraEnv: Record<string, string> }
  existsHere: boolean
  differences: string[]
  needsConfirmation: string[]
}

export interface ManageResponse {
  os: 'darwin' | 'linux' | 'win32'
  home: string
  registryPath: string
  registryExists: boolean
  registryErrors: string[]
  profiles: ProfileCardData[]
  beforeStart: BeforeStartStep[]
  adoptable: Adoptable[]
  folders: DetectedFolder[]
  ignored: string[]
  fromOtherDevices: FromOtherDevice[]
  health: HealthItem[]
  shimDir: string
  shimDirOnPath: boolean
  pathState: 'on-path' | 'added' | 'missing'
  rcFile: string | null
  realClaude: string | null
  lastChange: { id: string; title: string; appliedAt: number } | null
  backup: BackupStatus | null
  cloudConfigured: boolean
  readOnly: boolean
  shareItems: ShareItem[]
  modelSuggestions: string[]
}

export type ActionGroup = 'registry' | 'folders' | 'settings' | 'commands' | 'links' | 'path' | 'shell' | 'mcp' | 'sessions'

export interface ActionView {
  kind: string
  group: ActionGroup
  text: string
  path?: string
  content?: string
  lines?: { n: number; before: string; after: string }[]
  line?: string
  pointer?: string
  before?: unknown
  after?: unknown
  entries?: string[]
  from?: string
}

export interface ChangeSetView {
  id: string
  title: string
  actions: ActionView[]
  warnings: string[]
  blockedBy: { profile: string; reason: string }[]
  createdAt: number
  expiresAt: number
  backupDir: string
}

export interface Finish {
  profile?: string
  command?: string
  account?: Account
  login?: boolean
  resume?: string
  from?: string
  to?: string
  move?: boolean
}

export interface AppliedChange {
  id: string
  title: string
  appliedAt: number
  backupDir: string
  finish?: Finish | null
}

export interface LaunchSpec {
  profile: string
  primary: boolean
  configDir: string | null
  storedConfigDir: string
  command: string
  account: Account
  set: Record<string, string>
  unset: string[]
  args: string[]
  claude: string | null
  loginFound: boolean | null
  problems: string[]
  beforeStart?: BeforeStartStep[]
}

export interface Comparison {
  equal: boolean
  differences: string[]
  notes: string[]
  old: { configDir: string; env: Record<string, string>; flags: string[] }
  new: { configDir: string | null; env: Record<string, string>; flags: string[]; clears: string[] }
}

export interface AdoptPlan {
  definition: Adoptable
  profile: RegistryProfile
  comparison: Comparison
  oldCommand: string
  newCommand: { command: string; runs: string; file: string | null; content: string | null }
  keptAsIs: { name: string; file: string; line: number; reason: string }[]
  changeSet: ChangeSetView
}

export interface ProfileInput {
  name: string
  command: string
  config_dir: string
  account: Account
  models: { opus?: string; sonnet?: string; haiku?: string }
  skip_permissions: boolean
}

export interface McpCell {
  present: boolean
  hash: string | null
  config: unknown
  hasSecrets: boolean
  removedOnPurpose: boolean
}

export interface McpMatrix {
  profiles: { name: string; file: string; exists: boolean; error?: string; openSessions: number }[]
  servers: { name: string; cells: Record<string, McpCell>; differs: boolean; missingIn: string[] }[]
}

export interface SettingsRow {
  key: string
  path: string[]
  section: string
  values: Record<string, unknown>
  differs: boolean
  missingIn: string[]
  account: boolean
}

export interface SettingsCompare {
  profiles: { name: string; file: string; exists: boolean; symlink: boolean; error: string | null }[]
  rows: SettingsRow[]
}

export type SettingsChange = { op: 'set'; value: Record<string, unknown> } | { op: 'unset'; path: string[] } | { op: 'addAllow'; rules: string[] }

export interface McpCopyRequest {
  server: string
  from: string
  to: string[]
  includeSecrets?: boolean
  reAddRemoved?: boolean
}

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? res.statusText)
  return data as T
}

const q = encodeURIComponent

export const profilesApi = {
  manage: () => call<ManageResponse>('/api/profiles/manage'),
  health: () => call<{ registryExists: boolean; health: HealthItem[]; adoptable: number }>('/api/profiles/health'),
  plan: (body: Record<string, unknown>) => call<ChangeSetView>('/api/profiles/plan', body),
  apply: (planId: string) => call<AppliedChange>('/api/profiles/apply', { planId }),
  undo: (id?: string) => call<{ change: { id: string; title: string }; restored: string[]; kept: string[] }>('/api/profiles/undo', id ? { id } : {}),
  check: (name: string) => call<LaunchSpec>(`/api/profiles/check/${q(name)}`, {}),
  validateCommand: (name: string, profile?: string, replacing?: string[]) =>
    call<{ ok: boolean; reason: string | null; suggestion: string | null }>('/api/profiles/validate-command', { name, profile, replacing }),
  validateFolder: (folder: string) =>
    call<{ folder: string; value: string; absolute: boolean; primary: boolean; usedBy: string | null; problem: string | null; exists: boolean; hasLogin: boolean | null; hasSettings: boolean }>(
      '/api/profiles/validate-folder',
      { folder },
    ),
  adoptPlan: (body: { id: string; name?: string; command?: string }) => call<AdoptPlan>('/api/profiles/adopt/plan', body),
  ignore: (folder: string, ignored: boolean) => call<ChangeSetView>('/api/profiles/ignore', { folder, ignored }),
  settings: () => call<SettingsCompare>('/api/profiles/settings'),
  settingsPlan: (change: SettingsChange, only?: string[]) => call<ChangeSetView>('/api/profiles/settings/plan', { change, only }),
  settingsApply: (planId: string) => call<AppliedChange>('/api/profiles/settings/apply', { planId }),
  mcp: () => call<McpMatrix>('/api/profiles/mcp'),
  mcpPlan: (requests: McpCopyRequest[]) => call<ChangeSetView>('/api/profiles/mcp/plan', { requests }),
  mcpApply: (planId: string) => call<AppliedChange>('/api/profiles/mcp/apply', { planId }),
  copyPlan: (dir: string, id: string, body: { to: string; move: boolean; force: boolean }) =>
    call<{ changeSet: ChangeSetView; resume: string; from: string; to: string; move: boolean; sizeBytes: number; parts: string[] }>(
      `/api/sessions/${q(dir)}/${q(id)}/copy-to-profile/plan`,
      body,
    ),
  copyApply: (dir: string, id: string, planId: string) => call<AppliedChange>(`/api/sessions/${q(dir)}/${q(id)}/copy-to-profile/apply`, { planId }),
  fromDevicePlan: (body: { device: string; name: string; confirmEnv?: string[] }) => call<{ entry: RegistryProfile; changeSet: ChangeSetView }>('/api/profiles/from-device/plan', body),
  open: (app: string, target: 'registry' | 'folder' | 'shims', profile?: string) => call<{ ok: true }>('/api/profiles/open', { app, target, profile }),
}

export const MANAGE_KEY = ['profiles-manage'] as const

export function useManage() {
  return useQuery({ queryKey: MANAGE_KEY, queryFn: profilesApi.manage })
}

/** Overview's "Needs attention": profile health worth a look, plus launchers that can be adopted. */
export function useProfileAttention() {
  return useQuery({ queryKey: ['profiles-health'], queryFn: profilesApi.health, staleTime: 60_000 })
}

/** Everything that can change after a profile apply or undo. */
export function useRefreshProfiles() {
  const qc = useQueryClient()
  return () => {
    for (const k of ['profiles-manage', 'profiles-health', 'profiles-settings', 'profiles-mcp', 'profiles']) qc.invalidateQueries({ queryKey: [k] })
  }
}

/** Undo the last change (or one by id), with a toast. */
export function useUndo() {
  const refresh = useRefreshProfiles()
  return useMutation({
    mutationFn: (id?: string) => profilesApi.undo(id),
    onSuccess: (r) => {
      toast.success(`Undone: ${r.change.title}`, { description: r.kept.length ? `Kept (changed since): ${r.kept.join(', ')}` : undefined })
      refresh()
    },
    onError: (e) => toast.error((e as Error).message),
  })
}

export function accountLabel(a: Account): string {
  switch (a.type) {
    case 'vertex':
      return ['Vertex', a.project, a.region].filter(Boolean).join(' · ')
    case 'bedrock':
      return ['Bedrock', a.region, a.awsProfile && `profile ${a.awsProfile}`].filter(Boolean).join(' · ')
    case 'api-key':
      return 'API key'
    default:
      return 'claude.ai login'
  }
}

export async function copyText(text: string, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(what)
  } catch {
    toast.error('Could not copy. Select the text and copy it by hand.')
  }
}
