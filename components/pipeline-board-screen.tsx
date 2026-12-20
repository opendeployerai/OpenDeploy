'use client'

import Link from 'next/link'
import { useState } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import {
  isActivePromotion,
  pipelineBoardPath,
  projectApi,
  promotionStateLabel,
  RUN_STATUS_LABELS,
  stageLabel,
  type StageSummary,
} from '@/lib/pipeline/pipeline-view'
import type { PromotionListItem } from '@/lib/pipeline/runs'
import { cn } from '@/lib/utils'
import { AgentBadge } from './agent-badge'
import { PipelineDiagram, usePipelineDiagramData } from './pipeline-diagram'
import { PromotionDetail } from './promotion-detail'

type PromotionsResponse = { promotions: PromotionListItem[] }

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const fetchPromotions = (url: string) => requestJson<PromotionsResponse>(url, {}, 'Could not load promotions.')

/** The standalone project Pipeline page: its own header around the `PipelinePanel`. */
export function PipelineBoardScreen({ projectId }: { projectId: string }) {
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
              <p className="text-sm text-muted-foreground">{PIPELINE_INTRO}</p>
            </div>
            <Link href={`${pipelineBoardPath(projectId)}/setup`} className="text-sm underline underline-offset-4">
              Pipeline setup
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-6 py-8 md:px-10">
        <PipelinePanel projectId={projectId} />
      </main>
    </div>
  )
}

export const PIPELINE_INTRO =
  'Stages and the stories waiting to move. Click a count to promote or back-promote, or a stage for its stories and runs.'

/**
 * The Pipeline_Diagram (R1) and the promotion list with details, without a page header (the
 * Pipeline tab). The props pass through to the `PipelineDiagram`.
 */
export function PipelinePanel({
  projectId,
  onSelectProject,
  setupHref,
  headerActions,
  editable,
}: {
  projectId: string
  onSelectProject?: (projectId: string) => void
  setupHref?: string
  headerActions?: React.ReactNode
  /** Show the add and remove stage controls on the canvas (the Project_Page Pipeline tab). */
  editable?: boolean
}) {
  const api = projectApi(projectId)
  // Same SWR key as the diagram, so both read one cache entry and refresh together (R1.13).
  const pipeline = usePipelineDiagramData(projectId)
  const promotions = useSWR<PromotionsResponse>(`${api}/promotions`, fetchPromotions)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const refresh = () => Promise.all([pipeline.mutate(), promotions.mutate()])
  const data = pipeline.data
  const stages = data?.stages ?? []
  const list = promotions.data?.promotions ?? []
  const selected = list.find((p) => p.id === selectedId) ?? null
  const destStage = selected ? stages.find((s) => s.id === selected.destStageId) : undefined

  return (
    <div className="flex flex-col gap-6">
      <PipelineDiagram
        projectId={projectId}
        onSelectProject={onSelectProject}
        setupHref={setupHref}
        headerActions={headerActions}
        editable={editable}
        onPromotionStarted={(id) => {
          setSelectedId(id)
          void refresh()
        }}
      />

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
              production={destStage !== undefined && destStage.destinationStageId === null}
              onChanged={() => void refresh()}
              onClose={() => setSelectedId(null)}
            />
          ) : null}
        </section>
      ) : null}
    </div>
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
