'use client'

import { INPUT_CLASS } from '@/components/orgs/shared'
import {
  emptyMatchKeyChoice,
  MATCH_KEY_KIND_LABELS,
  MAX_COMPOSITE_FIELDS,
  type MatchKeyChoice,
} from '@/lib/data-migration/compare-view'

const KINDS: readonly MatchKeyChoice['kind'][] = ['default', 'id_map', 'external_id', 'composite']

/**
 * The Match_Key of one object (R15.4, R15.5): the default, the ID_Map, an
 * External_Id_Field, or a Composite_Key of up to three fields.
 *
 * `externalIdFields` are offered for an External ID; `fields` (in both orgs
 * with compatible types) for a Composite_Key. `null` while they load.
 */
export function MatchKeyPicker({
  id,
  label,
  value,
  onChange,
  externalIdFields,
  fields,
  defaultHint,
  error,
  disabled = false,
}: {
  id: string
  label: string
  value: MatchKeyChoice
  onChange: (value: MatchKeyChoice) => void
  externalIdFields: readonly string[] | null
  fields: readonly string[] | null
  /** What the default means for this object, or `null` when there is none to show. */
  defaultHint: string | null
  error?: string
  disabled?: boolean
}) {
  const errorId = `${id}-error`
  const slots = value.kind === 'composite' ? padSlots(value.fields) : []

  return (
    <div className="flex flex-col gap-1" data-slot="match-key-picker">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <select
          id={id}
          value={value.kind}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => onChange(emptyMatchKeyChoice(event.target.value as MatchKeyChoice['kind']))}
          className={`${INPUT_CLASS} w-auto`}
        >
          {KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {MATCH_KEY_KIND_LABELS[kind]}
            </option>
          ))}
        </select>

        {value.kind === 'external_id' ? (
          <select
            aria-label={`${label}: External ID field`}
            value={value.field}
            disabled={disabled || externalIdFields === null}
            onChange={(event) => onChange({ kind: 'external_id', field: event.target.value })}
            className={`${INPUT_CLASS} w-auto`}
          >
            <option value="">{externalIdFields === null ? 'Loading fields…' : 'Choose a field'}</option>
            {(externalIdFields ?? []).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        ) : null}

        {value.kind === 'composite'
          ? slots.map((field, index) => (
              <select
                key={index}
                aria-label={`${label}: composite key field ${index + 1}`}
                value={field}
                disabled={disabled || fields === null}
                onChange={(event) => {
                  const next = [...slots]
                  next[index] = event.target.value
                  onChange({ kind: 'composite', fields: next.filter((f) => f !== '') })
                }}
                className={`${INPUT_CLASS} w-auto`}
              >
                <option value="">{index === 0 ? 'Choose a field' : 'Add a field (optional)'}</option>
                {(fields ?? []).map((name) => (
                  <option key={name} value={name} disabled={name !== field && slots.includes(name)}>
                    {name}
                  </option>
                ))}
              </select>
            ))
          : null}
      </div>
      {value.kind === 'default' && defaultHint ? (
        <p className="text-xs text-muted-foreground">Default: {defaultHint}.</p>
      ) : null}
      {value.kind === 'external_id' && externalIdFields?.length === 0 ? (
        <p className="text-xs text-muted-foreground">The target has no External ID field for this object.</p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

/** The chosen fields followed by one empty slot, up to three slots. */
function padSlots(fields: readonly string[]): string[] {
  const chosen = fields.slice(0, MAX_COMPOSITE_FIELDS)
  return chosen.length < MAX_COMPOSITE_FIELDS ? [...chosen, ''] : chosen
}
