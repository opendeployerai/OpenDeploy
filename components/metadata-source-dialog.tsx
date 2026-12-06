'use client'

import { useMemo, useState } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  formatTimestamp,
  getEnvironmentLabel,
  type EnvironmentId,
  type MetadataSourceResponse,
  type SourceChange,
} from '@/lib/deployment-types'
import { fetchJson } from '@/lib/fetch-json'
import { diffLines } from '@/lib/line-diff'
import { toSideBySideRows } from '@/lib/side-by-side'
import { SideBySideDiff } from './side-by-side-diff'

const HISTORY_PANEL_ID = 'version-history'

type MetadataSourceDialogProps = {
  change: SourceChange
  source: EnvironmentId
  target: EnvironmentId
  onClose: () => void
}

export function MetadataSourceDialog({
  change,
  source,
  target,
  onClose,
}: MetadataSourceDialogProps) {
  const sourceEndpoint = `/api/environments/${source}/changes/${encodeURIComponent(change.id)}/source?target=${target}`
  const { data, error, isLoading } = useSWR<MetadataSourceResponse>(
    sourceEndpoint,
    fetchJson<MetadataSourceResponse>,
  )
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null)
  const [isHistoryOpen, setIsHistoryOpen] = useState(false)

  const sourceLabel = getEnvironmentLabel(source)
  const targetLabel = getEnvironmentLabel(target)
  const versions = data?.source.versions ?? []
  const selectedVersion =
    versions.find((version) => version.id === selectedVersionId) ?? versions[0] ?? null
  const targetBody = data?.target.body ?? null

  const rows = useMemo(() => {
    if (!selectedVersion) return []
    const targetLines = targetBody === null ? [] : targetBody.split('\n')
    return toSideBySideRows(diffLines(targetLines, selectedVersion.body.split('\n')))
  }, [selectedVersion, targetBody])

  const hasDifferences = rows.some(
    (row) => row.left?.kind !== 'same' || row.right?.kind !== 'same',
  )
  const targetHeading =
    targetBody === null ? `${targetLabel} (not deployed)` : `${targetLabel} (current)`

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle>{change.name}</DialogTitle>
          <DialogDescription>
            {change.type} · {sourceLabel} → {targetLabel}
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load the source for this change.
          </p>
        ) : null}

        {isLoading ? (
          <p aria-live="polite" className="text-sm text-muted-foreground">
            Loading source…
          </p>
        ) : null}

        {data && !data.comparable ? (
          <p className="text-sm text-muted-foreground">
            Source is shown only for Apex classes and Lightning Web Components.{' '}
            {change.type} metadata is not compared.
          </p>
        ) : null}

        {data?.comparable && !selectedVersion ? (
          <p className="text-sm text-muted-foreground">
            No source is stored for this change in {sourceLabel}.
          </p>
        ) : null}

        {data?.comparable && selectedVersion ? (
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
            <div className="flex min-w-0 flex-1 flex-col gap-4">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <label className="flex min-w-0 flex-col gap-1.5 text-sm">
                  <span className="font-medium">{sourceLabel} version</span>
                  <select
                    value={selectedVersion.id}
                    onChange={(event) => setSelectedVersionId(event.target.value)}
                    className="h-9 min-w-64 rounded-md border bg-background px-3 text-sm"
                  >
                    {versions.map((version, index) => (
                      <option key={version.id} value={version.id}>
                        {`v${version.number}${index === 0 ? ' (latest)' : ''} · ${version.author} · ${formatTimestamp(version.committedAt)}`}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  variant="outline"
                  size="sm"
                  aria-expanded={isHistoryOpen}
                  aria-controls={HISTORY_PANEL_ID}
                  onClick={() => setIsHistoryOpen((open) => !open)}
                >
                  {isHistoryOpen ? 'Hide version history' : 'Show version history'}
                </Button>
              </div>

              <SideBySideDiff
                rows={rows}
                leftLabel={targetHeading}
                rightLabel={`${sourceLabel} v${selectedVersion.number}`}
              />
              {!hasDifferences ? (
                <p className="text-sm text-muted-foreground">
                  No differences from {targetLabel}.
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                Left shows what {targetLabel} has now. Right shows the selected {sourceLabel}{' '}
                version.
              </p>
            </div>

            {isHistoryOpen ? (
              <section
                id={HISTORY_PANEL_ID}
                aria-label="Version history"
                className="flex flex-col gap-2 lg:w-80 lg:shrink-0 lg:border-l lg:pl-4"
              >
                <h3 className="text-sm font-medium">Version history</h3>
                <ol className="divide-y rounded-md border">
                  {versions.map((version) => {
                    const isSelected = version.id === selectedVersion.id
                    return (
                      <li
                        key={version.id}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                      >
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate font-medium">
                            {`v${version.number} · ${version.message}`}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {version.author} · {formatTimestamp(version.committedAt)}
                          </span>
                        </span>
                        <Button
                          variant={isSelected ? 'secondary' : 'outline'}
                          size="sm"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedVersionId(version.id)}
                        >
                          {isSelected ? 'Comparing' : 'Compare'}
                        </Button>
                      </li>
                    )
                  })}
                </ol>
              </section>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
