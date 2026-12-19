'use client'

import { useCallback, useId, useState } from 'react'
import { Plus } from 'lucide-react'
import { ErrorNotice, INPUT_CLASS, SectionHeader } from '@/components/orgs/shared'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { Button } from '@/components/ui/button'
import {
  addableObjects,
  draftProblems,
  filterInputOf,
  newPlanObject,
  objectsEqual,
  optionsEqual,
  parseFilterInput,
  planObjectsBody,
  type FieldSelectionView,
  type FilterInput,
} from '@/lib/data-migration/plan-editor-view'
import { DataApiError, planEndpoint, requestDataJson } from '@/lib/data-migration/screen-view'
import type { MigrationPlan, PlanObject, RunOptions } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { LoadOrderPanel } from './plan-editor/load-order-panel'
import { ObjectCard } from './plan-editor/object-card'
import { SkipMigratedOption } from './plan-editor/skip-migrated-option'
import { useLoadDescribe, useLoadOrder, useOfferedObjects } from './plan-editor/use-plan-editor'

export type PlanEditorProps = {
  plan: MigrationPlan
  environments: readonly EnvironmentWithStatus[] | null
  /** True while a run of the plan is active; the plan cannot be changed (R1.8). */
  locked: boolean
  /** Called with the plan the server returned after a save. */
  onSaved: (plan: MigrationPlan) => void
}

function filterInputsOf(objects: readonly PlanObject[]): Record<string, FilterInput> {
  return Object.fromEntries(objects.map((o) => [o.object, filterInputOf(o.filter)]))
}

/** The draft with each filter box applied when it parses; an invalid box keeps the saved filter. */
function withFilters(objects: readonly PlanObject[], inputs: Record<string, FilterInput>): PlanObject[] {
  return objects.map((o) => {
    const input = inputs[o.object]
    const parsed = input ? parseFilterInput(input) : null
    return parsed?.ok ? { ...o, filter: parsed.filter } : o
  })
}

/**
 * The Plan_Objects of a Migration_Plan (R2 to R5): an object picker of the
 * objects offered for the plan's orgs (R2.1), one card per object with its
 * filter, Operation, fields, Lookup_Rules, and Masking_Rules, and the saved
 * plan's Load_Order (R3.5), and the "Skip migrated records" option (R11.2). Changes are kept as a draft and saved together with
 * `PUT /api/data/plans/[id]`, which checks them against both orgs.
 */
export function PlanEditor({ plan, locked, onSaved }: PlanEditorProps) {
  const idPrefix = useId()
  const [syncedVersion, setSyncedVersion] = useState(plan.updatedAt)
  const [draft, setDraft] = useState<PlanObject[]>(plan.objects)
  const [draftOptions, setDraftOptions] = useState<RunOptions>(plan.options)
  const [filterInputs, setFilterInputs] = useState<Record<string, FilterInput>>(() => filterInputsOf(plan.objects))
  const [views, setViews] = useState<Record<string, FieldSelectionView>>({})
  const [picked, setPicked] = useState('')
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<unknown>(null)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<unknown>(null)
  const [objectErrors, setObjectErrors] = useState<Record<string, unknown>>({})
  const [problems, setProblems] = useState<ReturnType<typeof draftProblems>>([])
  const [saved, setSaved] = useState(false)
  const [autoCheck, setAutoCheck] = useState<{ token: number; objects: string[] } | null>(null)

  // A new version of the plan (this editor's save, or a basics save) replaces the draft.
  if (plan.updatedAt !== syncedVersion) {
    setSyncedVersion(plan.updatedAt)
    setDraft(plan.objects)
    setDraftOptions(plan.options)
    setFilterInputs(filterInputsOf(plan.objects))
  }

  const offered = useOfferedObjects(plan.id, plan.sourceEnvId, plan.targetEnvId)
  const loadDescribe = useLoadDescribe()
  const loadOrder = useLoadOrder(plan.id, plan.updatedAt, plan.objects.length > 0)

  const onView = useCallback((object: string, view: FieldSelectionView) => {
    setViews((current) => (current[object] === view ? current : { ...current, [object]: view }))
  }, [])

  const effective = withFilters(draft, filterInputs)
  const invalidFilter = draft.some((o) => {
    const input = filterInputs[o.object]
    return input ? !parseFilterInput(input).ok : false
  })
  const dirty = invalidFilter || !objectsEqual(effective, plan.objects) || !optionsEqual(draftOptions, plan.options)
  const names = draft.map((o) => o.object)
  const choices = offered.data ? addableObjects(offered.data.objects, draft) : []
  const disabled = locked || saving

  function edited() {
    setSaved(false)
    setProblems([])
  }

  function updateObject(next: PlanObject) {
    setDraft((current) => current.map((o) => (o.object === next.object ? next : o)))
    edited()
  }

  function removeObject(object: string) {
    setDraft((current) => current.filter((o) => o.object !== object))
    setFilterInputs((current) => {
      const next = { ...current }
      delete next[object]
      return next
    })
    edited()
  }

  async function addObject() {
    if (picked === '') return
    setAdding(true)
    setAddError(null)
    try {
      const view = await loadDescribe(plan.sourceEnvId, plan.targetEnvId, picked)
      const planObject = newPlanObject(view)
      setViews((current) => ({ ...current, [view.object]: view }))
      setDraft((current) => (current.some((o) => o.object === planObject.object) ? current : [...current, planObject]))
      setFilterInputs((current) => ({ ...current, [planObject.object]: filterInputOf(planObject.filter) }))
      setPicked('')
      edited()
    } catch (caught) {
      setAddError(caught)
    } finally {
      setAdding(false)
    }
  }

  function reset() {
    setDraft(plan.objects)
    setDraftOptions(plan.options)
    setFilterInputs(filterInputsOf(plan.objects))
    setFormError(null)
    setObjectErrors({})
    setProblems([])
  }

  async function save() {
    setFormError(null)
    setObjectErrors({})
    setSaved(false)
    if (invalidFilter) {
      setProblems(
        draft.flatMap((o) => {
          const parsed = parseFilterInput(filterInputs[o.object] ?? filterInputOf(o.filter))
          return parsed.ok ? [] : [{ object: o.object, field: null, message: parsed.reason }]
        }),
      )
      return
    }
    const found = draftProblems(effective, views)
    setProblems(found)
    if (found.length > 0) return
    setSaving(true)
    try {
      const { plan: updated } = await requestDataJson<{ plan: MigrationPlan }>(
        planEndpoint(plan.id),
        { method: 'PUT', body: JSON.stringify(planObjectsBody(plan, effective, draftOptions)) },
        'Could not save the migration plan.',
      )
      // Saving a filter shows its record count (R2.9).
      const before = new Map(plan.objects.map((o) => [o.object, JSON.stringify(o.filter)]))
      const changed = updated.objects
        .filter((o) => (o.filter.condition !== null || o.filter.limit !== null) && before.get(o.object) !== JSON.stringify(o.filter))
        .map((o) => o.object)
      if (changed.length > 0) setAutoCheck((current) => ({ token: (current?.token ?? 0) + 1, objects: changed }))
      setSaved(true)
      onSaved(updated)
    } catch (caught) {
      if (caught instanceof DataApiError && caught.object && draft.some((o) => o.object === caught.object)) {
        setObjectErrors({ [caught.object]: caught })
      } else {
        setFormError(caught)
      }
    } finally {
      setSaving(false)
    }
  }

  const headingId = `${idPrefix}-heading`
  const pickerId = `${idPrefix}-picker`
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4" data-slot="plan-editor">
      <SectionHeader
        id={headingId}
        title="Objects"
        description="The objects this plan copies, with their filters, fields, lookups, and masking, and whether runs skip records already migrated."
      />
      {locked ? (
        <p className="text-sm text-muted-foreground">A run of this plan is in progress. The objects and options cannot be changed until it finishes.</p>
      ) : null}

      <div className="flex flex-wrap items-end gap-2 rounded-lg border p-4">
        <div className="flex min-w-64 flex-1 flex-col gap-1">
          <label htmlFor={pickerId} className="text-xs font-medium">
            Add an object
          </label>
          <select
            id={pickerId}
            value={picked}
            disabled={disabled || adding || !offered.data}
            onChange={(event) => setPicked(event.target.value)}
            className={INPUT_CLASS}
          >
            <option value="">
              {offered.view.kind === 'loading'
                ? 'Reading objects from both orgs…'
                : choices.length === 0
                  ? 'No more objects to add'
                  : 'Choose an object'}
            </option>
            {choices.map((o) => (
              <option key={o.name} value={o.name}>
                {o.label && o.label !== o.name ? `${o.label} (${o.name})` : o.name}
              </option>
            ))}
          </select>
        </div>
        <Button type="button" size="sm" disabled={disabled || adding || picked === ''} onClick={() => void addObject()}>
          <Plus aria-hidden />
          {adding ? 'Adding…' : 'Add'}
        </Button>
        <div className="flex basis-full flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Only objects that exist in both orgs and can be created in the target org are offered.
          </p>
          {/* The older Read_Time of the two orgs' object lists, with Refresh and failure or retry status (R3.1, R7.4). */}
          {offered.view.kind !== 'error' ? (
            <OrgDetailStatus view={offered.view} onRefresh={() => void offered.refresh()} label="objects of both orgs" />
          ) : null}
        </div>
      </div>
      {/* A failed read with no objects on screen shows the CLI error title and install link, with Retry (R7.3). */}
      {offered.view.kind === 'error' ? (
        <ErrorNotice
          error={offered.failure}
          fallback={offered.view.message}
          onRetry={() => void offered.refresh()}
          retrying={offered.view.retrying}
          retryLabel="objects of both orgs"
        />
      ) : null}
      {addError ? <ErrorNotice error={addError} fallback="Could not add the object." /> : null}

      {draft.length === 0 ? (
        <p className="text-sm text-muted-foreground">This plan has no objects yet.</p>
      ) : (
        <ul className="flex flex-col gap-4">
          {draft.map((planObject, index) => (
            <ObjectCard
              key={planObject.object}
              idPrefix={`${idPrefix}-o${index}`}
              planObject={planObject}
              filterInput={filterInputs[planObject.object] ?? filterInputOf(planObject.filter)}
              sourceEnvId={plan.sourceEnvId}
              targetEnvId={plan.targetEnvId}
              planObjectNames={names}
              disabled={disabled}
              error={objectErrors[planObject.object] ?? null}
              autoCheckToken={autoCheck && autoCheck.objects.includes(planObject.object) ? autoCheck.token : null}
              onView={onView}
              onChange={updateObject}
              onFilterInput={(input) => {
                setFilterInputs((current) => ({ ...current, [planObject.object]: input }))
                edited()
              }}
              onRemove={() => removeObject(planObject.object)}
            />
          ))}
        </ul>
      )}

      {problems.length > 0 ? (
        <div role="alert" className="flex flex-col gap-1 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
          <p className="font-medium text-destructive">Fix these before saving:</p>
          <ul className="list-disc pl-5">
            {problems.map((p) => (
              <li key={`${p.object}.${p.field ?? ''}.${p.message}`}>
                <span className="font-mono">{p.field ? `${p.object}.${p.field}` : p.object}</span>: {p.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <SkipMigratedOption
        id={`${idPrefix}-skip-migrated`}
        checked={draftOptions.skipMigrated}
        disabled={disabled}
        onChange={(skipMigrated) => {
          setDraftOptions((current) => ({ ...current, skipMigrated }))
          edited()
        }}
      />
      {formError ? <ErrorNotice error={formError} fallback="Could not save the migration plan." /> : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {saved && !dirty ? (
          <p role="status" className="text-xs text-muted-foreground">
            Saved.
          </p>
        ) : null}
        <Button type="button" variant="outline" size="sm" disabled={!dirty || saving} onClick={reset}>
          Reset
        </Button>
        <Button type="button" size="sm" disabled={!dirty || disabled} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save objects'}
        </Button>
      </div>

      <LoadOrderPanel
        headingId={`${idPrefix}-load-order`}
        view={loadOrder.data ?? null}
        error={loadOrder.error}
        isLoading={loadOrder.isLoading}
        hasObjects={plan.objects.length > 0}
        dirty={dirty}
      />
    </section>
  )
}
