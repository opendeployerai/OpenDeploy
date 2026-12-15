'use client'

import { formatTimestamp } from '@/lib/deployment-types'
import {
  isActiveOperation,
  operationResultView,
  type OrgOperationJson,
} from '@/lib/orgs/operations-view'
import { ErrorNotice, SectionHeader } from './shared'
import { OperationResult, OperationStatusLine, startConflictRerun } from './source-dialogs'
import { useOrgOperations, useReloadOperations } from './use-orgs-data'

/**
 * Operations: every Org_Operation of the current mode, newest first (R12.3).
 * The list is read every 3 s while any row is pending or running.
 */
export function OperationsSection() {
  const operations = useOrgOperations()
  const reloadOperations = useReloadOperations()

  async function rerun(operation: OrgOperationJson) {
    await startConflictRerun(operation)
    await reloadOperations()
  }

  return (
    <section aria-labelledby="org-operations-heading" className="flex flex-col gap-3">
      <SectionHeader
        id="org-operations-heading"
        title="Operations"
        description="Scratch org, push, pull, test, and sandbox actions, newest first. They keep running when you leave this page."
      />
      {operations.error ? <ErrorNotice error={operations.error} fallback="Could not load the operations." /> : null}
      {operations.isLoading && !operations.data ? (
        <p className="text-sm text-muted-foreground">Loading operations…</p>
      ) : null}
      {operations.data ? <OperationsList operations={operations.data.operations} onRerun={rerun} /> : null}
    </section>
  )
}

/** The Org_Operations in the order the server sent them (newest first, R12.3). */
export function OperationsList({
  operations,
  onRerun,
}: {
  operations: readonly OrgOperationJson[]
  onRerun?: (operation: OrgOperationJson) => Promise<void>
}) {
  if (operations.length === 0) {
    return <p className="text-sm text-muted-foreground">No org operations yet.</p>
  }
  return (
    <ul className="divide-y rounded-lg border">
      {operations.map((operation) => (
        <OperationRow key={operation.id} operation={operation} onRerun={onRerun} />
      ))}
    </ul>
  )
}

function OperationRow({
  operation,
  onRerun,
}: {
  operation: OrgOperationJson
  onRerun?: (operation: OrgOperationJson) => Promise<void>
}) {
  const hasResult = operationResultView(operation).kind !== 'none'
  const active = isActiveOperation(operation)
  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <OperationStatusLine operation={operation} />
        <span className="text-xs text-muted-foreground">
          Started <time dateTime={operation.startedAt}>{formatTimestamp(operation.startedAt)}</time>
          {operation.finishedAt ? (
            <>
              {' · '}Finished <time dateTime={operation.finishedAt}>{formatTimestamp(operation.finishedAt)}</time>
            </>
          ) : null}
          {operation.actor === 'agent' ? ' · by an agent' : null}
        </span>
      </div>
      {hasResult ? (
        <details className="text-sm" open={operation.status === 'failed' ? true : undefined}>
          <summary className="cursor-pointer text-xs text-muted-foreground select-none">Details</summary>
          <div className="pt-2">
            <OperationResult operation={operation} onRerun={onRerun} />
          </div>
        </details>
      ) : !active && operation.errorMessage ? (
        <p className={operation.status === 'failed' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
          {operation.errorMessage}
        </p>
      ) : null}
    </li>
  )
}
