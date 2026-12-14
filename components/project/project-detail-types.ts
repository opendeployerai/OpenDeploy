import type { LocalProjectView } from '@/lib/projects/registry'

/** The `GET /api/projects/[id]` response. */
export type ProjectDetailResponse = {
  project: LocalProjectView
  packageDirectories: { path: string; default: boolean }[]
  lastRetrieve: {
    sourceEnvId: string
    sourceLabel: string
    componentIds: string[]
    fileCount: number
    finishedAt: string
  } | null
}
