'use client'

import Link from 'next/link'
import { useId, useMemo, useState } from 'react'
import useSWR from 'swr'
import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { PipelineDiagramCanvas, type DiagramCardInput } from '@/components/pipeline-diagram'
import {
  addDraft,
  buildSaveBody,
  checkDrafts,
  draftGraph,
  draftName,
  draftsFromPipeline,
  hasIssues,
  initialDrafts,
  isOrderOnlyChange,
  mainBranchOf,
  missingBranchesPrompt,
  moveDraft,
  orderedStageIds,
  removeDraft,
  resolveDrafts,
  runnabilityBadge,
  setDestination,
  STAGE_TYPE_OPTIONS,
  type DraftCheck,
  type StageDraft,
} from '@/lib/pipeline/pipeline-setup-view'
import type { StageType } from '@/lib/pipeline/graph'
import type { AutoValidateOffer } from '@/lib/pipeline/auto-validate'
import type { StageView } from '@/lib/pipeline/pipelines'
import type { Pipeline } from '@/lib/pipeline/types'
import { cn } from '@/lib/utils'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

type PipelineResponse = { pipeline: Pipeline | null; stages: StageView[] }
type EnvironmentsResponse = { environments: EnvironmentWithStatus[] }

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const fetchPipeline = (url: string) => requestJson<PipelineResponse>(url, {}, 'Could not load the pipeline.')
const fetchEnvironments = (url: string) => requestJson<EnvironmentsResponse>(url, {}, 'Could not load environments.')

export function PipelineSetupScreen({ projectId }: { projectId: string }) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/pipeline`
  const pipelineState = useSWR<PipelineResponse>(base, fetchPipeline)
  const environmentsState = useSWR<EnvironmentsResponse>('/api/environments', fetchEnvironments)
  const [blank] = useState(initialDrafts)
  const [edited, setEdited] = useState<StageDraft[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [branchErrors, setBranchErrors] = useState<string[]>([])
  const [offers, setOffers] = useState<AutoValidateOffer[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  const pipeline = pipelineState.data?.pipeline ?? null
  const stageViews = pipelineState.data?.stages
  const saved = useMemo(() => (pipeline ? draftsFromPipeline(pipeline) : blank), [pipeline, blank])
  const drafts = edited ?? saved
  const loaded = pipelineState.data !== undefined
  const environments = useMemo(() => environmentsState.data?.environments ?? [], [environmentsState.data])
  // Checked on every edit, so graph issues show inline and Save stays disabled until none remain (R2.3 to R2.5).
  const check = useMemo(() => checkDrafts(drafts), [drafts])
  const invalid = hasIssues(check)
  const preview = useMemo(() => previewStages(drafts, environments), [drafts, environments])

  const viewById = useMemo(() => new Map((stageViews ?? []).map((view) => [view.id, view])), [stageViews])
  const missing = useMemo(
    () =>
      edited === null
        ? (stageViews ?? []).filter((v) => !v.runnability.runnable && v.runnability.reason === 'branch_missing').map((v) => v.envBranch)
        : [],
    [edited, stageViews],
  )

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
    } catch (caught) {
      setError(errorMessage(caught, fallback))
    } finally {
      setBusy(false)
    }
  }

  function change(next: StageDraft[]) {
    setEdited(next)
  }

  function update(index: number, patch: Partial<StageDraft>) {
    if (patch.destinationKey !== undefined) {
      const { destinationKey, ...rest } = patch
      const next = setDestination(drafts, index, destinationKey)
      return change(next.map((draft, i) => (i === index ? { ...draft, ...rest } : draft)))
    }
    change(resolveDrafts(drafts).map((draft, i) => (i === index ? { ...draft, ...patch } : draft)))
  }

  function add() {
    // A new Test stage goes before the production stage and promotes into it (R13.2, R2.2).
    change(addDraft(drafts))
  }

  function remove(index: number) {
    // Stages that promoted into the removed one promote into its destination instead.
    change(removeDraft(drafts, index))
  }

  function move(from: number, to: number) {
    const next = moveDraft(drafts, from, to)
    if (next.every((draft, i) => draft === drafts[i])) return
    if (!isOrderOnlyChange(pipeline, next)) return change(next)
    void run(async () => {
      await requestJson(`${base}/reorder`, { method: 'POST', body: JSON.stringify({ orderedStageIds: orderedStageIds(next) }) }, 'Could not reorder the stages.')
      setEdited(null)
      await pipelineState.mutate()
    }, 'Could not reorder the stages.')
  }

  function save() {
    if (hasIssues(checkDrafts(drafts))) return
    // The server re-checks the graph; a `pipeline_invalid` or `promotion_in_progress`
    // failure (R2.10, which names the Promotion) arrives as the error message.
    void run(async () => {
      await requestJson<{ missingBranches: string[] }>(base, { method: 'POST', body: JSON.stringify(buildSaveBody(drafts)) }, 'Could not save the pipeline.')
      setEdited(null)
      setBranchErrors([])
      setNotice('Pipeline saved.')
      await pipelineState.mutate()
    }, 'Could not save the pipeline.')
  }

  function createBranches() {
    void run(async () => {
      const result = await requestJson<{ created: string[]; errors: string[] }>(
        `${base}/branches`,
        { method: 'POST', body: JSON.stringify({ branches: missing }) },
        'Could not create the branches.',
      )
      setBranchErrors(result.errors)
      if (result.created.length > 0) setNotice(`Created ${result.created.join(', ')}.`)
      await pipelineState.mutate()
    }, 'Could not create the branches.')
  }

  function setAutoValidate(on: boolean, stageId?: string) {
    void run(async () => {
      await requestJson(`${base}/auto-validate`, { method: 'POST', body: JSON.stringify({ on, ...(stageId ? { stageId } : {}) }) }, 'Could not change auto-validate.')
      await pipelineState.mutate()
      if (on) {
        // The offer lists heads with no validation yet; it only validates, never deploys (R18.2, R18.3).
        const result = await requestJson<{ offers: AutoValidateOffer[] }>(`${base}/validate`, { method: 'POST' }, 'Could not check for validation offers.')
        setOffers(result.offers)
      } else {
        setOffers([])
      }
    }, 'Could not change auto-validate.')
  }

  function validateOffer(offer: AutoValidateOffer) {
    void run(async () => {
      await requestJson(`${base}/validate`, { method: 'POST', body: JSON.stringify({ stageId: offer.stageId }) }, 'Could not start the validation.')
      setOffers((current) => current.filter((o) => o.stageId !== offer.stageId))
      setNotice(`Validation of ${offer.envBranch} started. It checks only; nothing is deployed.`)
    }, 'Could not start the validation.')
  }

  const loadError = pipelineState.error ? errorMessage(pipelineState.error, 'Could not load the pipeline.') : null

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={`/projects/${encodeURIComponent(projectId)}`}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← Project
          </Link>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">Pipeline setup</h1>
            <p className="text-sm text-muted-foreground">
              Each stage is one environment with its own long-lived branch and promotes into another stage. The one stage that
              promotes into no other is production, and its branch is the main branch.
            </p>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-6 py-8 md:px-10">
        {loadError ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {loadError}
          </p>
        ) : null}
        {!loaded && !loadError ? <p className="text-sm text-muted-foreground">Loading pipeline…</p> : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-sm text-muted-foreground">
            {notice}
          </p>
        ) : null}

        {loaded ? (
          <>
            <MissingBranchesPrompt
              missing={missing}
              mainBranch={pipeline?.mainBranch ?? mainBranchOf(drafts)}
              errors={branchErrors}
              disabled={busy}
              onConfirm={createBranches}
            />
            <StageEditor
              drafts={drafts}
              environments={environments}
              views={viewById}
              check={check}
              disabled={busy}
              onUpdate={update}
              onMove={move}
              onRemove={remove}
              onAdd={add}
              onStageAutoValidate={(stageId, on) => setAutoValidate(on, stageId)}
            />
            <PipelinePreview stages={preview} />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={busy || invalid} onClick={save}>
                {busy ? 'Working…' : 'Save pipeline'}
              </Button>
              {edited !== null ? (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setEdited(null)}>
                  Discard changes
                </Button>
              ) : null}
              {invalid ? <span className="text-xs text-muted-foreground">Fix the issues above to save.</span> : null}
            </div>
            {pipeline ? (
              <AutoValidatePanel
                pipeline={pipeline}
                offers={offers}
                disabled={busy}
                onToggle={(on) => setAutoValidate(on)}
                onValidate={validateOffer}
              />
            ) : null}
          </>
        ) : null}
      </main>
    </div>
  )
}

/**
 * The unsaved rows as diagram cards: ids are row keys, labels the chosen
 * Environment's label, or "Stage N" while a row has neither an Environment nor a branch.
 */
export function previewStages(drafts: readonly StageDraft[], environments: readonly EnvironmentWithStatus[]): DiagramCardInput[] {
  const labels = new Map(environments.map((env) => [env.id, env.label]))
  return draftGraph(drafts).map((node, index) => {
    const draft = drafts[index]
    const envBranch = draft.envBranch.trim()
    const label = labels.get(draft.environmentId) ?? (envBranch === '' ? `Stage ${index + 1}` : null)
    return { ...node, label, envBranch }
  })
}

/** A live Pipeline_Diagram of the unsaved stages (design "Pipeline setup"). */
export function PipelinePreview({ stages }: { stages: readonly DiagramCardInput[] }) {
  return (
    <section aria-label="Pipeline preview" className="flex flex-col gap-2">
      <h2 className="text-sm font-medium">Preview</h2>
      <PipelineDiagramCanvas stages={stages} invalidMessage="The preview appears once the stages form a valid pipeline. Fix the issues above." />
    </section>
  )
}

/** The prompt that offers to create branches that do not exist yet (R13.5, R13.6). */
export function MissingBranchesPrompt({
  missing,
  mainBranch,
  errors,
  disabled,
  onConfirm,
}: {
  missing: readonly string[]
  mainBranch: string
  errors: readonly string[]
  disabled: boolean
  onConfirm: () => void
}) {
  if (missing.length === 0 && errors.length === 0) return null
  return (
    <section aria-label="Missing branches" className="flex flex-col gap-2 rounded-lg border p-4">
      {missing.length > 0 ? (
        <>
          <p className="text-sm">{missingBranchesPrompt(missing, mainBranch)}</p>
          <div>
            <Button size="sm" disabled={disabled} onClick={onConfirm}>
              {missing.length === 1 ? 'Create branch' : 'Create branches'}
            </Button>
          </div>
        </>
      ) : null}
      {errors.map((message) => (
        <p key={message} role="alert" className="text-xs text-destructive">
          {message}
        </p>
      ))}
    </section>
  )
}

/** The ordered stage list: environment, branch, runnability, auto-validate, and reordering (R13.1-R13.4, R13.9). */
export function StageEditor({
  drafts,
  environments,
  views,
  check,
  disabled,
  onUpdate,
  onMove,
  onRemove,
  onAdd,
  onStageAutoValidate,
}: {
  drafts: readonly StageDraft[]
  environments: readonly EnvironmentWithStatus[]
  views: ReadonlyMap<string, StageView>
  check: DraftCheck | null
  disabled: boolean
  onUpdate: (index: number, patch: Partial<StageDraft>) => void
  onMove: (from: number, to: number) => void
  onRemove: (index: number) => void
  onAdd: () => void
  onStageAutoValidate: (stageId: string, on: boolean) => void
}) {
  const ids = useId()
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const resolved = resolveDrafts(drafts)
  const envLabels = new Map(environments.map((env) => [env.id, env.label]))
  /** How a row is named in another row's "Promotes into" select. */
  const optionName = (index: number) => {
    const envLabel = envLabels.get(resolved[index].environmentId)
    const name = draftName(resolved, index)
    return envLabel ? `${envLabel} (${name})` : name
  }

  return (
    <section aria-labelledby={`${ids}-heading`} className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id={`${ids}-heading`} className="text-sm font-medium">
          Stages
        </h2>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onAdd}>
          <Plus aria-hidden />
          Add stage
        </Button>
      </div>
      {check?.pipeline ? (
        <p role="alert" className="text-sm text-destructive">
          {check.pipeline}
        </p>
      ) : null}
      {(check?.graph ?? []).map((message) => (
        <p key={message} role="alert" className="text-sm text-destructive">
          {message}
        </p>
      ))}
      <ol className="divide-y rounded-lg border">
        {resolved.map((draft, index) => {
          const issue = check?.stages.find((i) => i.index === index)?.message ?? null
          const view = draft.stageId ? views.get(draft.stageId) : undefined
          const badge = view ? runnabilityBadge(view.runnability) : null
          const envId = `${ids}-env-${draft.key}`
          const branchId = `${ids}-branch-${draft.key}`
          const destinationId = `${ids}-destination-${draft.key}`
          const typeId = `${ids}-type-${draft.key}`
          const errorId = `${ids}-error-${draft.key}`
          const production = draft.destinationKey === null
          const label = production ? 'Production stage (main branch)' : `Stage ${index + 1}`
          return (
            <li
              key={draft.key}
              draggable={!disabled}
              onDragStart={() => setDragFrom(index)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={() => {
                if (dragFrom !== null) onMove(dragFrom, index)
                setDragFrom(null)
              }}
              onDragEnd={() => setDragFrom(null)}
              className={cn('flex flex-col gap-2 px-4 py-3', dragFrom === index && 'opacity-60')}
            >
              <div className="flex flex-wrap items-center gap-2">
                <GripVertical aria-hidden className="size-4 shrink-0 cursor-grab text-muted-foreground" />
                <span className="w-56 shrink-0 text-xs font-medium text-muted-foreground">{label}</span>
                {badge ? (
                  <span
                    className={cn('rounded-md border px-2 py-0.5 text-xs', badge.runnable ? 'text-muted-foreground' : 'border-destructive/40 text-destructive')}
                    title={badge.hint ?? undefined}
                  >
                    {badge.text}
                  </span>
                ) : null}
                <div className="ml-auto flex shrink-0 gap-1">
                  <Button variant="ghost" size="sm" disabled={disabled || index === 0} aria-label={`Move ${label} up`} onClick={() => onMove(index, index - 1)}>
                    <ArrowUp aria-hidden />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled || index === drafts.length - 1}
                    aria-label={`Move ${label} down`}
                    onClick={() => onMove(index, index + 1)}
                  >
                    <ArrowDown aria-hidden />
                  </Button>
                  <Button variant="ghost" size="sm" className="text-destructive" disabled={disabled} aria-label={`Remove ${label}`} onClick={() => onRemove(index)}>
                    <Trash2 aria-hidden />
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <div className="flex min-w-48 flex-1 flex-col gap-1">
                  <label htmlFor={envId} className="text-xs font-medium">
                    Environment
                  </label>
                  <select
                    id={envId}
                    value={draft.environmentId}
                    aria-invalid={issue ? true : undefined}
                    aria-describedby={issue ? errorId : undefined}
                    onChange={(event) => onUpdate(index, { environmentId: event.target.value })}
                    className={INPUT_CLASS}
                  >
                    <option value="">Choose an environment</option>
                    {environments.map((env) => (
                      <option key={env.id} value={env.id}>
                        {env.label}
                        {env.availability.available ? '' : ' (unavailable)'}
                      </option>
                    ))}
                    {draft.environmentId !== '' && !environments.some((env) => env.id === draft.environmentId) ? (
                      <option value={draft.environmentId}>{view?.environmentLabel ?? 'Removed environment'}</option>
                    ) : null}
                  </select>
                </div>
                <div className="flex min-w-48 flex-1 flex-col gap-1">
                  <label htmlFor={branchId} className="text-xs font-medium">
                    Branch
                  </label>
                  <input
                    id={branchId}
                    value={draft.envBranch}
                    placeholder={production ? 'main' : 'e.g. int'}
                    aria-invalid={issue ? true : undefined}
                    aria-describedby={issue ? errorId : undefined}
                    onChange={(event) => onUpdate(index, { envBranch: event.target.value })}
                    className={cn(INPUT_CLASS, 'font-mono')}
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <div className="flex min-w-48 flex-1 flex-col gap-1">
                  <label htmlFor={destinationId} className="text-xs font-medium">
                    Promotes into
                  </label>
                  <select
                    id={destinationId}
                    value={draft.destinationKey ?? ''}
                    disabled={disabled}
                    aria-invalid={issue ? true : undefined}
                    aria-describedby={issue ? errorId : undefined}
                    onChange={(event) => onUpdate(index, { destinationKey: event.target.value === '' ? null : event.target.value })}
                    className={INPUT_CLASS}
                  >
                    <option value="">Production (end)</option>
                    {resolved.map((other, otherIndex) =>
                      other.key === draft.key ? null : (
                        <option key={other.key} value={other.key}>
                          {optionName(otherIndex)}
                        </option>
                      ),
                    )}
                    {draft.destinationKey !== null && !resolved.some((other) => other.key === draft.destinationKey) ? (
                      <option value={draft.destinationKey}>Removed stage</option>
                    ) : null}
                  </select>
                </div>
                <div className="flex min-w-48 flex-1 flex-col gap-1">
                  <label htmlFor={typeId} className="text-xs font-medium">
                    Stage type
                  </label>
                  <select
                    id={typeId}
                    value={draft.stageType}
                    // The production stage's type is fixed to Production (R2.5).
                    disabled={disabled || (production && draft.stageType === 'production')}
                    aria-invalid={issue ? true : undefined}
                    aria-describedby={issue ? errorId : undefined}
                    onChange={(event) => onUpdate(index, { stageType: event.target.value as StageType })}
                    className={INPUT_CLASS}
                  >
                    {STAGE_TYPE_OPTIONS.filter(
                      (option) => option.value === draft.stageType || (production ? option.value === 'production' : option.value !== 'production'),
                    ).map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                {draft.stageId ? (
                  <label className="flex items-end gap-1.5 pb-1.5 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.autoValidate}
                      disabled={disabled}
                      onChange={(event) => onStageAutoValidate(draft.stageId as string, event.target.checked)}
                    />
                    Auto-validate
                  </label>
                ) : null}
              </div>
              {badge?.hint ? <p className="text-xs text-destructive">{badge.hint}</p> : null}
              {issue ? (
                <p id={errorId} role="alert" className="text-xs text-destructive">
                  {issue}
                </p>
              ) : null}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

/** The pipeline-level auto-validate toggle and the validation offers it produces (R18.2, R18.3). */
export function AutoValidatePanel({
  pipeline,
  offers,
  disabled,
  onToggle,
  onValidate,
}: {
  pipeline: Pipeline
  offers: readonly AutoValidateOffer[]
  disabled: boolean
  onToggle: (on: boolean) => void
  onValidate: (offer: AutoValidateOffer) => void
}) {
  return (
    <section aria-label="Auto-validate" className="flex flex-col gap-2 rounded-lg border p-4">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={pipeline.autoValidate} disabled={disabled} onChange={(event) => onToggle(event.target.checked)} />
        Auto-validate this pipeline
      </label>
      <p className="text-xs text-muted-foreground">
        When on, OpenDeployer offers a validation for an environment branch whose latest commit has none. A validation only checks;
        it never deploys.
      </p>
      {offers.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {offers.map((offer) => (
            <li key={offer.stageId} className="flex flex-wrap items-center gap-2 text-sm">
              <span>
                <span className="font-mono">{offer.envBranch}</span> at {offer.headCommit.slice(0, 7)} has not been validated.
              </span>
              <Button size="sm" variant="outline" disabled={disabled} onClick={() => onValidate(offer)}>
                Validate
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
