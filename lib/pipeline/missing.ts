// Missing stories for back-promotion (design "Back-promotion and missing
// stories", R22.1, R22.2).
//
// A story is missing in a target stage when:
// 1. By Story_Stage_Status it is present in at least one Higher_Stage and not
//    present in the target stage (presence as in `isPresent`, R22.1). This is
//    the status-only set `statusMissing`, the same set `buildBoard` puts in a
//    column's `missing`.
// 2. And Git agrees it reached a higher stage: its Feature_Branch is an ancestor
//    of the Environment_Branch of at least one Higher_Stage where the story is
//    present (`git merge-base --is-ancestor feature/<id> <env branch>`).
//
// So "intersected" means status-missing AND ancestor-of-some-higher-present
// stage. Git is not asked about the target stage: status alone decides that the
// story is absent there. A story Git cannot confirm in any higher stage (status
// drifted from the repository) is not offered.
//
// The ancestry predicate is injected so the core stays free of I/O and the
// property test can use a stub oracle. `gitAncestry` is the default backed by
// the Git_Runner.

import { runGit } from '@/lib/git/runner'
import { higherStages } from './graph'
import { isPresent, orderedStages } from './status'
import type { Pipeline, PipelineStage, StoryStageStatus, UserStory } from './types'

/**
 * True when `featureBranch` is an ancestor of `envBranch`. Rejects when Git
 * cannot answer (missing ref, not a repository, Git not installed).
 */
export type AncestryPredicate = (featureBranch: string, envBranch: string) => Promise<boolean>

/** `feature/<storyId>` (R19.3). */
export function featureBranchFor(storyId: string): string {
  return `feature/${storyId}`
}

/**
 * The Higher_Stages of `stageId` in pipeline order: the stages reached by
 * following destination links from it (pipeline-project-ux-and-org-tracking
 * R2.8). Throws when `stageId` is not a stage of `pipeline`.
 */
function higherOf(pipeline: Pipeline, stageId: string): PipelineStage[] {
  const stages = orderedStages(pipeline)
  if (!stages.some((s) => s.id === stageId)) throw new Error(`Stage ${stageId} is not part of pipeline ${pipeline.id}.`)
  const reach = higherStages(stages, stageId)
  return stages.filter((s) => reach.has(s.id))
}

function byId(a: UserStory, b: UserStory): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Status-only candidates: stories present in some Higher_Stage of `stageId` and
 * not present in `stageId` (R22.1, R22.2), in story id order. Throws when
 * `stageId` is not a stage of `pipeline`.
 */
export function statusMissing(
  pipeline: Pipeline,
  stageId: string,
  statuses: StoryStageStatus[],
  stories: UserStory[],
): UserStory[] {
  const higher = higherOf(pipeline, stageId)
  return [...stories]
    .sort(byId)
    .filter(
      (story) =>
        !isPresent(story, stageId, statuses) && higher.some((stage) => isPresent(story, stage.id, statuses)),
    )
}

/**
 * Stories present in some Higher_Stage but not present in `stageId`, kept only
 * when `isAncestor(feature/<id>, envBranch)` holds for at least one Higher_Stage
 * where the story is present (R22.1, R22.2). In story id order. Ancestry checks
 * run one at a time and stop at the first confirming stage; a rejected check
 * rejects the whole call.
 */
export async function missingStories(
  pipeline: Pipeline,
  stageId: string,
  statuses: StoryStageStatus[],
  stories: UserStory[],
  isAncestor: AncestryPredicate,
): Promise<UserStory[]> {
  const higher = higherOf(pipeline, stageId)
  const result: UserStory[] = []
  for (const story of statusMissing(pipeline, stageId, statuses, stories)) {
    const branch = featureBranchFor(story.id)
    for (const stage of higher) {
      if (!isPresent(story, stage.id, statuses)) continue
      if (await isAncestor(branch, stage.envBranch)) {
        result.push(story)
        break
      }
    }
  }
  return result
}

/**
 * The default ancestry predicate for a repository at `cwd` (a Project_Root or a
 * Promotion_Worktree): `git merge-base --is-ancestor <feature> <env>`. Exit 0
 * is true, exit 1 is false, and any other failure rejects with the Git message.
 */
export function gitAncestry(cwd: string): AncestryPredicate {
  return async (featureBranch, envBranch) => {
    const res = await runGit({ args: ['merge-base', '--is-ancestor', featureBranch, envBranch], cwd, class: 'local' })
    if (res.ok) return true
    // Exit 1 prints nothing, so the runner reports the bare exit code.
    if (res.error.kind === 'command_failed' && res.error.message === 'git exited with code 1.') return false
    throw new Error(`Could not check whether ${featureBranch} is in ${envBranch}: ${res.error.message}`)
  }
}
