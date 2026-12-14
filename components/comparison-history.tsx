'use client'

import { useState, type ReactNode } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import {
  CURRENT_VERSION,
  diffFileMaps,
  filesOfSide,
  historyEndpoint,
  orderVersions,
  originDetail,
  originLabel,
  shortCommit,
  toggleVersion,
  trackComponentUpdate,
  trackingEndpoint,
  versionEndpoint,
  versionFiles,
  versionLabel,
  type HistoryResponse,
  type TrackingResponse,
  type VersionResponse,
} from '@/lib/org-history/comparison-view'
import type { HistoryVersion } from '@/lib/org-history/tracker'
import type { ChangeComparison, ComparisonOrigins, FileComparison, Origin } from '@/lib/salesforce/compare'
import { toSideBySideRows } from '@/lib/side-by-side'
import { cn } from '@/lib/utils'
import { SideBySideDiff } from './side-by-side-diff'

const SELECT_CLASS =
  'h-8 w-full rounded-md border bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

const FILE_STATUS_LABEL = {
  added: 'new',
  modified: 'modified',
  unchanged: 'unchanged',
  removed: 'removed',
} as const

const SWR_OPTIONS = { revalidateOnFocus: false } as const

/** One side of a comparison: its Environment (null for project files) and label. */
export type ComparisonSide = { envId: string | null; label: string }

function OriginChip({ sideLabel, origin }: { sideLabel: string; origin: Origin }) {
  return (
    <span
      title={originDetail(origin) ?? undefined}
      data-origin={origin.kind}
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs',
        origin.kind === 'history' ? 'border-primary/30 bg-primary/5 text-foreground' : 'text-muted-foreground',
      )}
    >
      <span className="font-medium">{sideLabel}:</span>
      <span>{originLabel(origin)}</span>
      {origin.kind === 'live' && origin.reason ? (
        <span className="truncate text-muted-foreground">({origin.reason})</span>
      ) : null}
    </span>
  )
}

/** "History · synced 10:42" or "Live" for each side of one compared Change (R11.4). */
export function OriginChips({
  origins,
  sourceLabel,
  targetLabel,
}: {
  origins: ComparisonOrigins
  sourceLabel: string
  targetLabel: string
}) {
  return (
    <ul aria-label="Where each side came from" className="flex flex-wrap gap-2">
      <li>
        <OriginChip sideLabel={sourceLabel} origin={origins.source} />
      </li>
      <li>
        <OriginChip sideLabel={targetLabel} origin={origins.target} />
      </li>
    </ul>
  )
}

/** "Compare live" retrieves every side from the orgs and ignores the tracked history (R11.5). */
export function CompareLiveButton({
  live,
  onLiveChange,
  disabled = false,
}: {
  live: boolean
  onLiveChange: (live: boolean) => void
  disabled?: boolean
}) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onLiveChange(!live)}>
        {live ? 'Use tracked history' : 'Compare live'}
      </Button>
      {live ? (
        <span className="text-xs text-muted-foreground">Retrieved from both orgs. Tracked history is ignored.</span>
      ) : null}
    </span>
  )
}

/** The History_Branch versions of one component in one Environment (R12.1). */
export function useComponentHistory(envId: string | null, changeId: string) {
  return useSWR<HistoryResponse>(envId ? historyEndpoint(envId, changeId) : null, fetchJson<HistoryResponse>, SWR_OPTIONS)
}

function useVersionFiles(envId: string | null, changeId: string, commit: string | null) {
  return useSWR<VersionResponse>(
    envId && commit ? versionEndpoint(envId, changeId, commit) : null,
    fetchJson<VersionResponse>,
    SWR_OPTIONS,
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : ''
}

/** File-by-file side-by-side differences, left to right. */
function FileDiffList({
  files,
  leftLabel,
  rightLabel,
}: {
  files: FileComparison[]
  leftLabel: string
  rightLabel: string
}) {
  if (files.length > 0 && files.every((file) => file.status === 'unchanged')) {
    return <p className="text-sm text-muted-foreground">No differences between these versions.</p>
  }
  return (
    <div className="flex flex-col gap-4">
      {files
        .filter((file) => file.status !== 'unchanged')
        .map((file) => (
          <section key={file.path} aria-label={file.path} className="flex flex-col gap-2">
            <h4 className="font-mono text-xs">
              {file.path} <span className="text-muted-foreground">({FILE_STATUS_LABEL[file.status]})</span>
            </h4>
            <SideBySideDiff rows={toSideBySideRows(file.lines)} leftLabel={leftLabel} rightLabel={rightLabel} />
          </section>
        ))}
    </div>
  )
}

function versionCaption(envLabel: string, version: HistoryVersion | undefined): string {
  return version ? `${envLabel} (version ${shortCommit(version.commit)})` : `${envLabel} (current)`
}

/** Per-side version choice for one compared Change (R12.3). */
export type SideVersions = {
  history: HistoryResponse | undefined
  version: string
  setVersion: (version: string) => void
}

export function useSideVersions(envId: string | null, changeId: string): SideVersions {
  const { data } = useComponentHistory(envId, changeId)
  const [version, setVersion] = useState<string>(CURRENT_VERSION)
  return { history: data, version, setVersion }
}

function pickable(side: SideVersions): boolean {
  return side.history?.tracked === true && side.history.versions.length > 0
}

function SideVersionSelect({
  id,
  label,
  side,
}: {
  id: string
  label: string
  side: SideVersions
}) {
  const versions = side.history?.versions ?? []
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label} version
      </label>
      <select id={id} value={side.version} onChange={(event) => side.setVersion(event.target.value)} className={SELECT_CLASS}>
        <option value={CURRENT_VERSION}>Current comparison</option>
        {versions.map((version) => (
          <option key={version.commit} value={version.commit}>
            {shortCommit(version.commit)} · {versionLabel(version)}
          </option>
        ))}
      </select>
    </div>
  )
}

/**
 * Lets the Local_User pick an earlier tracked version on either side of the
 * comparison (R12.3). Renders nothing when neither side has tracked versions.
 */
export function SideVersionPickers({
  changeId,
  source,
  target,
  sourceVersions,
  targetVersions,
}: {
  changeId: string
  source: ComparisonSide
  target: ComparisonSide
  sourceVersions: SideVersions
  targetVersions: SideVersions
}) {
  const showSource = source.envId !== null && pickable(sourceVersions)
  const showTarget = target.envId !== null && pickable(targetVersions)
  if (!showSource && !showTarget) return null
  const idBase = `versions-${changeId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  return (
    <div className="flex flex-col gap-2 sm:flex-row" role="group" aria-label="Compare against an earlier version">
      {showTarget ? <SideVersionSelect id={`${idBase}-target`} label={target.label} side={targetVersions} /> : null}
      {showSource ? <SideVersionSelect id={`${idBase}-source`} label={source.label} side={sourceVersions} /> : null}
    </div>
  )
}

export function hasPickedVersion(...sides: SideVersions[]): boolean {
  return sides.some((side) => side.version !== CURRENT_VERSION)
}

/**
 * The comparison with an earlier version on one or both sides (R12.3). A side
 * left at "Current comparison" uses the files the comparison already shows.
 */
export function PickedVersionDiff({
  changeId,
  comparison,
  source,
  target,
  sourceVersions,
  targetVersions,
}: {
  changeId: string
  comparison: ChangeComparison
  source: ComparisonSide
  target: ComparisonSide
  sourceVersions: SideVersions
  targetVersions: SideVersions
}) {
  const sourceCommit = sourceVersions.version === CURRENT_VERSION ? null : sourceVersions.version
  const targetCommit = targetVersions.version === CURRENT_VERSION ? null : targetVersions.version
  const sourceFiles = useVersionFiles(source.envId, changeId, sourceCommit)
  const targetFiles = useVersionFiles(target.envId, changeId, targetCommit)

  const error = sourceFiles.error ?? targetFiles.error
  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Could not load the chosen version. {errorText(error)}
      </p>
    )
  }
  if ((sourceCommit && !sourceFiles.data) || (targetCommit && !targetFiles.data)) {
    return (
      <p aria-live="polite" className="text-sm text-muted-foreground">
        Loading the chosen version…
      </p>
    )
  }

  const before = targetFiles.data ? versionFiles(targetFiles.data) : filesOfSide(comparison.files, 'target')
  const after = sourceFiles.data ? versionFiles(sourceFiles.data) : filesOfSide(comparison.files, 'source')
  const findVersion = (side: SideVersions, commit: string | null) =>
    commit ? side.history?.versions.find((v) => v.commit === commit) : undefined
  return (
    <FileDiffList
      files={diffFileMaps(before, after)}
      leftLabel={versionCaption(target.label, findVersion(targetVersions, targetCommit))}
      rightLabel={versionCaption(source.label, findVersion(sourceVersions, sourceCommit))}
    />
  )
}

function VersionPairDiff({
  envId,
  envLabel,
  changeId,
  older,
  newer,
}: {
  envId: string
  envLabel: string
  changeId: string
  older: HistoryVersion
  newer: HistoryVersion
}) {
  const left = useVersionFiles(envId, changeId, older.commit)
  const right = useVersionFiles(envId, changeId, newer.commit)
  const error = left.error ?? right.error
  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Could not load these versions. {errorText(error)}
      </p>
    )
  }
  if (!left.data || !right.data) {
    return (
      <p aria-live="polite" className="text-sm text-muted-foreground">
        Loading versions…
      </p>
    )
  }
  return (
    <FileDiffList
      files={diffFileMaps(versionFiles(left.data), versionFiles(right.data))}
      leftLabel={`${envLabel} ${shortCommit(older.commit)} (older)`}
      rightLabel={`${envLabel} ${shortCommit(newer.commit)} (newer)`}
    />
  )
}

/** Shown for an untracked component: history comes after tracking, with a button to track it (R12.4). */
export function TrackComponentOffer({
  envId,
  envLabel,
  changeId,
}: {
  envId: string
  envLabel: string
  changeId: string
}) {
  const { mutate } = useSWRConfig()
  const { data: trackingData } = useSWR<TrackingResponse>(trackingEndpoint(envId), fetchJson<TrackingResponse>, SWR_OPTIONS)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const tracking = trackingData?.tracking

  async function track() {
    if (!tracking) return
    setSaving(true)
    setFailure(null)
    try {
      const response = await fetch(trackingEndpoint(envId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(trackComponentUpdate(tracking, changeId)),
      })
      if (!response.ok) {
        setFailure(await readErrorMessage(response, 'Could not track this component.'))
        return
      }
      const body = (await response.json()) as TrackingResponse
      await Promise.all([
        mutate(trackingEndpoint(envId), body, { revalidate: false }),
        mutate(historyEndpoint(envId, changeId)),
      ])
    } catch {
      setFailure('Could not track this component.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">
        Version history is available after you track this component in {envLabel}.
        {tracking && !tracking.enabled ? ` Tracking is off for ${envLabel}; tracking this component turns it on.` : ''}
      </p>
      <div>
        <Button type="button" variant="outline" size="sm" disabled={!tracking || saving} onClick={track}>
          {saving ? 'Tracking…' : 'Track this component'}
        </Button>
      </div>
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The History_Branch commits that changed one component in one Environment,
 * with commit time, Audit_Entry users, and changed files (R12.1). Selecting
 * two versions shows their differences (R12.2). Untracked components get the
 * "Track this component" offer instead (R12.4).
 */
export function VersionHistoryPanel({
  envId,
  envLabel,
  changeId,
}: {
  envId: string
  envLabel: string
  changeId: string
}) {
  const { data, error, isLoading } = useComponentHistory(envId, changeId)
  const [selected, setSelected] = useState<string[]>([])

  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Could not load the version history. {errorText(error)}
      </p>
    )
  }
  if (isLoading || !data) {
    return (
      <p aria-live="polite" className="text-sm text-muted-foreground">
        Loading version history…
      </p>
    )
  }
  if (!data.tracked) return <TrackComponentOffer envId={envId} envLabel={envLabel} changeId={changeId} />
  if (data.versions.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No versions recorded yet. The next Sync of {envLabel} records the first one.
      </p>
    )
  }

  const pair = orderVersions(data.versions, selected)
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">Select two versions to see what changed between them.</p>
      <ul aria-label={`Versions in ${envLabel}`} className="divide-y rounded-md border">
        {data.versions.map((version) => {
          const checkboxId = `version-${envId}-${version.commit}`
          return (
            <li key={version.commit} className="flex items-start gap-3 px-3 py-2">
              <input
                id={checkboxId}
                type="checkbox"
                className="mt-1"
                checked={selected.includes(version.commit)}
                onChange={() => setSelected((current) => toggleVersion(current, version.commit))}
              />
              <label htmlFor={checkboxId} className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm">
                  <span className="font-mono text-xs text-muted-foreground">{shortCommit(version.commit)}</span>{' '}
                  {versionLabel(version)}
                </span>
                {version.files.length > 0 ? (
                  <span className="truncate font-mono text-xs text-muted-foreground">{version.files.join(', ')}</span>
                ) : null}
              </label>
            </li>
          )
        })}
      </ul>
      {pair ? (
        <VersionPairDiff envId={envId} envLabel={envLabel} changeId={changeId} older={pair.older} newer={pair.newer} />
      ) : null}
    </div>
  )
}

/** Version history for each org side of a comparison, one collapsible section per Environment. */
export function VersionHistorySections({
  changeId,
  sides,
}: {
  changeId: string
  sides: ComparisonSide[]
}) {
  const orgSides = sides.filter((side): side is { envId: string; label: string } => side.envId !== null)
  if (orgSides.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      {orgSides.map((side) => (
        <HistoryDisclosure key={side.envId} label={`Version history in ${side.label}`}>
          <VersionHistoryPanel envId={side.envId} envLabel={side.label} changeId={changeId} />
        </HistoryDisclosure>
      ))}
    </div>
  )
}

/** Renders its children only while open, so closed sections fetch nothing. */
function HistoryDisclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="rounded-md border px-3 py-2"
      open={open}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer text-sm font-medium">{label}</summary>
      {open ? <div className="pt-3">{children}</div> : null}
    </details>
  )
}

function ComparisonVersionsBody({
  comparison,
  source,
  target,
}: {
  comparison: ChangeComparison
  source: ComparisonSide
  target: ComparisonSide
}) {
  const changeId = comparison.changeId
  const sourceVersions = useSideVersions(source.envId, changeId)
  const targetVersions = useSideVersions(target.envId, changeId)
  const comparable = comparison.status !== 'could-not-compare'
  return (
    <div className="flex flex-col gap-4">
      {comparable ? (
        <>
          <SideVersionPickers
            changeId={changeId}
            source={source}
            target={target}
            sourceVersions={sourceVersions}
            targetVersions={targetVersions}
          />
          {hasPickedVersion(sourceVersions, targetVersions) ? (
            <PickedVersionDiff
              changeId={changeId}
              comparison={comparison}
              source={source}
              target={target}
              sourceVersions={sourceVersions}
              targetVersions={targetVersions}
            />
          ) : null}
        </>
      ) : null}
      {[source, target]
        .filter((side): side is { envId: string; label: string } => side.envId !== null)
        .map((side) => (
          <section key={side.envId} aria-label={`Version history in ${side.label}`} className="flex flex-col gap-2">
            <h4 className="text-xs font-medium text-muted-foreground">Version history in {side.label}</h4>
            <VersionHistoryPanel envId={side.envId} envLabel={side.label} changeId={changeId} />
          </section>
        ))}
    </div>
  )
}

/**
 * The review screen's per-Change "Version history" section: version pickers
 * for each tracked side, the comparison against the chosen versions, and each
 * org side's version list (R12.1 to R12.4). Nothing is fetched until opened.
 */
export function ComparisonVersionsDisclosure({
  comparison,
  source,
  target,
}: {
  comparison: ChangeComparison
  source: ComparisonSide
  target: ComparisonSide
}) {
  if (source.envId === null && target.envId === null) return null
  return (
    <HistoryDisclosure label="Version history">
      <ComparisonVersionsBody comparison={comparison} source={source} target={target} />
    </HistoryDisclosure>
  )
}
