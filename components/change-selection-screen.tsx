'use client'

import Link from 'next/link'
import { AskAiButton } from '@/components/assistant-panel'
import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import {
  applyChangeFilters,
  DEFAULT_CHANGE_FILTERS,
  getUniqueValues,
  type ChangeFilters,
} from '@/lib/change-filters'
import {
  formatChangeCount,
  formatTimestamp,
  getEnvironmentLabel,
  type DeploymentView,
  type SourceChange,
} from '@/lib/deployment-types'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import { cn } from '@/lib/utils'
import { ChangeFilterBar } from './change-filter-bar'
import { MetadataSourceDialog } from './metadata-source-dialog'

const DEPLOYMENTS_ENDPOINT = '/api/deployments'
const DASHBOARD_PATH = '/dashboard'
const PAGE_SIZE = 50

type DeploymentResponse = {
  deployment: DeploymentView
}

type SourceChangesResponse = {
  changes: SourceChange[]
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

  const {
    data: changesData,
    error: changesError,
    isLoading: isLoadingChanges,
  } = useSWR<SourceChangesResponse>(
    deployment ? `/api/environments/${deployment.source}/changes` : null,
    fetchJson<SourceChangesResponse>,
  )

  const [filters, setFilters] = useState<ChangeFilters>(DEFAULT_CHANGE_FILTERS)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [selectionDraft, setSelectionDraft] = useState<string[] | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [sourceChange, setSourceChange] = useState<SourceChange | null>(null)

  const savedIds = deployment?.changes.map((change) => change.id) ?? []
  const selectedIds = selectionDraft ?? savedIds
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const changes = useMemo(() => changesData?.changes ?? [], [changesData])
  const types = useMemo(
    () => getUniqueValues(changes, (change) => change.type),
    [changes],
  )
  const modifiers = useMemo(
    () => getUniqueValues(changes, (change) => change.modifiedBy),
    [changes],
  )
  const matchingChanges = useMemo(
    () => applyChangeFilters(changes, filters),
    [changes, filters],
  )
  const shownChanges = matchingChanges.slice(0, visibleCount)
  const remainingCount = matchingChanges.length - shownChanges.length
  const matchingIds = matchingChanges.map((change) => change.id)
  const allMatchingSelected =
    matchingIds.length > 0 && matchingIds.every((id) => selectedIdSet.has(id))

  const sourceLabel = deployment ? getEnvironmentLabel(deployment.source) : ''
  const targetLabel = deployment ? getEnvironmentLabel(deployment.target) : ''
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
            <ChangeFilterBar
              filters={filters}
              types={types}
              modifiers={modifiers}
              onChange={updateFilters}
              onReset={() => {
                setFilters(DEFAULT_CHANGE_FILTERS)
                setVisibleCount(PAGE_SIZE)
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

            {changesError ? (
              <p role="alert" className="text-sm text-destructive">
                Could not load changes from {sourceLabel}.
              </p>
            ) : null}
            {!isLoadingChanges && !changesError && changes.length === 0 ? (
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
                  const isChecked = selectedIdSet.has(change.id)
                  return (
                    <li
                      key={change.id}
                      className={cn(
                        'flex items-center gap-2 pr-3 hover:bg-muted/50',
                        isChecked && 'bg-muted/40',
                      )}
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-4 px-4 py-3">
                        <input
                          type="checkbox"
                          value={change.id}
                          checked={isChecked}
                          onChange={() => toggleChange(change.id)}
                          className="size-4 shrink-0 accent-primary"
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-sm font-medium">{change.name}</span>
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
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`View source of ${change.name}`}
                        onClick={() => setSourceChange(change)}
                      >
                        Source
                      </Button>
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
          source={deployment.source}
          target={deployment.target}
          onClose={() => setSourceChange(null)}
        />
      ) : null}

      {isEditable ? (
        <footer className="sticky bottom-0 border-t bg-background">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-2 px-6 py-4 md:px-10">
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
