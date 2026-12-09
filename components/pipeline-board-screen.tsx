'use client'

import Link from 'next/link'
import { useState } from 'react'
import useSWR from 'swr'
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
import {
  cardStatusText,
  isActivePromotion,
  nextPromotion,
  pipelineBoardPath,
  postPromotionAction,
  projectApi,
  promotionStateLabel,
  RUN_STATUS_LABELS,
  STAGE_DISPLAY_LABELS,
  stageDisplayClass,
  stageLabel,
  type StageSummary,
} from '@/lib/pipeline/pipeline-view'
import type { BoardColumn } from '@/lib/pipeline/status'
import type { PromotionListItem } from '@/lib/pipeline/runs'
import type { Pipeline, UserStory } from '@/lib/pipeline/types'
import { cn } from '@/lib/utils'
import { AgentBadge } from './agent-badge'
import { PromotionDetail } from './promotion-detail'

type PipelineResponse = { pipeline: Pipeline | null; stages: StageSummary[]; board: BoardColumn[] | null }
type PromotionsResponse = { promotions: PromotionListItem[] }

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const fetchPipeline = (url: string) => requestJson<PipelineResponse>(url, {}, 'Could not load the pipeline.')
const fetchPromotions = (url: string) => requestJson<PromotionsResponse>(url, {}, 'Could not load promotions.')

export function PipelineBoardScreen({ projectId }: { projectId: string }) {
  const api = projectApi(projectId)
  const pipeline = useSWR<PipelineResponse>(`${api}/pipeline`, fetchPipeline)
  const promotions = useSWR<PromotionsResponse>(`${api}/promotions`, fetchPromotions)
  const [promoting, setPromoting] = useState<number | null>(null)
  const [backPromoting, setBackPromoting] = useState<number | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const refresh = () => Promise.all([pipeline.mutate(), promotions.mutate()])
  const data = pipeline.data
  const stages = data?.stages ?? []
  const list = promotions.data?.promotions ?? []
  const selected = list.find((p) => p.id === selectedId) ?? null
  const destStage = selected ? stages.find((s) => s.id === selected.destStageId) : undefined
  const lastStageId = stages.length > 0 ? stages[stages.length - 1].id : null

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={`/projects/${encodeURIComponent(projectId)}`}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← Project
          </Link>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h1 className="text-xl font-semibold tracking-tight">Pipeline</h1>
              <p className="text-sm text-muted-foreground">Stories by stage. Promote a stage&apos;s stories to the next one.</p>
            </div>
            <Link href={`${pipelineBoardPath(projectId)}/setup`} className="text-sm underline underline-offset-4">
              Pipeline setup
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-6 py-8 md:px-10">
        {pipeline.error ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {errorMessage(pipeline.error, 'Could not load the pipeline.')}
          </p>
        ) : null}
        {pipeline.isLoading && !data ? <p className="text-sm text-muted-foreground">Loading pipeline…</p> : null}
        {data && !data.board ? (
          <p className="text-sm text-muted-foreground">
            This project has no pipeline yet.{' '}
            <Link href={`${pipelineBoardPath(projectId)}/setup`} className="underline underline-offset-4">
              Set one up
            </Link>
            .
          </p>
        ) : null}
        {data?.board ? (
          <Board
            board={data.board}
            stages={stages}
            onPromote={setPromoting}
            onBackPromote={setBackPromoting}
          />
        ) : null}

        {data?.board ? (
          <section aria-labelledby="promotions-heading" className="flex flex-col gap-3">
            <h2 id="promotions-heading" className="text-sm font-medium text-muted-foreground">
              Promotions
            </h2>
            {promotions.error ? (
              <p role="alert" className="text-sm text-destructive">
                {errorMessage(promotions.error, 'Could not load promotions.')}
              </p>
            ) : null}
            {list.length === 0 ? <p className="text-sm text-muted-foreground">No promotions yet.</p> : null}
            {list.length > 0 ? <PromotionList promotions={list} stages={stages} selectedId={selectedId} onSelect={setSelectedId} /> : null}
            {selected ? (
              <PromotionDetail
                key={selected.id}
                projectId={projectId}
                promotion={selected}
                destLabel={destStage?.environmentLabel ?? null}
                production={selected.destStageId === lastStageId}
                onChanged={() => void refresh()}
                onClose={() => setSelectedId(null)}
              />
            ) : null}
          </section>
        ) : null}
      </main>

      {data?.board && promoting !== null ? (
        <PromoteDialog
          projectId={projectId}
          board={data.board}
          stages={stages}
          index={promoting}
          onClose={() => setPromoting(null)}
          onStarted={(id) => {
            setPromoting(null)
            setSelectedId(id)
            void refresh()
          }}
        />
      ) : null}
      {data?.board && backPromoting !== null ? (
        <BackPromoteDialog
          projectId={projectId}
          board={data.board}
          stages={stages}
          index={backPromoting}
          onClose={() => setBackPromoting(null)}
          onStarted={(id) => {
            setBackPromoting(null)
            setSelectedId(id)
            void refresh()
          }}
        />
      ) : null}
    </div>
  )
}

/** One column per stage; cards sit under their current stage, with missing-story badges (R23.6, R22.2). */
export function Board({
  board,
  stages,
  onPromote,
  onBackPromote,
}: {
  board: readonly BoardColumn[]
  stages: readonly StageSummary[]
  onPromote: (index: number) => void
  onBackPromote: (index: number) => void
}) {
  return (
    <ol
      aria-label="Pipeline stages"
      className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border md:[grid-template-columns:repeat(var(--cols),minmax(0,1fr))]"
      style={{ '--cols': board.length } as React.CSSProperties}
    >
      {board.map((column, index) => {
        const stage = stages.find((s) => s.id === column.stage.id)
        const next = nextPromotion(board, stages, index)
        const isLast = index === board.length - 1
        return (
          <li key={column.stage.id} className="flex min-w-0 flex-col gap-3 bg-card p-4">
            <div className="flex flex-col gap-0.5">
              <span className="truncate text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {stageLabel(stage, column.stage.envBranch)}
              </span>
              {stage && !stage.runnability.runnable ? (
                <span className="text-xs text-destructive">Not runnable: {stage.runnability.message}</span>
              ) : null}
            </div>

            {column.missing.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span
                  className="rounded-md border border-amber-500/50 px-1.5 py-0.5 text-xs text-amber-700"
                  title={column.missing.map((s) => s.id).join(', ')}
                >
                  {column.missing.length} missing
                </span>
                <Button variant="ghost" size="sm" onClick={() => onBackPromote(index)}>
                  Back-promote
                </Button>
              </div>
            ) : null}

            {column.cards.length === 0 ? <p className="text-sm text-muted-foreground">No stories</p> : null}
            <ul className="flex flex-col gap-2">
              {column.cards.map((card) => (
                <li key={card.story.id} className="flex flex-col gap-1 rounded-md border p-2">
                  <span className="text-xs font-medium">{card.story.id}</span>
                  <span className="text-sm">{card.story.title}</span>
                  <span data-stage-status={card.displayHere} className={cn('text-xs', stageDisplayClass(card.displayHere))}>
                    {cardStatusText(card.displayHere)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {card.byStage.map((cell) => `${STAGE_DISPLAY_LABELS[cell.display]}`).join(' / ')}
                  </span>
                </li>
              ))}
            </ul>

            {!isLast ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!next.ok}
                title={next.ok ? undefined : next.reason}
                onClick={() => onPromote(index)}
              >
                Promote to next stage
              </Button>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}

export function PromotionList({
  promotions,
  stages,
  selectedId,
  onSelect,
}: {
  promotions: readonly PromotionListItem[]
  stages: readonly StageSummary[]
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const label = (id: string) => stageLabel(stages.find((s) => s.id === id), id)
  return (
    <ul className="divide-y rounded-lg border">
      {promotions.map((promotion) => (
        <li key={promotion.id} className={cn('flex flex-wrap items-center gap-3 px-4 py-2', promotion.id === selectedId && 'bg-muted/40')}>
          <span className="text-sm font-medium">{promotion.id}</span>
          <AgentBadge startedBy={promotion.startedBy} />
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {label(promotion.sourceStageId)} → {label(promotion.destStageId)}: {promotion.storyIds.join(', ')}
            {promotion.isBackPromotion ? ' (back-promotion)' : ''}
          </span>
          <span className="rounded-md border px-2 py-0.5 text-xs">{promotionStateLabel(promotion.state)}</span>
          {promotion.latestRunStatus ? (
            <span
              data-run-status={promotion.latestRunStatus}
              className={cn(
                'text-xs',
                promotion.latestRunStatus === 'awaiting_approval' ? 'font-medium text-amber-700' : 'text-muted-foreground',
              )}
            >
              Run: {RUN_STATUS_LABELS[promotion.latestRunStatus]}
            </span>
          ) : null}
          <span className="text-xs text-muted-foreground">{isActivePromotion(promotion.state) ? 'Active' : ''}</span>
          <Button variant="ghost" size="sm" onClick={() => onSelect(promotion.id)}>
            Details
          </Button>
        </li>
      ))}
    </ul>
  )
}

function StoryChecklist({
  stories,
  selected,
  onToggle,
}: {
  stories: readonly Pick<UserStory, 'id' | 'title'>[]
  selected: ReadonlySet<string>
  onToggle: (id: string) => void
}) {
  return (
    <ul className="flex flex-col gap-1">
      {stories.map((story) => (
        <li key={story.id}>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={selected.has(story.id)} onChange={() => onToggle(story.id)} />
            <span className="font-medium">{story.id}</span> {story.title}
          </label>
        </li>
      ))}
    </ul>
  )
}

function toggled(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

function PromoteDialog({
  projectId,
  board,
  stages,
  index,
  onClose,
  onStarted,
}: {
  projectId: string
  board: readonly BoardColumn[]
  stages: readonly StageSummary[]
  index: number
  onClose: () => void
  onStarted: (promotionId: string) => void
}) {
  const column = board[index]
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(column.cards.map((c) => c.story.id)))
  const plan = nextPromotion(board, stages, index, selected)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function start() {
    if (!plan.ok) return
    setBusy(true)
    setError(null)
    const outcome = await postPromotionAction(
      (url, init) => fetch(url, init),
      `${projectApi(projectId)}/promotions`,
      { sourceStageId: plan.sourceStage.id, destStageId: plan.destStage.id, storyIds: plan.storyIds },
      'Could not start the promotion.',
    )
    setBusy(false)
    if (outcome.promotion) {
      // A merge conflict still created the promotion; open it so the user can resolve and retry.
      onStarted(outcome.promotion.id)
      return
    }
    setError(outcome.error)
  }

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Promote to {plan.ok ? stageLabel(plan.destStage, '') : 'the next stage'}</DialogTitle>
          <DialogDescription>
            Each story&apos;s feature branch is merged into a promotion branch, validated, and deployed. Only one promotion can
            run at a time.
          </DialogDescription>
        </DialogHeader>
        <StoryChecklist
          stories={column.cards.map((c) => c.story)}
          selected={selected}
          onToggle={(id) => setSelected((current) => toggled(current, id))}
        />
        {plan.ok && plan.production ? (
          <p className="text-sm text-amber-700">
            The destination is the production stage. You will type its label to confirm before it deploys.
          </p>
        ) : null}
        {!plan.ok ? <p className="text-sm text-muted-foreground">{plan.reason}</p> : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={busy || !plan.ok} onClick={start}>
            {busy ? 'Starting…' : 'Start promotion'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Back-promotion into a lower stage: lists the stories Git and status agree are missing (R22.2, R22.3). */
function BackPromoteDialog({
  projectId,
  board,
  stages,
  index,
  onClose,
  onStarted,
}: {
  projectId: string
  board: readonly BoardColumn[]
  stages: readonly StageSummary[]
  index: number
  onClose: () => void
  onStarted: (promotionId: string) => void
}) {
  const column = board[index]
  const dest = stages.find((s) => s.id === column.stage.id)
  const { data, error: loadError, isLoading } = useSWR<{ stories: UserStory[] }>(
    `${projectApi(projectId)}/back-promotions?destStageId=${encodeURIComponent(column.stage.id)}`,
    (url: string) => requestJson<{ stories: UserStory[] }>(url, {}, 'Could not load the missing stories.'),
  )
  // Every missing story starts selected; the user's unchecks are tracked.
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const selected = new Set((data?.stories ?? []).map((s) => s.id).filter((id) => !deselected.has(id)))

  async function start() {
    setBusy(true)
    setError(null)
    const outcome = await postPromotionAction(
      (url, init) => fetch(url, init),
      `${projectApi(projectId)}/back-promotions`,
      { destStageId: column.stage.id, storyIds: [...selected].sort() },
      'Could not start the back-promotion.',
    )
    setBusy(false)
    if (outcome.promotion) return onStarted(outcome.promotion.id)
    setError(outcome.error)
  }

  const missing = data?.stories ?? []
  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Back-promote into {stageLabel(dest, column.stage.envBranch)}</DialogTitle>
          <DialogDescription>
            Stories already deployed to a higher stage but missing here. They go through the same merge, validation, and deploy
            steps.
          </DialogDescription>
        </DialogHeader>
        {isLoading ? <p className="text-sm text-muted-foreground">Checking Git…</p> : null}
        {loadError ? (
          <p role="alert" className="text-sm text-destructive">
            {errorMessage(loadError, 'Could not load the missing stories.')}
          </p>
        ) : null}
        {data && missing.length === 0 ? <p className="text-sm text-muted-foreground">No missing stories.</p> : null}
        <StoryChecklist stories={missing} selected={selected} onToggle={(id) => setDeselected((c) => toggled(c, id))} />
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={busy || selected.size === 0} onClick={start}>
            {busy ? 'Starting…' : 'Start back-promotion'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
