'use client'

import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { Plus } from 'lucide-react'
import { ApprovalsLink } from '@/components/approvals-link'
import { ErrorNotice, INPUT_CLASS, SectionHeader } from '@/components/orgs/shared'
import { SettingsLink } from '@/components/settings-link'
import { Button } from '@/components/ui/button'
import { useEnvironments } from '@/components/use-environments'
import { dataScreenState, isActiveRunStatus, type DataScreenState } from '@/lib/data-migration/screen-view'
import type { MigrationPlan, PlanSummary } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { CompareTab } from './compare-tab'
import { DataTabs } from './data-tabs'
import { PlanBasicsSection } from './plan-basics-section'
import { CreatePlanDialog, DeletePlanDialog, DuplicatePlanDialog } from './plan-dialogs'
import { PlanEditor } from './plan-editor'
import { PlanList } from './plan-list'
import { RunPanel } from './run-panel'
import { usePlan, usePlans, useReloadPlans } from './use-data-migration'

const DASHBOARD_PATH = '/dashboard'

/**
 * The Data_Migration_Screen at `/data`: Plans, Runs, and Compare tabs. The tab
 * and the selected plan are kept in the address (`?tab=&plan=`).
 */
export function DataMigrationScreen() {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const state = dataScreenState.parse(searchParams)

  const plans = usePlans()
  const reloadPlans = useReloadPlans()
  const { environments, error: environmentsError } = useEnvironments()
  const [creating, setCreating] = useState(false)
  const [duplicating, setDuplicating] = useState<PlanSummary | null>(null)
  const [deleting, setDeleting] = useState<PlanSummary | null>(null)

  const planList = plans.data?.plans ?? null
  const allNames = (planList ?? []).map((plan) => plan.name)
  // A plan that is gone (deleted, or of the other mode) is treated as not selected.
  const selected = planList?.find((plan) => plan.id === state.planId) ?? null

  function navigate(next: DataScreenState) {
    router.push(`${pathname}${dataScreenState.serialize(next)}`, { scroll: false })
  }

  function openPlan(plan: Pick<MigrationPlan | PlanSummary, 'id'>) {
    navigate({ tab: 'plans', planId: plan.id })
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={DASHBOARD_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All deployments
          </Link>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h1 className="text-xl font-semibold tracking-tight">Data</h1>
              <p className="text-sm text-muted-foreground">
                Copy records between orgs with their relationships intact, and compare records between orgs. Records stay
                on this computer.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <SettingsLink />
              <ApprovalsLink />
              <Button size="sm" onClick={() => setCreating(true)}>
                <Plus aria-hidden />
                New plan
              </Button>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-6 py-8 md:px-10">
        {environmentsError ? <ErrorNotice error={null} fallback={environmentsError} /> : null}
        <DataTabs active={state.tab} onSelect={(tab) => navigate({ tab, planId: state.planId })}>
          {state.tab === 'plans' ? (
            <PlansTab
              plans={planList}
              isLoading={plans.isLoading}
              error={plans.error}
              environments={environments}
              selected={selected}
              onOpen={openPlan}
              onDuplicate={setDuplicating}
              onDelete={setDeleting}
              onSaved={() => void reloadPlans()}
              otherNames={allNames.filter((name) => name !== selected?.name)}
            />
          ) : null}
          {state.tab === 'runs' ? (
            <RunsTab
              plans={planList}
              selected={selected}
              environments={environments}
              onSelect={(planId) => navigate({ tab: 'runs', planId })}
              onRunsChanged={() => void reloadPlans()}
            />
          ) : null}
          {state.tab === 'compare' ? (
            <CompareTab
              plans={planList}
              selectedPlan={selected}
              environments={environments}
              onRunsChanged={() => void reloadPlans()}
            />
          ) : null}
        </DataTabs>
      </main>

      <CreatePlanDialog
        open={creating}
        onOpenChange={setCreating}
        environments={environments}
        otherNames={allNames}
        onCreated={(plan) => {
          void reloadPlans()
          openPlan(plan)
        }}
      />
      <DuplicatePlanDialog
        plan={duplicating}
        otherNames={allNames}
        onClose={() => setDuplicating(null)}
        onDuplicated={(plan) => {
          void reloadPlans()
          openPlan(plan)
        }}
      />
      <DeletePlanDialog
        plan={deleting}
        onClose={() => setDeleting(null)}
        onDeleted={(plan) => {
          if (plan.id === state.planId) navigate({ tab: state.tab, planId: null })
          void reloadPlans()
        }}
      />
    </div>
  )
}

/** The plan list next to the selected plan's basics and objects. */
export function PlansTab({
  plans,
  isLoading,
  error,
  environments,
  selected,
  otherNames,
  onOpen,
  onDuplicate,
  onDelete,
  onSaved,
}: {
  plans: readonly PlanSummary[] | null
  isLoading: boolean
  error: unknown
  environments: readonly EnvironmentWithStatus[] | null
  selected: PlanSummary | null
  /** Names of every plan except the selected one. */
  otherNames: readonly string[]
  onOpen: (plan: PlanSummary) => void
  onDuplicate: (plan: PlanSummary) => void
  onDelete: (plan: PlanSummary) => void
  onSaved: (plan: MigrationPlan) => void
}) {
  return (
    <div className="flex flex-col gap-6 lg:grid lg:grid-cols-[22rem_minmax(0,1fr)] lg:items-start">
      <section aria-labelledby="data-plans-heading" className="flex flex-col gap-3">
        <SectionHeader
          id="data-plans-heading"
          title="Migration plans"
          description="Saved plans for copying records from one org to another."
        />
        <PlanList
          plans={plans}
          isLoading={isLoading}
          error={error}
          environments={environments}
          selectedId={selected?.id ?? null}
          onOpen={onOpen}
          onDuplicate={onDuplicate}
          onDelete={onDelete}
        />
      </section>
      <div className="min-w-0">
        {selected ? (
          <PlanDetail
            key={selected.id}
            summary={selected}
            environments={environments}
            otherNames={otherNames}
            onSaved={onSaved}
          />
        ) : plans && plans.length > 0 ? (
          <p className="text-sm text-muted-foreground">Choose a plan to see and change it.</p>
        ) : null}
      </div>
    </div>
  )
}

/** One plan: its basics and its objects. The plan is read with `GET /api/data/plans/[id]`. */
function PlanDetail({
  summary,
  environments,
  otherNames,
  onSaved,
}: {
  summary: PlanSummary
  environments: readonly EnvironmentWithStatus[] | null
  otherNames: readonly string[]
  onSaved: (plan: MigrationPlan) => void
}) {
  const detail = usePlan(summary.id)
  const plan = detail.data?.plan ?? null
  const locked = summary.latestRun !== null && isActiveRunStatus(summary.latestRun.status)

  function saved(updated: MigrationPlan) {
    void detail.mutate({ plan: updated }, { revalidate: false })
    onSaved(updated)
  }

  return (
    <div className="flex flex-col gap-8" data-slot="plan-detail">
      <h2 className="sr-only">{summary.name}</h2>
      {detail.error ? <ErrorNotice error={detail.error} fallback="Could not load the migration plan." /> : null}
      {detail.isLoading && !plan ? <p className="text-sm text-muted-foreground">Loading plan…</p> : null}
      {plan ? (
        <>
          <PlanBasicsSection
            plan={plan}
            environments={environments}
            otherNames={otherNames}
            locked={locked}
            onSaved={saved}
          />
          <PlanEditor plan={plan} environments={environments} locked={locked} onSaved={saved} />
        </>
      ) : null}
    </div>
  )
}

/** Runs of one plan: a plan picker and the run panel. */
export function RunsTab({
  plans,
  selected,
  environments,
  onSelect,
  onRunsChanged,
}: {
  plans: readonly PlanSummary[] | null
  selected: PlanSummary | null
  environments: readonly EnvironmentWithStatus[] | null
  onSelect: (planId: string | null) => void
  onRunsChanged: () => void
}) {
  const pickerId = 'data-runs-plan'
  return (
    <div className="flex flex-col gap-6">
      <div className="flex max-w-sm flex-col gap-1">
        <label htmlFor={pickerId} className="text-xs font-medium">
          Plan
        </label>
        <select
          id={pickerId}
          value={selected?.id ?? ''}
          disabled={plans === null}
          onChange={(event) => onSelect(event.target.value === '' ? null : event.target.value)}
          className={INPUT_CLASS}
        >
          <option value="">{plans === null ? 'Loading plans…' : 'Choose a plan'}</option>
          {(plans ?? []).map((plan) => (
            <option key={plan.id} value={plan.id}>
              {plan.name}
            </option>
          ))}
        </select>
      </div>
      {selected ? (
        <RunPanel key={selected.id} plan={selected} environments={environments} onRunsChanged={onRunsChanged} />
      ) : (
        <p className="text-sm text-muted-foreground">Choose a plan to dry-run it, run it, and see its runs.</p>
      )}
    </div>
  )
}
