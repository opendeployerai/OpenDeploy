'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { ErrorNotice } from '@/components/orgs/shared'
import {
  plural,
  rollbackEndpoint,
  typedLabelBody,
  updatedRecordsNotice,
  type RollbackPreview,
} from '@/lib/data-migration/run-panel-view'
import { requestDataJson } from '@/lib/data-migration/screen-view'
import type { MigrationRun } from '@/lib/data-migration/types'
import { ConfirmActionDialog } from './confirm-action-dialog'

function fetchPreview(url: string): Promise<RollbackPreview> {
  return requestDataJson<RollbackPreview>(url, {}, 'Could not load the rollback preview.')
}

/**
 * The Rollback confirmation: per Plan_Object, the records the run and its
 * Retry_Runs inserted (to be deleted) and the records they updated (R12.1),
 * the notice that updated records keep their migrated values (R12.3), and the
 * typed label for a Production_Environment target (R13.2). Expired Rollback
 * data comes back as an error from the preview (R12.7).
 */
export function RollbackDialog({
  runId,
  onStarted,
  onClose,
}: {
  runId: string
  onStarted: (run: MigrationRun) => void
  onClose: () => void
}) {
  const preview = useSWR<RollbackPreview>(rollbackEndpoint(runId), fetchPreview, { revalidateOnFocus: false })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const data = preview.data ?? null
  const requiredLabel = data?.requiresTypedLabel ? (data.targetLabel ?? '') : null

  async function confirm(typedLabel: string | null) {
    setBusy(true)
    setError(null)
    try {
      const run = await requestDataJson<MigrationRun>(
        rollbackEndpoint(runId),
        { method: 'POST', body: JSON.stringify(typedLabelBody(typedLabel)) },
        'Could not start the rollback.',
      )
      onStarted(run)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfirmActionDialog
      title="Roll back this run?"
      description={
        data
          ? `This deletes the records that the run and its retries inserted in ${data.targetLabel ?? 'the target org'}, in reverse load order.`
          : 'Reading which records the rollback would delete…'
      }
      requiredLabel={requiredLabel}
      confirmText="Roll back"
      busyText="Starting rollback…"
      busy={busy}
      error={error}
      errorFallback="Could not start the rollback."
      confirmDisabled={!data || data.insertedTotal === 0 || requiredLabel === ''}
      onConfirm={(typed) => void confirm(typed)}
      onClose={onClose}
    >
      {preview.error ? <ErrorNotice error={preview.error} fallback="Could not load the rollback preview." /> : null}
      {preview.isLoading ? <p className="text-sm text-muted-foreground">Loading rollback preview…</p> : null}
      {data ? <RollbackPreviewTable preview={data} /> : null}
    </ConfirmActionDialog>
  )
}

export function RollbackPreviewTable({ preview }: { preview: RollbackPreview }) {
  return (
    <div className="flex flex-col gap-2" data-slot="rollback-preview">
      {preview.objects.length > 0 ? (
        <div className="max-h-64 overflow-auto rounded-lg border">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Records per object</caption>
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Object</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Inserted, to delete</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Updated, kept</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {preview.objects.map((object) => (
                <tr key={object.object}>
                  <th scope="row" className="px-3 py-2 font-mono text-xs font-medium">
                    {object.object}
                  </th>
                  <td className="px-3 py-2 text-right tabular-nums">{object.inserted.toLocaleString('en-US')}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{object.updated.toLocaleString('en-US')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="text-sm">
        {preview.insertedTotal === 0
          ? 'The run and its retries inserted no records, so there is nothing to delete.'
          : `${plural(preview.insertedTotal, 'record')} will be deleted.`}
      </p>
      <p className="rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs" data-slot="updated-notice">
        {updatedRecordsNotice(preview.updatedTotal)}
      </p>
    </div>
  )
}
