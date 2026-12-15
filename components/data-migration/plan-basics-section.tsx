'use client'

import { useId, useState, type FormEvent } from 'react'
import { ErrorNotice, SectionHeader } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  planEndpoint,
  requestDataJson,
  updatePlanBasicsBody,
  validatePlanBasics,
  type PlanBasicsErrors,
  type PlanBasicsValues,
} from '@/lib/data-migration/screen-view'
import type { MigrationPlan } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { PlanBasicsFields } from './plan-basics-fields'
import { splitBasicsError } from './plan-dialogs'

function basicsOf(plan: MigrationPlan): PlanBasicsValues {
  return { name: plan.name, sourceEnvId: plan.sourceEnvId, targetEnvId: plan.targetEnvId }
}

/**
 * The plan's name and Environments, saved with `PUT /api/data/plans/[id]`
 * together with its current objects and options (R1.2 to R1.5). While a run of
 * the plan is active the form is read-only (R1.8); the server also refuses with
 * `plan_locked`.
 */
export function PlanBasicsSection({
  plan,
  environments,
  otherNames,
  locked,
  onSaved,
}: {
  plan: MigrationPlan
  environments: readonly EnvironmentWithStatus[] | null
  otherNames: readonly string[]
  locked: boolean
  onSaved: (plan: MigrationPlan) => void
}) {
  const idPrefix = useId()
  const [values, setValues] = useState<PlanBasicsValues>(() => basicsOf(plan))
  const [errors, setErrors] = useState<PlanBasicsErrors>({})
  const [formError, setFormError] = useState<unknown>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<string | null>(null)

  const saved = basicsOf(plan)
  const dirty =
    values.name !== saved.name || values.sourceEnvId !== saved.sourceEnvId || values.targetEnvId !== saved.targetEnvId

  async function submit(event: FormEvent) {
    event.preventDefault()
    setFormError(null)
    setSavedAt(null)
    const checked = validatePlanBasics(values, otherNames)
    setErrors(checked)
    if (Object.keys(checked).length > 0) return
    setIsSaving(true)
    try {
      const { plan: updated } = await requestDataJson<{ plan: MigrationPlan }>(
        planEndpoint(plan.id),
        { method: 'PUT', body: JSON.stringify(updatePlanBasicsBody(plan, values)) },
        'Could not save the migration plan.',
      )
      setValues(basicsOf(updated))
      setSavedAt(updated.updatedAt)
      onSaved(updated)
    } catch (caught) {
      const split = splitBasicsError(caught)
      setErrors(split.fields)
      setFormError(split.form)
    } finally {
      setIsSaving(false)
    }
  }

  const headingId = `${idPrefix}-heading`
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <SectionHeader
        id={headingId}
        title="Basics"
        description="The plan name and the orgs records are copied from and to."
      />
      <form onSubmit={submit} noValidate className="flex flex-col gap-3 rounded-lg border p-4">
        {locked ? (
          <p className="text-sm text-muted-foreground">A run of this plan is in progress. The plan cannot be changed until it finishes.</p>
        ) : null}
        <PlanBasicsFields
          idPrefix={idPrefix}
          values={values}
          onChange={(next) => {
            setValues(next)
            setSavedAt(null)
          }}
          errors={errors}
          environments={environments}
          disabled={locked || isSaving}
        />
        {formError ? <ErrorNotice error={formError} fallback="Could not save the migration plan." /> : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {savedAt ? (
            <p role="status" className="text-xs text-muted-foreground">
              Saved.
            </p>
          ) : null}
          <Button type="button" variant="outline" size="sm" disabled={!dirty || isSaving} onClick={() => {
              setValues(saved)
              setErrors({})
              setFormError(null)
            }}>
            Reset
          </Button>
          <Button type="submit" size="sm" disabled={!dirty || locked || isSaving}>
            {isSaving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </section>
  )
}
