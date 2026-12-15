import Link from 'next/link'
import { INPUT_CLASS } from '@/components/orgs/shared'
import { ENVIRONMENT_SETTINGS_PATH } from '@/components/use-environments'
import type { PlanBasicsErrors, PlanBasicsField, PlanBasicsValues } from '@/lib/data-migration/screen-view'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { ORG_TYPE_LABELS } from '@/lib/environments/settings-view'

/**
 * The name, source Environment, and target Environment of a Migration_Plan
 * (R1.2). Used by the New plan dialog and by the plan's Basics section.
 * Unavailable Environments are listed but cannot be chosen, except the one a
 * saved plan already uses.
 */
export function PlanBasicsFields({
  idPrefix,
  values,
  onChange,
  errors,
  environments,
  disabled = false,
}: {
  idPrefix: string
  values: PlanBasicsValues
  onChange: (values: PlanBasicsValues) => void
  errors: PlanBasicsErrors
  /** `null` while the Environments load. */
  environments: readonly EnvironmentWithStatus[] | null
  disabled?: boolean
}) {
  const id = (field: PlanBasicsField) => `${idPrefix}-${field}`
  const errorId = (field: PlanBasicsField) => `${idPrefix}-${field}-error`
  const set = (field: PlanBasicsField) => (value: string) => onChange({ ...values, [field]: value })
  const noEnvironments = environments !== null && environments.length < 2

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={id('name')} className="text-xs font-medium">
          Name
        </label>
        <input
          id={id('name')}
          value={values.name}
          maxLength={200}
          placeholder="e.g. Seed QA with accounts"
          disabled={disabled}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? errorId('name') : undefined}
          onChange={(event) => set('name')(event.target.value)}
          className={INPUT_CLASS}
        />
        <FieldError id={errorId('name')} message={errors.name} />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <EnvironmentSelect
          id={id('sourceEnvId')}
          errorId={errorId('sourceEnvId')}
          label="Source environment"
          value={values.sourceEnvId}
          onChange={set('sourceEnvId')}
          error={errors.sourceEnvId}
          environments={environments}
          disabled={disabled}
        />
        <EnvironmentSelect
          id={id('targetEnvId')}
          errorId={errorId('targetEnvId')}
          label="Target environment"
          value={values.targetEnvId}
          onChange={set('targetEnvId')}
          error={errors.targetEnvId}
          environments={environments}
          disabled={disabled}
        />
      </div>

      {noEnvironments ? (
        <p className="text-xs text-muted-foreground">
          A plan needs two saved environments.{' '}
          <Link href={ENVIRONMENT_SETTINGS_PATH} className="underline underline-offset-4">
            Save environments
          </Link>
        </p>
      ) : null}
    </div>
  )
}

function EnvironmentSelect({
  id,
  errorId,
  label,
  value,
  onChange,
  error,
  environments,
  disabled,
}: {
  id: string
  errorId: string
  label: string
  value: string
  onChange: (value: string) => void
  error: string | undefined
  environments: readonly EnvironmentWithStatus[] | null
  disabled: boolean
}) {
  const known = environments?.some((env) => env.id === value) ?? false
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
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      >
        <option value="">{environments === null ? 'Loading environments…' : 'Choose an environment'}</option>
        {value !== '' && environments !== null && !known ? <option value={value}>Removed environment</option> : null}
        {(environments ?? []).map((env) => {
          const available = env.availability.available
          return (
            <option key={env.id} value={env.id} disabled={!available && env.id !== value}>
              {env.label} ({ORG_TYPE_LABELS[env.orgType]}){available ? '' : ' – unavailable'}
            </option>
          )
        })}
      </select>
      <FieldError id={errorId} message={error} />
    </div>
  )
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  return message ? (
    <p id={id} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  ) : null
}
