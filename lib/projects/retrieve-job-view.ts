import type { OrgSourceMode } from '@/lib/storage'
import type { ProjectRetrieveJob, ProjectRetrieveSelection, RetrieveJobStatus } from './retrieve'

/**
 * What the browser sees of a Retrieve_Job (R1.1). Never includes the written
 * file list or the raw CLI error; `message` is already redacted by the service.
 */
export type RetrieveJobView = {
  id: string
  status: RetrieveJobStatus
  startedAt: string
  finishedAt: string | null
  sourceEnvId: string
  sourceLabel: string
  selection: ProjectRetrieveSelection
  /** `changeIds.length` or `metadataTypes.length`; 1 for a manifest. */
  selectedCount: number
  /** `componentIds.length`. */
  componentCount: number
  /** `files.length`. */
  fileCount: number
  message: string | null
  filesUnchanged: boolean
}

function selectedCount(selection: ProjectRetrieveSelection): number {
  switch (selection.kind) {
    case 'changes':
      return selection.changeIds.length
    case 'types':
      return selection.metadataTypes.length
    case 'manifest':
      return 1
  }
}

function copySelection(selection: ProjectRetrieveSelection): ProjectRetrieveSelection {
  switch (selection.kind) {
    case 'changes':
      return { kind: 'changes', changeIds: [...selection.changeIds] }
    case 'types':
      return { kind: 'types', metadataTypes: [...selection.metadataTypes] }
    case 'manifest':
      return { kind: 'manifest', manifestPath: selection.manifestPath }
  }
}

/** The browser view of a job (R1.1). */
export function toRetrieveJobView(job: ProjectRetrieveJob): RetrieveJobView {
  return {
    id: job.id,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    sourceEnvId: job.sourceEnvId,
    sourceLabel: job.sourceLabel,
    selection: copySelection(job.selection),
    selectedCount: selectedCount(job.selection),
    componentCount: job.componentIds.length,
    fileCount: job.files.length,
    message: job.message,
    filesUnchanged: job.filesUnchanged,
  }
}

/** The job when it belongs to this project and mode; otherwise null (R1.2). */
export function visibleJob(
  job: ProjectRetrieveJob | null,
  projectId: string,
  mode: OrgSourceMode,
): ProjectRetrieveJob | null {
  if (!job) return null
  return job.projectId === projectId && job.mode === mode ? job : null
}
