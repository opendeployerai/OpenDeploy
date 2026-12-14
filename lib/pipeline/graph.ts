// Pipeline graph (design "Pipeline graph", R2.3 to R2.8).
//
// A Pipeline is a tree of stages. Each stage names its Destination_Stage, the
// stage it promotes into, and only the Production_Stage has none. Higher_Stages
// of a stage are the stages reached by following destinations from it; its
// Lower_Stages are the stages that reach it. These functions are pure so the
// setup screen, `pipelines.save`, the migration, and promotion code share one
// definition.

export type StageType = 'build' | 'test' | 'production'

export type StageNode = { id: string; position: number; destinationStageId: string | null; stageType: StageType }

export type GraphIssue =
  | { kind: 'production_count'; count: number } // R2.3
  | { kind: 'loop'; stageIds: string[] } // R2.4
  | { kind: 'production_type'; stageId: string } // R2.5
  | { kind: 'unknown_destination'; stageId: string }

function byPosition(a: { position: number; id: string }, b: { position: number; id: string }): number {
  if (a.position !== b.position) return a.position - b.position
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function indexById(stages: readonly StageNode[]): Map<string, StageNode> {
  const map = new Map<string, StageNode>()
  for (const stage of stages) if (!map.has(stage.id)) map.set(stage.id, stage)
  return map
}

/**
 * Every issue in `stages`, so the setup screen can show them together. An
 * empty list means: exactly one stage has no destination, every destination
 * exists, no destination chain returns to a stage it already visited, and the
 * `production` type is on the stage without a destination and on no other.
 * Issues come in this order: production count, unknown destinations, loops,
 * production types; within a kind, by stage position.
 */
export function validatePipelineGraph(stages: readonly StageNode[]): GraphIssue[] {
  const issues: GraphIssue[] = []
  const byId = indexById(stages)
  const ordered = [...stages].sort(byPosition)

  // R2.3: exactly one stage without a destination.
  const sinks = ordered.filter((s) => s.destinationStageId === null)
  if (sinks.length !== 1) issues.push({ kind: 'production_count', count: sinks.length })

  for (const stage of ordered) {
    if (stage.destinationStageId !== null && !byId.has(stage.destinationStageId)) {
      issues.push({ kind: 'unknown_destination', stageId: stage.id })
    }
  }

  // R2.4: each stage has at most one destination, so every loop is a simple
  // cycle. Walk from each stage; a walk that meets a stage on its own path has
  // found a loop. Each loop is reported once, starting at its lowest-position
  // stage and listed in destination order.
  const done = new Set<string>()
  for (const start of ordered) {
    if (done.has(start.id)) continue
    const path: string[] = []
    const onPath = new Map<string, number>()
    let current: StageNode | undefined = start
    while (current && !done.has(current.id) && !onPath.has(current.id)) {
      onPath.set(current.id, path.length)
      path.push(current.id)
      current = current.destinationStageId === null ? undefined : byId.get(current.destinationStageId)
    }
    if (current && onPath.has(current.id)) {
      const cycle = path.slice(onPath.get(current.id))
      let first = 0
      for (let i = 1; i < cycle.length; i++) {
        if (byPosition(byId.get(cycle[i])!, byId.get(cycle[first])!) < 0) first = i
      }
      issues.push({ kind: 'loop', stageIds: [...cycle.slice(first), ...cycle.slice(0, first)] })
    }
    for (const id of path) done.add(id)
  }

  // R2.5: Production type on the stage without a destination, and only there.
  for (const stage of ordered) {
    const isSink = stage.destinationStageId === null
    if (isSink !== (stage.stageType === 'production')) issues.push({ kind: 'production_type', stageId: stage.id })
  }

  return issues
}

/** The Production_Stage: the one stage without a destination. Throws unless there is exactly one. */
export function productionStage(stages: readonly StageNode[]): StageNode {
  const sinks = stages.filter((s) => s.destinationStageId === null)
  if (sinks.length !== 1) {
    throw new Error(`A pipeline needs exactly one stage without a destination; found ${sinks.length}.`)
  }
  return sinks[0]
}

/**
 * Higher_Stages of `stageId` (R2.8): the stages reached by following
 * destinations from it one or more times. Stops at a missing destination or a
 * repeated stage, and never includes `stageId` itself.
 */
export function higherStages(stages: readonly StageNode[], stageId: string): Set<string> {
  const byId = indexById(stages)
  const result = new Set<string>()
  let current = byId.get(stageId)
  while (current && current.destinationStageId !== null) {
    const next = current.destinationStageId
    if (next === stageId || result.has(next)) break
    const node = byId.get(next)
    if (!node) break
    result.add(next)
    current = node
  }
  return result
}

/**
 * Lower_Stages of `stageId` (R2.8): the stages whose destination chain reaches
 * it. `t` is in `higherStages(s)` exactly when `s` is in `lowerStages(t)`.
 */
export function lowerStages(stages: readonly StageNode[], stageId: string): Set<string> {
  const result = new Set<string>()
  for (const stage of stages) {
    if (stage.id !== stageId && higherStages(stages, stage.id).has(stageId)) result.add(stage.id)
  }
  return result
}

/**
 * Number of destination links from `stageId` to the Production_Stage (0 for
 * production itself). Throws for an unknown stage, a missing destination, or
 * a loop.
 */
export function distanceToProduction(stages: readonly StageNode[], stageId: string): number {
  const byId = indexById(stages)
  let current = byId.get(stageId)
  if (!current) throw new Error(`Stage ${stageId} is not part of the pipeline.`)
  const seen = new Set<string>([current.id])
  let distance = 0
  while (current.destinationStageId !== null) {
    const next = byId.get(current.destinationStageId)
    if (!next) throw new Error(`Stage ${current.id} promotes into unknown stage ${current.destinationStageId}.`)
    if (seen.has(next.id)) throw new Error(`Stage ${stageId} is in a loop and never reaches production.`)
    seen.add(next.id)
    current = next
    distance++
  }
  return distance
}

/**
 * Converts a linear pipeline (R2.6): each stage promotes into the stage at the
 * next position. The last stage is `production`, the first `build`, and the
 * ones between `test`. A one-stage pipeline is a single `production` stage.
 * Returns the stages in position order.
 */
export function fromLinear(stages: readonly { id: string; position: number }[]): StageNode[] {
  const ordered = [...stages].sort(byPosition)
  const last = ordered.length - 1
  return ordered.map((stage, i) => ({
    id: stage.id,
    position: stage.position,
    destinationStageId: i < last ? ordered[i + 1].id : null,
    stageType: i === last ? 'production' : i === 0 ? 'build' : 'test',
  }))
}

/** True when `stages` is exactly what `fromLinear` makes of their ids and positions. */
export function isLinear(stages: readonly StageNode[]): boolean {
  const linear = fromLinear(stages)
  const byId = indexById(stages)
  return linear.every((node) => {
    const stage = byId.get(node.id)
    return stage !== undefined && stage.destinationStageId === node.destinationStageId && stage.stageType === node.stageType
  })
}

/** A stage as given to `pipelines.save`: it names its destination by Environment id (see `NewStage`). */
export type StageInput = {
  environmentId: string
  stageType?: StageType
  destinationEnvironmentId?: string | null
}

/**
 * The graph of a stage list given to `pipelines.save`, with each node's id
 * being the stage's `environmentId` and its position the list index. An
 * omitted destination is the stage at the next index (none for the last), and
 * an omitted type is `production` without a destination, `build` at index 0,
 * and `test` otherwise; a list that omits both equals `fromLinear` (R2.6).
 * Destinations are not checked here; `validatePipelineGraph` reports them.
 */
export function stageInputGraph(stages: readonly StageInput[]): StageNode[] {
  return stages.map((stage, i) => {
    const destinationStageId =
      stage.destinationEnvironmentId !== undefined
        ? stage.destinationEnvironmentId
        : i < stages.length - 1
          ? stages[i + 1].environmentId
          : null
    const stageType: StageType =
      stage.stageType ?? (destinationStageId === null ? 'production' : i === 0 ? 'build' : 'test')
    return { id: stage.environmentId, position: i, destinationStageId, stageType }
  })
}
