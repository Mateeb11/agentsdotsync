// Adopt a hand-written launcher (e.g. `alias claude-work=…` in ~/.zshrc): same behaviour, proven first.
// Parsed values → old vs new side by side (✓ equal / ✗ differences) → command name → what `ads <profile>` will do →
// the exact change set (old line commented out, not deleted) → Approve → "open a new terminal and run it" + Undo.
// Mount it only while open, so every opening starts fresh.

import { useQuery } from '@tanstack/react-query'
import { ArrowRight, Check, CircleCheck, CircleX, Copy, Info, RefreshCw, Stethoscope, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { ChangePreview } from '@/components/profiles/change-preview'
import { CheckDialog, useApplyPlan } from '@/components/profiles/dialogs'
import { CommandField } from '@/components/profiles/fields'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { accountLabel, copyText, profilesApi, useRefreshProfiles, type Adoptable, type AdoptPlan, type AppliedChange } from '@/lib/profiles'
import { cn } from '@/lib/utils'

export function AdoptDialog({ candidate, open, onOpenChange, readOnly }: { candidate: Adoptable; open: boolean; onOpenChange: (o: boolean) => void; readOnly: boolean }) {
  const [command, setCommand] = useState(candidate.name)
  const [valid, setValid] = useState(true)
  const [asked, setAsked] = useState(candidate.name)
  const [done, setDone] = useState<AppliedChange | null>(null)
  const { data: plan, error, isFetching, refetch } = useQuery({
    queryKey: ['profiles-adopt', candidate.id, asked],
    queryFn: () => profilesApi.adoptPlan({ id: candidate.id, command: asked }),
    enabled: open && !done,
    staleTime: 0,
    gcTime: 0,
  })
  const { run, busy } = useApplyPlan()

  const stale = command !== asked
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            Manage <code className="font-mono">{candidate.name}</code> here
          </DialogTitle>
          <DialogDescription>
            Found in {candidate.file} (line {candidate.line}). Nothing changes until you approve; the old line is commented out, never deleted, and Undo puts it back.
          </DialogDescription>
        </DialogHeader>

        {done && plan ? (
          <AdoptDone plan={plan} applied={done} />
        ) : error ? (
          <p className="text-sm text-destructive">{(error as Error).message}</p>
        ) : !plan ? (
          <Skeleton className="h-96 w-full" />
        ) : (
          <div className={cn('space-y-5 transition-opacity', isFetching && 'opacity-60')}>
            <Section n={1} title="Old command and new command">
              <div className="grid gap-3 md:grid-cols-[1fr_auto_1fr] md:items-stretch">
                <Panel label={`Now · ${plan.definition.file}:${plan.definition.line}`}>
                  <code className="font-mono text-xs break-all whitespace-pre-wrap">{plan.oldCommand}</code>
                </Panel>
                <ArrowRight className="hidden size-4 self-center text-muted-foreground md:block" aria-hidden />
                <Panel label={`New · ${plan.newCommand.file ?? ''}`}>
                  <code className="font-mono text-xs">
                    {plan.newCommand.command} <span className="text-muted-foreground">→</span> {plan.newCommand.runs}
                  </code>
                  {plan.newCommand.content && (
                    <Collapsible>
                      <CollapsibleTrigger className="mt-2 text-xs text-primary hover:underline">Show the command file</CollapsibleTrigger>
                      <CollapsibleContent>
                        <pre className="mt-1.5 max-h-48 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] leading-relaxed">{plan.newCommand.content}</pre>
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </Panel>
              </div>
              <CompareTable plan={plan} />
              <Verdict plan={plan} />
            </Section>

            <Section n={2} title="Command name">
              <div className="flex flex-wrap items-start gap-2">
                <CommandField value={command} onChange={setCommand} onValid={setValid} profile={plan.profile.name} replacing={[candidate.name]} suggestions={[candidate.name]} className="min-w-56 flex-1" />
                <Button variant="outline" size="sm" className="mt-0.5" disabled={!stale || !valid || isFetching} onClick={() => setAsked(command)}>
                  <RefreshCw className={cn(isFetching && 'animate-spin')} /> Update preview
                </Button>
              </div>
            </Section>

            <Section n={3} title={`What ${plan.newCommand.runs} will do`}>
              <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-muted-foreground">Account</dt>
                <dd>{accountLabel({ type: plan.profile.env.CLAUDE_CODE_USE_VERTEX ? 'vertex' : plan.profile.env.CLAUDE_CODE_USE_BEDROCK ? 'bedrock' : 'claude-ai', project: plan.profile.env.ANTHROPIC_VERTEX_PROJECT_ID, region: plan.profile.env.CLOUD_ML_REGION ?? plan.profile.env.AWS_REGION })}</dd>
                <dt className="text-muted-foreground">CLAUDE_CONFIG_DIR</dt>
                <dd className="font-mono text-xs break-all">
                  {plan.comparison.new.configDir} <span className="font-sans text-muted-foreground">(stored as {plan.profile.config_dir})</span>
                </dd>
                <dt className="text-muted-foreground">Clears first</dt>
                <dd className="font-mono text-xs break-all">{plan.comparison.new.clears.join(' ') || '—'}</dd>
              </dl>
            </Section>

            {plan.keptAsIs.length > 0 && (
              <Section n={4} title="Kept as is">
                <ul className="space-y-1 text-sm">
                  {plan.keptAsIs.map((k) => (
                    <li key={`${k.file}:${k.line}`} className="flex gap-2">
                      <Check className="mt-0.5 size-4 shrink-0 text-[var(--status-working)]" />
                      <span>
                        <code className="font-mono text-xs">{k.name}</code> <span className="text-muted-foreground">({k.file}:{k.line}) — {k.reason}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <Section n={plan.keptAsIs.length ? 5 : 4} title="Changes">
              <ChangePreview plan={plan.changeSet} />
            </Section>
          </div>
        )}

        <DialogFooter>
          {done ? (
            <Button size="sm" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={!plan || busy || stale || readOnly || isFetching || plan.changeSet.blockedBy.length > 0}
                title={readOnly ? 'Read-only mode is on' : stale ? 'Update the preview first' : undefined}
                onClick={async () => {
                  const r = await run(plan!.changeSet)
                  if (r) setDone(r)
                  else refetch()
                }}
              >
                {busy ? <RefreshCw className="animate-spin" /> : <Check />}
                Approve and adopt
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2.5" aria-label={title}>
      <h3 className="flex items-center gap-2 text-sm font-medium">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary/10 text-[0.7rem] text-primary tabular-nums">{n}</span>
        {title}
      </h3>
      {children}
    </section>
  )
}

function Panel({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border bg-muted/40 p-3">
      <div className="mb-1.5 truncate text-xs text-muted-foreground">{label}</div>
      {children}
    </div>
  )
}

/** Old vs new, value by value. */
function CompareTable({ plan }: { plan: AdoptPlan }) {
  const c = plan.comparison
  const keys = [...new Set([...Object.keys(c.old.env), ...Object.keys(c.new.env)])].sort()
  const rows: [string, string, string][] = [
    ['CLAUDE_CONFIG_DIR', c.old.configDir, c.new.configDir ?? '(unset)'],
    ...keys.map((k): [string, string, string] => [k, c.old.env[k] ?? '—', c.new.env[k] ?? '—']),
    ['flags', c.old.flags.join(' ') || '—', c.new.flags.join(' ') || '—'],
  ]
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-xs">
        <thead className="bg-muted/50 text-muted-foreground">
          <tr>
            <th className="px-2.5 py-1.5 text-left font-medium">Setting</th>
            <th className="px-2.5 py-1.5 text-left font-medium">Old</th>
            <th className="px-2.5 py-1.5 text-left font-medium">New</th>
            <th className="w-8 px-2.5 py-1.5" aria-label="Same?" />
          </tr>
        </thead>
        <tbody className="divide-y font-mono">
          {rows.map(([k, a, b]) => {
            const same = a === b
            return (
              <tr key={k} className={cn(!same && 'bg-destructive/5')}>
                <td className="px-2.5 py-1.5 font-sans text-muted-foreground">{k}</td>
                <td className="px-2.5 py-1.5 break-all">{a}</td>
                <td className="px-2.5 py-1.5 break-all">{b}</td>
                <td className="px-2.5 py-1.5">{same ? <CircleCheck className="size-3.5 text-[var(--status-working)]" aria-label="same" /> : <CircleX className="size-3.5 text-destructive" aria-label="different" />}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function Verdict({ plan }: { plan: AdoptPlan }) {
  const c = plan.comparison
  return (
    <div className="space-y-1.5 text-sm">
      {c.equal ? (
        <p className="flex items-center gap-2 font-medium text-[var(--status-working)]">
          <CircleCheck className="size-4" /> Same folder, account, env and flags
        </p>
      ) : (
        <>
          <p className="flex items-center gap-2 font-medium text-destructive">
            <CircleX className="size-4" /> The new command would behave differently
          </p>
          <ul className="list-disc space-y-0.5 pl-6 text-destructive">
            {c.differences.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </>
      )}
      {c.notes.map((n) => (
        <p key={n} className="flex gap-2 text-muted-foreground">
          {n.startsWith('pre-launch step kept') ? <Check className="mt-0.5 size-4 shrink-0 text-[var(--status-working)]" /> : <Info className="mt-0.5 size-4 shrink-0" />}
          <span className="min-w-0 break-words">{n.replace(' ✓:', ':')}</span>
        </p>
      ))}
    </div>
  )
}

function AdoptDone({ plan, applied }: { plan: AdoptPlan; applied: AppliedChange }) {
  const [check, setCheck] = useState(false)
  const refresh = useRefreshProfiles()
  const [undone, setUndone] = useState(false)
  const cmd = plan.profile.command
  const acct = plan.profile.env.CLAUDE_CODE_USE_VERTEX ? `Vertex ${plan.profile.env.ANTHROPIC_VERTEX_PROJECT_ID ?? ''}` : plan.profile.env.CLAUDE_CODE_USE_BEDROCK ? 'Bedrock' : 'this account'
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-lg border border-[color-mix(in_oklch,var(--status-working)_35%,transparent)] bg-[color-mix(in_oklch,var(--status-working)_8%,transparent)] p-4">
        <CircleCheck className="mt-0.5 size-5 shrink-0 text-[var(--status-working)]" />
        <div className="space-y-2 text-sm">
          <p className="font-medium">{undone ? 'Undone. Everything is back as it was.' : `${cmd} is managed here now.`}</p>
          {!undone && (
            <>
              <p>
                Open a <span className="font-medium">new terminal tab</span> and run <code className="rounded bg-muted px-1 font-mono">{cmd}</code>; <code className="rounded bg-muted px-1 font-mono">/status</code> should show {acct.trim()}.
              </p>
              <p className="text-muted-foreground">Plain claude is untouched and stays your primary.</p>
            </>
          )}
        </div>
      </div>
      {!undone && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => copyText(cmd, `Copied ${cmd}`)}>
            <Copy /> Copy {cmd}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setCheck(true)}>
            <Stethoscope /> Check
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={async () => {
              try {
                await profilesApi.undo(applied.id)
                setUndone(true)
                refresh()
                toast.success('Undone: the alias is back and the command file is gone')
              } catch (e) {
                toast.error((e as Error).message)
              }
            }}
          >
            <Undo2 /> Undo
          </Button>
        </div>
      )}
      <CheckDialog name={plan.profile.name} open={check} onOpenChange={setCheck} />
    </div>
  )
}
