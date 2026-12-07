'use client'

import { useId } from 'react'
import { unavailableReason } from '@/lib/environments/pipeline'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'

const SELECT_CLASS =
  'h-9 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

type EnvironmentSelectProps = {
  id: string
  label: string
  value: string | null
  environments: readonly EnvironmentWithStatus[]
  onChange: (environmentId: string) => void
}

function EnvironmentSelect({ id, label, value, environments, onChange }: EnvironmentSelectProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
        className={SELECT_CLASS}
      >
        {value === null ? (
          <option value="" disabled>
            Choose an environment
          </option>
        ) : null}
        {environments.map((environment) => {
          const reason = unavailableReason(environment.availability)
          return (
            <option key={environment.id} value={environment.id} disabled={reason !== null}>
              {reason ? `${environment.label} (unavailable: ${reason})` : environment.label}
            </option>
          )
        })}
      </select>
    </div>
  )
}

type EnvironmentStepProps = {
  /** Active Environments in pipeline order. */
  environments: readonly EnvironmentWithStatus[]
  source: string | null
  target: string | null
  onSourceChange: (environmentId: string) => void
  onTargetChange: (environmentId: string) => void
}

export function EnvironmentStep({
  environments,
  source,
  target,
  onSourceChange,
  onTargetChange,
}: EnvironmentStepProps) {
  const sourceId = useId()
  const targetId = useId()
  const isSameEnvironment = source !== null && source === target
  const loginCommands = environments.flatMap((environment) =>
    !environment.availability.available && environment.availability.loginCommand
      ? [{ id: environment.id, label: environment.label, command: environment.availability.loginCommand }]
      : [],
  )

  return (
    <div className="flex flex-col gap-4">
      <EnvironmentSelect
        id={sourceId}
        label="Source environment"
        value={source}
        environments={environments}
        onChange={onSourceChange}
      />
      <EnvironmentSelect
        id={targetId}
        label="Target environment"
        value={target}
        environments={environments}
        onChange={onTargetChange}
      />
      {isSameEnvironment ? (
        <p role="alert" className="text-sm text-destructive">
          Choose two different environments.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          Changes are picked from the source org on the next screen.
        </p>
      )}
      {loginCommands.length > 0 ? (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <p>Unavailable environments can be used again after you log in to their org:</p>
          <ul className="flex flex-col gap-1">
            {loginCommands.map((entry) => (
              <li key={entry.id}>
                {entry.label}: <code className="font-mono">{entry.command}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
