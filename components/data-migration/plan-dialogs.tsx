'use client'

import { useId, useState, type FormEvent } from 'react'
import { ErrorNotice, INPUT_CLASS } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  createPlanBody,
  DATA_PLANS_ENDPOINT,
  duplicateName,
  duplicatePlanEndpoint,
  errorCode,
  planBasicsErrorField,
  planEndpoint,
  requestDataJson,
  validatePlanBasics,
  type PlanBasicsErrors,
  type PlanBasicsValues,
} from '@/lib/data-migration/screen-view'
import { validatePlanName } from '@/lib/data-migration/plan'
import type { MigrationPlan, PlanSummary } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { PlanBasicsFields } from './plan-basics-fields'

const EMPTY_BASICS: PlanBasicsValues = { name: '', sourceEnvId: '', targetEnvId: '' }

/**
 * Splits a caught save error into a message for one control (name or target)
 * or for the whole form.
 */
export function splitBasicsError(caught: unknown): { fields: PlanBasicsErrors; form: unknown } {
  const field = planBasicsErrorField(caught)
  if (field && caught instanceof Error) return { fields: { [field]: caught.message }, form: null }
  return { fields: {}, form: caught }
}

/** New plan: name, source, and target (R1.2 to R1.4). The plan starts with no objects. */
export function CreatePlanDialog({
  open,
  onOpenChange,
  environments,
  otherNames,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  environments: readonly EnvironmentWithStatus[] | null
  /** Names of the saved plans; a new name must differ ignoring case (R1.3). */
  otherNames: readonly string[]
  onCreated: (plan: MigrationPlan) => void
}) {
  const idPrefix = useId()
  const [values, setValues] = useState<PlanBasicsValues>(EMPTY_BASICS)
  const [errors, setErrors] = useState<PlanBasicsErrors>({})
  const [formError, setFormError] = useState<unknown>(null)
  const [isSaving, setIsSaving] = useState(false)

  function close(next: boolean) {
    if (!next) {
      setValues(EMPTY_BASICS)
      setErrors({})
      setFormError(null)
    }
    onOpenChange(next)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setFormError(null)
    const checked = validatePlanBasics(values, otherNames)
    setErrors(checked)
    if (Object.keys(checked).length > 0) return
    setIsSaving(true)
    try {
      const { plan } = await requestDataJson<{ plan: MigrationPlan }>(
        DATA_PLANS_ENDPOINT,
        { method: 'POST', body: JSON.stringify(createPlanBody(values)) },
        'Could not create the migration plan.',
      )
      close(false)
      onCreated(plan)
    } catch (caught) {
      const split = splitBasicsError(caught)
      setErrors(split.fields)
      setFormError(split.form)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New migration plan</DialogTitle>
          <DialogDescription>
            Name the plan and choose the org to copy records from and the org to copy them to. You add objects next.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3">
          <PlanBasicsFields
            idPrefix={idPrefix}
            values={values}
            onChange={setValues}
            errors={errors}
            environments={environments}
            disabled={isSaving}
          />
          {formError ? <ErrorNotice error={formError} fallback="Could not create the migration plan." /> : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="submit" disabled={isSaving}>
              {isSaving ? 'Creating…' : 'Create plan'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Duplicate: a copy with a new name and the same contents (R1.6). `plan` null closes the dialog. */
export function DuplicatePlanDialog({
  plan,
  otherNames,
  onClose,
  onDuplicated,
}: {
  plan: PlanSummary | null
  otherNames: readonly string[]
  onClose: () => void
  onDuplicated: (plan: MigrationPlan) => void
}) {
  return (
    <Dialog
      open={plan !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent>
        {plan ? (
          <DuplicateForm key={plan.id} plan={plan} otherNames={otherNames} onClose={onClose} onDuplicated={onDuplicated} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function DuplicateForm({
  plan,
  otherNames,
  onClose,
  onDuplicated,
}: {
  plan: PlanSummary
  otherNames: readonly string[]
  onClose: () => void
  onDuplicated: (plan: MigrationPlan) => void
}) {
  const inputId = useId()
  const errorId = useId()
  const [name, setName] = useState(() => duplicateName(plan.name, otherNames))
  const [nameError, setNameError] = useState<string | null>(null)
  const [formError, setFormError] = useState<unknown>(null)
  const [isSaving, setIsSaving] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setFormError(null)
    const checked = validatePlanName(name, otherNames)
    if (!checked.ok) return setNameError(checked.message)
    setNameError(null)
    setIsSaving(true)
    try {
      const { plan: copy } = await requestDataJson<{ plan: MigrationPlan }>(
        duplicatePlanEndpoint(plan.id),
        { method: 'POST', body: JSON.stringify({ name: name.trim() }) },
        'Could not duplicate the migration plan.',
      )
      onClose()
      onDuplicated(copy)
    } catch (caught) {
      if (errorCode(caught) === 'invalid_plan_name' && caught instanceof Error) setNameError(caught.message)
      else setFormError(caught)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Duplicate {plan.name}</DialogTitle>
        <DialogDescription>
          The copy has the same environments, objects, filters, fields, and rules. Its run history starts empty.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={inputId} className="text-xs font-medium">
            Name of the copy
          </label>
          <input
            id={inputId}
            value={name}
            disabled={isSaving}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? errorId : undefined}
            onChange={(event) => setName(event.target.value)}
            className={INPUT_CLASS}
          />
          {nameError ? (
            <p id={errorId} role="alert" className="text-xs text-destructive">
              {nameError}
            </p>
          ) : null}
        </div>
        {formError ? <ErrorNotice error={formError} fallback="Could not duplicate the migration plan." /> : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button type="submit" disabled={isSaving}>
            {isSaving ? 'Duplicating…' : 'Duplicate'}
          </Button>
        </div>
      </form>
    </>
  )
}

/**
 * Delete: removes the plan and keeps its runs, ID_Map entries, and Error_Files
 * until their retention ends (R1.7). A plan with a running run cannot be
 * deleted; the server's `plan_locked` message is shown (R1.8).
 */
export function DeletePlanDialog({
  plan,
  onClose,
  onDeleted,
}: {
  plan: PlanSummary | null
  onClose: () => void
  onDeleted: (plan: PlanSummary) => void
}) {
  const [error, setError] = useState<unknown>(null)
  const [isDeleting, setIsDeleting] = useState(false)

  async function confirm() {
    if (!plan) return
    setError(null)
    setIsDeleting(true)
    try {
      await requestDataJson(planEndpoint(plan.id), { method: 'DELETE' }, 'Could not delete the migration plan.')
      onClose()
      onDeleted(plan)
    } catch (caught) {
      setError(caught)
    } finally {
      setIsDeleting(false)
    }
  }

  return (
    <Dialog
      open={plan !== null}
      onOpenChange={(open) => {
        if (!open) {
          setError(null)
          onClose()
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {plan?.name}?</DialogTitle>
          <DialogDescription>
            The plan is removed. Its runs, error files, and ID map entries are kept until their retention ends. No
            records are deleted from either org.
          </DialogDescription>
        </DialogHeader>
        {error ? <ErrorNotice error={error} fallback="Could not delete the migration plan." /> : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <Button variant="destructive" disabled={isDeleting} onClick={confirm}>
            {isDeleting ? 'Deleting…' : 'Delete plan'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
