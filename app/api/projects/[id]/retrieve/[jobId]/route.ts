import { NextResponse } from 'next/server'

import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getConfig } from '@/lib/config'
import { getProjectRetrieveService } from '@/lib/projects/retrieve'
import { toRetrieveJobView, visibleJob } from '@/lib/projects/retrieve-job-view'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; jobId: string }>
}

/**
 * One Retrieve_Job of the project in the current org source mode (R1.1).
 * Unknown ids, another project's jobs, and the other mode's jobs answer 404 (R1.2).
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id, jobId } = await params
  return withApiErrors(async () => {
    const job = visibleJob(getProjectRetrieveService().getJob(jobId), id, getConfig().orgSource)
    if (!job) return jsonError(404, 'job_not_found', 'That retrieve was not found.')
    return NextResponse.json({ job: toRetrieveJobView(job) })
  })
}
