'use client'

import Link from 'next/link'
import { AskAiButton } from '@/components/assistant-panel'
import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { Button } from '@/components/ui/button'
import { useOrgDetail } from '@/components/use-org-detail'
import {
  applyChangeFilters,
  DEFAULT_CHANGE_FILTERS,
  getUniqueValues,
  type ChangeFilters,
} from '@/lib/change-filters'
import {
  formatChangeCount,
  formatTimestamp,
  type SourceChange,
} from '@/lib/deployment-types'
import {
  describeListingSource,
  isSelectable,
  selectableIds,
  toListingError,
  type ChangeListingResponse,
  type ListingErrorView,
} from '@/lib/changes/selection-view'
import type { DeploymentResource } from '@/lib/deployments/view'
import { filterChangeList } from '@/lib/changes/namespace'
import {
  componentNameParts,
  namespaceFilterOptions,
  withNamespaceDefaults,
  type NamespaceFields,
} from '@/lib/changes/namespace-view'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import { cn } from '@/lib/utils'
import { ChangeFilterBar } from './change-filter-bar'
import { ComponentName } from './component-name'
import {
  InstalledSelectionWarning,
  ManagedComponentsNotice,
  ManagedPackageChip,
  useShowManagedComponents,
} from './namespace-controls'
import { MetadataSourceDialog } from './metadata-source-dialog'
import { TrackSelectedButton } from './track-selected-button'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const DASHBOARD_PATH = '/dashboard'
const LISTING_LOAD_ERROR = 'Could not load the changes.'
const PAGE_SIZE = 50

type DeploymentResponse = {
  deployment: DeploymentResource
}

/** Thrown by `fetchListing`, carrying the CLI message and install link (Req 7.11). */
class ListingError extends Error {
  readonly view: ListingErrorView
  constructor(view: ListingErrorView) {
    super(view.message)
    this.name = 'ListingError'
    this.view = view
  }
}

async function fetchListing(url: string): Promise<ChangeListingResponse> {
  let response: Response
  try {
    response = await fetch(url)
  } catch {
    throw new ListingError(toListingError(null))
  }
  if (!response.ok) {
    throw new ListingError(toListingError(await response.json().catch(() => null)))
  }
  return (await response.json()) as ChangeListingResponse
}

function listingErrorView(error: unknown): ListingErrorView | null {
  if (!error) return null
  return error instanceof ListingError ? error.view : toListingError(null)
}

type ChangeSelectionScreenProps = {
  deploymentId: string
}

export function ChangeSelectionScreen({ deploymentId }: ChangeSelectionScreenProps) {
  const router = useRouter()
  const { mutate } = useSWRConfig()
  const deploymentKey = `${DEPLOYMENTS_ENDPOINT}/${deploymentId}`
  const reviewPath = `/deployments/${deploymentId}/review`

  const {
    data: deploymentData,
    error: deploymentError,
  } = useSWR<DeploymentResponse>(deploymentKey, fetchJson<DeploymentResponse>)
  const deployment = deploymentData?.deployment
  const isEditable = deployment?.status === 'draft'

  const changesKey = deployment
    ? `/api/environments/${encodeURIComponent(deployment.sourceEnvId)}/changes`
    : null
  // Queries the org again instead of reusing the stored listing on Refresh (Req 7.9; org-metadata-cache R3.4).
  const {
    data: changesData,
    view: changesView,
    failure: changesFailure,
    isLoading: isLoadingChanges,
    refresh: refreshChanges,
  } = useOrgDetail<ChangeListingResponse>(
    isEditable ? changesKey : null,
    { fetcher: fetchListing, revalidateOnFocus: false },
    LISTING_LOAD_ERROR,
  )
  // With a listing on screen, a failure is shown next to the Refresh control instead (R7.1).
  const listingError = changesView.kind === 'error' ? listingErrorView(changesFailure) : null

  const [filters, setFilters] = useState<ChangeFilters>(DEFAULT_CHANGE_FILTERS)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [selectionDraft, setSelectionDraft] = useState<string[] | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [sourceChange, setSourceChange] = useState<SourceChange | null>(null)

  const savedIds = deployment?.changes.map((change) => change.id) ?? []
  const selectedIds = selectionDraft ?? savedIds
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const managed = useShowManagedComponents()
  const changes = useMemo(
    () => (changesData?.changes ?? []).map(withNamespaceDefaults),
    [changesData],
  )
  // Installed_Components are hidden unless the stored setting shows them (R7.2, R7.3).
  const { visible: listedChanges, hiddenInstalledCount, namespaceCounts } = useMemo(
    () => filterChangeList(changes, { showInstalled: managed.show }),
    [changes, managed.show],
  )
  const hasInstalled = useMemo(() => changes.some((change) => change.installed), [changes])
  const namespaceOptions = useMemo(() => namespaceFilterOptions(namespaceCounts), [namespaceCounts])
  const types = useMemo(
    () => getUniqueValues(changes, (change) => change.type),
    [changes],
  )
  const modifiers = useMemo(
    () => getUniqueValues(changes, (change) => change.modifiedBy),
    [changes],
  )
  const matchingChanges = useMemo(
    () => applyChangeFilters(listedChanges, filters),
    [listedChanges, filters],
  )
  // R7.5: warn when the selection holds Installed_Components, listed or saved.
  const selectedInstalledCount = useMemo(() => {
    const installedIds = new Set<string>()
    for (const change of deployment?.changes ?? []) {
      if ((change as NamespaceFields).installed === true) installedIds.add(change.id)
    }
    for (const change of changes) {
      if (change.installed) installedIds.add(change.id)
    }
    return selectedIds.filter((id) => installedIds.has(id)).length
  }, [changes, deployment, selectedIds])
  const shownChanges = matchingChanges.slice(0, visibleCount)
  const remainingCount = matchingChanges.length - shownChanges.length
  // Deleted Changes are listed but never selected (Req 7.8).
  const matchingIds = selectableIds(matchingChanges)
  const allMatchingSelected =
    matchingIds.length > 0 && matchingIds.every((id) => selectedIdSet.has(id))

  const sourceLabel = deployment?.sourceLabel ?? ''
  const targetLabel = deployment?.targetLabel ?? ''
  const canReview = selectedIds.length > 0 && !isSubmitting

  function updateFilters(patch: Partial<ChangeFilters>) {
    setFilters((current) => ({ ...current, ...patch }))
    setVisibleCount(PAGE_SIZE)
  }

  function toggleChange(id: string) {
    setSelectionDraft(
      selectedIdSet.has(id)
        ? selectedIds.filter((selectedId) => selectedId !== id)
        : [...selectedIds, id],
    )
  }

  function toggleAllMatching() {
    setSelectionDraft(
      allMatchingSelected
        ? selectedIds.filter((id) => !matchingIds.includes(id))
        : [...new Set([...selectedIds, ...matchingIds])],
    )
  }

  async function saveSelection(destination: 'list' | 'review') {
    setIsSubmitting(true)
    setSubmitError(null)
    try {
      const response = await fetch(`${deploymentKey}/selection`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ changeIds: selectedIds }),
      })

      if (!response.ok) {
        setSubmitError(await readErrorMessage(response, 'Could not save the selection.'))
        return
      }

      await Promise.all([mutate(DEPLOYMENTS_ENDPOINT), mutate(deploymentKey)])
      router.push(destination === 'review' ? reviewPath : DASHBOARD_PATH)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <div className="flex items-center justify-between gap-3">
            <Link
              href={DASHBOARD_PATH}
              className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              ← All deployments
            </Link>
            <AskAiButton />
          </div>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">
              {deployment?.name ?? 'Select changes'}
            </h1>
            {deployment ? (
              <p className="font-mono text-xs text-muted-foreground">
                {sourceLabel} → {targetLabel}
              </p>
            ) : null}
          </div>
        </div>
      </header>

      <main
        aria-label={sourceLabel ? `Changes in ${sourceLabel}` : 'Changes'}
        className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-6 py-8 md:px-10"
      >
        {deploymentError ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load this deployment.
          </p>
        ) : null}

        {deployment && !isEditable ? (
          <p className="text-sm text-muted-foreground">
            This deployment is already {deployment.status}. Changes can only be selected
            for draft deployments.
          </p>
        ) : null}

        {isEditable ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <p className="text-muted-foreground">
                {changesData ? (
                  <span className="font-medium text-foreground">
                    {describeListingSource(changesData)}
                  </span>
                ) : (
                  'Changes have not been fetched yet.'
                )}
              </p>
              {/* Read_Time, Refresh, and failure or retry status (R3.4, R7.1, R7.2); the error panel below has Retry (R7.3). */}
              {changesView.kind !== 'error' ? (
                <OrgDetailStatus view={changesView} onRefresh={refreshChanges} label="changes" />
              ) : null}
            </div>

            <ChangeFilterBar
              filters={filters}
              types={types}
              modifiers={modifiers}
              namespaces={namespaceOptions}
              onChange={updateFilters}
              onReset={() => {
                setFilters(DEFAULT_CHANGE_FILTERS)
                setVisibleCount(PAGE_SIZE)
              }}
            />

            <ManagedComponentsNotice
              hiddenCount={hiddenInstalledCount}
              show={managed.show}
              hasInstalled={hasInstalled}
              disabled={managed.isSaving}
              error={managed.error}
              onToggle={(show) => {
                setVisibleCount(PAGE_SIZE)
                void managed.setShow(show)
              }}
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground" aria-live="polite">
                {isLoadingChanges
                  ? 'Loading changes…'
                  : `Showing ${shownChanges.length} of ${formatChangeCount(matchingChanges.length)} matching`}
              </p>
              <Button
                variant="outline"
                size="sm"
                disabled={matchingIds.length === 0}
                onClick={toggleAllMatching}
              >
                {allMatchingSelected ? 'Deselect all matching' : 'Select all matching'}
              </Button>
            </div>

            {listingError ? (
              <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/40 px-4 py-3 text-sm">
                <p className="font-medium text-destructive">
                  Could not load changes from {sourceLabel}.
                </p>
                <p className="whitespace-pre-wrap text-destructive">{listingError.message}</p>
                {listingError.installUrl ? (
                  <a
                    href={listingError.installUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="w-fit underline underline-offset-4"
                  >
                    Install the Salesforce CLI
                  </a>
                ) : null}
                <p className="text-muted-foreground">
                  The saved selection ({formatChangeCount(savedIds.length)}) is unchanged.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-fit"
                  aria-label="Retry loading changes"
                  disabled={changesView.kind === 'error' && changesView.retrying}
                  onClick={refreshChanges}
                >
                  {changesView.kind === 'error' && changesView.retrying ? 'Retrying…' : 'Retry'}
                </Button>
              </div>
            ) : null}
            {!isLoadingChanges && !listingError && changesData && changes.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No changes found in {sourceLabel}.
              </p>
            ) : null}
            {changes.length > 0 && matchingChanges.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No changes match these filters.
              </p>
            ) : null}

            {shownChanges.length > 0 ? (
              <ul className="divide-y rounded-lg border">
                {shownChanges.map((change) => {
                  const selectable = isSelectable(change)
                  const isChecked = selectable && selectedIdSet.has(change.id)
                  return (
                    <li
                      key={change.id}
                      className={cn(
                        'flex items-center gap-2 pr-3',
                        selectable ? 'hover:bg-muted/50' : 'opacity-70',
                        isChecked && 'bg-muted/40',
                      )}
                    >
                      <label
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-4 px-4 py-3',
                          selectable ? 'cursor-pointer' : 'cursor-not-allowed',
                        )}
                      >
                        <input
                          type="checkbox"
                          value={change.id}
                          checked={isChecked}
                          disabled={!selectable}
                          aria-describedby={selectable ? undefined : `deleted-${change.id}`}
                          onChange={() => toggleChange(change.id)}
                          className="size-4 shrink-0 accent-primary"
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-2">
                            <ComponentName
                              {...componentNameParts(change)}
                              nameClassName={cn(
                                'text-sm font-medium',
                                !selectable && 'line-through',
                              )}
                            />
                            {change.installed ? <ManagedPackageChip /> : null}
                            {selectable ? null : (
                              <span
                                id={`deleted-${change.id}`}
                                className="shrink-0 rounded border border-destructive/40 px-1.5 py-0.5 text-[10px] font-medium uppercase text-destructive"
                                title="Deleted in the source org. Deletions cannot be selected."
                              >
                                Deleted
                              </span>
                            )}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {change.type}
                          </span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground">
                          <span>{change.modifiedBy}</span>
                          <time dateTime={change.lastModified}>
                            {formatTimestamp(change.lastModified)}
                          </time>
                        </span>
                      </label>
                      {selectable ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`View source of ${change.name}`}
                          onClick={() => setSourceChange(change)}
                        >
                          Source
                        </Button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            ) : null}

            {remainingCount > 0 ? (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                >
                  Show {Math.min(PAGE_SIZE, remainingCount)} more
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </main>

      {deployment && sourceChange ? (
        <MetadataSourceDialog
          key={sourceChange.id}
          change={sourceChange}
          source={deployment.sourceEnvId}
          target={deployment.targetEnvId}
          sourceLabel={sourceLabel}
          targetLabel={targetLabel}
          onClose={() => setSourceChange(null)}
        />
      ) : null}

      {isEditable ? (
        <footer className="sticky bottom-0 border-t bg-background">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-2 px-6 py-4 md:px-10">
            <InstalledSelectionWarning count={selectedInstalledCount} />
            {submitError ? (
              <p role="alert" className="text-sm text-destructive">
                {submitError}
              </p>
            ) : null}
            <div className="flex items-center justify-between gap-4">
              <p className="text-sm" aria-live="polite">
                {selectedIds.length} selected
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={selectedIds.length === 0 || isSubmitting}
                  onClick={() => setSelectionDraft([])}
                >
                  Clear
                </Button>
                {deployment ? (
                  <TrackSelectedButton
                    envId={deployment.sourceEnvId}
                    envLabel={sourceLabel}
                    ids={selectedIds}
                    disabled={isSubmitting}
                  />
                ) : null}
                <Button
                  variant="outline"
                  disabled={isSubmitting}
                  onClick={() => saveSelection('list')}
                >
                  Save and close
                </Button>
                <Button disabled={!canReview} onClick={() => saveSelection('review')}>
                  {isSubmitting ? 'Saving…' : 'Review selection'}
                </Button>
              </div>
            </div>
          </div>
        </footer>
      ) : null}
    </div>
  )
}
