'use client'

// Add_Stage_Dialog (project-page-ux R4.3 to R4.11): collects the new stage's
// Environment, branch, and stage type for one Add_Stage_Control, and saves the
// pipeline with the stage inserted at that position.

import { useId, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useEnvironments } from '@/components/use-environments'
import { availableEnvironments, insertStage, proposeBranch, type AddPosition } from '@/lib/pipeline/canvas-edit'
import type { StageType } from '@/lib/pipeline/graph'
import {
  checkDrafts,
  draftsFromPipeline,
  missingBranchesPrompt,
  newDraftKey,
  type ResolvedDraft,
} from '@/lib/pipeline/pipeline-setup-view'
import type { Pipeline } from '@/lib/pipeline/types'
import {
  createBranches,
  errorText,
  FIELD_CLASS,
  saveStages,
  stageIdForEnvironment,
  stageLabel,
  type StageEditDone,
} from './stage-edit-shared'

type StageRef = { id: string; environmentLabel: string | null; envBranch: string }

const ADD_STAGE_TYPES: readonly { value: Exclude<StageType, 'production'>; label: string }[] = [
  { value: 'build', label: 'Build' },
  { value: 'test', label: 'Test' },
]

/** The dialog title for a position, naming its stages. */
export function addStageTitle(position: AddPosition, stages: readonly StageRef[]): string {
  const name = (id: string) => stageLabel(stages.find((s) => s.id === id), id)
  return position.kind === 'connector'
    ? `Add a stage between ${name(position.fromKey)} and ${name(position.toKey)}`
    : `Add a stage before ${name(position.targetKey)}`
}

/**
 * The drafts with the new stage inserted at `position`, and the new row's
 * index. `stageType` overrides the default type when set.
 */
export function addStageDrafts(
  pipeline: Pipeline,
  position: AddPosition,
  stage: { key: string; environmentId: string; envBranch: string; stageType: StageType | null },
): { drafts: ResolvedDraft[]; index: number } {
  const inserted = insertStage(draftsFromPipeline(pipeline), position, stage)
  const drafts = stage.stageType ? inserted.map((d) => (d.key === stage.key ? { ...d, stageType: stage.stageType! } : d)) : inserted
  return { drafts, index: drafts.findIndex((d) => d.key === stage.key) }
}

type Phase = { kind: 'form' } | { kind: 'branches'; missing: string[]; done: StageEditDone; errors: string[] }

export function AddStageDialog({
  projectId,
  pipeline,
  stages,
  position,
  onClose,
  onChanged,
  onDone,
}: {
  projectId: string
  pipeline: Pipeline
  stages: readonly StageRef[]
  position: AddPosition
  onClose: () => void
  /** Reloads the diagram after a save, so the new Stage_Card shows (R4.11). */
  onChanged: () => Promise<unknown>
  onDone: (done: StageEditDone) => void
}) {
  const ids = useId()
  const { environments, error: environmentsError } = useEnvironments()
  const drafts = useMemo(() => draftsFromPipeline(pipeline), [pipeline])
  const offered = useMemo(() => availableEnvironments(environments ?? [], drafts), [environments, drafts])
  const taken = useMemo(() => pipeline.stages.map((s) => s.envBranch), [pipeline])
  const [key] = useState(newDraftKey)

  // Until the user picks, the first offered Environment and its proposed branch are used (R4.5).
  const [chosenEnvId, setChosenEnvId] = useState<string | null>(null)
  const [branchEdit, setBranchEdit] = useState<string | null>(null)
  const [stageType, setStageType] = useState<StageType | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>({ kind: 'form' })

  const environmentId = chosenEnvId ?? offered[0]?.id ?? ''
  const environment = offered.find((env) => env.id === environmentId)
  const branch = branchEdit ?? (environment ? proposeBranch(environment.label, taken) : '')
  const next = useMemo(
    () => addStageDrafts(pipeline, position, { key, environmentId, envBranch: branch, stageType }),
    [pipeline, position, key, environmentId, branch, stageType],
  )
  const row = next.drafts[next.index]
  const check = useMemo(() => checkDrafts(next.drafts), [next.drafts])
  const rowIssue = check.stages.find((issue) => issue.index === next.index)?.message ?? null
  const otherIssues = [
    ...(check.pipeline ? [check.pipeline] : []),
    ...(check.graph ?? []),
    ...check.stages.filter((issue) => issue.index !== next.index).map((issue) => issue.message),
  ]
  const branchIssue = rowIssue !== null && environmentId !== '' ? rowIssue : null
  const blocked = next.index === -1 || environmentId === '' || rowIssue !== null || otherIssues.length > 0

  function chooseEnvironment(id: string) {
    setChosenEnvId(id)
    const env = offered.find((e) => e.id === id)
    setBranchEdit(env ? proposeBranch(env.label, taken) : '')
  }

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (blocked || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await saveStages(projectId, next.drafts)
      await onChanged()
      const label = environment?.label ?? branch
      const done: StageEditDone = {
        focusStageId: stageIdForEnvironment(result.pipeline, environmentId),
        announcement: `Added ${label} to the pipeline.`,
      }
      if (result.missingBranches.length > 0) setPhase({ kind: 'branches', missing: result.missingBranches, done, errors: [] })
      else onDone(done)
    } catch (caught) {
      // The dialog stays open with its values (R4.8).
      setError(errorText(caught, 'Could not save the pipeline.'))
    } finally {
      setBusy(false)
    }
  }

  async function create(missing: string[], done: StageEditDone) {
    setBusy(true)
    setError(null)
    try {
      const result = await createBranches(projectId, missing)
      await onChanged()
      if (result.errors.length > 0) setPhase({ kind: 'branches', missing: [], done, errors: result.errors })
      else onDone(done)
    } catch (caught) {
      setError(errorText(caught, 'Could not create the branches.'))
    } finally {
      setBusy(false)
    }
  }

  const title = addStageTitle(position, stages)
  const envSelectId = `${ids}-env`
  const branchId = `${ids}-branch`
  const typeId = `${ids}-type`
  const branchIssueId = `${ids}-branch-issue`

  return (
    <Dialog open onOpenChange={(open) => (!open ? (phase.kind === 'branches' ? onDone(phase.done) : onClose()) : undefined)}>
      <DialogContent data-slot="add-stage-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {phase.kind === 'form'
              ? 'The new stage gets its own environment and branch. Saving replaces the pipeline’s stage list; nothing is deployed.'
              : 'The stage was added to the pipeline.'}
          </DialogDescription>
        </DialogHeader>

        {phase.kind === 'branches' ? (
          <div className="flex flex-col gap-3">
            {phase.missing.length > 0 ? (
              <p className="text-sm">{missingBranchesPrompt(phase.missing, pipeline.mainBranch)}</p>
            ) : null}
            {phase.errors.map((message) => (
              <p key={message} role="alert" className="text-sm text-destructive">
                {message}
              </p>
            ))}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" disabled={busy} onClick={() => onDone(phase.done)}>
                {phase.missing.length > 0 ? 'Not now' : 'Close'}
              </Button>
              {phase.missing.length > 0 ? (
                <Button type="button" disabled={busy} onClick={() => void create(phase.missing, phase.done)}>
                  {busy ? 'Creating…' : phase.missing.length === 1 ? 'Create branch' : 'Create branches'}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <form className="flex flex-col gap-3" onSubmit={save} noValidate>
            {environmentsError ? (
              <p role="alert" className="text-sm text-destructive">
                {environmentsError}
              </p>
            ) : null}
            {environments === null && !environmentsError ? (
              <p className="text-sm text-muted-foreground">Loading environments…</p>
            ) : null}
            {environments !== null && offered.length === 0 ? (
              <p className="text-sm text-muted-foreground">Every saved environment is already a stage in this pipeline.</p>
            ) : null}

            <div className="flex flex-col gap-1">
              <label htmlFor={envSelectId} className="text-sm font-medium">
                Environment
              </label>
              <select
                id={envSelectId}
                className={FIELD_CLASS}
                value={environmentId}
                disabled={busy || offered.length === 0}
                onChange={(event) => chooseEnvironment(event.target.value)}
              >
                {offered.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.label}
                    {env.availability.available ? '' : ' (unavailable)'}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={branchId} className="text-sm font-medium">
                Environment branch
              </label>
              <input
                id={branchId}
                className={`${FIELD_CLASS} font-mono`}
                value={branch}
                disabled={busy || offered.length === 0}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={branchIssue ? true : undefined}
                aria-describedby={branchIssue ? branchIssueId : undefined}
                onChange={(event) => setBranchEdit(event.target.value)}
              />
              {branchIssue ? (
                <p id={branchIssueId} className="text-xs text-destructive">
                  {branchIssue}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Created from {pipeline.mainBranch} if it does not exist yet.
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={typeId} className="text-sm font-medium">
                Stage type
              </label>
              <select
                id={typeId}
                className={FIELD_CLASS}
                value={row?.stageType === 'build' ? 'build' : 'test'}
                disabled={busy}
                onChange={(event) => setStageType(event.target.value as StageType)}
              >
                {ADD_STAGE_TYPES.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            {otherIssues.map((message) => (
              <p key={message} className="text-sm text-destructive">
                {message}
              </p>
            ))}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <DialogClose render={<Button type="button" variant="outline" />} disabled={busy}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={busy || blocked}>
                {busy ? 'Saving…' : 'Add stage'}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
