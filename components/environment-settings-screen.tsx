'use client'

import Link from 'next/link'
import { useId, useState, type FormEvent } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { ArrowDown, ArrowUp, Check, Copy } from 'lucide-react'
import { ApprovalsLink } from '@/components/approvals-link'
import { EnvironmentTrackingSheet } from '@/components/environment-tracking-sheet'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { ReconnectButton } from '@/components/reconnect-button'
import { Button } from '@/components/ui/button'
import { useOrgDetail } from '@/components/use-org-detail'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type {
  EnvironmentWithStatus,
  OrgsWithStatus,
  OrgWithStatus,
} from '@/lib/environments/registry'
import {
  ApiRequestError,
  cliErrorTitle,
  moveItem,
  ORG_TYPE_LABELS,
  parseWindowInput,
  requestJson,
  WINDOW_MAX_DAYS,
  WINDOW_MIN_DAYS,
} from '@/lib/environments/settings-view'
import { reconnectPlan } from '@/lib/orgs/reconnect-plan'
import { cn } from '@/lib/utils'

const ORGS_ENDPOINT = '/api/orgs'
const ENVIRONMENTS_ENDPOINT = '/api/environments'
const SETTINGS_ENDPOINT = '/api/settings'
const DASHBOARD_PATH = '/dashboard'
const CONNECTED = 'Connected'
const ORGS_LOAD_ERROR = 'Could not load your authorized orgs.'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

type SettingsResponse = { settings: { recentChangesWindowDays: number } }

function fetchApi<T>(url: string): Promise<T> {
  return requestJson<T>(url, {}, 'Could not load data from OpenDeployer.')
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function EnvironmentSettingsScreen() {
  const { mutate: mutateCache } = useSWRConfig()
  const {
    data,
    view,
    failure,
    isLoading,
    mutate,
    refresh: refreshOrgs,
  } = useOrgDetail<OrgsWithStatus>(ORGS_ENDPOINT, { fetcher: fetchApi<OrgsWithStatus> }, ORGS_LOAD_ERROR)
  const [actionError, setActionError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<EnvironmentWithStatus | null>(null)
  const [trackingEnv, setTrackingEnv] = useState<EnvironmentWithStatus | null>(null)

  const environments = data?.environments ?? []
  const orgs = data?.orgs ?? []

  /** Reloads the org list and tells other screens that the Environments changed. */
  async function reload() {
    await Promise.all([mutate(), mutateCache(ENVIRONMENTS_ENDPOINT)])
  }

  /** Reads `sf org list` again (R3.6); the Environments' availability follows it. */
  async function refresh() {
    await refreshOrgs()
    await mutateCache(ENVIRONMENTS_ENDPOINT)
  }

  async function move(index: number, direction: -1 | 1) {
    if (!data) return
    const reordered = moveItem(environments, index, direction)
    setActionError(null)
    try {
      await mutate(
        async () => {
          await requestJson(
            `${ENVIRONMENTS_ENDPOINT}/order`,
            { method: 'PUT', body: JSON.stringify({ ids: reordered.map((env) => env.id) }) },
            'Could not save the pipeline order.',
          )
          return undefined
        },
        {
          optimisticData: { ...data, environments: reordered },
          rollbackOnError: true,
          populateCache: false,
          revalidate: true,
        },
      )
      await mutateCache(ENVIRONMENTS_ENDPOINT)
    } catch (caught) {
      setActionError(errorMessage(caught, 'Could not save the pipeline order.'))
    }
  }

  async function confirmRemove() {
    if (!removing) return
    setActionError(null)
    try {
      await requestJson(
        `${ENVIRONMENTS_ENDPOINT}/${encodeURIComponent(removing.id)}`,
        { method: 'DELETE' },
        'Could not remove the environment.',
      )
      setRemoving(null)
      await reload()
    } catch (caught) {
      setRemoving(null)
      setActionError(errorMessage(caught, 'Could not remove the environment.'))
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={DASHBOARD_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All deployments
          </Link>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h1 className="text-xl font-semibold tracking-tight">Environment settings</h1>
              <p className="text-sm text-muted-foreground">
                Choose which orgs authorized in the Salesforce CLI appear in your pipeline.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <ApprovalsLink />
              {view.kind !== 'error' ? <OrgDetailStatus view={view} onRefresh={refresh} label="org list" /> : null}
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-6 py-8 md:px-10">
        {view.kind === 'error' ? (
          <CliErrorNotice
            error={failure}
            fallback={view.message}
            retrying={view.retrying}
            onRetry={refresh}
          />
        ) : null}
        {actionError ? (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        ) : null}

        <section aria-labelledby="pipeline-heading" className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <h2 id="pipeline-heading" className="text-sm font-medium">
              Pipeline
            </h2>
            <p className="text-sm text-muted-foreground">
              Saved environments, in the order they appear on the pipeline board.
            </p>
          </div>
          {isLoading ? <p className="text-sm text-muted-foreground">Loading environments…</p> : null}
          {data && environments.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No environments saved yet. Save an authorized org below to add it to the pipeline.
            </p>
          ) : null}
          {environments.length > 0 ? (
            <ol className="divide-y rounded-lg border">
              {environments.map((env, index) => (
                <EnvironmentRow
                  key={env.id}
                  environment={env}
                  isFirst={index === 0}
                  isLast={index === environments.length - 1}
                  onMove={(direction) => move(index, direction)}
                  onRemove={() => setRemoving(env)}
                  onTrack={() => setTrackingEnv(env)}
                  onRenamed={reload}
                  onReconnected={reload}
                />
              ))}
            </ol>
          ) : null}
        </section>

        <section aria-labelledby="orgs-heading" className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <h2 id="orgs-heading" className="text-sm font-medium">
              Authorized orgs
            </h2>
            <p className="text-sm text-muted-foreground">
              Orgs reported by <code className="font-mono text-xs">sf org list</code>. To add an org, run{' '}
              <code className="font-mono text-xs">sf org login web --alias &lt;alias&gt;</code> in a terminal, then
              refresh.
            </p>
          </div>
          {data && orgs.length === 0 ? (
            <p className="text-sm text-muted-foreground">The Salesforce CLI has no authorized orgs.</p>
          ) : null}
          {orgs.length > 0 ? (
            <ul className="divide-y rounded-lg border">
              {orgs.map((org) => (
                <OrgRow key={org.username} org={org} onSaved={reload} />
              ))}
            </ul>
          ) : null}
        </section>

        <RecentChangesWindowSetting />
      </main>

      {trackingEnv ? (
        <EnvironmentTrackingSheet
          key={trackingEnv.id}
          environment={{ id: trackingEnv.id, label: trackingEnv.label }}
          onClose={() => setTrackingEnv(null)}
        />
      ) : null}

      <Dialog open={removing !== null} onOpenChange={(open) => {
          if (!open) setRemoving(null)
        }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removing?.label}?</DialogTitle>
            <DialogDescription>
              The environment leaves the pipeline. Existing deployments that use it are kept and show
              &ldquo;Removed environment&rdquo;. The org stays authorized in the Salesforce CLI.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button variant="destructive" onClick={confirmRemove}>
              Remove
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The org list could not be loaded and there is nothing to show: the CLI error with a Retry control (R7.3). */
function CliErrorNotice({
  error,
  fallback,
  retrying,
  onRetry,
}: {
  error: unknown
  fallback: string
  retrying: boolean
  onRetry: () => void
}) {
  const message = errorMessage(error, fallback)
  const apiError = error instanceof ApiRequestError ? error : null
  const title = cliErrorTitle(apiError?.code ?? null)
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
      <div role="alert" className="flex flex-col gap-1">
        {title ? <p className="font-medium text-destructive">{title}</p> : null}
        <p className={cn(!title && 'text-destructive')}>{message}</p>
      </div>
      {apiError?.installUrl ? (
        <a
          href={apiError.installUrl}
          target="_blank"
          rel="noreferrer"
          className="w-fit text-primary underline-offset-4 hover:underline"
        >
          Install the Salesforce CLI
        </a>
      ) : null}
      <Button
        variant="outline"
        size="sm"
        className="w-fit"
        aria-label="Retry loading org list"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  )
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-xs" title={command}>
        {command}
      </code>
      <Button variant="ghost" size="icon-sm" aria-label={copied ? 'Copied' : 'Copy login command'} onClick={copy}>
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </Button>
    </div>
  )
}

function EnvironmentRow({
  environment,
  isFirst,
  isLast,
  onMove,
  onRemove,
  onTrack,
  onRenamed,
  onReconnected,
}: {
  environment: EnvironmentWithStatus
  isFirst: boolean
  isLast: boolean
  onMove: (direction: -1 | 1) => void
  onRemove: () => void
  onTrack: () => void
  onRenamed: () => Promise<void>
  onReconnected: () => Promise<void>
}) {
  const inputId = useId()
  const errorId = useId()
  const [isEditing, setIsEditing] = useState(false)
  const [draft, setDraft] = useState(environment.label)
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const status = environment.availability

  async function rename(event: FormEvent) {
    event.preventDefault()
    setIsSaving(true)
    setError(null)
    try {
      await requestJson(
        `${ENVIRONMENTS_ENDPOINT}/${encodeURIComponent(environment.id)}`,
        { method: 'PATCH', body: JSON.stringify({ label: draft }) },
        'Could not rename the environment.',
      )
      setIsEditing(false)
      await onRenamed()
    } catch (caught) {
      setError(errorMessage(caught, 'Could not rename the environment.'))
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Move ${environment.label} up`}
            disabled={isFirst}
            onClick={() => onMove(-1)}
          >
            <ArrowUp aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Move ${environment.label} down`}
            disabled={isLast}
            onClick={() => onMove(1)}
          >
            <ArrowDown aria-hidden />
          </Button>
        </div>

        {isEditing ? (
          <form onSubmit={rename} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <label htmlFor={inputId} className="sr-only">
              New label for {environment.label}
            </label>
            <input
              id={inputId}
              value={draft}
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => setDraft(event.target.value)}
              className={cn(INPUT_CLASS, 'max-w-xs')}
            />
            <Button type="submit" size="sm" disabled={isSaving}>
              {isSaving ? 'Saving…' : 'Save'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setIsEditing(false)
                setDraft(environment.label)
                setError(null)
              }}
            >
              Cancel
            </Button>
          </form>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-medium">{environment.label}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">
              {environment.alias ? `${environment.alias} · ` : ''}
              {environment.username} · {ORG_TYPE_LABELS[environment.orgType]}
            </span>
          </div>
        )}

        <span
          className={cn(
            'shrink-0 text-xs font-medium',
            status.available ? 'text-muted-foreground' : 'text-destructive',
          )}
        >
          {status.available ? 'Available' : status.reason === 'disconnected' ? 'Disconnected' : 'Not authorized'}
        </span>

        {!isEditing ? (
          <div className="flex shrink-0 gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(environment.label)
                setIsEditing(true)
              }}
            >
              Rename
            </Button>
            <Button variant="ghost" size="sm" aria-label={`Tracking for ${environment.label}`} onClick={onTrack}>
              Tracking
            </Button>
            <Button variant="ghost" size="sm" className="text-destructive" onClick={onRemove}>
              Remove
            </Button>
          </div>
        ) : null}
      </div>

      {error ? (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {!status.available && status.loginCommand ? (
        <div className="flex flex-col gap-1 pl-16">
          <p className="text-xs text-muted-foreground">
            This environment is unavailable. Run this command in a terminal to authorize it again, then refresh:
          </p>
          <CopyCommand command={status.loginCommand} />
          <p className="text-xs text-muted-foreground">Or log in from OpenDeployer:</p>
          <ReconnectButton
            plan={reconnectPlan(environment)}
            username={environment.username}
            label={environment.label}
            onReconnected={onReconnected}
          />
        </div>
      ) : null}
    </li>
  )
}

function OrgRow({ org, onSaved }: { org: OrgWithStatus; onSaved: () => Promise<void> }) {
  const inputId = useId()
  const errorId = useId()
  const [label, setLabel] = useState(org.alias ?? '')
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const isConnected = org.connectedStatus === CONNECTED

  async function save(event: FormEvent) {
    event.preventDefault()
    setIsSaving(true)
    setError(null)
    try {
      await requestJson(
        ENVIRONMENTS_ENDPOINT,
        { method: 'POST', body: JSON.stringify({ username: org.username, label }) },
        'Could not save the environment.',
      )
      await onSaved()
    } catch (caught) {
      setError(errorMessage(caught, 'Could not save the environment.'))
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <li className="flex flex-col gap-3 px-4 py-3 md:flex-row md:items-start md:justify-between">
      <dl className="grid min-w-0 flex-1 grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
        <dt className="text-muted-foreground">Alias</dt>
        <dd className="truncate font-mono">{org.alias ?? '—'}</dd>
        <dt className="text-muted-foreground">Username</dt>
        <dd className="truncate font-mono">{org.username}</dd>
        <dt className="text-muted-foreground">Instance URL</dt>
        <dd className="truncate font-mono">{org.instanceUrl ?? '—'}</dd>
        <dt className="text-muted-foreground">Type</dt>
        <dd>{ORG_TYPE_LABELS[org.orgType]}</dd>
        <dt className="text-muted-foreground">Status</dt>
        <dd className={cn(!isConnected && 'font-medium text-destructive')}>{org.connectedStatus || 'Unknown'}</dd>
      </dl>

      <div className="flex shrink-0 flex-col gap-1.5 md:w-72">
        {org.environment ? (
          <p className="text-sm">
            Saved as <span className="font-medium">{org.environment.label}</span>
          </p>
        ) : (
          <form onSubmit={save} className="flex flex-col gap-1.5">
            <label htmlFor={inputId} className="text-xs font-medium">
              Environment label
            </label>
            <div className="flex gap-2">
              <input
                id={inputId}
                value={label}
                placeholder="e.g. QA"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                onChange={(event) => setLabel(event.target.value)}
                className={INPUT_CLASS}
              />
              <Button type="submit" size="sm" className="h-8" disabled={isSaving}>
                {isSaving ? 'Saving…' : 'Save'}
              </Button>
            </div>
            {error ? (
              <p id={errorId} role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        )}
      </div>
    </li>
  )
}

function RecentChangesWindowSetting() {
  const inputId = useId()
  const hintId = useId()
  const errorId = useId()
  const { data, error: loadError, mutate } = useSWR<SettingsResponse>(SETTINGS_ENDPOINT, fetchApi<SettingsResponse>)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  const current = data?.settings.recentChangesWindowDays
  const value = draft ?? (current !== undefined ? String(current) : '')

  async function save(event: FormEvent) {
    event.preventDefault()
    setSavedAt(null)
    const parsed = parseWindowInput(value)
    if (!parsed.ok) {
      setError(parsed.message)
      return
    }
    setIsSaving(true)
    setError(null)
    try {
      const result = await requestJson<SettingsResponse>(
        SETTINGS_ENDPOINT,
        { method: 'PUT', body: JSON.stringify({ recentChangesWindowDays: parsed.days }) },
        'Could not save the window.',
      )
      await mutate(result, { revalidate: false })
      setDraft(null)
      setSavedAt(Date.now())
    } catch (caught) {
      setError(errorMessage(caught, 'Could not save the window.'))
      await mutate()
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <section aria-labelledby="window-heading" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id="window-heading" className="text-sm font-medium">
          Recent changes window
        </h2>
        <p id={hintId} className="text-sm text-muted-foreground">
          For orgs without source tracking, changes modified within this many days are listed ({WINDOW_MIN_DAYS}–
          {WINDOW_MAX_DAYS}).
        </p>
      </div>
      {loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(loadError, 'Could not load settings.')}
        </p>
      ) : null}
      {/* noValidate: the range message below replaces the browser's own tooltip. */}
      <form onSubmit={save} noValidate className="flex flex-wrap items-center gap-2">
        <label htmlFor={inputId} className="sr-only">
          Recent changes window in days
        </label>
        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={WINDOW_MIN_DAYS}
          max={WINDOW_MAX_DAYS}
          step={1}
          value={value}
          disabled={!data}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          onChange={(event) => {
            setDraft(event.target.value)
            setSavedAt(null)
          }}
          className={cn(INPUT_CLASS, 'w-24')}
        />
        <span className="text-sm text-muted-foreground">days</span>
        <Button type="submit" size="sm" disabled={!data || isSaving}>
          {isSaving ? 'Saving…' : 'Save'}
        </Button>
        {savedAt !== null ? (
          <span className="text-sm text-muted-foreground" aria-live="polite">
            Saved.
          </span>
        ) : null}
      </form>
      {error ? (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
          {current !== undefined ? ` The window stays at ${current} days.` : ''}
        </p>
      ) : null}
    </section>
  )
}
