import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { availabilityBadge, versionControlBadge } from '@/lib/projects/projects-view'
import type { LocalProjectView } from '@/lib/projects/registry'
import { cn } from '@/lib/utils'

const PROJECTS_PATH = '/projects'

export type ProjectHeaderProps = {
  project: LocalProjectView | null
  /** The checked-out branch. `null` while unknown or detached; ignored while Version_Control is off. */
  currentBranch: string | null
  isRetrieving: boolean
  onRetrieve: () => void
}

/** Label, Project_Root, availability and Version_Control badges, branch chip, and Retrieve (R3.1). */
export function ProjectHeader({ project, currentBranch, isRetrieving, onRetrieve }: ProjectHeaderProps) {
  const badge = project ? availabilityBadge(project.availability) : null
  const showBranch = Boolean(project?.versionControl && currentBranch)

  return (
    <header className="border-b">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-6 py-6 md:px-10">
        <Link
          href={PROJECTS_PATH}
          className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          ← All projects
        </Link>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="truncate text-xl font-semibold tracking-tight">{project?.label ?? 'Project'}</h1>
            {project ? (
              <p className="truncate font-mono text-xs text-muted-foreground" title={project.root}>
                {project.root}
              </p>
            ) : null}
          </div>
          {project && badge ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                data-slot="availability-badge"
                className={cn(
                  'rounded-md border px-2 py-0.5 font-medium',
                  badge.available ? 'text-muted-foreground' : 'border-destructive/40 text-destructive',
                )}
              >
                {badge.text}
              </span>
              <span data-slot="vc-badge" className="rounded-md border px-2 py-0.5 text-muted-foreground">
                {versionControlBadge(project.versionControl)}
              </span>
              {showBranch ? (
                <span
                  data-slot="branch-chip"
                  className="max-w-48 truncate rounded-md bg-muted px-2 py-0.5 font-mono"
                  title={`Current branch: ${currentBranch}`}
                >
                  <span className="sr-only">Current branch: </span>
                  {currentBranch}
                </span>
              ) : null}
              <Button size="sm" disabled={!badge.available || isRetrieving} onClick={onRetrieve}>
                {isRetrieving ? 'Retrieving…' : 'Retrieve'}
              </Button>
            </div>
          ) : null}
        </div>
        {badge?.hint ? (
          <p className="text-sm text-destructive">
            {badge.hint} Its files are not touched. Restore the folder or remove the project.
          </p>
        ) : null}
      </div>
    </header>
  )
}
