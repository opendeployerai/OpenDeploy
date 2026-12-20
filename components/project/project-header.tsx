import Link from 'next/link'
import { Download, FolderOpen, GitBranch, Workflow } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { StatusPill } from '@/components/ui/status-pill'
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
  /** Where the Pipeline action goes (the Pipeline tab). Shown only while Version_Control is on (R3.3). */
  pipelineHref?: string
}

/**
 * Label, Project_Root, branch, availability and Version_Control pills, and the Retrieve and
 * Pipeline actions (R3.1, R3.2, R3.3). The unavailable reason and hint are in the overview strip (R3.8).
 */
export function ProjectHeader({ project, currentBranch, isRetrieving, onRetrieve, pipelineHref }: ProjectHeaderProps) {
  const badge = project ? availabilityBadge(project.availability) : null
  const showBranch = Boolean(project?.versionControl && currentBranch)
  const unavailable = badge ? !badge.available : true

  return (
    <header className="border-b">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-6 py-6 md:px-10">
        <Link
          href={PROJECTS_PATH}
          className="w-fit rounded-sm text-sm text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          ← All projects
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-xl font-semibold tracking-tight">{project?.label ?? 'Project'}</h1>
              {project && badge ? (
                <>
                  <StatusPill data-slot="availability-badge" tone={badge.available ? 'success' : 'danger'} dot>
                    {badge.text}
                  </StatusPill>
                  <StatusPill data-slot="vc-badge" tone={project.versionControl ? 'info' : 'neutral'} icon={GitBranch}>
                    {versionControlBadge(project.versionControl)}
                  </StatusPill>
                </>
              ) : null}
            </div>
            {project ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span className="flex min-w-0 items-center gap-1">
                  <FolderOpen aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="truncate font-mono" title={project.root}>
                    {project.root}
                  </span>
                </span>
                {showBranch ? (
                  <span
                    data-slot="branch-chip"
                    className="flex max-w-48 min-w-0 items-center gap-1 font-mono"
                    title={`Current branch: ${currentBranch}`}
                  >
                    <GitBranch aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="sr-only">Current branch: </span>
                    <span className="truncate">{currentBranch}</span>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          {project && badge ? (
            <div className="flex flex-wrap items-center gap-2">
              {project.versionControl && pipelineHref ? (
                <Link
                  href={pipelineHref}
                  data-slot="pipeline-action"
                  className={cn(buttonVariants({ variant: 'outline' }))}
                >
                  <Workflow aria-hidden="true" />
                  Pipeline
                </Link>
              ) : null}
              {/*
                While a retrieve runs the button stays focusable (aria-disabled) so the
                Retrieve_Panel can return focus to it (R2.16); an unavailable project
                disables it natively.
              */}
              <Button
                data-slot="retrieve-action"
                disabled={unavailable || isRetrieving}
                focusableWhenDisabled={!unavailable && isRetrieving}
                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                onClick={() => {
                  if (!unavailable && !isRetrieving) onRetrieve()
                }}
              >
                <Download aria-hidden="true" />
                {isRetrieving ? 'Retrieving…' : 'Retrieve'}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  )
}
