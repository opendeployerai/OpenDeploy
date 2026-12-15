'use client'

import { useState } from 'react'
import { Badge, INPUT_CLASS } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  FIELD_STATUS_LABELS,
  fieldRows,
  fieldStatusTone,
  filterFieldRows,
  type FieldSelectionView,
} from '@/lib/data-migration/plan-editor-view'
import type { PlanObject } from '@/lib/data-migration/types'

/**
 * Every field of an object in either org with its status and the reason it
 * cannot be selected (R2.4 to R2.6). Only selectable fields can be checked; a
 * saved field that is no longer selectable stays checked so it can be cleared.
 */
export function FieldTable({
  idPrefix,
  planObject,
  view,
  disabled,
  onToggle,
  onToggleAll,
}: {
  idPrefix: string
  planObject: PlanObject
  view: FieldSelectionView
  disabled: boolean
  onToggle: (field: string, selected: boolean) => void
  onToggleAll: (selected: boolean) => void
}) {
  const [search, setSearch] = useState('')
  const rows = fieldRows(view)
  const shown = filterFieldRows(rows, search)
  const selected = new Set(planObject.fields)
  const selectableCount = rows.filter((row) => row.status === 'selectable').length

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {selected.size} of {selectableCount} selectable fields selected
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label={`Search ${planObject.object} fields`}
            placeholder="Search fields"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className={`${INPUT_CLASS} w-48`}
          />
          <Button type="button" variant="outline" size="xs" disabled={disabled} onClick={() => onToggleAll(true)}>
            Select all
          </Button>
          <Button type="button" variant="outline" size="xs" disabled={disabled} onClick={() => onToggleAll(false)}>
            Clear
          </Button>
        </div>
      </div>
      <div className="max-h-80 overflow-auto rounded-md border">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-background">
            <tr className="border-b text-muted-foreground">
              <th scope="col" className="w-8 px-2 py-1.5">
                <span className="sr-only">Selected</span>
              </th>
              <th scope="col" className="px-2 py-1.5 font-medium">
                Field
              </th>
              <th scope="col" className="px-2 py-1.5 font-medium">
                Type
              </th>
              <th scope="col" className="px-2 py-1.5 font-medium">
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const checked = selected.has(row.name)
              const selectable = row.status === 'selectable'
              const id = `${idPrefix}-field-${row.name}`
              const sourceType = row.source?.type ?? null
              const targetType = row.target?.type ?? null
              const type =
                sourceType && targetType && sourceType !== targetType
                  ? `${sourceType} → ${targetType}`
                  : (sourceType ?? targetType ?? '')
              return (
                <tr key={row.name} className="border-b last:border-b-0 align-top" data-field={row.name} data-status={row.status}>
                  <td className="px-2 py-1.5">
                    <input
                      id={id}
                      type="checkbox"
                      checked={checked}
                      // A field that cannot be selected is offered only for clearing (R2.5).
                      disabled={disabled || (!selectable && !checked)}
                      onChange={(event) => onToggle(row.name, event.target.checked)}
                    />
                  </td>
                  <td className="px-2 py-1.5">
                    <label htmlFor={id} className="font-mono">
                      {row.name}
                    </label>
                    <div className="mt-0.5 flex flex-wrap gap-1">
                      {row.target?.externalId ? <Badge>External ID</Badge> : null}
                      {row.source?.type === 'reference' && row.source.referenceTo.length > 0 ? (
                        <Badge>→ {row.source.referenceTo.join(', ')}</Badge>
                      ) : null}
                      {planObject.maskingRules[row.name] ? <Badge tone="primary">Masked</Badge> : null}
                    </div>
                  </td>
                  <td className="px-2 py-1.5 text-muted-foreground">{type}</td>
                  <td className="px-2 py-1.5">
                    <div className="flex flex-col gap-0.5">
                      {selectable ? null : <Badge tone={fieldStatusTone(row.status)}>{FIELD_STATUS_LABELS[row.status]}</Badge>}
                      {row.reason ? <span className="text-muted-foreground">{row.reason}</span> : null}
                      {checked && !selectable ? (
                        <span className="text-destructive">Selected, but it will not be loaded. Clear it.</span>
                      ) : null}
                    </div>
                  </td>
                </tr>
              )
            })}
            {shown.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-2 py-3 text-center text-muted-foreground">
                  No fields match.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  )
}
