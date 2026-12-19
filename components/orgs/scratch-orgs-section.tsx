'use client'

import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { ExternalLink, Plus, Trash2 } from 'lucide-react'
import useSWR, { useSWRConfig } from 'swr'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { Button } from '@/components/ui/button'
import { useRefreshRun } from '@/components/use-org-detail'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatTimestamp } from '@/lib/deployment-types'
import { requestJson } from '@/lib/environments/settings-view'
import type { DetailMeta } from '@/lib/org-details/detail-meta'
import { withRefreshParam, type DetailView } from '@/lib/org-details/view-state'
import type { DevHubQuota } from '@/lib/orgs/service'
import type { ScratchOrgRow } from '@/lib/orgs/dev-hub'
import type { LocalProjectView } from '@/lib/projects/registry'
import {
  cleanupMessage,
  DEFAULT_DEFINITION_CHOICE,
  deleteOutcomeLines,
  hasFormErrors,
  INITIAL_SCRATCH_FORM,
  OPERATIONS_ENDPOINT,
  PROJECTS_ENDPOINT,
  QUOTA_REFRESH_ENDPOINT,
  SCRATCH_CLEAN_ENDPOINT,
  SCRATCH_ENDPOINT,
  scratchControls,
  scratchCreateBody,
  scratchDefinitionEndpoint,
  scratchRowName,
  scratchRowState,
  sectionDetailView,
  validateScratchForm,
  type ControlState,
  type DeleteOutcomeJson,
  type ScratchFormErrors,
  type ScratchFormValues,
} from '@/lib/orgs/scratch-view'
import { existingAliases, openOrgEndpoint } from '@/lib/orgs/screen-view'
import { MAX_SCRATCH_DURATION_DAYS, MIN_SCRATCH_DURATION_DAYS } from '@/lib/orgs/validate'
import { cn } from '@/lib/utils'
import { Badge, ErrorNotice, errorMessage, fetchApi, INPUT_CLASS, SectionHeader } from './shared'
import { PushPullDialog, TestRunDialog, type OrgTargetRef } from './source-dialogs'
import { useDevHub, useOrgs, useReloadOrgs, type DevHubViewJson } from './use-orgs-data'

type SourceAction = { kind: 'push' | 'pull' | 'test'; target: OrgTargetRef }

type QuotaSection = DevHubViewJson['quota']
type ProjectsResponse = { projects: LocalProjectView[] }
/** `GET /api/orgs/scratch`: the Scratch_Org_List with its `detail` (org-metadata-cache R2.4). */
type ScratchListJson = { devHub: string; scratchOrgs: ScratchOrgRow[]; detail?: DetailMeta }

/** The message of a failed read, or null when nothing failed. */
function failureMessage(failure: unknown, fallback: string): string | null {
  return failure === null ? null : errorMessage(failure, fallback)
}

/** How often the "expiring soon" marks are recomputed. */
const NOW_TICK_MS = 60_000

/**
 * Scratch orgs: the Designated_Dev_Hub, its Scratch_Org_Quota, the scratch org
 * table, creation, deletion, and "Clean up expired" (R3.8, R3.9, R4, R5, R6.1
 * to R6.4, R7.1, R7.9).
 */
export function ScratchOrgsSection() {
  const devHub = useDevHub()
  const orgs = useOrgs()
  const reloadOrgs = useReloadOrgs()
  const { mutate } = useSWRConfig()
  const [now, setNow] = useState(() => Date.now())
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<ScratchOrgRow[] | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [source, setSource] = useState<SourceAction | null>(null)
  const quotaRefresh = useRefreshRun(devHub, 'Could not read the scratch org quota.')
  const listRefresh = useRefreshRun(devHub, 'Could not list the scratch orgs.')
  const [isCleaning, setIsCleaning] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<unknown>(null)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  const view = devHub.data
  const controls = scratchControls(view)
  const rows = view?.scratchOrgs?.ok ? view.scratchOrgs.value : null
  const devHubReady = Boolean(view?.designation && view.availability?.available !== false)
  // The Dev Hub view is read again after a failed request (R7.2).
  const devHubRetrying = devHub.isValidating && devHub.error !== undefined
  // Read_Time, Refresh, and failure or retry status of each section (org-metadata-cache R3.5, R7.1 to R7.3).
  const quotaStatus = sectionDetailView({
    section: view?.quota ?? null,
    detail: view?.quota?.ok ? (view.quota.value.detail ?? { readAt: view.quota.value.readAt }) : null,
    refreshFailure: failureMessage(quotaRefresh.failure, 'Could not read the scratch org quota.'),
    refreshing: quotaRefresh.refreshing,
    retrying: devHubRetrying,
  })
  const listStatus = sectionDetailView({
    section: view?.scratchOrgs ?? null,
    detail: view?.scratchOrgsDetail,
    refreshFailure: failureMessage(listRefresh.failure, 'Could not list the scratch orgs.'),
    refreshing: listRefresh.refreshing,
    retrying: devHubRetrying,
  })

  async function runAction(action: () => Promise<void>) {
    setActionError(null)
    setNotice(null)
    try {
      await action()
    } catch (caught) {
      setActionError(caught)
    }
  }

  /** Reads the Dev_Hub_Quota again (R4.4, org-metadata-cache R3.6); a failure keeps the shown quota (R3.8). */
  async function refreshQuota() {
    await quotaRefresh.run(async () => {
      const quota = await fetchApi<DevHubQuota>(QUOTA_REFRESH_ENDPOINT)
      await devHub.mutate((current) => (current ? { ...current, quota: { ok: true, value: quota } } : current), {
        revalidate: false,
      })
    })
  }

  /** Reads the Scratch_Org_List again (org-metadata-cache R3.5, R3.6); a failure keeps the shown list (R3.8). */
  async function refreshScratchOrgs() {
    await listRefresh.run(async () => {
      const fresh = await fetchApi<ScratchListJson>(withRefreshParam(SCRATCH_ENDPOINT))
      await devHub.mutate(
        (current) =>
          current
            ? { ...current, scratchOrgs: { ok: true, value: fresh.scratchOrgs }, scratchOrgsDetail: fresh.detail }
            : current,
        { revalidate: false },
      )
    })
  }

  async function openOrg(row: ScratchOrgRow) {
    setOpening(row.username)
    await runAction(async () => {
      await requestJson(openOrgEndpoint(row.username), { method: 'POST' }, 'Could not open the org.')
    })
    setOpening(null)
  }

  async function cleanUp() {
    setIsCleaning(true)
    await runAction(async () => {
      const result = await requestJson<{ removed: string[] }>(
        SCRATCH_CLEAN_ENDPOINT,
        { method: 'POST' },
        'Could not clean up expired scratch orgs.',
      )
      await reloadOrgs()
      setNotice(cleanupMessage(result.removed))
    })
    setIsCleaning(false)
  }

  async function created(alias: string) {
    setCreating(false)
    setActionError(null)
    setNotice(`Creating scratch org ${alias}. It is added to the list when it is ready; follow it under Operations.`)
    await Promise.all([mutate(OPERATIONS_ENDPOINT), devHub.mutate()])
  }

  async function deleted(outcomes: readonly DeleteOutcomeJson[]) {
    const gone = new Set(outcomes.flatMap((o) => (o.ok ? [o.username.toLowerCase()] : [])))
    setSelected((current) => new Set([...current].filter((u) => !gone.has(u.toLowerCase()))))
    await Promise.all([reloadOrgs(), mutate(OPERATIONS_ENDPOINT)])
  }

  function toggle(username: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(username)) next.delete(username)
      else next.add(username)
      return next
    })
  }

  function toggleAll() {
    if (!rows) return
    setSelected((current) => (current.size === rows.length ? new Set() : new Set(rows.map((r) => r.username))))
  }

  const selectedRows = rows?.filter((row) => selected.has(row.username)) ?? []

  return (
    <section aria-labelledby="scratch-orgs-heading" className="flex flex-col gap-3">
      <SectionHeader
        id="scratch-orgs-heading"
        title="Scratch orgs"
        description="Temporary orgs created from your Dev Hub to build and test a feature."
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={isCleaning}
              onClick={cleanUp}
              title="Remove the local authorizations of expired and deleted scratch orgs"
            >
              {isCleaning ? 'Cleaning up…' : 'Clean up expired'}
            </Button>
            <Button
              size="sm"
              disabled={!controls.create.enabled}
              title={controls.create.enabled ? undefined : controls.create.reason}
              onClick={() => setCreating(true)}
            >
              <Plus aria-hidden />
              Create scratch org
            </Button>
          </>
        }
      />

      {devHub.view.kind === 'error' ? (
        <ErrorNotice
          error={devHub.failure}
          fallback={devHub.view.message}
          onRetry={devHub.refresh}
          retrying={devHub.view.retrying}
          retryLabel="the Dev Hub"
        />
      ) : null}
      {/* A failed read with the last view on screen keeps the view (R7.1, R7.2). */}
      {view && devHub.failure !== null ? (
        <p role="alert" className="text-sm font-medium text-amber-700 dark:text-amber-400">
          Could not refresh the Dev Hub: {failureMessage(devHub.failure, 'Could not load the Dev Hub.')}
          {devHubRetrying ? ' Retrying…' : ''}
        </p>
      ) : null}
      {devHub.isLoading && !view ? <p className="text-sm text-muted-foreground">Loading the Dev Hub…</p> : null}

      {view ? (
        <>
          <DevHubHeader view={view} />
          {devHubReady ? <QuotaCards quota={view.quota} status={quotaStatus} onRefresh={refreshQuota} /> : null}
          <DisabledReason state={controls.create} hidden={!view.designation} />
        </>
      ) : null}

      {notice ? (
        <p aria-live="polite" className="rounded-lg border bg-muted/40 px-4 py-2 text-sm">
          {notice}
        </p>
      ) : null}
      {actionError ? <ErrorNotice error={actionError} fallback="The action failed." /> : null}

      {view?.scratchOrgs && listStatus.kind === 'error' ? (
        <ErrorNotice
          error={listRefresh.failure ?? new Error(listStatus.message)}
          fallback="Could not list the scratch orgs."
          onRetry={refreshScratchOrgs}
          retrying={listStatus.retrying}
          retryLabel="scratch orgs"
        />
      ) : null}

      {rows ? (
        <OrgDetailStatus view={listStatus} onRefresh={refreshScratchOrgs} label="scratch orgs" className="justify-end" />
      ) : null}
      {rows ? (
        <ScratchOrgsTable
          rows={rows}
          now={now}
          selected={selected}
          deleteState={controls.delete}
          opening={opening}
          onToggle={toggle}
          onToggleAll={toggleAll}
          onOpen={openOrg}
          onPush={(row) => setSource({ kind: 'push', target: scratchTarget(row) })}
          onPull={(row) => setSource({ kind: 'pull', target: scratchTarget(row) })}
          onRunTests={(row) => setSource({ kind: 'test', target: scratchTarget(row) })}
          onDelete={(targets) => setDeleting(targets)}
          onDeleteSelected={() => setDeleting(selectedRows)}
        />
      ) : null}

      <PushPullDialog
        kind={source?.kind === 'pull' ? 'pull' : 'push'}
        target={source && source.kind !== 'test' ? source.target : null}
        onClose={() => setSource(null)}
      />
      <TestRunDialog target={source?.kind === 'test' ? source.target : null} onClose={() => setSource(null)} />

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Create scratch org</DialogTitle>
            <DialogDescription>
              OpenDeployer runs <code className="font-mono text-xs">sf org create scratch</code> against{' '}
              {view?.designation?.alias ?? view?.designation?.username ?? 'your Dev Hub'}. Creation takes a few minutes.
            </DialogDescription>
          </DialogHeader>
          {creating ? (
            <ScratchCreateContainer
              aliases={existingAliases(orgs.data?.orgs ?? [])}
              onCreated={created}
              onClose={() => setCreating(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          {deleting ? (
            <DeleteContainer rows={deleting} onDeleted={deleted} onClose={() => setDeleting(null)} />
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  )
}

function scratchTarget(row: ScratchOrgRow): OrgTargetRef {
  return { username: row.username, label: scratchRowName(row) }
}

/** The Designated_Dev_Hub with an availability badge, or a prompt to choose one (R3.8, R3.9). */
export function DevHubHeader({ view }: { view: DevHubViewJson }) {
  if (!view.designation) {
    return (
      <div className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
        No Dev Hub is chosen. In Connected orgs, use <span className="font-medium text-foreground">Use as Dev Hub</span>{' '}
        on a Dev Hub org to create and list scratch orgs.
      </div>
    )
  }
  const { alias, username } = view.designation
  const availability = view.availability
  const unavailable = availability && !availability.available ? availability : null
  return (
    <div className="flex flex-col gap-2 rounded-lg border px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">Dev Hub</span>
        <span className="font-medium">{alias ?? username}</span>
        {alias ? <span className="font-mono text-xs text-muted-foreground">{username}</span> : null}
        {unavailable ? <Badge tone="destructive">Unavailable</Badge> : <Badge tone="primary">Available</Badge>}
      </div>
      {unavailable ? (
        <div className="flex flex-col gap-1 text-sm">
          <p className="text-destructive">{unavailable.message}</p>
          <p className="text-muted-foreground">
            Scratch org creation and deletion are off until the Dev Hub is connected. Reconnect it in Connected orgs
            {unavailable.loginCommand ? (
              <>
                {' '}
                or run <code className="font-mono text-xs">{unavailable.loginCommand}</code>
              </>
            ) : null}
            .
          </p>
        </div>
      ) : null}
    </div>
  )
}

function DisabledReason({ state, hidden }: { state: ControlState; hidden: boolean }) {
  if (state.enabled || hidden) return null
  return (
    <p role="status" className="text-sm font-medium text-amber-700 dark:text-amber-400">
      Scratch org creation is off. {state.reason}
    </p>
  )
}

/**
 * Used, remaining, and max for the active and daily limits, with the
 * Dev_Hub_Quota's Read_Time and Refresh control (R4.2, R4.4, R4.7;
 * org-metadata-cache R3.5). A quota that could not be read shows the CLI's
 * error with a Retry control (R7.3).
 */
export function QuotaCards({
  quota,
  status,
  onRefresh,
  now,
}: {
  quota: QuotaSection
  status: DetailView
  onRefresh: () => void
  /** Fixed current time in ms, for tests. */
  now?: number
}) {
  if (!quota) return null
  if (!quota.ok || status.kind === 'error') {
    const message = status.kind === 'error' ? status.message : quota.ok ? null : quota.error.error
    return (
      <ErrorNotice
        error={message ? new Error(message) : null}
        fallback="Could not read the scratch org quota."
        onRetry={onRefresh}
        retrying={status.retrying}
        retryLabel="scratch org quota"
      />
    )
  }
  const { active, daily, gate } = quota.value
  const exhausted = gate.allowed ? [] : gate.exhausted
  return (
    <div className="flex flex-col gap-2">
      <div className="grid gap-3 sm:grid-cols-2">
        <QuotaCard title="Active scratch orgs" limit={active} exhausted={exhausted.includes('active')} />
        <QuotaCard title="Daily scratch orgs" limit={daily} exhausted={exhausted.includes('daily')} />
      </div>
      <OrgDetailStatus view={status} onRefresh={onRefresh} label="scratch org quota" now={now} className="justify-end" />
    </div>
  )
}

function QuotaCard({
  title,
  limit,
  exhausted,
}: {
  title: string
  limit: { max: number; used: number; remaining: number }
  exhausted: boolean
}) {
  return (
    <div className={cn('flex flex-col gap-1 rounded-lg border px-4 py-3', exhausted && 'border-destructive/40')}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{title}</span>
        {exhausted ? <Badge tone="destructive">Limit reached</Badge> : null}
      </div>
      <p className="text-lg font-semibold">
        {limit.remaining} <span className="text-sm font-normal text-muted-foreground">remaining</span>
      </p>
      <p className="text-xs text-muted-foreground">
        {limit.used} used of {limit.max}
      </p>
    </div>
  )
}

/** The scratch org table with selection for bulk delete and expiring and expired badges (R5.2 to R5.5). */
export function ScratchOrgsTable({
  rows,
  now,
  selected,
  deleteState,
  opening,
  onToggle,
  onToggleAll,
  onOpen,
  onPush,
  onPull,
  onRunTests,
  onDelete,
  onDeleteSelected,
}: {
  rows: readonly ScratchOrgRow[]
  now: number
  selected: ReadonlySet<string>
  deleteState: ControlState
  opening: string | null
  onToggle: (username: string) => void
  onToggleAll: () => void
  onOpen: (row: ScratchOrgRow) => void
  /** Push, Pull, and Run tests need the org authorized in the Salesforce CLI (R8.1, R9.1). */
  onPush: (row: ScratchOrgRow) => void
  onPull: (row: ScratchOrgRow) => void
  onRunTests: (row: ScratchOrgRow) => void
  onDelete: (rows: ScratchOrgRow[]) => void
  onDeleteSelected: () => void
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">The Dev Hub has no active scratch orgs.</p>
  }
  const canDelete = deleteState.enabled
  const disabledTitle = deleteState.enabled ? undefined : deleteState.reason
  const allSelected = selected.size > 0 && rows.every((row) => selected.has(row.username))
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {selected.size > 0 ? `${selected.size} selected` : 'Select scratch orgs to delete several at once.'}
        </span>
        <Button
          variant="destructive"
          size="sm"
          disabled={!canDelete || selected.size === 0}
          title={disabledTitle}
          onClick={onDeleteSelected}
        >
          <Trash2 aria-hidden />
          Delete selected
        </Button>
      </div>
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="w-8 px-4 py-2">
                <input
                  type="checkbox"
                  aria-label="Select all scratch orgs"
                  checked={allSelected}
                  disabled={!canDelete}
                  onChange={onToggleAll}
                />
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Org
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Edition
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Created
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Expires
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Status
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((row) => {
              const name = scratchRowName(row)
              const state = scratchRowState(row, now)
              return (
                <tr key={row.username} className="align-top">
                  <td className="px-4 py-3">
                    <input
                      type="checkbox"
                      aria-label={`Select ${name}`}
                      checked={selected.has(row.username)}
                      disabled={!canDelete}
                      onChange={() => onToggle(row.username)}
                    />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium">{row.alias ?? '—'}</span>
                        {state === 'expired' ? <Badge tone="destructive">Expired</Badge> : null}
                        {state === 'expiring' ? <Badge tone="warning">Expiring soon</Badge> : null}
                      </div>
                      <span className="truncate font-mono text-xs text-muted-foreground">{row.username}</span>
                      {row.orgId ? <span className="font-mono text-xs text-muted-foreground">{row.orgId}</span> : null}
                    </div>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{row.edition ?? '—'}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="whitespace-nowrap">{row.createdDate ? formatTimestamp(row.createdDate) : '—'}</span>
                      {row.createdBy ? <span className="text-xs text-muted-foreground">{row.createdBy}</span> : null}
                    </div>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{row.expirationDate ?? '—'}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {row.authorized ? <Badge>Authorized</Badge> : <Badge>Not authorized</Badge>}
                      {row.managed ? <Badge tone="primary">Created by OpenDeployer</Badge> : null}
                      {row.environment ? <Badge>Environment</Badge> : null}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap justify-end gap-1">
                      {row.authorized && state !== 'expired' ? (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Open ${name}`}
                            disabled={opening === row.username}
                            onClick={() => onOpen(row)}
                          >
                            <ExternalLink aria-hidden />
                            {opening === row.username ? 'Opening…' : 'Open'}
                          </Button>
                          <Button variant="ghost" size="sm" aria-label={`Push to ${name}`} onClick={() => onPush(row)}>
                            Push
                          </Button>
                          <Button variant="ghost" size="sm" aria-label={`Pull from ${name}`} onClick={() => onPull(row)}>
                            Pull
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Run tests in ${name}`}
                            onClick={() => onRunTests(row)}
                          >
                            Run tests
                          </Button>
                        </>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Delete ${name}`}
                        disabled={!canDelete}
                        title={disabledTitle}
                        onClick={() => onDelete([row])}
                      >
                        Delete
                      </Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Create dialog (R6.1 to R6.5)

type DefinitionHint = 'idle' | 'loading' | 'found' | 'missing'

function ScratchCreateContainer({
  aliases,
  onCreated,
  onClose,
}: {
  aliases: readonly string[]
  onCreated: (alias: string) => Promise<void>
  onClose: () => void
}) {
  const projects = useSWR<ProjectsResponse>(PROJECTS_ENDPOINT, fetchApi<ProjectsResponse>)
  const [values, setValues] = useState<ScratchFormValues>(INITIAL_SCRATCH_FORM)
  const [errors, setErrors] = useState<ScratchFormErrors>({})
  const [serverError, setServerError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [hint, setHint] = useState<DefinitionHint>('idle')
  const [definitionTouched, setDefinitionTouched] = useState(false)

  const available = (projects.data?.projects ?? []).filter((p) => p.availability.available)

  async function lookUpDefinition(projectId: string): Promise<string | null> {
    try {
      const result = await fetchApi<{ path: string | null }>(scratchDefinitionEndpoint(projectId))
      return result.path
    } catch {
      return null
    }
  }

  async function chooseDefinition(projectId: string) {
    setDefinitionTouched(true)
    setErrors({})
    if (projectId === DEFAULT_DEFINITION_CHOICE) {
      setHint('idle')
      setValues((v) => ({ ...v, definitionProjectId: projectId, definitionPath: '' }))
      return
    }
    setHint('loading')
    setValues((v) => ({ ...v, definitionProjectId: projectId, definitionPath: '' }))
    // R6.3: preselect the project's config/project-scratch-def.json when it exists.
    const found = await lookUpDefinition(projectId)
    setValues((v) => (v.definitionProjectId === projectId ? { ...v, definitionPath: found ?? '' } : v))
    setHint(found ? 'found' : 'missing')
  }

  async function choosePushProject(projectId: string) {
    setValues((v) => ({ ...v, pushProjectId: projectId }))
    // R6.3: a project chosen to push also preselects its definition, unless one was already chosen.
    if (projectId === '' || definitionTouched) return
    const found = await lookUpDefinition(projectId)
    if (!found) return
    setValues((v) =>
      v.definitionProjectId === DEFAULT_DEFINITION_CHOICE && v.pushProjectId === projectId
        ? { ...v, definitionProjectId: projectId, definitionPath: found }
        : v,
    )
    setHint('found')
  }

  async function submit() {
    const found = validateScratchForm(values, aliases)
    setErrors(found)
    setServerError(null)
    if (hasFormErrors(found)) return
    setIsSubmitting(true)
    try {
      await requestJson(
        SCRATCH_ENDPOINT,
        { method: 'POST', body: JSON.stringify(scratchCreateBody(values)) },
        'Could not start the scratch org creation.',
      )
      await onCreated(values.alias)
    } catch (caught) {
      setServerError(errorMessage(caught, 'Could not start the scratch org creation.'))
      setIsSubmitting(false)
    }
  }

  return (
    <ScratchCreateForm
      values={values}
      errors={errors}
      serverError={serverError}
      isSubmitting={isSubmitting}
      projects={available}
      projectsError={projects.error ? errorMessage(projects.error, 'Could not load your projects.') : null}
      definitionHint={hint}
      onChange={(next) => {
        setValues(next)
        setErrors({})
      }}
      onDefinitionChange={chooseDefinition}
      onPushProjectChange={choosePushProject}
      onSubmit={submit}
      onClose={onClose}
    />
  )
}

/** The create dialog's fields, controlled by the caller (R6.1, R6.2, R6.4). */
export function ScratchCreateForm({
  values,
  errors,
  serverError,
  isSubmitting,
  projects,
  projectsError,
  definitionHint,
  onChange,
  onDefinitionChange,
  onPushProjectChange,
  onSubmit,
  onClose,
}: {
  values: ScratchFormValues
  errors: ScratchFormErrors
  serverError: string | null
  isSubmitting: boolean
  projects: readonly Pick<LocalProjectView, 'id' | 'label'>[]
  projectsError: string | null
  definitionHint: DefinitionHint
  onChange: (values: ScratchFormValues) => void
  onDefinitionChange: (projectId: string) => void
  onPushProjectChange: (projectId: string) => void
  onSubmit: () => void
  onClose: () => void
}) {
  const ids = {
    alias: useId(),
    aliasError: useId(),
    definition: useId(),
    path: useId(),
    pathHelp: useId(),
    duration: useId(),
    durationHelp: useId(),
    label: useId(),
    labelError: useId(),
    push: useId(),
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }

  const usesProject = values.definitionProjectId !== DEFAULT_DEFINITION_CHOICE

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <Field id={ids.alias} label="Alias" error={errors.alias} errorId={ids.aliasError} help="The name the Salesforce CLI will use for the new org.">
        <input
          id={ids.alias}
          value={values.alias}
          placeholder="e.g. feature-login"
          autoComplete="off"
          aria-invalid={errors.alias ? true : undefined}
          aria-describedby={errors.alias ? ids.aliasError : undefined}
          onChange={(event) => onChange({ ...values, alias: event.target.value })}
          className={INPUT_CLASS}
        />
      </Field>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.definition} className="text-xs font-medium">
          Definition
        </label>
        <select
          id={ids.definition}
          value={values.definitionProjectId}
          onChange={(event) => onDefinitionChange(event.target.value)}
          className={INPUT_CLASS}
        >
          <option value={DEFAULT_DEFINITION_CHOICE}>OpenDeployer default (Developer edition)</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              File in {project.label}
            </option>
          ))}
        </select>
        {projectsError ? <p className="text-xs text-destructive">{projectsError}</p> : null}
      </div>

      {usesProject ? (
        <Field
          id={ids.path}
          label="Definition file"
          error={errors.definitionPath}
          errorId={ids.pathHelp}
          help={
            definitionHint === 'loading'
              ? 'Looking for config/project-scratch-def.json…'
              : definitionHint === 'missing'
                ? 'The project has no config/project-scratch-def.json. Enter the path of a JSON definition file.'
                : 'Path of a JSON file inside the project folder.'
          }
        >
          <input
            id={ids.path}
            value={values.definitionPath}
            placeholder="config/project-scratch-def.json"
            autoComplete="off"
            aria-invalid={errors.definitionPath ? true : undefined}
            aria-describedby={ids.pathHelp}
            onChange={(event) => onChange({ ...values, definitionPath: event.target.value })}
            className={cn(INPUT_CLASS, 'font-mono')}
          />
        </Field>
      ) : null}

      <Field
        id={ids.duration}
        label="Duration (days)"
        error={errors.durationDays}
        errorId={ids.durationHelp}
        help={`From ${MIN_SCRATCH_DURATION_DAYS} to ${MAX_SCRATCH_DURATION_DAYS} days.`}
      >
        <input
          id={ids.duration}
          type="number"
          inputMode="numeric"
          min={MIN_SCRATCH_DURATION_DAYS}
          max={MAX_SCRATCH_DURATION_DAYS}
          value={values.durationDays}
          aria-invalid={errors.durationDays ? true : undefined}
          aria-describedby={ids.durationHelp}
          onChange={(event) => onChange({ ...values, durationDays: event.target.value })}
          className={cn(INPUT_CLASS, 'w-28')}
        />
      </Field>

      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={values.saveAsEnvironment}
            onChange={(event) => onChange({ ...values, saveAsEnvironment: event.target.checked })}
          />
          Save as an environment when it is ready
        </label>
        {values.saveAsEnvironment ? (
          <Field id={ids.label} label="Environment label" error={errors.label} errorId={ids.labelError}>
            <input
              id={ids.label}
              value={values.label}
              placeholder="e.g. Feature login"
              aria-invalid={errors.label ? true : undefined}
              aria-describedby={errors.label ? ids.labelError : undefined}
              onChange={(event) => onChange({ ...values, label: event.target.value })}
              className={INPUT_CLASS}
            />
          </Field>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.push} className="text-xs font-medium">
          Push a project when it is ready
        </label>
        <select
          id={ids.push}
          value={values.pushProjectId}
          onChange={(event) => onPushProjectChange(event.target.value)}
          className={INPUT_CLASS}
        >
          <option value="">Don&apos;t push</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.label}
            </option>
          ))}
        </select>
      </div>

      {serverError ? (
        <p role="alert" className="text-sm text-destructive">
          {serverError}
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? 'Starting…' : 'Create scratch org'}
        </Button>
      </div>
    </form>
  )
}

function Field({
  id,
  label,
  error,
  errorId,
  help,
  children,
}: {
  id: string
  label: string
  error?: string
  errorId: string
  help?: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      {children}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : help ? (
        <p id={errorId} className="text-xs text-muted-foreground">
          {help}
        </p>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Delete confirmation (R7.1, R7.4, R7.10)

function DeleteContainer({
  rows,
  onDeleted,
  onClose,
}: {
  rows: readonly ScratchOrgRow[]
  onDeleted: (outcomes: readonly DeleteOutcomeJson[]) => Promise<void>
  onClose: () => void
}) {
  const [isDeleting, setIsDeleting] = useState(false)
  const [outcomes, setOutcomes] = useState<DeleteOutcomeJson[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function confirm() {
    setIsDeleting(true)
    setError(null)
    try {
      const result = await requestJson<{ outcomes: DeleteOutcomeJson[] }>(
        SCRATCH_ENDPOINT,
        { method: 'DELETE', body: JSON.stringify({ targets: rows.map((row) => row.username) }) },
        'Could not delete the scratch orgs.',
      )
      setOutcomes(result.outcomes)
      await onDeleted(result.outcomes)
    } catch (caught) {
      setError(errorMessage(caught, 'Could not delete the scratch orgs.'))
    } finally {
      setIsDeleting(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{rows.length === 1 ? 'Delete scratch org' : `Delete ${rows.length} scratch orgs`}</DialogTitle>
        <DialogDescription>
          {outcomes
            ? 'Each scratch org was deleted separately.'
            : 'These scratch orgs and all their data will be deleted. Their saved environments are removed; past deployments stay.'}
        </DialogDescription>
      </DialogHeader>
      <DeleteConfirmation
        rows={rows}
        outcomes={outcomes}
        error={error}
        isDeleting={isDeleting}
        onConfirm={confirm}
        onClose={onClose}
      />
    </>
  )
}

/** Lists the alias and username of each org to delete, then each result (R7.1, R7.4). */
export function DeleteConfirmation({
  rows,
  outcomes,
  error,
  isDeleting,
  onConfirm,
  onClose,
}: {
  rows: readonly Pick<ScratchOrgRow, 'alias' | 'username'>[]
  outcomes: readonly DeleteOutcomeJson[] | null
  error: string | null
  isDeleting: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <>
      {outcomes ? (
        <ul className="flex flex-col gap-1 text-sm">
          {deleteOutcomeLines(outcomes, rows).map((line, index) => (
            <li key={index} className={cn(!line.ok && 'text-destructive')}>
              {line.text}
            </li>
          ))}
        </ul>
      ) : (
        <ul className="flex max-h-60 flex-col gap-1.5 overflow-y-auto rounded-lg border p-3 text-sm">
          {rows.map((row) => (
            <li key={row.username} className="flex flex-col">
              <span className="font-medium">{row.alias ?? '—'}</span>
              <span className="font-mono text-xs text-muted-foreground">{row.username}</span>
            </li>
          ))}
        </ul>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {outcomes ? (
          <Button onClick={onClose}>Done</Button>
        ) : (
          <>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={isDeleting} onClick={onConfirm}>
              {isDeleting ? 'Deleting…' : 'Delete'}
            </Button>
          </>
        )}
      </div>
    </>
  )
}
