// One profile: who it is (command, folder, account, models), what it shares, how it's doing, and what you can do.

import { AlertTriangle, CircleAlert, CircleCheck, Cloud, CloudOff, Copy, Crown, KeyRound, Pencil, ShieldAlert, Stethoscope, Trash2, Wrench } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { OpenInMenu } from '@/components/open-in-menu'
import { CheckDialog } from '@/components/profiles/dialogs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { formatBytes, modelName, timeAgo } from '@/lib/format'
import { accountLabel, copyText, profilesApi, type HealthItem, type ProfileCardData } from '@/lib/profiles'
import { cn } from '@/lib/utils'

export interface CardActions {
  onRemove: (name: string) => void
  onFix: (item: HealthItem) => void
  readOnly: boolean
  cloudConfigured: boolean
}

/** Health codes the app can fix itself. */
export const FIXABLE = new Set(['shim-missing', 'broken-link', 'not-on-path', 'alias-shadows-shim'])

export function ProfileCard({ v, actions }: { v: ProfileCardData; actions: CardActions }) {
  const [check, setCheck] = useState(false)
  const navigate = useNavigate()
  const p = v.profile
  const command = v.primary ? 'claude' : p.command
  const models = Object.entries(v.models).filter(([, m]) => m)
  const problems = v.health.filter((h) => h.level !== 'ok')
  return (
    <Card className={cn('gap-4', v.primary && 'ring-primary/30')}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {p.name}
          {v.primary && (
            <Badge variant="secondary" className="gap-1">
              <Crown /> Primary · plain <code className="font-mono">claude</code>
            </Badge>
          )}
          {v.openSessions > 0 && (
            <Badge className="gap-1 bg-[color-mix(in_oklch,var(--status-working)_15%,transparent)] text-[var(--status-working)]">
              <span className="size-1.5 rounded-full bg-current" /> {v.openSessions} open
            </Badge>
          )}
        </CardTitle>
        <CardDescription className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          <span className="font-mono text-xs break-all">{v.dir}</span>
          {v.storedDir !== v.dir && !v.primary && <span className="text-xs">· stored as {v.storedDir}</span>}
        </CardDescription>
        <CardAction>
          <div className="flex items-center gap-1 rounded-lg bg-muted/60 py-0.5 pr-0.5 pl-2">
            <code className="font-mono text-xs">{command}</code>
            <Button variant="ghost" size="icon-xs" aria-label={`Copy ${command}`} title="Copy command" onClick={() => copyText(command, `Copied ${command}`)}>
              <Copy />
            </Button>
          </div>
        </CardAction>
      </CardHeader>

      <CardContent className="flex-1 space-y-3 text-sm">
        <dl className="grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-1.5">
          <dt className="text-muted-foreground">Account</dt>
          <dd className="min-w-0 truncate">{accountLabel(v.account)}</dd>
          <dt className="text-muted-foreground">Models</dt>
          <dd className="flex min-w-0 flex-wrap gap-1">
            {models.length ? (
              models.map(([k, m]) => (
                <Badge key={k} variant="outline" className="font-normal" title={m}>
                  {modelName(m!)}
                  {m!.endsWith('[1m]') && <span className="text-muted-foreground">1M</span>}
                </Badge>
              ))
            ) : (
              <span className="text-muted-foreground">Claude's defaults</span>
            )}
          </dd>
          <dt className="text-muted-foreground">Shares</dt>
          <dd className="min-w-0">
            {v.primary ? (
              <span className="text-muted-foreground">Source of shared items</span>
            ) : v.shared.length ? (
              <span className="flex flex-wrap gap-1">
                {v.shared.map((s) => (
                  <Badge key={s} variant="secondary" className="font-normal">
                    {s}
                  </Badge>
                ))}
              </span>
            ) : (
              <span className="text-muted-foreground">Nothing (kept separate)</span>
            )}
          </dd>
          <dt className="text-muted-foreground">Sessions</dt>
          <dd className="tabular-nums">
            {v.sessions} · {formatBytes(v.sizeBytes)} · last used {timeAgo(v.lastUsed)}
          </dd>
          {v.beforeStart.length > 0 && (
            <>
              <dt className="text-muted-foreground">Runs first</dt>
              <dd className="min-w-0">
                {v.beforeStart.map((s) => (
                  <code key={s.run} className="block truncate font-mono text-xs" title={s.run}>
                    {s.run}
                  </code>
                ))}
                <span className="text-xs text-muted-foreground">{v.beforeStartOwn ? 'this profile only' : 'for every profile'}</span>
              </dd>
            </>
          )}
        </dl>

        {p.skip_permissions && (
          <p className="flex items-start gap-2 text-xs">
            <ShieldAlert className="mt-px size-3.5 shrink-0 text-[var(--status-idle)]" />
            <span>
              Skips permission prompts <span className="text-muted-foreground">(--dangerously-skip-permissions)</span>
            </span>
          </p>
        )}

        {problems.length > 0 && (
          <ul className="space-y-1.5" aria-label="Health">
            {problems.map((h, i) => (
              <li key={i} className={cn('flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs', h.level === 'error' ? 'border-destructive/30 bg-destructive/5' : 'border-[color-mix(in_oklch,var(--status-idle)_35%,transparent)] bg-[color-mix(in_oklch,var(--status-idle)_8%,transparent)]')}>
                {h.level === 'error' ? <CircleAlert className="mt-px size-3.5 shrink-0 text-destructive" /> : <AlertTriangle className="mt-px size-3.5 shrink-0 text-[var(--status-idle)]" />}
                <span className="min-w-0 flex-1 break-words">
                  {h.message}
                  {h.fix && !FIXABLE.has(h.code) && <span className="block text-muted-foreground">{h.fix}</span>}
                </span>
                {FIXABLE.has(h.code) && (
                  <Button variant="outline" size="xs" disabled={actions.readOnly} onClick={() => actions.onFix(h)}>
                    <Wrench /> Fix
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {problems.length === 0 && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <CircleCheck className="size-3.5 text-[var(--status-working)]" /> Healthy
          </p>
        )}

        <BackupLine v={v} cloudConfigured={actions.cloudConfigured} />
      </CardContent>

      <CardFooter className="flex flex-wrap gap-2 border-t pt-4">
        <Button variant="outline" size="sm" onClick={() => navigate(`/profiles/${encodeURIComponent(p.name)}/edit`)}>
          <Pencil /> Edit
        </Button>
        <Button variant="outline" size="sm" onClick={() => setCheck(true)}>
          <Stethoscope /> Check
        </Button>
        <OpenInMenu target={{ scope: 'root' }} path={v.dir} onOpen={(app) => profilesApi.open(app, 'folder', p.name)} />
        {!v.primary && (
          <Button variant="ghost" size="sm" className="ml-auto text-muted-foreground hover:text-destructive" disabled={actions.readOnly} onClick={() => actions.onRemove(p.name)}>
            <Trash2 /> Remove from list
          </Button>
        )}
      </CardFooter>
      <CheckDialog name={p.name} open={check} onOpenChange={setCheck} />
    </Card>
  )
}

function BackupLine({ v, cloudConfigured }: { v: ProfileCardData; cloudConfigured: boolean }) {
  const b = v.backup
  if (b?.followsYou)
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Cloud className="size-3.5 text-primary" />
        <span>
          <span className="text-foreground">Backed up · follows you</span>
          {b.devices > 1 && ` · on ${b.devices} devices`}
          {b.lastBackupAt && ` · ${timeAgo(Date.parse(b.lastBackupAt))}`}
        </span>
      </p>
    )
  return (
    <p className="flex items-start gap-2 text-xs text-muted-foreground">
      <CloudOff className="mt-px size-3.5 shrink-0" />
      <span>
        {b?.lastBackupAt ? `Backed up on this computer ${timeAgo(Date.parse(b.lastBackupAt))} · doesn't follow you yet` : 'Not backed up'}
        {!cloudConfigured && (
          <>
            {' · '}
            <Link to="/settings#cloud" className="whitespace-nowrap text-primary hover:underline">
              <KeyRound className="mr-1 inline size-3" />
              Set up Cloud sync
            </Link>
          </>
        )}
      </span>
    </p>
  )
}
