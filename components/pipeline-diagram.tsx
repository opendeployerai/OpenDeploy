'use client'

// Pipeline_Diagram (pipeline-project-ux-and-org-tracking R1): Stage_Cards as
// HTML over SVG Stage_Connectors, with ahead and behind count pills that open
// the promote and back-promote dialogs, a stage side sheet, and a pipeline
// selector.
//
// Three layers, so other screens can embed the part they need:
// - `PipelineDiagramCanvas` draws any stage tree, including unsaved stages
//   (the setup screen preview). It has no data fetching.
// - `PipelineDiagramView` adds the header with the pipeline selector and the
//   loading, error, and empty states around the canvas.
// - `PipelineDiagram` fetches the project pipeline with SWR and owns the
//   dialogs and the side sheet (the Pipeline view and the project Pipeline tab).

import Link from 'next/link'
import { useId, useMemo, useState } from 'react'
import useSWR from 'swr'
import { CircleCheck, CircleX, Loader, Rocket } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { requestJson } from '@/lib/environments/settings-view'
import { CARD, layoutPipeline, type PipelineLayout, type StageStatus } from '@/lib/pipeline/diagram'
import type { DiagramStageFields, StageAvailability } from '@/lib/pipeline/diagram-view'
import { validatePipelineGraph, type StageNode, type StageType } from '@/lib/pipeline/graph'
import {
  pipelineBoardPath,
  postPromotionAction,
  projectApi,
  RUN_STATUS_LABELS,
  STAGE_DISPLAY_LABELS,
  stageDisplayClass,
} from '@/lib/pipeline/pipeline-view'
import type { StageView } from '@/lib/pipeline/pipelines'
import type { StageDisplayValue } from '@/lib/pipeline/status'
import type { BoardColumn } from '@/lib/pipeline/status'
import type { Pipeline, UserStory } from '@/lib/pipeline/types'
import { cn } from '@/lib/utils'

/* ------------------------------------------------------------------ types */

/** One stage of `GET /api/projects/[id]/pipeline`: the stage view plus the diagram fields. */
export type DiagramStage = StageView & DiagramStageFields

export type PipelineDiagramResponse = {
  pipeline: Pipeline | null
  stages: DiagramStage[]
  board: BoardColumn[] | null
  /** True while any Pipeline_Run of the project is running (R1.13). */
  activeRun: boolean
}

/** One entry of `GET /api/pipelines`, the pipeline selector (R1.11). */
export type PipelineListEntry = { projectId: string; label: string; pipelineId: string; mainBranch: string; stageCount: number }
export type PipelineListResponse = { pipelines: PipelineListEntry[] }

/**
 * What the canvas needs per stage. Saved stages carry status, counts, and
 * availability; the setup preview passes unsaved stages without them.
 */
export type DiagramCardInput = StageNode & {
  /** The Environment label, or null when the Environment is unknown. */
  label: string | null
  envBranch: string
  status?: StageStatus
  /** Ahead and behind story ids on the connector out of this stage; null or absent for none (R1.5). */
  counts?: { ahead: string[]; behind: string[] } | null
  availability?: StageAvailability
}

/* ------------------------------------------------------------- constants */

/** Refresh every 3 seconds while a run is active (design, R1.13). */
export const ACTIVE_REFRESH_MS = 3_000
/**
 * Refresh interval while no run is active. There is no browser change-feed
 * subscription yet, so the idle interval is kept within R1.13's 5 seconds,
 * which also catches runs started by an Agent or another window.
 */
export const IDLE_REFRESH_MS = 5_000

/** Space around the cards inside the scroll area, so connectors and shadows are not clipped. */
const CANVAS_PAD = 16
/** Height of the ahead/behind pill; it is centered on the connector's label anchor. */
const PILL_HEIGHT = 20

export const STAGE_TYPE_LABELS: Record<StageType, string> = {
  build: 'Build Stage',
  test: 'Test Stage',
  production: 'Production Stage',
}

const STATUS_LABELS: Record<Exclude<StageStatus, 'none'>, string> = {
  succeeded: 'Succeeded',
  running: 'Running',
  failed: 'Failed',
}

const UNAVAILABLE_SHORT: Record<Extract<StageAvailability, { available: false }>['reason'], string> = {
  removed: 'environment removed',
  not_authorized: 'org not authorized',
  disconnected: 'org disconnected',
  orgs_unknown: 'org list unavailable',
}

/* --------------------------------------------------------- pure helpers */

/** The canvas input for the stages of a pipeline response. */
export function diagramCards(stages: readonly DiagramStage[]): DiagramCardInput[] {
  return stages.map((stage) => ({
    id: stage.id,
    position: stage.position,
    destinationStageId: stage.destinationStageId,
    stageType: stage.stageType,
    label: stage.environmentLabel,
    envBranch: stage.envBranch,
    status: stage.status,
    counts: stage.counts,
    availability: stage.availability,
  }))
}

/**
 * The layout of `stages`, or null when the stages do not form a tree the
 * layout can draw: a missing or second production stage, an unknown
 * destination, or a loop. A production stage with the wrong type still draws.
 */
export function diagramLayout(stages: readonly StageNode[]): PipelineLayout | null {
  if (stages.length === 0) return null
  const blocking = validatePipelineGraph(stages).filter((issue) => issue.kind !== 'production_type')
  if (blocking.length > 0) return null
  try {
    return layoutPipeline(stages)
  } catch {
    return null
  }
}

/** The Stage_Card label: the Environment label in capital letters, or the branch when the Environment is unknown (R1.2). */
export function cardLabel(stage: Pick<DiagramCardInput, 'label' | 'envBranch'>): string {
  return (stage.label ?? stage.envBranch).toUpperCase()
}

/** `cardLabel` for a stage of the pipeline response. */
export function stageCardLabel(stage: Pick<DiagramStage, 'environmentLabel' | 'envBranch'>): string {
  return cardLabel({ label: stage.environmentLabel, envBranch: stage.envBranch })
}

/** Every story the board knows, by id, for listing count and sheet stories with their titles. */
export function storiesById(board: readonly BoardColumn[] | null): Map<string, Pick<UserStory, 'id' | 'title'>> {
  const map = new Map<string, Pick<UserStory, 'id' | 'title'>>()
  for (const column of board ?? []) {
    for (const card of column.cards) map.set(card.story.id, card.story)
    for (const story of column.missing) if (!map.has(story.id)) map.set(story.id, story)
  }
  return map
}

/** Story ids as `{ id, title }`, in the given order; an id the board does not know gets an empty title. */
export function storyList(ids: readonly string[], known: ReadonlyMap<string, Pick<UserStory, 'id' | 'title'>>): Pick<UserStory, 'id' | 'title'>[] {
  return ids.map((id) => known.get(id) ?? { id, title: '' })
}

export type StageStoryRow = { id: string; title: string; display: StageDisplayValue }

/** The User_Stories of a stage for the side sheet: every story whose status there is not "not present" (R1.8). */
export function stageStories(board: readonly BoardColumn[] | null, stageId: string): StageStoryRow[] {
  const rows: StageStoryRow[] = []
  const seen = new Set<string>()
  for (const column of board ?? []) {
    for (const card of column.cards) {
      if (seen.has(card.story.id)) continue
      const cell = card.byStage.find((c) => c.stageId === stageId)
      if (!cell || cell.value === 'not_present') continue
      seen.add(card.story.id)
      rows.push({ id: card.story.id, title: card.story.title, display: cell.display })
    }
  }
  return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function formatTime(value: string | null): string {
  if (!value) return ''
  const time = Date.parse(value)
  return Number.isNaN(time) ? value : new Date(time).toLocaleString()
}

/* ----------------------------------------------------------------- data */

const fetchPipeline = (url: string) => requestJson<PipelineDiagramResponse>(url, {}, 'Could not load the pipeline.')
const fetchPipelines = (url: string) => requestJson<PipelineListResponse>(url, {}, 'Could not load the pipelines.')

/** The SWR key of a project's pipeline; screens that share it share one cache entry. */
export function pipelineKey(projectId: string): string {
  return `${projectApi(projectId)}/pipeline`
}

/** The project pipeline with the diagram fields, refreshed every 3 s while a run is active (R1.13). */
export function usePipelineDiagramData(projectId: string) {
  return useSWR<PipelineDiagramResponse>(pipelineKey(projectId), fetchPipeline, {
    refreshInterval: (latest) => (latest?.activeRun ? ACTIVE_REFRESH_MS : IDLE_REFRESH_MS),
    revalidateOnFocus: true,
  })
}

/* --------------------------------------------------------------- canvas */

function StatusIcon({ status }: { status: StageStatus | undefined }) {
  if (!status || status === 'none') return null
  const label = STATUS_LABELS[status]
  const common = { role: 'img', 'aria-label': label, className: 'size-4 shrink-0' } as const
  if (status === 'succeeded') return <CircleCheck {...common} className={cn(common.className, 'text-emerald-600')} />
  if (status === 'running') return <Loader {...common} className={cn(common.className, 'animate-spin text-sky-600')} />
  return <CircleX {...common} className={cn(common.className, 'text-destructive')} />
}

function StageCard({ stage, onOpen }: { stage: DiagramCardInput; onOpen?: (stageId: string) => void }) {
  const unavailable = stage.availability && !stage.availability.available ? stage.availability : null
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <StatusIcon status={stage.status} />
        <span className="truncate text-sm leading-5 font-semibold tracking-wide">{cardLabel(stage)}</span>
      </span>
      <span className="truncate text-xs leading-4">
        <span className="text-muted-foreground">Branch</span> {stage.envBranch}
      </span>
      <span className="truncate text-xs leading-4">
        <span className="text-muted-foreground">Stage</span> {STAGE_TYPE_LABELS[stage.stageType]}
      </span>
      {unavailable ? (
        <span className="truncate text-xs leading-4 text-destructive" title={unavailable.message}>
          Unavailable: {UNAVAILABLE_SHORT[unavailable.reason]}
        </span>
      ) : null}
    </>
  )
  const className = cn(
    'flex h-full w-full flex-col justify-center gap-0 overflow-hidden rounded-lg border bg-card px-3 py-1 text-left shadow-sm',
    unavailable && 'border-dashed opacity-60',
    onOpen && 'cursor-pointer hover:border-foreground/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
  )
  const data = {
    'data-stage-id': stage.id,
    'data-stage-status': stage.status ?? 'none',
    'data-available': unavailable ? 'false' : 'true',
  }
  if (!onOpen) {
    return (
      <div className={className} {...data}>
        {body}
      </div>
    )
  }
  return (
    <button
      type="button"
      className={className}
      onClick={() => onOpen(stage.id)}
      aria-label={`${cardLabel(stage)}: show stories and runs`}
      {...data}
    >
      {body}
    </button>
  )
}

function CountPill({
  from,
  to,
  counts,
  onAhead,
  onBehind,
}: {
  from: DiagramCardInput
  to: DiagramCardInput
  counts: { ahead: string[]; behind: string[] }
  onAhead?: (stageId: string) => void
  onBehind?: (stageId: string) => void
}) {
  const ahead = counts.ahead.length
  const behind = counts.behind.length
  const buttonClass =
    'px-1.5 leading-[18px] tabular-nums hover:bg-muted disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent'
  return (
    <span
      className="flex items-stretch divide-x overflow-hidden rounded-full border bg-background text-xs shadow-sm"
      data-connector={`${from.id}->${to.id}`}
    >
      <button
        type="button"
        className={buttonClass}
        disabled={ahead === 0 || !onAhead}
        onClick={() => onAhead?.(from.id)}
        aria-label={`Promote ${plural(ahead, 'story')} from ${cardLabel(from)} to ${cardLabel(to)}`}
        data-count="ahead"
      >
        {ahead} →
      </button>
      <button
        type="button"
        className={buttonClass}
        disabled={behind === 0 || !onBehind}
        onClick={() => onBehind?.(from.id)}
        aria-label={`Back-promote ${plural(behind, 'story')} into ${cardLabel(from)}`}
        data-count="behind"
      >
        {behind} ←
      </button>
    </span>
  )
}

/**
 * Draws a stage tree: one Stage_Card per stage and one Stage_Connector per
 * destination link, with joins where stages share a destination (R1.1 to
 * R1.5). The inner area has the layout's fixed size, so a wide pipeline
 * scrolls horizontally instead of shrinking the cards (R1.12).
 */
export function PipelineDiagramCanvas({
  stages,
  onOpenStage,
  onAhead,
  onBehind,
  invalidMessage = 'The diagram appears once the stages form a valid pipeline.',
  className,
}: {
  stages: readonly DiagramCardInput[]
  onOpenStage?: (stageId: string) => void
  onAhead?: (sourceStageId: string) => void
  onBehind?: (sourceStageId: string) => void
  invalidMessage?: string
  className?: string
}) {
  const layout = useMemo(() => diagramLayout(stages), [stages])
  const markerId = `pd-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  if (!layout) {
    return <p className="text-sm text-muted-foreground">{stages.length === 0 ? 'No stages yet.' : invalidMessage}</p>
  }
  const byId = new Map(stages.map((stage) => [stage.id, stage]))
  const width = layout.width + CANVAS_PAD * 2
  const height = layout.height + CANVAS_PAD * 2
  return (
    <div className={cn('overflow-x-auto overflow-y-hidden rounded-lg border bg-muted/20', className)} data-slot="pipeline-diagram-scroll">
      <div
        className="relative"
        style={{ width, height, minWidth: width }}
        role="group"
        aria-label="Pipeline diagram"
        data-slot="pipeline-diagram"
      >
        <svg
          className="pointer-events-none absolute inset-0 text-muted-foreground"
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          aria-hidden="true"
        >
          <defs>
            <marker id={markerId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
              <path d="M 0 0 L 8 4 L 0 8 z" fill="currentColor" />
            </marker>
          </defs>
          <g transform={`translate(${CANVAS_PAD} ${CANVAS_PAD})`}>
            {layout.connectors.map((connector) => (
              <path
                key={`${connector.from}->${connector.to}`}
                d={connector.path}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                markerEnd={`url(#${markerId})`}
                data-connector={`${connector.from}->${connector.to}`}
              />
            ))}
          </g>
        </svg>
        {layout.cards.map((box) => {
          const stage = byId.get(box.stageId)!
          return (
            <div
              key={box.stageId}
              className="absolute"
              style={{ left: box.x + CANVAS_PAD, top: box.y + CANVAS_PAD, width: box.w, height: box.h }}
            >
              <StageCard stage={stage} onOpen={onOpenStage} />
            </div>
          )
        })}
        {layout.connectors.map((connector) => {
          const from = byId.get(connector.from)!
          const to = byId.get(connector.to)!
          if (!from.counts) return null
          return (
            <div
              key={`pill-${connector.from}`}
              className="absolute flex items-center"
              style={{
                left: connector.label.x + CANVAS_PAD,
                top: connector.label.y + CANVAS_PAD - PILL_HEIGHT / 2,
                height: PILL_HEIGHT,
                maxWidth: CARD.colGap - 8,
              }}
            >
              <CountPill from={from} to={to} counts={from.counts} onAhead={onAhead} onBehind={onBehind} />
            </div>
          )
        })}
      </div>
    </div>
  )
}

/* ----------------------------------------------------------------- view */

/** Header with the rocket icon, the "Pipeline" label, and the pipeline selector (R1.11). */
export function PipelineDiagramHeader({
  projectId,
  pipelines,
  onSelectProject,
  actions,
}: {
  projectId: string
  pipelines: readonly PipelineListEntry[] | null
  onSelectProject: (projectId: string) => void
  actions?: React.ReactNode
}) {
  const selectId = useId()
  const listed = pipelines ?? []
  const known = listed.some((entry) => entry.projectId === projectId)
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <Rocket className="size-4 text-muted-foreground" aria-hidden="true" />
        <label htmlFor={selectId} className="text-sm font-medium">
          Pipeline
        </label>
        <select
          id={selectId}
          className="h-8 rounded-md border bg-background px-2 text-sm"
          value={projectId}
          onChange={(event) => onSelectProject(event.target.value)}
          disabled={listed.length === 0}
        >
          {!known ? <option value={projectId}>{pipelines === null ? 'Loading…' : 'This project'}</option> : null}
          {listed.map((entry) => (
            <option key={entry.projectId} value={entry.projectId}>
              {entry.label}
            </option>
          ))}
        </select>
      </div>
      {actions}
    </div>
  )
}

/** The selector header, the loading, error, and empty states, and the canvas for one pipeline response. */
export function PipelineDiagramView({
  projectId,
  data,
  error,
  loading,
  pipelines,
  onSelectProject,
  onOpenStage,
  onAhead,
  onBehind,
  setupHref,
  headerActions,
}: {
  projectId: string
  data: PipelineDiagramResponse | undefined
  error?: unknown
  loading?: boolean
  pipelines: readonly PipelineListEntry[] | null
  onSelectProject: (projectId: string) => void
  onOpenStage?: (stageId: string) => void
  onAhead?: (sourceStageId: string) => void
  onBehind?: (sourceStageId: string) => void
  setupHref?: string
  headerActions?: React.ReactNode
}) {
  const cards = useMemo(() => diagramCards(data?.stages ?? []), [data?.stages])
  return (
    <section className="flex flex-col gap-3" aria-label="Pipeline" data-slot="pipeline-diagram-view">
      <PipelineDiagramHeader projectId={projectId} pipelines={pipelines} onSelectProject={onSelectProject} actions={headerActions} />
      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {errorMessage(error, 'Could not load the pipeline.')}
        </p>
      ) : null}
      {loading && !data ? <p className="text-sm text-muted-foreground">Loading pipeline…</p> : null}
      {data && !data.pipeline ? (
        <p className="text-sm text-muted-foreground">
          This project has no pipeline yet.
          {setupHref ? (
            <>
              {' '}
              <Link href={setupHref} className="underline underline-offset-4">
                Set one up
              </Link>
              .
            </>
          ) : null}
        </p>
      ) : null}
      {data?.pipeline ? (
        <PipelineDiagramCanvas
          stages={cards}
          onOpenStage={onOpenStage}
          onAhead={onAhead}
          onBehind={onBehind}
          invalidMessage="This pipeline's stages do not form a valid tree. Fix them in Pipeline setup."
        />
      ) : null}
    </section>
  )
}

/* -------------------------------------------------------- connected view */

type DialogState = { kind: 'promote' | 'back'; sourceStageId: string } | null

/**
 * The Pipeline_Diagram of one project with its selector, dialogs, and side
 * sheet. `onSelectProject` defaults to opening that project's Pipeline view;
 * `onPromotionStarted` gets the id of a promotion a dialog started.
 */
export function PipelineDiagram({
  projectId,
  onSelectProject,
  onPromotionStarted,
  setupHref = `${pipelineBoardPath(projectId)}/setup`,
  headerActions,
}: {
  projectId: string
  onSelectProject?: (projectId: string) => void
  onPromotionStarted?: (promotionId: string) => void
  setupHref?: string
  headerActions?: React.ReactNode
}) {
  const pipeline = usePipelineDiagramData(projectId)
  const list = useSWR<PipelineListResponse>('/api/pipelines', fetchPipelines)
  const [dialog, setDialog] = useState<DialogState>(null)
  const [sheetStageId, setSheetStageId] = useState<string | null>(null)

  const data = pipeline.data
  const stages = useMemo(() => data?.stages ?? [], [data?.stages])
  const known = useMemo(() => storiesById(data?.board ?? null), [data?.board])
  const stageById = (id: string | null) => (id === null ? undefined : stages.find((s) => s.id === id))

  const select =
    onSelectProject ??
    ((id: string) => {
      if (id !== projectId) window.location.assign(pipelineBoardPath(id))
    })

  function started(promotionId: string) {
    setDialog(null)
    void pipeline.mutate()
    onPromotionStarted?.(promotionId)
  }

  const source = dialog ? stageById(dialog.sourceStageId) : undefined
  const dest = source ? stageById(source.destinationStageId) : undefined
  const sheetStage = stageById(sheetStageId)

  return (
    <>
      <PipelineDiagramView
        projectId={projectId}
        data={data}
        error={pipeline.error}
        loading={pipeline.isLoading}
        pipelines={list.data?.pipelines ?? (list.error ? [] : null)}
        onSelectProject={select}
        onOpenStage={setSheetStageId}
        onAhead={(id) => setDialog({ kind: 'promote', sourceStageId: id })}
        onBehind={(id) => setDialog({ kind: 'back', sourceStageId: id })}
        setupHref={setupHref}
        headerActions={headerActions}
      />
      {dialog?.kind === 'promote' && source && dest ? (
        <DiagramPromoteDialog
          key={`promote-${source.id}`}
          projectId={projectId}
          source={source}
          dest={dest}
          stories={storyList(source.counts?.ahead ?? [], known)}
          onClose={() => setDialog(null)}
          onStarted={started}
        />
      ) : null}
      {dialog?.kind === 'back' && source ? (
        <DiagramBackPromoteDialog
          key={`back-${source.id}`}
          projectId={projectId}
          stage={source}
          stories={storyList(source.counts?.behind ?? [], known)}
          onClose={() => setDialog(null)}
          onStarted={started}
        />
      ) : null}
      {sheetStage ? (
        <StageSheet
          stage={sheetStage}
          stages={stages}
          board={data?.board ?? null}
          onClose={() => setSheetStageId(null)}
        />
      ) : null}
    </>
  )
}

/* -------------------------------------------------------------- dialogs */

export function StoryChecklist({
  stories,
  selected,
  onToggle,
  disabled,
}: {
  stories: readonly Pick<UserStory, 'id' | 'title'>[]
  selected: ReadonlySet<string>
  onToggle: (id: string) => void
  /** Story ids that cannot be chosen, with the reason shown next to them. */
  disabled?: ReadonlyMap<string, string>
}) {
  return (
    <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
      {stories.map((story) => {
        const reason = disabled?.get(story.id)
        return (
          <li key={story.id}>
            <label className={cn('flex items-center gap-2 text-sm', reason && 'text-muted-foreground')}>
              <input
                type="checkbox"
                checked={selected.has(story.id)}
                disabled={reason !== undefined}
                onChange={() => onToggle(story.id)}
              />
              <span className="font-medium">{story.id}</span> {story.title}
              {reason ? <span className="text-xs">({reason})</span> : null}
            </label>
          </li>
        )
      })}
    </ul>
  )
}

function toggled(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

function DialogActions({ busy, disabled, label, busyLabel, onStart }: { busy: boolean; disabled: boolean; label: string; busyLabel: string; onStart: () => void }) {
  return (
    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
      <Button disabled={busy || disabled} onClick={onStart}>
        {busy ? busyLabel : label}
      </Button>
    </div>
  )
}

/** The promote dialog for one Stage_Connector, listing its ahead stories, all selected (R1.6). */
export function DiagramPromoteDialog({
  projectId,
  source,
  dest,
  stories,
  onClose,
  onStarted,
}: {
  projectId: string
  source: DiagramStage
  dest: DiagramStage
  stories: readonly Pick<UserStory, 'id' | 'title'>[]
  onClose: () => void
  onStarted: (promotionId: string) => void
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(stories.map((s) => s.id)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const storyIds = stories.map((s) => s.id).filter((id) => selected.has(id))
  const blocked = dest.runnability.runnable ? null : dest.runnability.message
  const production = dest.destinationStageId === null

  async function start() {
    setBusy(true)
    setError(null)
    const outcome = await postPromotionAction(
      (url, init) => fetch(url, init),
      `${projectApi(projectId)}/promotions`,
      { sourceStageId: source.id, destStageId: dest.id, storyIds },
      'Could not start the promotion.',
    )
    setBusy(false)
    // A merge conflict still created the promotion; open it so the user can resolve and retry.
    if (outcome.promotion) return onStarted(outcome.promotion.id)
    setError(outcome.error)
  }

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Promote {stageCardLabel(source)} to {stageCardLabel(dest)}
          </DialogTitle>
          <DialogDescription>
            Stories in {source.envBranch} that are not in {dest.envBranch} yet. Each story&apos;s feature branch is merged into a
            promotion branch, validated, and deployed. Only one promotion can run at a time.
          </DialogDescription>
        </DialogHeader>
        {stories.length === 0 ? <p className="text-sm text-muted-foreground">No stories to promote.</p> : null}
        <StoryChecklist stories={stories} selected={selected} onToggle={(id) => setSelected((current) => toggled(current, id))} />
        {production ? (
          <p className="text-sm text-amber-700">
            The destination is the production stage. You will type its label to confirm before it deploys.
          </p>
        ) : null}
        {blocked ? <p className="text-sm text-muted-foreground">{blocked}</p> : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogActions
          busy={busy}
          disabled={blocked !== null || storyIds.length === 0}
          label="Start promotion"
          busyLabel="Starting…"
          onStart={start}
        />
      </DialogContent>
    </Dialog>
  )
}

/**
 * The back-promote dialog for the source stage of a Stage_Connector, listing
 * its behind stories (R1.7). Stories Git does not confirm as missing are shown
 * but cannot be chosen, because the server would refuse them (R22.1).
 */
export function DiagramBackPromoteDialog({
  projectId,
  stage,
  stories,
  onClose,
  onStarted,
}: {
  projectId: string
  stage: DiagramStage
  stories: readonly Pick<UserStory, 'id' | 'title'>[]
  onClose: () => void
  onStarted: (promotionId: string) => void
}) {
  const missing = useSWR<{ stories: UserStory[] }>(
    `${projectApi(projectId)}/back-promotions?destStageId=${encodeURIComponent(stage.id)}`,
    (url: string) => requestJson<{ stories: UserStory[] }>(url, {}, 'Could not load the missing stories.'),
  )
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const confirmed = new Set((missing.data?.stories ?? []).map((s) => s.id))
  const disabled = new Map<string, string>()
  if (missing.data) for (const story of stories) if (!confirmed.has(story.id)) disabled.set(story.id, 'not confirmed by Git')
  const selected = new Set(stories.map((s) => s.id).filter((id) => confirmed.has(id) && !deselected.has(id)))
  const blocked = stage.runnability.runnable ? null : stage.runnability.message

  async function start() {
    setBusy(true)
    setError(null)
    const outcome = await postPromotionAction(
      (url, init) => fetch(url, init),
      `${projectApi(projectId)}/back-promotions`,
      { destStageId: stage.id, storyIds: [...selected].sort() },
      'Could not start the back-promotion.',
    )
    setBusy(false)
    if (outcome.promotion) return onStarted(outcome.promotion.id)
    setError(outcome.error)
  }

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Back-promote into {stageCardLabel(stage)}</DialogTitle>
          <DialogDescription>
            Stories already in a later stage but missing in {stage.envBranch}. They go through the same merge, validation, and
            deploy steps.
          </DialogDescription>
        </DialogHeader>
        {missing.isLoading ? <p className="text-sm text-muted-foreground">Checking Git…</p> : null}
        {missing.error ? (
          <p role="alert" className="text-sm text-destructive">
            {errorMessage(missing.error, 'Could not load the missing stories.')}
          </p>
        ) : null}
        {stories.length === 0 ? <p className="text-sm text-muted-foreground">No missing stories.</p> : null}
        <StoryChecklist
          stories={stories}
          selected={selected}
          disabled={disabled}
          onToggle={(id) => setDeselected((current) => toggled(current, id))}
        />
        {blocked ? <p className="text-sm text-muted-foreground">{blocked}</p> : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogActions
          busy={busy}
          disabled={blocked !== null || selected.size === 0}
          label="Start back-promotion"
          busyLabel="Starting…"
          onStart={start}
        />
      </DialogContent>
    </Dialog>
  )
}

/* ---------------------------------------------------------- stage sheet */

/** The stage's User_Stories with their Story_Stage_Status and its latest Pipeline_Runs (R1.8). */
export function StageSheetBody({
  stage,
  stages,
  board,
}: {
  stage: DiagramStage
  stages: readonly DiagramStage[]
  board: readonly BoardColumn[] | null
}) {
  const rows = stageStories(board, stage.id)
  const labelOf = (id: string) => {
    const found = stages.find((s) => s.id === id)
    return found ? stageCardLabel(found) : id
  }
  const unavailable = stage.availability.available ? null : stage.availability
  return (
    <div className="flex flex-col gap-5">
      {unavailable ? (
        <p role="status" className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive">
          Unavailable: {unavailable.message}
        </p>
      ) : null}
      <section className="flex flex-col gap-2" aria-label="User stories">
        <h3 className="text-sm font-medium">User stories</h3>
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">No user stories in this stage.</p> : null}
        <ul className="flex flex-col gap-1">
          {rows.map((row) => (
            <li key={row.id} className="flex items-baseline justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">
                <span className="font-medium">{row.id}</span> {row.title}
              </span>
              <span data-stage-status={row.display} className={cn('shrink-0 text-xs', stageDisplayClass(row.display))}>
                {STAGE_DISPLAY_LABELS[row.display]}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2" aria-label="Latest pipeline runs">
        <h3 className="text-sm font-medium">Latest pipeline runs</h3>
        {stage.recentRuns.length === 0 ? (
          <p className="text-sm text-muted-foreground">No pipeline runs into this stage yet.</p>
        ) : null}
        <ul className="flex flex-col divide-y rounded-md border">
          {stage.recentRuns.map((run) => (
            <li key={run.id} className="flex flex-col gap-0.5 px-3 py-2 text-sm" data-run-status={run.status}>
              <span className="flex items-baseline justify-between gap-2">
                <span className="font-medium">{run.id}</span>
                <span className="text-xs">{RUN_STATUS_LABELS[run.status]}</span>
              </span>
              <span className="text-xs text-muted-foreground">
                From {labelOf(run.sourceStageId)} · {run.storyIds.join(', ') || 'no stories'}
              </span>
              <span className="text-xs text-muted-foreground">
                Started {formatTime(run.startedAt)}
                {run.finishedAt ? ` · finished ${formatTime(run.finishedAt)}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}

function StageSheet({
  stage,
  stages,
  board,
  onClose,
}: {
  stage: DiagramStage
  stages: readonly DiagramStage[]
  board: readonly BoardColumn[] | null
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="top-0 right-0 left-auto h-full max-h-none w-full max-w-md translate-x-0 translate-y-0 content-start overflow-y-auto rounded-none sm:max-w-md data-open:zoom-in-100 data-closed:zoom-out-100">
        <DialogHeader>
          <DialogTitle>{stageCardLabel(stage)}</DialogTitle>
          <DialogDescription>
            Branch {stage.envBranch} · {STAGE_TYPE_LABELS[stage.stageType]}
          </DialogDescription>
        </DialogHeader>
        <StageSheetBody stage={stage} stages={stages} board={board} />
      </DialogContent>
    </Dialog>
  )
}
