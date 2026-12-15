'use client'

import Link from 'next/link'
import { useState } from 'react'
import { Download } from 'lucide-react'
import { Badge, ErrorNotice } from '@/components/orgs/shared'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  COMPARISON_CATEGORY_LABELS,
  COMPARISON_CATEGORY_ORDER,
  COMPARISON_STATUS_LABELS,
  comparisonExportEndpoint,
  isActiveComparisonStatus,
  matchKeyLabel,
} from '@/lib/data-migration/compare-view'
import { DATA_PATH, dataScreenState } from '@/lib/data-migration/screen-view'
import type { ComparisonDifferencePage, ComparisonView } from '@/lib/data-migration/service-comparisons'
import type { ComparisonStatus, MigrationRun } from '@/lib/data-migration/types'
import { CopyMissingDialog } from './copy-missing-dialog'
import { useComparison } from './use-comparisons'

const STATUS_TONES: Record<ComparisonStatus, 'neutral' | 'primary' | 'warning' | 'destructive'> = {
  pending: 'primary',
  running: 'primary',
  succeeded: 'neutral',
  failed: 'destructive',
  canceled: 'neutral',
}

/**
 * One Data_Comparison, read with `GET /api/data/comparisons/[id]` and read
 * again every 2 s while it runs: category counts per object, a paged list of
 * different records with source and target values (R15.12), the CSV export
 * (R15.13), and "Copy missing records" (R16.1).
 */
export function ComparisonResult({ comparisonId, onRunsChanged }: { comparisonId: string; onRunsChanged: () => void }) {
  const [object, setObject] = useState<string | null>(null)
  const [offset, setOffset] = useState(0)
  const [copyOpen, setCopyOpen] = useState(false)
  const [copyRun, setCopyRun] = useState<MigrationRun | null>(null)
  const query = useComparison(comparisonId, object, offset)
  const view = query.data ?? null

  if (query.error && !view) return <ErrorNotice error={query.error} fallback="Could not load the data comparison." />
  if (!view) return <p className="text-sm text-muted-foreground">Loading comparison…</p>

  return (
    <>
      <ComparisonDetails
        view={view}
        onSelectObject={(next) => {
          setObject(next)
          setOffset(0)
        }}
        onPage={setOffset}
        onCopy={() => setCopyOpen(true)}
        copyRun={copyRun}
      />
      <CopyMissingDialog
        open={copyOpen}
        onOpenChange={setCopyOpen}
        comparisonId={view.comparison.id}
        count={view.onlyInSourceTotal}
        sourceLabel={view.sourceLabel}
        targetLabel={view.targetLabel}
        requiresTypedLabel={view.requiresTypedLabel}
        onStarted={(run) => {
          setCopyRun(run)
          onRunsChanged()
        }}
      />
    </>
  )
}

/** What `ComparisonResult` shows for a loaded comparison. Has no hooks, so it can be rendered in tests. */
export function ComparisonDetails({
  view,
  onSelectObject,
  onPage,
  onCopy,
  copyRun,
}: {
  view: ComparisonView
  onSelectObject: (object: string) => void
  onPage: (offset: number) => void
  onCopy: () => void
  /** The run "Copy missing records" started, or `null`. */
  copyRun: MigrationRun | null
}) {
  const { comparison } = view
  const active = isActiveComparisonStatus(comparison.status)
  const finished = comparison.status === 'succeeded'
  const stale = finished && comparison.planId !== null && view.onlyInSourceTotal > 0 && !view.canCopyMissing

  return (
    <section aria-labelledby="comparison-result-heading" className="flex flex-col gap-4" data-slot="comparison-result">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h3 id="comparison-result-heading" className="flex items-center gap-2 text-sm font-medium">
            {view.sourceLabel ?? 'Removed environment'} → {view.targetLabel ?? 'Removed environment'}
            <Badge tone={STATUS_TONES[comparison.status]}>{COMPARISON_STATUS_LABELS[comparison.status]}</Badge>
          </h3>
          <p className="text-xs text-muted-foreground">
            Started <time dateTime={comparison.startedAt}>{new Date(comparison.startedAt).toLocaleString()}</time>
            {comparison.finishedAt ? (
              <>
                {' '}
                · finished <time dateTime={comparison.finishedAt}>{new Date(comparison.finishedAt).toLocaleString()}</time>
              </>
            ) : null}
          </p>
          <ul className="text-xs text-muted-foreground">
            {comparison.spec.objects.map((spec) => (
              <li key={spec.object}>
                <span className="font-mono">{spec.object}</span>: matched on {matchKeyLabel(spec.matchKey)},{' '}
                {spec.comparedFields.length} {spec.comparedFields.length === 1 ? 'field' : 'fields'} compared
              </li>
            ))}
          </ul>
        </div>
        {finished ? (
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={comparisonExportEndpoint(comparison.id)}
              download
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Download aria-hidden />
              Export CSV
            </a>
            {view.canCopyMissing ? (
              <Button size="sm" onClick={onCopy}>
                Copy missing records
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {active ? (
        <p className="text-sm text-muted-foreground" role="status">
          Comparing records ({comparison.stage})… This page updates on its own.
        </p>
      ) : null}
      {comparison.status === 'failed' ? (
        <ErrorNotice error={null} fallback={comparison.errorMessage ?? 'The data comparison failed.'} />
      ) : null}
      {stale ? (
        <p className="text-sm text-muted-foreground" role="status">
          This comparison finished more than 24 hours ago. Run a new comparison to copy the missing records.
        </p>
      ) : null}
      {copyRun ? (
        <p className="rounded-md border border-primary/40 bg-primary/5 p-3 text-sm" role="status">
          Copying the missing records.{' '}
          {copyRun.planId ? (
            <Link
              href={`${DATA_PATH}${dataScreenState.serialize({ tab: 'runs', planId: copyRun.planId })}`}
              className="text-primary underline underline-offset-4"
            >
              Follow the run
            </Link>
          ) : null}
        </p>
      ) : null}

      {comparison.counts ? (
        <CategoryCounts
          counts={comparison.counts}
          selected={view.differences?.object ?? null}
          onSelect={onSelectObject}
        />
      ) : null}
      {view.differences ? <DifferencesList page={view.differences} onPage={onPage} /> : null}
    </section>
  )
}

/** Record keys per Comparison_Category, one row per object (R15.12). */
export function CategoryCounts({
  counts,
  selected,
  onSelect,
}: {
  counts: NonNullable<ComparisonView['comparison']['counts']>
  selected: string | null
  onSelect: (object: string) => void
}) {
  const objects = Object.keys(counts)
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <caption className="sr-only">Record keys per category</caption>
        <thead className="bg-muted/50 text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-2 text-left font-medium">
              Object
            </th>
            {COMPARISON_CATEGORY_ORDER.map((category) => (
              <th key={category} scope="col" className="px-3 py-2 text-right font-medium">
                {COMPARISON_CATEGORY_LABELS[category]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {objects.map((object) => (
            <tr key={object} className="border-t" aria-current={object === selected ? 'true' : undefined}>
              <th scope="row" className="px-3 py-2 text-left font-normal">
                <button
                  type="button"
                  onClick={() => onSelect(object)}
                  className="font-mono text-xs underline-offset-4 hover:underline"
                  aria-label={`Show differences of ${object}`}
                >
                  {object}
                </button>
              </th>
              {COMPARISON_CATEGORY_ORDER.map((category) => (
                <td key={category} className="px-3 py-2 text-right tabular-nums">
                  {(counts[object]?.[category] ?? 0).toLocaleString()}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** One page of different records of one object, with the differing fields' source and target values (R15.12). */
export function DifferencesList({ page, onPage }: { page: ComparisonDifferencePage; onPage: (offset: number) => void }) {
  const first = page.items.length === 0 ? 0 : page.offset + 1
  const last = page.offset + page.items.length
  return (
    <div className="flex flex-col gap-2" data-slot="differences">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">
          Different records in <span className="font-mono">{page.object}</span>
        </h4>
        {page.items.length > 0 || page.offset > 0 ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>
              {first}–{last}
            </span>
            <Button
              size="xs"
              variant="outline"
              disabled={page.offset === 0}
              onClick={() => onPage(Math.max(0, page.offset - page.limit))}
            >
              Previous
            </Button>
            <Button size="xs" variant="outline" disabled={!page.hasMore} onClick={() => onPage(page.offset + page.limit)}>
              Next
            </Button>
          </div>
        ) : null}
      </div>
      {page.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No different records{page.offset > 0 ? ' on this page' : ''}.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {page.items.map((item) => (
            <li key={item.key} className="rounded-md border">
              <p className="border-b bg-muted/30 px-3 py-1.5 font-mono text-xs text-muted-foreground">
                Source {item.sourceId} · Target {item.targetId}
              </p>
              <table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-3 py-1 text-left font-medium">
                      Field
                    </th>
                    <th scope="col" className="px-3 py-1 text-left font-medium">
                      Source value
                    </th>
                    <th scope="col" className="px-3 py-1 text-left font-medium">
                      Target value
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {item.fields.map((diff) => (
                    <tr key={diff.field} className="border-t align-top">
                      <th scope="row" className="px-3 py-1 text-left font-mono text-xs font-normal">
                        {diff.field}
                      </th>
                      <td className="px-3 py-1 break-all">{diff.source === '' ? <Blank /> : diff.source}</td>
                      <td className="px-3 py-1 break-all">{diff.target === '' ? <Blank /> : diff.target}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Blank() {
  return <span className="text-muted-foreground italic">blank</span>
}
