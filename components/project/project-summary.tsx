import { formatTimestamp } from '@/lib/projects/project-detail-view'
import type { ProjectDetailResponse } from '@/components/project/project-detail-types'

export type ProjectSummaryProps = {
  packageDirectories: ProjectDetailResponse['packageDirectories']
  lastRetrieve: ProjectDetailResponse['lastRetrieve']
  isRetrieving: boolean
}

/**
 * Package_Directories and the last Project_Retrieve (R3.4). The page places it in a right column
 * at `lg` and wider, and above the tabs below that.
 */
export function ProjectSummary({ packageDirectories, lastRetrieve, isRetrieving }: ProjectSummaryProps) {
  return (
    <aside aria-label="Project summary" className="flex flex-col gap-6 rounded-lg border p-4">
      <section aria-labelledby="package-dirs-heading" className="flex flex-col gap-2">
        <h2 id="package-dirs-heading" className="text-sm font-semibold">
          Package directories
        </h2>
        {packageDirectories.length === 0 ? (
          <p className="text-sm text-muted-foreground">No package directories are available.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {packageDirectories.map((directory) => (
              <li key={directory.path} className="flex items-center justify-between gap-3">
                <span className="truncate font-mono text-xs" title={directory.path}>
                  {directory.path}
                </span>
                {directory.default ? <span className="shrink-0 text-xs text-muted-foreground">Default</span> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="last-retrieve-heading" className="flex flex-col gap-2">
        <h2 id="last-retrieve-heading" className="text-sm font-semibold">
          Last retrieve
        </h2>
        {lastRetrieve ? (
          <p className="text-sm text-muted-foreground">
            From {lastRetrieve.sourceLabel} on {formatTimestamp(lastRetrieve.finishedAt)}.{' '}
            {lastRetrieve.componentIds.length} {lastRetrieve.componentIds.length === 1 ? 'component' : 'components'},{' '}
            {lastRetrieve.fileCount} {lastRetrieve.fileCount === 1 ? 'file' : 'files'}.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing has been retrieved into this project yet.</p>
        )}
        {isRetrieving ? (
          <p role="status" className="text-sm text-muted-foreground">
            Retrieve started. This page updates when it finishes.
          </p>
        ) : null}
      </section>
    </aside>
  )
}
