import { Badge } from '@/components/orgs/shared'
import {
  errorFileEndpoint,
  failedRows,
  STEP_KIND_LABELS,
  STEP_STATUS_LABELS,
  stepStatusTone,
} from '@/lib/data-migration/run-panel-view'
import type { RunStep } from '@/lib/data-migration/types'

/**
 * Run_Step rows with their Plan_Object, kind, status, and the rows processed,
 * succeeded, and failed (R10.1), and an Error_File download for each step that
 * has one (R10.2, R10.3). The file is served with the Host and Origin checks of
 * every `/api` route.
 */
export function RunStepsTable({ runId, steps }: { runId: string; steps: readonly RunStep[] }) {
  if (steps.length === 0) return <p className="text-sm text-muted-foreground">No steps yet.</p>
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Run steps</caption>
        <thead className="bg-muted/50 text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">Object</th>
            <th scope="col" className="px-3 py-2 font-medium">Step</th>
            <th scope="col" className="px-3 py-2 font-medium">Status</th>
            <th scope="col" className="px-3 py-2 text-right font-medium">Processed</th>
            <th scope="col" className="px-3 py-2 text-right font-medium">Succeeded</th>
            <th scope="col" className="px-3 py-2 text-right font-medium">Failed</th>
            <th scope="col" className="px-3 py-2 font-medium">
              <span className="sr-only">Errors</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {steps.map((step) => (
            <tr key={step.id} className="align-top">
              <th scope="row" className="px-3 py-2 font-mono text-xs font-medium">
                {step.object}
              </th>
              <td className="px-3 py-2">{STEP_KIND_LABELS[step.kind]}</td>
              <td className="px-3 py-2">
                <div className="flex flex-col gap-1">
                  <Badge tone={stepStatusTone(step.status)}>{STEP_STATUS_LABELS[step.status]}</Badge>
                  <StepNotes step={step} />
                  {step.errorMessage ? <span className="text-xs text-destructive">{step.errorMessage}</span> : null}
                </div>
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{processed(step).toLocaleString('en-US')}</td>
              <td className="px-3 py-2 text-right tabular-nums">{(step.counts.succeeded ?? 0).toLocaleString('en-US')}</td>
              <td className="px-3 py-2 text-right tabular-nums">{failedRows(step).toLocaleString('en-US')}</td>
              <td className="px-3 py-2">
                {step.errorFile ? (
                  <a
                    href={errorFileEndpoint(runId, step.id)}
                    download
                    className="text-xs whitespace-nowrap text-primary underline-offset-4 hover:underline"
                    aria-label={`Download the error file of the ${STEP_KIND_LABELS[step.kind].toLowerCase()} step of ${step.object}`}
                  >
                    Error file
                  </a>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Export steps report exported rows; every other step reports processed rows. */
function processed(step: RunStep): number {
  return step.kind === 'export' ? (step.counts.exported ?? 0) : (step.counts.processed ?? 0)
}

function StepNotes({ step }: { step: RunStep }) {
  const { counts } = step
  const notes: string[] = []
  if (counts.skipped) notes.push(`${counts.skipped.toLocaleString('en-US')} skipped as already migrated`)
  if (counts.unprocessed) notes.push(`${counts.unprocessed.toLocaleString('en-US')} unprocessed`)
  if (counts.unmapped) notes.push(`${counts.unmapped.toLocaleString('en-US')} unmapped`)
  if (counts.lookupBlanked) notes.push(`${counts.lookupBlanked.toLocaleString('en-US')} lookups left blank`)
  if (counts.alreadyDeleted) notes.push(`${counts.alreadyDeleted.toLocaleString('en-US')} already deleted`)
  if (counts.updated) notes.push(`${counts.updated.toLocaleString('en-US')} updated records kept`)
  if (notes.length === 0) return null
  return <span className="text-xs text-muted-foreground">{notes.join(' · ')}</span>
}
