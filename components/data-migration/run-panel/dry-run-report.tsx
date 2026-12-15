import { Badge } from '@/components/orgs/shared'
import { EXCLUDED_FIELD_LABELS, plural } from '@/lib/data-migration/run-panel-view'
import type { DryRunReport as DryRunReportData } from '@/lib/data-migration/types'

/**
 * What a Migration_Run of the plan would do: per Plan_Object counts and
 * excluded fields (R6.2), the totals (R6.3), and the problems found with their
 * object and field (R6.4).
 */
export function DryRunReport({ report }: { report: DryRunReportData }) {
  const blocking = report.problems.filter((problem) => problem.blocking)
  const other = report.problems.filter((problem) => !problem.blocking)
  return (
    <section aria-label="Dry run report" className="flex flex-col gap-3">
      <p className="text-sm">
        A run would load <strong>{plural(report.totalRows, 'row')}</strong> with{' '}
        <strong>{plural(report.loadJobs, 'Load_Job')}</strong>.
      </p>

      {report.problems.length > 0 ? (
        <div className="flex flex-col gap-2" data-slot="dry-run-problems">
          {blocking.length > 0 ? <ProblemList title="Problems that would stop a run" tone="destructive" problems={blocking} /> : null}
          {other.length > 0 ? <ProblemList title="Rows that would fail or change" tone="warning" problems={other} /> : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">The dry run found no problems.</p>
      )}

      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Dry run results per object</caption>
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">Object</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Exported</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Skipped</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Would load</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Would fail</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Lookups left blank</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Lookups failing</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Load_Jobs</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {report.objects.map((object) => (
              <tr key={object.object} className="align-top">
                <th scope="row" className="px-3 py-2 font-mono text-xs font-medium">
                  <div className="flex flex-col gap-1">
                    <span>{object.object}</span>
                    {object.deferredFields.length > 0 ? (
                      <span className="font-sans font-normal text-muted-foreground">
                        Deferred: {object.deferredFields.join(', ')}
                      </span>
                    ) : null}
                    {object.excludedFields.length > 0 ? (
                      <ul aria-label={`Fields of ${object.object} left out of the load`} className="flex flex-col gap-0.5 font-sans font-normal">
                        {object.excludedFields.map((field) => (
                          <li key={field.field} className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                            <span className="font-mono">{field.field}</span>
                            <Badge tone={field.status === 'incompatible' ? 'warning' : 'neutral'}>
                              {EXCLUDED_FIELD_LABELS[field.status]}
                            </Badge>
                            <span>{field.reason}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </th>
                <Num value={object.exported} />
                <Num value={object.skipped} />
                <Num value={object.wouldLoad} />
                <Num value={object.wouldFail} />
                <Num value={object.lookupBlanked} />
                <Num value={object.lookupFailed} />
                <Num value={object.loadJobs} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Num({ value }: { value: number }) {
  return <td className="px-3 py-2 text-right tabular-nums">{value.toLocaleString('en-US')}</td>
}

function ProblemList({
  title,
  tone,
  problems,
}: {
  title: string
  tone: 'destructive' | 'warning'
  problems: DryRunReportData['problems']
}) {
  return (
    <div
      role={tone === 'destructive' ? 'alert' : undefined}
      className={
        tone === 'destructive'
          ? 'rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm'
          : 'rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm'
      }
    >
      <p className="font-medium">{title}</p>
      <ul className="mt-1 flex list-disc flex-col gap-1 pl-5">
        {problems.map((problem, index) => (
          <li key={index}>
            {problem.object ? (
              <span className="font-mono text-xs">
                {problem.object}
                {problem.field ? `.${problem.field}` : ''}
              </span>
            ) : null}
            {problem.object ? ': ' : null}
            {problem.message}
            {problem.rows !== null ? <span className="text-muted-foreground"> ({plural(problem.rows, 'row')})</span> : null}
          </li>
        ))}
      </ul>
    </div>
  )
}
