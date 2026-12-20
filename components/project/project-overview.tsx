'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { ProjectDetailResponse } from '@/components/project/project-detail-types'
import type { LocalChangesResult } from '@/lib/projects/local-changes'
import { countByClass, formatRelativeTime, formatTimestamp } from '@/lib/projects/project-detail-view'
import { availabilityBadge } from '@/lib/projects/projects-view'
import type { LocalProjectView } from '@/lib/projects/registry'

export type ProjectOverviewProps = {
  project: LocalProjectView
  packageDirectories: ProjectDetailResponse['packageDirectories']
  lastRetrieve: ProjectDetailResponse['lastRetrieve']
  /** The Local_Changes result, or `null` while it loads or cannot be read. */
  changes: LocalChangesResult | null
  /** The address of the Local changes tab. */
  changesHref: string
}

/** The recovery hint shown with the unavailable reason (R3.8). */
export const UNAVAILABLE_RECOVERY_HINT = 'Its files are not touched. Restore the folder or remove the project.'

const MINUTE_MS = 60_000

/** The current time, updated each minute so relative times stay current. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

const CELL = 'flex min-w-0 flex-col gap-1 p-4'
const LABEL = 'text-xs font-medium text-muted-foreground'

/**
 * The overview strip under the Project_Header: Package_Directories, last retrieve, and
 * Local_Changes count (R3.4). Three cells from `sm`, stacked below (R3.13). While the
 * project is unavailable it shows the reason and recovery hint instead (R3.8).
 */
export function ProjectOverview({ project, packageDirectories, lastRetrieve, changes, changesHref }: ProjectOverviewProps) {
  const now = useNow()
  const badge = availabilityBadge(project.availability)

  if (!badge.available) {
    return (
      <section
        aria-label="Project overview"
        data-slot="project-overview"
        className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive"
      >
        <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <p>
          {badge.hint} {UNAVAILABLE_RECOVERY_HINT}
        </p>
      </section>
    )
  }

  const defaultDir = packageDirectories.find((d) => d.default) ?? packageDirectories[0] ?? null
  const others = packageDirectories.filter((d) => d !== defaultDir)

  return (
    <section
      aria-label="Project overview"
      data-slot="project-overview"
      className="grid divide-y rounded-lg border sm:grid-cols-3 sm:divide-x sm:divide-y-0"
    >
      <div className={CELL} data-slot="overview-package-dirs">
        <h2 className={LABEL}>Package directories</h2>
        {defaultDir ? (
          <p className="flex min-w-0 items-baseline gap-2 text-sm">
            <span className="truncate font-mono" title={defaultDir.path}>
              {defaultDir.path}
            </span>
            {others.length > 0 ? (
              <span className="shrink-0 text-xs text-muted-foreground" title={others.map((d) => d.path).join('\n')}>
                +{others.length} more
                <span className="sr-only">: {others.map((d) => d.path).join(', ')}</span>
              </span>
            ) : null}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">None</p>
        )}
      </div>

      <div className={CELL} data-slot="overview-last-retrieve">
        <h2 className={LABEL}>Last retrieve</h2>
        {lastRetrieve ? (
          <p className="truncate text-sm">
            {lastRetrieve.sourceLabel}{' '}
            <time
              dateTime={lastRetrieve.finishedAt}
              title={formatTimestamp(lastRetrieve.finishedAt)}
              className="text-muted-foreground"
            >
              {formatRelativeTime(lastRetrieve.finishedAt, now)}
            </time>
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">Never</p>
        )}
      </div>

      <div className={CELL} data-slot="overview-local-changes">
        <h2 className={LABEL}>Local changes</h2>
        <LocalChangesCell changes={changes} changesHref={changesHref} />
      </div>
    </section>
  )
}

function LocalChangesCell({ changes, changesHref }: { changes: LocalChangesResult | null; changesHref: string }) {
  if (!changes) return <p className="text-sm text-muted-foreground">—</p>
  if (changes.status === 'no_baseline') return <p className="text-sm text-muted-foreground">No baseline yet</p>
  if (changes.status !== 'ok') return <p className="text-sm text-muted-foreground">Not available</p>

  const counts = countByClass(changes.changes)
  const total = changes.changes.length
  return (
    <Link
      href={changesHref}
      className="w-fit rounded-sm text-sm underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="font-medium">
        {total} {total === 1 ? 'component' : 'components'}
      </span>{' '}
      <span className="text-muted-foreground">
        ({counts.added} added, {counts.modified} modified, {counts.deleted} deleted)
      </span>
    </Link>
  )
}
