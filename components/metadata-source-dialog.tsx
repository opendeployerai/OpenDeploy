'use client'

import { useState } from 'react'
import useSWR from 'swr'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { changeIdSegment } from '@/lib/changes/selection-view'
import type { MetadataSourceResponse, SourceChange } from '@/lib/deployment-types'
import { fetchJson } from '@/lib/fetch-json'
import { anyHistoryOrigin, withLive } from '@/lib/org-history/comparison-view'
import { toSideBySideRows } from '@/lib/side-by-side'
import {
  CompareLiveButton,
  hasPickedVersion,
  OriginChips,
  PickedVersionDiff,
  SideVersionPickers,
  useSideVersions,
  VersionHistorySections,
} from './comparison-history'
import { SideBySideDiff } from './side-by-side-diff'

/** Shown in `cli` mode when neither side has tracked history (Req 8.5, R12.4). */
export const NO_VERSION_HISTORY_NOTICE = 'Version history is not available from the Salesforce CLI.'

const FILE_STATUS_LABEL = {
  added: 'new',
  modified: 'modified',
  unchanged: 'unchanged',
  removed: 'only in target',
} as const

type MetadataSourceDialogProps = {
  change: SourceChange
  /** Environment ids of the deployment's source and target. */
  source: string
  target: string
  sourceLabel: string
  targetLabel: string
  onClose: () => void
}

/**
 * The source and target versions of one Change, file by file, with where each
 * side came from (R11.4), "Compare live" (R11.5), earlier tracked versions on
 * either side (R12.3), and each side's version history (R12.1, R12.2, R12.4).
 */
export function MetadataSourceDialog({
  change,
  source,
  target,
  sourceLabel,
  targetLabel,
  onClose,
}: MetadataSourceDialogProps) {
  const [live, setLive] = useState(false)
  const sourceEndpoint = withLive(
    `/api/environments/${encodeURIComponent(source)}/changes/${changeIdSegment(change.id)}/source?target=${encodeURIComponent(target)}`,
    live,
  )
  const { data, error, isLoading } = useSWR<MetadataSourceResponse>(
    sourceEndpoint,
    fetchJson<MetadataSourceResponse>,
    { revalidateOnFocus: false },
  )
  const comparison = data?.comparison
  const sourceSide = { envId: source, label: sourceLabel }
  const targetSide = { envId: target, label: targetLabel }
  const sourceVersions = useSideVersions(source, change.id)
  const targetVersions = useSideVersions(target, change.id)
  const anyTracked = sourceVersions.history?.tracked === true || targetVersions.history?.tracked === true
  const picked = hasPickedVersion(sourceVersions, targetVersions)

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
            Could not load the source for this change. {error instanceof Error ? error.message : ''}
          </p>
        ) : null}

        {isLoading ? (
          <p aria-live="polite" className="text-sm text-muted-foreground">
            Retrieving source…
          </p>
        ) : null}

        {comparison?.origins ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <OriginChips origins={comparison.origins} sourceLabel={sourceLabel} targetLabel={targetLabel} />
            {live || anyHistoryOrigin([comparison.origins]) ? (
              <CompareLiveButton live={live} onLiveChange={setLive} disabled={isLoading} />
            ) : null}
          </div>
        ) : null}

        {data?.mode === 'cli' && !anyTracked ? (
          <p className="text-xs text-muted-foreground">{NO_VERSION_HISTORY_NOTICE}</p>
        ) : null}

        {comparison?.status === 'could-not-compare' ? (
          <p role="alert" className="text-sm text-destructive">
            Could not compare: {comparison.message}
          </p>
        ) : null}

        {comparison && comparison.status !== 'could-not-compare' ? (
          <div className="flex flex-col gap-4">
            <SideVersionPickers
              changeId={change.id}
              source={sourceSide}
              target={targetSide}
              sourceVersions={sourceVersions}
              targetVersions={targetVersions}
            />
            {picked ? (
              <PickedVersionDiff
                changeId={change.id}
                comparison={comparison}
                source={sourceSide}
                target={targetSide}
                sourceVersions={sourceVersions}
                targetVersions={targetVersions}
              />
            ) : (
              <>
                {comparison.status === 'unchanged' ? (
                  <p className="text-sm text-muted-foreground">No differences from {targetLabel}.</p>
                ) : null}
                {comparison.files.map((file) => (
                  <section key={file.path} aria-label={file.path} className="flex flex-col gap-2">
                    <h3 className="font-mono text-xs">
                      {file.path}{' '}
                      <span className="text-muted-foreground">({FILE_STATUS_LABEL[file.status]})</span>
                    </h3>
                    <SideBySideDiff
                      rows={toSideBySideRows(file.lines)}
                      leftLabel={file.status === 'added' ? `${targetLabel} (not deployed)` : `${targetLabel} (current)`}
                      rightLabel={file.status === 'removed' ? `${sourceLabel} (missing)` : `${sourceLabel} (current)`}
                    />
                  </section>
                ))}
                <p className="text-xs text-muted-foreground">
                  Left shows what {targetLabel} has now. Right shows what {sourceLabel} has now.
                </p>
              </>
            )}
          </div>
        ) : null}

        <VersionHistorySections changeId={change.id} sides={[sourceSide, targetSide]} />
      </DialogContent>
    </Dialog>
  )
}
