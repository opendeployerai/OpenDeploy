'use client'

import { useId } from 'react'
import {
  ENVIRONMENTS,
  isEnvironmentId,
  type EnvironmentId,
} from '@/lib/deployment-types'

const SELECT_CLASS =
  'h-9 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

type EnvironmentSelectProps = {
  id: string
  label: string
  value: EnvironmentId
  onChange: (environment: EnvironmentId) => void
}

function EnvironmentSelect({ id, label, value, onChange }: EnvironmentSelectProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => {
          const next = event.target.value
          if (isEnvironmentId(next)) onChange(next)
        }}
        className={SELECT_CLASS}
      >
        {ENVIRONMENTS.map((environment) => (
          <option key={environment.id} value={environment.id}>
            {environment.label}
          </option>
        ))}
      </select>
    </div>
  )
}

type EnvironmentStepProps = {
  source: EnvironmentId
  target: EnvironmentId
  onSourceChange: (environment: EnvironmentId) => void
  onTargetChange: (environment: EnvironmentId) => void
}

export function EnvironmentStep({
  source,
  target,
  onSourceChange,
  onTargetChange,
}: EnvironmentStepProps) {
  const sourceId = useId()
  const targetId = useId()
  const isSameEnvironment = source === target

  return (
    <div className="flex flex-col gap-4">
      <EnvironmentSelect
        id={sourceId}
        label="Source environment"
        value={source}
        onChange={onSourceChange}
      />
      <EnvironmentSelect
        id={targetId}
        label="Target environment"
        value={target}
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
    </div>
  )
}
