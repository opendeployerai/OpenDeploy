'use client'

// Remove confirmation for a Stage_Card (project-page-ux R5.2 to R5.8): names
// the stage, the stages that will promote into its destination instead, and
// its story count, then saves the pipeline without the stage. The stage's
// Environment and branch are left as they are (R5.4).

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { removeStage } from '@/lib/pipeline/canvas-edit'
import { draftsFromPipeline } from '@/lib/pipeline/pipeline-setup-view'
import type { Pipeline } from '@/lib/pipeline/types'
import { errorText, saveStages, stageIdForEnvironment, stageLabel, type StageEditDone } from './stage-edit-shared'

type StageRef = { id: string; environmentId: string; environmentLabel: string | null; envBranch: string; destinationStageId: string | null }

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** The confirmation sentences for removing `stage` (R5.2, R5.4). */
export function removeStageSummary(stage: StageRef, stages: readonly StageRef[], storyCount: number): string[] {
  const destination = stages.find((s) => s.id === stage.destinationStageId)
  const feeders = stages.filter((s) => s.destinationStageId === stage.id).map((s) => stageLabel(s))
  const name = stageLabel(stage)
  const lines: string[] = []
  if (feeders.length > 0 && destination) {
    lines.push(`${joinNames(feeders)} will promote into ${stageLabel(destination)} instead.`)
  }
  lines.push(
    storyCount === 0
      ? `${name} has no user stories.`
      : `${name} has ${storyCount} user ${storyCount === 1 ? 'story' : 'stories'}.`,
  )
  lines.push(`The ${name} environment, the branch ${stage.envBranch}, and its commits are kept.`)
  return lines
}

export function RemoveStageDialog({
  projectId,
  pipeline,
  stages,
  stageId,
  storyCount,
  onClose,
  onChanged,
  onDone,
}: {
  projectId: string
  pipeline: Pipeline
  stages: readonly StageRef[]
  stageId: string
  storyCount: number
  onClose: () => void
  onChanged: () => Promise<unknown>
  onDone: (done: StageEditDone) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stage = stages.find((s) => s.id === stageId)
  const destination = stage ? stages.find((s) => s.id === stage.destinationStageId) : undefined
  const name = stageLabel(stage)

  async function confirm() {
    if (!stage || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await saveStages(projectId, removeStage(draftsFromPipeline(pipeline), stage.id))
      await onChanged()
      onDone({
        focusStageId: stageIdForEnvironment(result.pipeline, destination?.environmentId),
        announcement: `Removed ${name} from the pipeline.`,
      })
    } catch (caught) {
      // The stage stays; the message says why (R5.7).
      setError(errorText(caught, 'Could not save the pipeline.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent data-slot="remove-stage-dialog">
        <DialogHeader>
          <DialogTitle>Remove {name} from the pipeline?</DialogTitle>
          <DialogDescription>Saving replaces the pipeline’s stage list; nothing is deployed.</DialogDescription>
        </DialogHeader>
        {stage ? (
          <ul className="flex flex-col gap-1 text-sm">
            {removeStageSummary(stage, stages, storyCount).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">This stage is no longer in the pipeline.</p>
        )}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose render={<Button type="button" variant="outline" />} disabled={busy}>
            Cancel
          </DialogClose>
          <Button type="button" variant="destructive" disabled={busy || !stage} onClick={() => void confirm()}>
            {busy ? 'Removing…' : 'Remove stage'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
