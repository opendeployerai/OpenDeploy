'use client'

// The tracking sheet of one Environment in environment settings
// (pipeline-project-ux-and-org-tracking R8.1 to R8.3, R9.8, R9.9, R10.1,
// R10.10, R10.11): the On/Off switch, the interval, the Tracking_Selection
// editor, the recent Syncs, and the Sync now, Full resync, and Delete history
// actions.
//
// - `TrackingSyncList` and `TrackingSelectionEditor` are presentational and
//   take everything as props, so they can be rendered without fetching.
// - `EnvironmentTrackingSheet` fetches the tracking status and the change
//   list with SWR and owns the draft and the confirmation dialog.

import { useId, useMemo, useState, type FormEvent } from 'react'
import useSWR from 'swr'
import { RefreshCw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { describeListingSource, type ChangeListingResponse } from '@/lib/changes/selection-view'
import { formatTimestamp } from '@/lib/deployment-types'
import { requestJson } from '@/lib/environments/settings-view'
import {
  coveredCount,
  describeSelection,
  describeSyncCounts,
  draftFromStatus,
  isDraftChanged,
  isEmptySelection,
  parseComponentInput,
  parseIntervalInput,
  SYNC_KIND_LABELS,
  SYNC_STATUS_LABELS,
  toggleComponent,
  toggleType,
  TRACKABLE_TYPES,
  trackingEndpoint,
  trackingRefreshInterval,
  TRACKING_INTERVAL_MAX_MINUTES,
  TRACKING_INTERVAL_MIN_MINUTES,
  type SyncRecord,
  type SyncResponse,
  type TrackingDraft,
  type TrackingResponse,
  type TrackingSelection,
  type TrackingStatus,
} from '@/lib/org-history/tracking-view'
import { cn } from '@/lib/utils'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

/** Components shown at once in the picker; the filter narrows the rest. */
const PICKER_LIMIT = 50

function fetchApi<T>(url: string): Promise<T> {
  return requestJson<T>(url, {}, 'Could not load data from OpenDeployer.')
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/* ------------------------------------------------------------- sync list */

const SYNC_STATUS_CLASS: Record<SyncRecord['status'], string> = {
  running: 'text-muted-foreground',
  succeeded: 'text-muted-foreground',
  failed: 'text-destructive',
}

/** The recent Syncs, newest first, with result, counts, and unmapped sections (R9.9, R13.4). */
export function TrackingSyncList({ syncs }: { syncs: readonly SyncRecord[] }) {
  if (syncs.length === 0) {
    return <p className="text-sm text-muted-foreground">No syncs yet.</p>
  }
  return (
    <ul className="flex flex-col divide-y rounded-md border" aria-label="Recent syncs">
      {syncs.map((sync) => (
        <li key={sync.id} className="flex flex-col gap-0.5 px-3 py-2 text-sm" data-sync-status={sync.status}>
          <span className="flex items-baseline justify-between gap-2">
            <span className="font-medium">{SYNC_KIND_LABELS[sync.kind]}</span>
            <span className={cn('text-xs font-medium', SYNC_STATUS_CLASS[sync.status])}>
              {SYNC_STATUS_LABELS[sync.status]}
            </span>
          </span>
          <span className="text-xs text-muted-foreground">
            <time dateTime={sync.startedAt}>{formatTimestamp(sync.startedAt)}</time>
            {' · '}
            {describeSyncCounts(sync)}
            {sync.commitSha ? (
              <>
                {' · '}
                <code className="font-mono">{sync.commitSha.slice(0, 7)}</code>
              </>
            ) : null}
          </span>
          {sync.status === 'failed' && sync.errorMessage ? (
            <span className="text-xs break-words text-destructive">{sync.errorMessage}</span>
          ) : null}
          {sync.unmappedSections.length > 0 ? (
            <span className="text-xs text-muted-foreground">
              Unmapped audit sections (every tracked type was checked): {sync.unmappedSections.join(', ')}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

/* ------------------------------------------------------ selection editor */

export type TrackingSelectionEditorProps = {
  selection: TrackingSelection
  onChange: (selection: TrackingSelection) => void
  /** The source org's change list for the component picker, or null while it loads or failed. */
  listing: ChangeListingResponse | null
  listingError: string | null
  disabled?: boolean
}

/**
 * Type chips, a component picker over the change list, an "Add by id" field,
 * and the explicit "All supported metadata" checkbox with its live count
 * (R8.2, R8.3, R8.5).
 */
export function TrackingSelectionEditor({
  selection,
  onChange,
  listing,
  listingError,
  disabled = false,
}: TrackingSelectionEditorProps) {
  const allId = useId()
  const filterId = useId()
  const addId = useId()
  const addErrorId = useId()
  const [filter, setFilter] = useState('')
  const [addText, setAddText] = useState('')
  const [addError, setAddError] = useState<string | null>(null)

  const changes = useMemo(() => (listing?.changes ?? []).filter((change) => change.kind !== 'deleted'), [listing])
  const allCount = listing ? coveredCount({ all: true, types: [], components: [] }, changes) : null
  const needle = filter.trim().toLowerCase()
  const matching = needle === '' ? changes : changes.filter((change) => change.id.toLowerCase().includes(needle))
  const shown = matching.slice(0, PICKER_LIMIT)

  function addById(event: FormEvent) {
    event.preventDefault()
    const parsed = parseComponentInput(addText)
    if (parsed.invalid.length > 0) {
      setAddError(`Not a Type:FullName id of a supported type: ${parsed.invalid.join(', ')}.`)
      return
    }
    const next = parsed.valid.filter((id) => !selection.components.includes(id))
    onChange({ ...selection, components: [...selection.components, ...next] })
    setAddText('')
    setAddError(null)
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <label htmlFor={allId} className="flex items-center gap-2 text-sm font-medium">
          <input
            id={allId}
            type="checkbox"
            checked={selection.all}
            disabled={disabled}
            onChange={(event) => onChange({ ...selection, all: event.target.checked })}
          />
          All supported metadata
        </label>
        <p className="pl-6 text-xs text-muted-foreground" aria-live="polite">
          {allCount !== null
            ? `Covers ${allCount} ${allCount === 1 ? 'component' : 'components'} in the current change list (${describeListingSource(listing!).toLowerCase()}).`
            : listingError
              ? 'The number of components could not be counted.'
              : 'Counting components…'}
        </p>
      </div>

      <fieldset className="flex flex-col gap-2" disabled={disabled}>
        <legend className="mb-2 text-sm font-medium">Metadata types</legend>
        {selection.all ? (
          <p className="text-xs text-muted-foreground">All supported types are tracked.</p>
        ) : null}
        <div className="flex flex-wrap gap-1.5">
          {TRACKABLE_TYPES.map((type) => {
            const pressed = selection.all || selection.types.includes(type)
            return (
              <button
                key={type}
                type="button"
                aria-pressed={pressed}
                disabled={disabled || selection.all}
                onClick={() => onChange(toggleType(selection, type))}
                className={cn(
                  'rounded-full border px-2.5 py-0.5 font-mono text-xs transition-colors disabled:opacity-60',
                  pressed ? 'border-primary bg-primary text-primary-foreground' : 'bg-background hover:bg-muted',
                )}
              >
                {type}
              </button>
            )
          })}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-2" disabled={disabled}>
        <legend className="mb-2 text-sm font-medium">Components</legend>
        {selection.components.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5" aria-label="Selected components">
            {selection.components.map((id) => (
              <li key={id} className="flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 font-mono text-xs">
                <span className="max-w-64 truncate" title={id}>
                  {id}
                </span>
                <button
                  type="button"
                  aria-label={`Stop tracking ${id}`}
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => onChange(toggleComponent(selection, id))}
                >
                  <X className="size-3" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">No individual components selected.</p>
        )}

        <label htmlFor={filterId} className="text-xs font-medium">
          Pick from the change list
        </label>
        <input
          id={filterId}
          value={filter}
          placeholder="Filter by Type:FullName"
          onChange={(event) => setFilter(event.target.value)}
          className={INPUT_CLASS}
        />
        {listingError ? (
          <p role="alert" className="text-xs text-destructive">
            {listingError}
          </p>
        ) : !listing ? (
          <p className="text-xs text-muted-foreground">Loading changes…</p>
        ) : matching.length === 0 ? (
          <p className="text-xs text-muted-foreground">No changes match.</p>
        ) : (
          <ul className="flex max-h-48 flex-col overflow-y-auto rounded-md border" aria-label="Changes">
            {shown.map((change) => {
              const checked = selection.components.includes(change.id)
              return (
                <li key={change.id} className="px-2 py-1">
                  <label className="flex items-center gap-2 font-mono text-xs">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onChange(toggleComponent(selection, change.id))}
                    />
                    <span className="truncate" title={change.id}>
                      {change.id}
                    </span>
                  </label>
                </li>
              )
            })}
            {matching.length > shown.length ? (
              <li className="px-2 py-1 text-xs text-muted-foreground">
                {matching.length - shown.length} more. Filter to narrow the list.
              </li>
            ) : null}
          </ul>
        )}
      </fieldset>

      <form onSubmit={addById} className="flex flex-col gap-1">
        <label htmlFor={addId} className="text-xs font-medium">
          Add by id
        </label>
        <div className="flex gap-2">
          <input
            id={addId}
            value={addText}
            disabled={disabled}
            placeholder="ApexClass:AccountService"
            aria-invalid={addError ? true : undefined}
            aria-describedby={addError ? addErrorId : undefined}
            onChange={(event) => {
              setAddText(event.target.value)
              setAddError(null)
            }}
            className={cn(INPUT_CLASS, 'font-mono')}
          />
          <Button type="submit" variant="outline" size="sm" className="h-8" disabled={disabled || addText.trim() === ''}>
            Add
          </Button>
        </div>
        {addError ? (
          <p id={addErrorId} role="alert" className="text-xs text-destructive">
            {addError}
          </p>
        ) : null}
      </form>
    </div>
  )
}

/* ----------------------------------------------------------------- sheet */

export type TrackingSheetEnvironment = { id: string; label: string }

/** The side sheet with an Environment's tracking settings and Syncs. */
export function EnvironmentTrackingSheet({
  environment,
  onClose,
}: {
  environment: TrackingSheetEnvironment
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="top-0 right-0 left-auto h-full max-h-none w-full max-w-lg translate-x-0 translate-y-0 content-start overflow-y-auto rounded-none sm:max-w-lg data-open:zoom-in-100 data-closed:zoom-out-100">
        <DialogHeader>
          <DialogTitle>Tracking · {environment.label}</DialogTitle>
          <DialogDescription>
            Keep a Git history of chosen metadata from this org, refreshed from its Setup Audit Trail.
          </DialogDescription>
        </DialogHeader>
        <TrackingPanel environment={environment} />
      </DialogContent>
    </Dialog>
  )
}

/** The sheet's contents: fetches the status and change list, and owns the draft. */
export function TrackingPanel({ environment }: { environment: TrackingSheetEnvironment }) {
  const endpoint = trackingEndpoint(environment.id)
  const switchId = useId()
  const intervalId = useId()
  const intervalHintId = useId()
  const status = useSWR<TrackingResponse>(endpoint, fetchApi<TrackingResponse>, {
    refreshInterval: (latest) => trackingRefreshInterval(latest?.tracking),
  })
  const listing = useSWR<ChangeListingResponse>(
    `/api/environments/${encodeURIComponent(environment.id)}/changes`,
    fetchApi<ChangeListingResponse>,
    { revalidateOnFocus: false },
  )
  const [draft, setDraft] = useState<TrackingDraft | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [busy, setBusy] = useState<'manual' | 'full' | 'delete' | null>(null)
  const [actionMessage, setActionMessage] = useState<{ text: string; error: boolean } | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const tracking = status.data?.tracking
  if (!tracking) {
    return status.error ? (
      <p role="alert" className="text-sm text-destructive">
        {errorMessage(status.error, 'Could not load the tracking settings.')}
      </p>
    ) : (
      <p className="text-sm text-muted-foreground">Loading tracking settings…</p>
    )
  }

  const current = draft ?? draftFromStatus(tracking)
  const changed = isDraftChanged(current, tracking)
  const running = tracking.running
  const canSync = tracking.enabled && !running && busy === null
  const hasHistory = tracking.syncPoint !== null || tracking.componentCount > 0 || tracking.recentSyncs.length > 0

  function edit(next: Partial<TrackingDraft>) {
    setDraft({ ...current, ...next })
    setSavedAt(null)
    setSaveError(null)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    const interval = parseIntervalInput(current.intervalText)
    if (!interval.ok) {
      setSaveError(interval.message)
      return
    }
    if (current.enabled && isEmptySelection(current.selection)) {
      setSaveError('Choose at least one component or metadata type to track.')
      return
    }
    setIsSaving(true)
    setSaveError(null)
    try {
      const result = await requestJson<TrackingResponse>(
        endpoint,
        {
          method: 'PUT',
          body: JSON.stringify({
            enabled: current.enabled,
            intervalMinutes: interval.minutes,
            selection: current.selection,
          }),
        },
        'Could not save the tracking settings.',
      )
      await status.mutate(result, { revalidate: false })
      setDraft(null)
      setSavedAt(Date.now())
    } catch (caught) {
      setSaveError(errorMessage(caught, 'Could not save the tracking settings.'))
    } finally {
      setIsSaving(false)
    }
  }

  async function sync(kind: 'manual' | 'full') {
    setBusy(kind)
    setActionMessage(null)
    // Show the running Sync while the request waits for it.
    const poll = setInterval(() => void status.mutate(), 3_000)
    try {
      const result = await requestJson<SyncResponse>(
        `${endpoint}/sync`,
        { method: 'POST', body: JSON.stringify(kind === 'full' ? { full: true } : {}) },
        'Could not start the sync.',
      )
      const label = kind === 'full' ? 'Full resync' : 'Sync'
      setActionMessage(
        result.sync.status === 'failed'
          ? { text: `${label} failed: ${result.sync.errorMessage ?? 'unknown error'}`, error: true }
          : { text: `${label} finished. ${describeSyncCounts(result.sync)}.`, error: false },
      )
    } catch (caught) {
      setActionMessage({ text: errorMessage(caught, 'Could not start the sync.'), error: true })
    } finally {
      clearInterval(poll)
      setBusy(null)
      await status.mutate()
    }
  }

  async function deleteHistory() {
    setConfirmingDelete(false)
    setBusy('delete')
    setActionMessage(null)
    try {
      await requestJson(`${endpoint}/history`, { method: 'DELETE' }, 'Could not delete the history.')
      setActionMessage({ text: 'History deleted.', error: false })
    } catch (caught) {
      setActionMessage({ text: errorMessage(caught, 'Could not delete the history.'), error: true })
    } finally {
      setBusy(null)
      await status.mutate()
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={save} noValidate className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={switchId} className="text-sm font-medium">
            Track this environment
          </label>
          <button
            id={switchId}
            type="button"
            role="switch"
            aria-checked={current.enabled}
            onClick={() => edit({ enabled: !current.enabled })}
            className={cn(
              'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
              current.enabled ? 'border-primary bg-primary' : 'bg-muted',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'inline-block size-4 rounded-full bg-background shadow transition-transform',
                current.enabled ? 'translate-x-4' : 'translate-x-0',
              )}
            />
            <span className="sr-only">{current.enabled ? 'On' : 'Off'}</span>
          </button>
        </div>
        {!current.enabled && tracking.enabled === false && hasHistory ? (
          <p className="text-xs text-muted-foreground">
            Tracking is off. The history is kept until you delete it.
          </p>
        ) : null}

        <div className="flex flex-col gap-1">
          <label htmlFor={intervalId} className="text-sm font-medium">
            Check every
          </label>
          <div className="flex items-center gap-2">
            <input
              id={intervalId}
              type="number"
              inputMode="numeric"
              min={TRACKING_INTERVAL_MIN_MINUTES}
              max={TRACKING_INTERVAL_MAX_MINUTES}
              step={1}
              value={current.intervalText}
              aria-describedby={intervalHintId}
              onChange={(event) => edit({ intervalText: event.target.value })}
              className={cn(INPUT_CLASS, 'w-24')}
            />
            <span className="text-sm text-muted-foreground">minutes</span>
          </div>
          <p id={intervalHintId} className="text-xs text-muted-foreground">
            From {TRACKING_INTERVAL_MIN_MINUTES} to {TRACKING_INTERVAL_MAX_MINUTES.toLocaleString('en-US')} minutes.
          </p>
        </div>

        <section className="flex flex-col gap-2" aria-label="What to track">
          <h3 className="text-sm font-medium">What to track</h3>
          <TrackingSelectionEditor
            selection={current.selection}
            onChange={(selection) => edit({ selection })}
            listing={listing.data ?? null}
            listingError={listing.error ? errorMessage(listing.error, 'Could not list the changes.') : null}
          />
        </section>

        {saveError ? (
          <p role="alert" className="text-sm text-destructive">
            {saveError}
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={!changed || isSaving}>
            {isSaving ? 'Saving…' : 'Save'}
          </Button>
          {changed ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>
              Discard changes
            </Button>
          ) : null}
          {savedAt !== null && !changed ? (
            <span className="text-sm text-muted-foreground" aria-live="polite">
              Saved.
            </span>
          ) : null}
        </div>
      </form>

      <section className="flex flex-col gap-3" aria-label="Syncs">
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">Syncs</h3>
          <TrackingSummary tracking={tracking} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={!canSync} onClick={() => sync('manual')}>
            <RefreshCw className={cn(busy === 'manual' && 'animate-spin')} aria-hidden />
            {busy === 'manual' ? 'Syncing…' : 'Sync now'}
          </Button>
          <Button variant="outline" size="sm" disabled={!canSync} onClick={() => sync('full')}>
            {busy === 'full' ? 'Resyncing…' : 'Full resync'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive"
            disabled={!hasHistory || running !== null || busy !== null}
            onClick={() => setConfirmingDelete(true)}
          >
            {busy === 'delete' ? 'Deleting…' : 'Delete history'}
          </Button>
        </div>
        {!tracking.enabled ? (
          <p className="text-xs text-muted-foreground">Turn tracking on and save to sync this environment.</p>
        ) : null}
        {actionMessage ? (
          <p
            role={actionMessage.error ? 'alert' : 'status'}
            className={cn('text-sm break-words', actionMessage.error ? 'text-destructive' : 'text-muted-foreground')}
          >
            {actionMessage.text}
          </p>
        ) : null}
        <TrackingSyncList syncs={tracking.recentSyncs} />
      </section>

      <Dialog open={confirmingDelete} onOpenChange={(open) => (!open ? setConfirmingDelete(false) : undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete the history of {environment.label}?</DialogTitle>
            <DialogDescription>
              OpenDeployer deletes this environment&rsquo;s history branch, its sync point, and its sync records. Earlier
              versions of its components can no longer be viewed. The tracking settings are kept
              {tracking.enabled ? ', and the next sync retrieves every tracked component again' : ''}.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button variant="destructive" onClick={deleteHistory}>
              Delete history
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** "Last synced 10:42 · 120 components tracked", or the running Sync. */
export function TrackingSummary({ tracking }: { tracking: TrackingStatus }) {
  return (
    <p className="text-xs text-muted-foreground" aria-live="polite">
      {tracking.running ? (
        <>
          {SYNC_KIND_LABELS[tracking.running.kind]} running since{' '}
          <time dateTime={tracking.running.startedAt}>{formatTimestamp(tracking.running.startedAt)}</time>
        </>
      ) : tracking.syncPoint ? (
        <>
          Last synced <time dateTime={tracking.syncPoint.syncedAt}>{formatTimestamp(tracking.syncPoint.syncedAt)}</time>
        </>
      ) : (
        'Not synced yet'
      )}
      {' · '}
      {tracking.componentCount} {tracking.componentCount === 1 ? 'component' : 'components'} in history
      {' · '}
      {describeSelection(tracking.selection)}
    </p>
  )
}
