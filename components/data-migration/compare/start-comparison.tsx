'use client'

import { useId, useState, type FormEvent } from 'react'
import { ErrorNotice, INPUT_CLASS } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  comparableFieldNames,
  DEFAULT_MATCH_KEY_CHOICE,
  defaultMatchKeyHint,
  EMPTY_FILTER,
  objectComparisonBody,
  planComparisonBody,
  type FilterValues,
  type MatchKeyChoice,
  type ObjectComparisonErrors,
  type StartComparisonBody,
} from '@/lib/data-migration/compare-view'
import { DATA_COMPARISONS_ENDPOINT, DataApiError, requestDataJson } from '@/lib/data-migration/screen-view'
import type { DataComparison, PlanObject, PlanSummary } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { ORG_TYPE_LABELS } from '@/lib/environments/settings-view'
import { usePlan } from '../use-data-migration'
import { MatchKeyPicker } from './match-key-picker'
import { useDescribe, useOfferedObjects } from './use-comparisons'

type Mode = 'plan' | 'object'

const START_FALLBACK = 'Could not start the data comparison.'

async function postComparison(body: StartComparisonBody): Promise<DataComparison> {
  return requestDataJson<DataComparison>(
    DATA_COMPARISONS_ENDPOINT,
    { method: 'POST', body: JSON.stringify(body) },
    START_FALLBACK,
  )
}

/**
 * Starts a Data_Comparison for every Plan_Object of a plan, or for one object
 * between any two saved Environments (R15.1, R15.2).
 */
export function StartComparison({
  plans,
  selectedPlan,
  environments,
  onStarted,
}: {
  plans: readonly PlanSummary[] | null
  selectedPlan: PlanSummary | null
  environments: readonly EnvironmentWithStatus[] | null
  onStarted: (comparison: DataComparison) => void
}) {
  const [mode, setMode] = useState<Mode>(!selectedPlan && plans !== null && plans.length === 0 ? 'object' : 'plan')
  const name = useId()

  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4" data-slot="start-comparison">
      <fieldset className="flex flex-wrap gap-4 text-sm">
        <legend className="mb-2 text-xs font-medium">Compare</legend>
        <label className="flex items-center gap-2">
          <input type="radio" name={name} value="plan" checked={mode === 'plan'} onChange={() => setMode('plan')} />
          Every object of a plan
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name={name} value="object" checked={mode === 'object'} onChange={() => setMode('object')} />
          One object between two environments
        </label>
      </fieldset>
      {mode === 'plan' ? (
        <PlanComparisonForm plans={plans} selectedPlan={selectedPlan} onStarted={onStarted} />
      ) : (
        <ObjectComparisonForm environments={environments} onStarted={onStarted} />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// From a plan

function PlanComparisonForm({
  plans,
  selectedPlan,
  onStarted,
}: {
  plans: readonly PlanSummary[] | null
  selectedPlan: PlanSummary | null
  onStarted: (comparison: DataComparison) => void
}) {
  const pickerId = useId()
  const [planId, setPlanId] = useState(selectedPlan?.id ?? '')
  const summary = plans?.find((p) => p.id === planId) ?? null
  const detail = usePlan(planId === '' ? null : planId)
  const plan = detail.data?.plan ?? null
  const [choices, setChoices] = useState<Record<string, MatchKeyChoice>>({})
  const [objectErrors, setObjectErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<unknown>(null)
  const [isStarting, setIsStarting] = useState(false)

  function choosePlan(id: string) {
    setPlanId(id)
    setChoices({})
    setObjectErrors({})
    setFormError(null)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setFormError(null)
    if (!plan) return
    const built = planComparisonBody(plan.id, choices)
    if (!built.ok) return setObjectErrors(built.errors)
    setObjectErrors({})
    setIsStarting(true)
    try {
      onStarted(await postComparison(built.body))
    } catch (caught) {
      // A missing Match_Key belongs to its object's row (R15.5).
      if (caught instanceof DataApiError && caught.object && plan.objects.some((o) => o.object === caught.object)) {
        setObjectErrors({ [caught.object]: caught.message })
      } else {
        setFormError(caught)
      }
    } finally {
      setIsStarting(false)
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <div className="flex max-w-sm flex-col gap-1">
        <label htmlFor={pickerId} className="text-xs font-medium">
          Plan
        </label>
        <select
          id={pickerId}
          value={planId}
          disabled={plans === null || isStarting}
          onChange={(event) => choosePlan(event.target.value)}
          className={INPUT_CLASS}
        >
          <option value="">{plans === null ? 'Loading plans…' : 'Choose a plan'}</option>
          {(plans ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      {summary ? (
        <p className="text-xs text-muted-foreground">
          {summary.sourceLabel ?? 'Removed environment'} → {summary.targetLabel ?? 'Removed environment'}. Each object
          is compared with the plan&apos;s filter and its selected fields, without masked fields.
        </p>
      ) : null}
      {detail.error ? <ErrorNotice error={detail.error} fallback="Could not load the migration plan." /> : null}
      {planId !== '' && detail.isLoading && !plan ? <p className="text-sm text-muted-foreground">Loading plan…</p> : null}
      {plan && plan.objects.length === 0 ? (
        <p className="text-sm text-muted-foreground">The plan has no objects yet. Add objects on the Plans tab.</p>
      ) : null}

      {plan && plan.objects.length > 0 ? (
        <ul className="flex flex-col gap-3" aria-label="Match keys">
          {plan.objects.map((planObject) => (
            <PlanObjectMatchKey
              key={planObject.object}
              sourceEnvId={plan.sourceEnvId}
              targetEnvId={plan.targetEnvId}
              planObject={planObject}
              value={choices[planObject.object] ?? DEFAULT_MATCH_KEY_CHOICE}
              onChange={(value) => setChoices((prev) => ({ ...prev, [planObject.object]: value }))}
              error={objectErrors[planObject.object]}
              disabled={isStarting}
            />
          ))}
        </ul>
      ) : null}

      {formError ? <ErrorNotice error={formError} fallback={START_FALLBACK} /> : null}
      <div>
        <Button type="submit" disabled={!plan || plan.objects.length === 0 || isStarting}>
          {isStarting ? 'Starting…' : 'Compare plan objects'}
        </Button>
      </div>
    </form>
  )
}

function PlanObjectMatchKey({
  sourceEnvId,
  targetEnvId,
  planObject,
  value,
  onChange,
  error,
  disabled,
}: {
  sourceEnvId: string
  targetEnvId: string
  planObject: PlanObject
  value: MatchKeyChoice
  onChange: (value: MatchKeyChoice) => void
  error: string | undefined
  disabled: boolean
}) {
  const id = useId()
  // Fields are only needed once a non-default key is chosen.
  const needsFields = value.kind === 'external_id' || value.kind === 'composite'
  const describe = useDescribe(sourceEnvId, targetEnvId, needsFields ? planObject.object : '')
  const fields = describe.data ? comparableFieldNames(describe.data.fields) : null
  return (
    <li className="rounded-md border p-3">
      <MatchKeyPicker
        id={id}
        label={`${planObject.object} match key`}
        value={value}
        onChange={onChange}
        externalIdFields={describe.data?.externalIdFields ?? null}
        fields={fields}
        defaultHint={defaultMatchKeyHint(planObject.operation)}
        error={error}
        disabled={disabled}
      />
      {describe.error ? <ErrorNotice error={describe.error} fallback="Could not read the object's fields." /> : null}
    </li>
  )
}

// ---------------------------------------------------------------------------
// One object

function ObjectComparisonForm({
  environments,
  onStarted,
}: {
  environments: readonly EnvironmentWithStatus[] | null
  onStarted: (comparison: DataComparison) => void
}) {
  const idPrefix = useId()
  const id = (name: string) => `${idPrefix}-${name}`
  const [sourceEnvId, setSourceEnvId] = useState('')
  const [targetEnvId, setTargetEnvId] = useState('')
  const [object, setObject] = useState('')
  /** `null`: every comparable field, until the Local_User changes the list. */
  const [picked, setPicked] = useState<string[] | null>(null)
  const [sourceFilter, setSourceFilter] = useState<FilterValues>(EMPTY_FILTER)
  const [separateTarget, setSeparateTarget] = useState(false)
  const [targetFilter, setTargetFilter] = useState<FilterValues>(EMPTY_FILTER)
  const [matchKey, setMatchKey] = useState<MatchKeyChoice>(DEFAULT_MATCH_KEY_CHOICE)
  const [errors, setErrors] = useState<ObjectComparisonErrors>({})
  const [formError, setFormError] = useState<unknown>(null)
  const [isStarting, setIsStarting] = useState(false)

  const objects = useOfferedObjects(sourceEnvId, targetEnvId)
  const describe = useDescribe(sourceEnvId, targetEnvId, object)
  const comparable = describe.data ? comparableFieldNames(describe.data.fields) : null
  const comparedFields = picked ?? comparable ?? []

  function resetObject(next: string) {
    setObject(next)
    setPicked(null)
    setMatchKey(DEFAULT_MATCH_KEY_CHOICE)
  }

  function toggleField(name: string, checked: boolean) {
    const base = picked ?? comparable ?? []
    setPicked(checked ? [...base, name] : base.filter((f) => f !== name))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setFormError(null)
    const built = objectComparisonBody({
      sourceEnvId,
      targetEnvId,
      object,
      comparedFields,
      sourceFilter,
      separateTargetFilter: separateTarget,
      targetFilter,
      matchKey,
    })
    if (!built.ok) return setErrors(built.errors)
    setErrors({})
    setIsStarting(true)
    try {
      onStarted(await postComparison(built.body))
    } catch (caught) {
      if (caught instanceof DataApiError && caught.rule === 'match_key_required') setErrors({ matchKey: caught.message })
      else if (caught instanceof DataApiError && caught.code === 'invalid_filter') {
        setErrors(caught.rule === 'target' ? { targetFilter: caught.message } : { sourceFilter: caught.message })
      } else setFormError(caught)
    } finally {
      setIsStarting(false)
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <EnvironmentPicker
          id={id('source')}
          label="Source environment"
          value={sourceEnvId}
          onChange={(value) => {
            setSourceEnvId(value)
            resetObject('')
          }}
          environments={environments}
          error={errors.sourceEnvId}
          disabled={isStarting}
        />
        <EnvironmentPicker
          id={id('target')}
          label="Target environment"
          value={targetEnvId}
          onChange={(value) => {
            setTargetEnvId(value)
            resetObject('')
          }}
          environments={environments}
          error={errors.targetEnvId}
          disabled={isStarting}
        />
      </div>

      <div className="flex max-w-sm flex-col gap-1">
        <label htmlFor={id('object')} className="text-xs font-medium">
          Object
        </label>
        <select
          id={id('object')}
          value={object}
          disabled={!objects.data || isStarting}
          aria-invalid={errors.object ? true : undefined}
          onChange={(event) => resetObject(event.target.value)}
          className={INPUT_CLASS}
        >
          <option value="">
            {sourceEnvId === '' || targetEnvId === ''
              ? 'Choose both environments first'
              : objects.isLoading
                ? 'Loading objects…'
                : 'Choose an object'}
          </option>
          {(objects.data?.objects ?? []).map((o) => (
            <option key={o.name} value={o.name}>
              {o.label} ({o.name})
            </option>
          ))}
        </select>
        <InlineError message={errors.object} />
      </div>
      {objects.error ? <ErrorNotice error={objects.error} fallback="Could not list the objects." /> : null}
      {describe.error ? <ErrorNotice error={describe.error} fallback="Could not read the object's fields." /> : null}

      {object !== '' ? (
        <>
          <fieldset className="flex flex-col gap-2">
            <legend className="text-xs font-medium">Fields to compare</legend>
            <p className="text-xs text-muted-foreground">
              Only fields in both orgs with compatible types can be compared.
            </p>
            {comparable === null ? (
              <p className="text-sm text-muted-foreground">Loading fields…</p>
            ) : comparable.length === 0 ? (
              <p className="text-sm text-muted-foreground">No field of this object can be compared.</p>
            ) : (
              <div className="grid max-h-56 gap-1 overflow-y-auto rounded-md border p-2 text-sm sm:grid-cols-2">
                {comparable.map((name) => (
                  <label key={name} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={comparedFields.includes(name)}
                      disabled={isStarting}
                      onChange={(event) => toggleField(name, event.target.checked)}
                    />
                    <span className="font-mono text-xs">{name}</span>
                  </label>
                ))}
              </div>
            )}
            <InlineError message={errors.comparedFields} />
          </fieldset>

          <FilterInputs
            idPrefix={id('source-filter')}
            label="Filter (both orgs)"
            labelSeparate="Source filter"
            separate={separateTarget}
            value={sourceFilter}
            onChange={setSourceFilter}
            error={errors.sourceFilter}
            disabled={isStarting}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={separateTarget}
              disabled={isStarting}
              onChange={(event) => setSeparateTarget(event.target.checked)}
            />
            Use a different filter in the target org
          </label>
          {separateTarget ? (
            <FilterInputs
              idPrefix={id('target-filter')}
              label="Target filter"
              labelSeparate="Target filter"
              separate
              value={targetFilter}
              onChange={setTargetFilter}
              error={errors.targetFilter}
              disabled={isStarting}
            />
          ) : null}

          <MatchKeyPicker
            id={id('match-key')}
            label="Match key"
            value={matchKey}
            onChange={setMatchKey}
            externalIdFields={describe.data?.externalIdFields ?? null}
            fields={comparable}
            defaultHint="ID map, when earlier runs mapped these records. Otherwise choose a key"
            error={errors.matchKey}
            disabled={isStarting}
          />
        </>
      ) : null}

      {formError ? <ErrorNotice error={formError} fallback={START_FALLBACK} /> : null}
      <div>
        <Button type="submit" disabled={isStarting}>
          {isStarting ? 'Starting…' : 'Compare object'}
        </Button>
      </div>
    </form>
  )
}

function FilterInputs({
  idPrefix,
  label,
  labelSeparate,
  separate,
  value,
  onChange,
  error,
  disabled,
}: {
  idPrefix: string
  label: string
  labelSeparate: string
  separate: boolean
  value: FilterValues
  onChange: (value: FilterValues) => void
  error: string | undefined
  disabled: boolean
}) {
  const title = separate ? labelSeparate : label
  return (
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_8rem]">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${idPrefix}-condition`} className="text-xs font-medium">
          {title}: WHERE condition
        </label>
        <input
          id={`${idPrefix}-condition`}
          value={value.condition}
          placeholder="e.g. CreatedDate = LAST_N_DAYS:30"
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          onChange={(event) => onChange({ ...value, condition: event.target.value })}
          className={`${INPUT_CLASS} font-mono`}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${idPrefix}-limit`} className="text-xs font-medium">
          Limit
        </label>
        <input
          id={`${idPrefix}-limit`}
          inputMode="numeric"
          value={value.limit}
          placeholder="None"
          disabled={disabled}
          onChange={(event) => onChange({ ...value, limit: event.target.value })}
          className={INPUT_CLASS}
        />
      </div>
      <div className="sm:col-span-2">
        <InlineError message={error} />
      </div>
    </div>
  )
}

function EnvironmentPicker({
  id,
  label,
  value,
  onChange,
  environments,
  error,
  disabled,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  environments: readonly EnvironmentWithStatus[] | null
  error: string | undefined
  disabled: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      <select
        id={id}
        value={value}
        disabled={disabled || environments === null}
        aria-invalid={error ? true : undefined}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      >
        <option value="">{environments === null ? 'Loading environments…' : 'Choose an environment'}</option>
        {(environments ?? []).map((env) => (
          <option key={env.id} value={env.id} disabled={!env.availability.available}>
            {env.label} ({ORG_TYPE_LABELS[env.orgType]}){env.availability.available ? '' : ' – unavailable'}
          </option>
        ))}
      </select>
      <InlineError message={error} />
    </div>
  )
}

function InlineError({ message }: { message: string | undefined }) {
  return message ? (
    <p role="alert" className="text-xs text-destructive">
      {message}
    </p>
  ) : null
}
