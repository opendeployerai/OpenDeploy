import { NextResponse } from 'next/server'

import { currentMode } from '@/lib/agent/api'
import { withApiErrors } from '@/lib/api/errors'
import { getStorage } from '@/lib/storage'
import { readAccess } from '@/mcp/guide-input'

export const runtime = 'nodejs'

/**
 * The Agent_Access_Level of every Environment and Local_Project of the
 * current mode, which Environments are Production_Environments, and the
 * Production_Stage (the stage without a destination) of each project's Pipeline (R24.3). A scope
 * without a stored level reads as `off`.
 */
export async function GET() {
  return withApiErrors(async () => {
    const storage = getStorage()
    const access = await readAccess(storage, currentMode())
    const envById = new Map(access.environments.map((e) => [e.id, e] as const))

    const productionStages: { projectId: string; stageId: string; stageName: string; environmentLabel: string }[] = []
    for (const project of access.projects) {
      const pipeline = await storage.pipelines.get(project.id)
      if (!pipeline || pipeline.stages.length === 0) continue
      // The Production_Stage is the stage without a destination (R2.1), not the last position.
      const last = pipeline.stages.find((s) => s.destinationStageId === null)
      if (!last) continue
      const env = envById.get(last.environmentId)
      if (!env) continue
      productionStages.push({ projectId: project.id, stageId: last.id, stageName: last.envBranch, environmentLabel: env.label })
    }

    return NextResponse.json({
      environments: access.environments.map((e) => ({
        id: e.id,
        label: e.label,
        orgType: e.orgType,
        isProduction: e.orgType === 'production',
        level: e.level,
      })),
      projects: access.projects.map((p) => ({ id: p.id, label: p.label, level: p.level })),
      productionStages,
    })
  })
}
