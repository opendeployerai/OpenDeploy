'use client'

import { Badge, INPUT_CLASS } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  describeMask,
  LOOKUP_KIND_LABELS,
  lookupRuleOfKind,
  lookupRuleProblem,
  MASK_KIND_LABELS,
  maskRuleOfKind,
  sameRule,
  type LookupRow,
  type MaskRow,
} from '@/lib/data-migration/plan-editor-view'
import type { LookupRule, MaskingRule } from '@/lib/data-migration/types'

const LOOKUP_KINDS: LookupRule['kind'][] = ['match', 'fixed', 'blank']
const MASK_KINDS: MaskingRule['kind'][] = ['fixed', 'scramble', 'masked_email', 'blank']

/**
 * The Lookup_Rules of a Plan_Object's External_Lookups (R4.1 to R4.4). A field
 * without a stored rule shows its default, which the server fills in on save.
 */
export function LookupRuleRows({
  idPrefix,
  rows,
  disabled,
  onChange,
}: {
  idPrefix: string
  rows: readonly LookupRow[]
  disabled: boolean
  onChange: (field: string, rule: LookupRule) => void
}) {
  if (rows.length === 0) {
    return <p className="text-xs text-muted-foreground">No selected lookups point outside the plan.</p>
  }
  return (
    <ul className="divide-y rounded-md border" data-slot="lookup-rules">
      {rows.map((row) => {
        const effective = row.rule ?? row.defaultRule
        const problem = lookupRuleProblem({ ...row, rule: effective })
        const isDefault = effective !== null && sameRule(effective, row.defaultRule)
        const id = `${idPrefix}-lookup-${row.field}`
        return (
          <li key={row.field} className="flex flex-col gap-2 px-3 py-2 text-sm" data-field={row.field}>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={id} className="font-mono text-xs">
                {row.field}
              </label>
              <span className="text-xs text-muted-foreground">→ {row.referenceTo.join(', ') || 'no object'}</span>
              {isDefault ? <Badge>Default</Badge> : null}
              {!row.nillable ? <Badge tone="warning">Required</Badge> : null}
            </div>
            <div className="flex flex-wrap items-start gap-2">
              <select
                id={id}
                aria-label={`Lookup rule for ${row.field}`}
                value={effective?.kind ?? ''}
                disabled={disabled}
                aria-invalid={problem ? true : undefined}
                onChange={(event) =>
                  onChange(row.field, lookupRuleOfKind(event.target.value as LookupRule['kind'], effective, row.nillable))
                }
                className={`${INPUT_CLASS} w-44`}
              >
                {effective === null ? <option value="">Choose a rule</option> : null}
                {LOOKUP_KINDS.map((kind) => (
                  <option key={kind} value={kind} disabled={kind === 'blank' && !row.nillable}>
                    {LOOKUP_KIND_LABELS[kind]}
                  </option>
                ))}
              </select>
              {effective?.kind === 'match' ? (
                <>
                  <input
                    aria-label={`Match field for ${row.field}`}
                    placeholder="Field, e.g. DeveloperName"
                    value={effective.matchField}
                    disabled={disabled}
                    onChange={(event) => onChange(row.field, { ...effective, matchField: event.target.value.trim() })}
                    className={`${INPUT_CLASS} w-48 font-mono`}
                  />
                  <select
                    aria-label={`When no single match is found for ${row.field}`}
                    value={effective.fallback}
                    disabled={disabled}
                    onChange={(event) =>
                      onChange(row.field, { ...effective, fallback: event.target.value as 'blank' | 'fail' })
                    }
                    className={`${INPUT_CLASS} w-48`}
                  >
                    <option value="blank" disabled={!row.nillable}>
                      No match: leave blank
                    </option>
                    <option value="fail">No match: fail the row</option>
                  </select>
                </>
              ) : null}
              {effective?.kind === 'fixed' ? (
                <input
                  aria-label={`Target record id for ${row.field}`}
                  placeholder="15 or 18 character id"
                  value={effective.targetId}
                  disabled={disabled}
                  onChange={(event) => onChange(row.field, { kind: 'fixed', targetId: event.target.value.trim() })}
                  className={`${INPUT_CLASS} w-56 font-mono`}
                />
              ) : null}
            </div>
            {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
          </li>
        )
      })}
    </ul>
  )
}

/** The Masking_Rules of a Plan_Object's maskable fields, with suggestions (R5.1, R5.6, R5.8). */
export function MaskRuleRows({
  idPrefix,
  rows,
  disabled,
  onChange,
}: {
  idPrefix: string
  rows: readonly MaskRow[]
  disabled: boolean
  onChange: (field: string, rule: MaskingRule | null) => void
}) {
  if (rows.length === 0) {
    return <p className="text-xs text-muted-foreground">No selected fields can be masked.</p>
  }
  return (
    <ul className="divide-y rounded-md border" data-slot="masking-rules">
      {rows.map((row) => {
        const id = `${idPrefix}-mask-${row.field}`
        const blankRefused = row.rule?.kind === 'blank' && !row.nillable
        return (
          <li key={row.field} className="flex flex-col gap-2 px-3 py-2 text-sm" data-field={row.field}>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={id} className="font-mono text-xs">
                {row.field}
              </label>
              <span className="text-xs text-muted-foreground">{row.type}</span>
              {row.suggested && row.rule === null ? (
                <>
                  <Badge tone="warning">Suggested: {describeMask(row.suggested)}</Badge>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={disabled}
                    onClick={() => onChange(row.field, row.suggested)}
                  >
                    Apply
                  </Button>
                </>
              ) : null}
              {row.rule && row.suggested && sameRule(row.rule, row.suggested) ? <Badge>Suggested</Badge> : null}
            </div>
            <div className="flex flex-wrap items-start gap-2">
              <select
                id={id}
                aria-label={`Masking rule for ${row.field}`}
                value={row.rule?.kind ?? ''}
                disabled={disabled}
                aria-invalid={blankRefused ? true : undefined}
                onChange={(event) =>
                  onChange(
                    row.field,
                    event.target.value === '' ? null : maskRuleOfKind(event.target.value as MaskingRule['kind'], row.rule),
                  )
                }
                className={`${INPUT_CLASS} w-44`}
              >
                <option value="">No masking</option>
                {MASK_KINDS.map((kind) => (
                  <option key={kind} value={kind} disabled={kind === 'blank' && !row.nillable}>
                    {MASK_KIND_LABELS[kind]}
                  </option>
                ))}
              </select>
              {row.rule?.kind === 'fixed' ? (
                <input
                  aria-label={`Fixed value for ${row.field}`}
                  placeholder="Value to load"
                  value={row.rule.value}
                  disabled={disabled}
                  onChange={(event) => onChange(row.field, { kind: 'fixed', value: event.target.value })}
                  className={`${INPUT_CLASS} w-56`}
                />
              ) : null}
            </div>
            {blankRefused ? (
              <p className="text-xs text-destructive">This field is required in the target org, so it cannot be set blank.</p>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
