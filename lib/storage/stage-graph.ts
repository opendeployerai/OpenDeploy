// Pipeline graph fields as both storages write them (pipeline-project-ux-and-
// org-tracking R2.1, R2.6). Shared so MemoryStorage and SqliteStorage store the
// same Stage_Type and Destination_Stage for the same input.

import { fromLinear, isLinear, stageInputGraph, type StageType } from '../pipeline/graph'
import type { NewStage, PipelineStage } from '../pipeline/types'
import { StorageConstraintError } from './errors'

export type StageGraphFields = { stageType: StageType; destinationStageId: string | null }

/**
 * Each new stage's Stage_Type and Destination_Stage id, in input order.
 * `ids[i]` is the id storage assigned to `stages[i]`. Omitted fields default
 * as `NewStage` describes. Throws `pipeline_destination_unknown` when a
 * destination names an Environment that no stage in `stages` has. Graph rules
 * (one production stage, no loops, production type) are checked by the
 * pipeline service, not here.
 */
export function resolveStageGraph(stages: readonly NewStage[], ids: readonly string[]): StageGraphFields[] {
  const idByEnv = new Map<string, string>()
  stages.forEach((stage, i) => idByEnv.set(stage.environmentId, ids[i]))
  return stageInputGraph(stages).map((node) => {
    if (node.destinationStageId === null) return { stageType: node.stageType, destinationStageId: null }
    const destinationStageId = idByEnv.get(node.destinationStageId)
    if (destinationStageId === undefined) {
      throw new StorageConstraintError(
        'pipeline_destination_unknown',
        'A stage promotes into an environment that is not a stage of this pipeline.',
      )
    }
    return { stageType: node.stageType, destinationStageId }
  })
}

/**
 * The graph fields after a reorder, by stage id. A linear pipeline stays
 * linear in the new order, so the new last stage becomes the Production_Stage
 * (R13.9). A branching pipeline keeps its destinations and types; positions
 * only order stages within a diagram column.
 */
export function reorderedStageGraph(
  current: readonly PipelineStage[],
  orderedStageIds: readonly string[],
): Map<string, StageGraphFields> {
  const result = new Map<string, StageGraphFields>()
  if (isLinear(current)) {
    const next = fromLinear(orderedStageIds.map((id, position) => ({ id, position })))
    for (const node of next) result.set(node.id, { stageType: node.stageType, destinationStageId: node.destinationStageId })
  } else {
    for (const stage of current) {
      result.set(stage.id, { stageType: stage.stageType, destinationStageId: stage.destinationStageId })
    }
  }
  return result
}
