'use client'

import { useEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { Badge, ErrorNotice, INPUT_CLASS } from '@/components/orgs/shared'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { Button } from '@/components/ui/button'
import {
  applySuggestions,
  DATA_FILTER_CHECK_ENDPOINT,
  externalLookupRows,
  inPlanLookupFields,
  maskRows,
  parseFilterInput,
  pendingSuggestions,
  setAllFieldsSelected,
  setFieldSelected,
  setLookupRule,
  setMaskingRule,
  type FieldSelectionView,
  type FilterInput,
} from '@/lib/data-migration/plan-editor-view'
import { requestDataJson } from '@/lib/data-migration/screen-view'
import type { PlanObject } from '@/lib/data-migration/types'
import { FieldTable } from './field-table'
import { LookupRuleRows, MaskRuleRows } from './rule-rows'
import { useDescribe } from './use-plan-editor'

type FilterCheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'done'; count: number }
  | { kind: 'error'; error: unknown }

/**
 * One Plan_Object: its filter with "Check" (R2.7 to R2.9), Operation (R2.10),
 * field table (R2.4 to R2.6), Lookup_Rules (R4.1 to R4.4), and Masking_Rules
 * with suggestions (R5.1, R5.8). The describe is read here and reported to the
 * editor with `onView` so the editor can check the whole draft before saving.
 */
export function ObjectCard({
  idPrefix,
  planObject,
  filterInput,
  sourceEnvId,
  targetEnvId,
  planObjectNames,
  disabled,
  error,
  autoCheckToken,
  onView,
  onChange,
  onFilterInput,
  onRemove,
}: {
  idPrefix: string
  planObject: PlanObject
  filterInput: FilterInput
  sourceEnvId: string
  targetEnvId: string
  planObjectNames: readonly string[]
  disabled: boolean
  /** A save error that belongs to this object. */
  error: unknown
  /** Changes after a save that changed this object's filter, to run the count check (R2.9). */
  autoCheckToken: number | null
  onView: (object: string, view: FieldSelectionView) => void
  onChange: (next: PlanObject) => void
  onFilterInput: (input: FilterInput) => void
  onRemove: () => void
}) {
  const describe = useDescribe(sourceEnvId, targetEnvId, planObject.object)
  const view = describe.data ?? null
  const [check, setCheck] = useState<FilterCheckState>({ kind: 'idle' })

  useEffect(() => {
    if (view) onView(planObject.object, view)
  }, [view, planObject.object, onView])

  const parsed = parseFilterInput(filterInput)

  async function runCheck() {
    if (!parsed.ok) return
    setCheck({ kind: 'checking' })
    try {
      const result = await requestDataJson<{ count: number }>(
        DATA_FILTER_CHECK_ENDPOINT,
        { method: 'POST', body: JSON.stringify({ sourceEnvId, object: planObject.object, filter: parsed.filter }) },
        'Could not count the matching records.',
      )
      setCheck({ kind: 'done', count: result.count })
    } catch (caught) {
      setCheck({ kind: 'error', error: caught })
    }
  }

  // Runs the count check once per save that changed this object's filter (R2.9).
  const lastToken = useRef<number | null>(null)
  useEffect(() => {
    if (autoCheckToken === null || autoCheckToken === lastToken.current) return
    lastToken.current = autoCheckToken
    void runCheck()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new token starts a check
  }, [autoCheckToken])

  const lookups = externalLookupRows(planObject, view, planObjectNames)
  const inPlan = inPlanLookupFields(planObject, view, planObjectNames)
  const masks = maskRows(planObject, view)
  const suggestions = pendingSuggestions(masks)
  const suggestionCount = Object.keys(suggestions).length
  const externalIdFields = view?.externalIdFields ?? []
  const headingId = `${idPrefix}-heading`
  const conditionId = `${idPrefix}-condition`
  const limitId = `${idPrefix}-limit`
  const operationId = `${idPrefix}-operation`
  const externalIdId = `${idPrefix}-external-id`

  return (
    <li className="flex flex-col gap-4 rounded-lg border p-4" aria-labelledby={headingId} data-object={planObject.object}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={headingId} className="font-mono text-sm font-medium">
            {planObject.object}
          </h3>
          <Badge>{planObject.fields.length === 1 ? '1 field' : `${planObject.fields.length} fields`}</Badge>
          {planObject.operation.kind === 'upsert' ? (
            <Badge tone="primary">Upsert on {planObject.operation.externalIdField || '…'}</Badge>
          ) : (
            <Badge>Insert</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Reads this object's describe again in both orgs (org-metadata-cache R3.2). */}
          {describe.view.kind !== 'error' ? (
            <OrgDetailStatus
              view={describe.view}
              onRefresh={() => void describe.refresh()}
              label={`fields of ${planObject.object}`}
            />
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={onRemove}
            aria-label={`Remove ${planObject.object}`}
          >
            <Trash2 aria-hidden />
            Remove
          </Button>
        </div>
      </div>

      {error ? <ErrorNotice error={error} fallback="Could not save this object." /> : null}

      {/* SOQL_Filter (R2.7 to R2.9) */}
      <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_10rem]">
        <div className="flex flex-col gap-1">
          <label htmlFor={conditionId} className="text-xs font-medium">
            Filter (WHERE condition)
          </label>
          <textarea
            id={conditionId}
            rows={2}
            placeholder="e.g. CreatedDate = LAST_N_DAYS:30"
            value={filterInput.condition}
            disabled={disabled}
            aria-invalid={!parsed.ok ? true : undefined}
            onChange={(event) => {
              onFilterInput({ ...filterInput, condition: event.target.value })
              setCheck({ kind: 'idle' })
            }}
            className={`${INPUT_CLASS} h-auto py-1.5 font-mono`}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={limitId} className="text-xs font-medium">
            Record limit
          </label>
          <input
            id={limitId}
            inputMode="numeric"
            placeholder="No limit"
            value={filterInput.limit}
            disabled={disabled}
            aria-invalid={!parsed.ok ? true : undefined}
            onChange={(event) => {
              onFilterInput({ ...filterInput, limit: event.target.value })
              setCheck({ kind: 'idle' })
            }}
            className={INPUT_CLASS}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!parsed.ok || check.kind === 'checking'}
          onClick={() => void runCheck()}
        >
          {check.kind === 'checking' ? 'Checking…' : 'Check'}
        </Button>
        {!parsed.ok ? <p className="text-xs text-destructive">{parsed.reason}</p> : null}
        {check.kind === 'done' ? (
          <p role="status" className="text-xs text-muted-foreground">
            {check.count === 1 ? '1 source record matches.' : `${check.count.toLocaleString('en-US')} source records match.`}
          </p>
        ) : null}
      </div>
      {check.kind === 'error' ? <ErrorNotice error={check.error} fallback="Could not count the matching records." /> : null}

      {/* Operation and External_Id_Field (R2.10) */}
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={operationId} className="text-xs font-medium">
            Operation
          </label>
          <select
            id={operationId}
            value={planObject.operation.kind}
            disabled={disabled}
            onChange={(event) =>
              onChange({
                ...planObject,
                operation:
                  event.target.value === 'upsert'
                    ? { kind: 'upsert', externalIdField: externalIdFields[0] ?? '' }
                    : { kind: 'insert' },
              })
            }
            className={`${INPUT_CLASS} w-44`}
          >
            <option value="insert">Insert</option>
            <option value="upsert" disabled={view !== null && externalIdFields.length === 0}>
              Upsert
            </option>
          </select>
        </div>
        {planObject.operation.kind === 'upsert' ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={externalIdId} className="text-xs font-medium">
              External ID field
            </label>
            <select
              id={externalIdId}
              value={planObject.operation.externalIdField}
              disabled={disabled}
              aria-invalid={planObject.operation.externalIdField === '' ? true : undefined}
              onChange={(event) => onChange({ ...planObject, operation: { kind: 'upsert', externalIdField: event.target.value } })}
              className={`${INPUT_CLASS} w-56 font-mono`}
            >
              {planObject.operation.externalIdField === '' ? <option value="">Choose a field</option> : null}
              {/* Keep a saved choice visible even when the describe no longer offers it. */}
              {planObject.operation.externalIdField !== '' && !externalIdFields.includes(planObject.operation.externalIdField) ? (
                <option value={planObject.operation.externalIdField}>{planObject.operation.externalIdField}</option>
              ) : null}
              {externalIdFields.map((field) => (
                <option key={field} value={field}>
                  {field}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {view !== null && externalIdFields.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Upsert needs a field that is an External ID in the target org and exists in the source org. This object has none.
          </p>
        ) : null}
      </div>

      {/* A failed read without a copy shows the CLI error title and install link, with Retry (R7.3). */}
      {describe.view.kind === 'error' ? (
        <ErrorNotice
          error={describe.failure}
          fallback={describe.view.message}
          onRetry={() => void describe.refresh()}
          retrying={describe.view.retrying}
          retryLabel={`fields of ${planObject.object}`}
        />
      ) : null}
      {describe.view.kind === 'loading' ? <p className="text-sm text-muted-foreground">Reading fields from both orgs…</p> : null}

      {view ? (
        <>
          <FieldTable
            idPrefix={idPrefix}
            planObject={planObject}
            view={view}
            disabled={disabled}
            onToggle={(field, selected) => onChange(setFieldSelected(planObject, field, selected, view))}
            onToggleAll={(selected) => onChange(setAllFieldsSelected(planObject, selected, view))}
          />

          {inPlan.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              Lookups to objects in this plan are rewritten to the new target ids:{' '}
              {inPlan.map((row) => `${row.field} → ${row.to.join(', ')}`).join('; ')}.
            </p>
          ) : null}

          <div className="flex flex-col gap-2">
            <h4 className="text-xs font-medium">Lookups to records outside the plan</h4>
            <LookupRuleRows
              idPrefix={idPrefix}
              rows={lookups}
              disabled={disabled}
              onChange={(field, rule) => onChange(setLookupRule(planObject, field, rule))}
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-medium">Masking</h4>
              {suggestionCount > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  onClick={() => onChange(applySuggestions(planObject, suggestions))}
                >
                  Apply {suggestionCount === 1 ? '1 suggestion' : `${suggestionCount} suggestions`}
                </Button>
              ) : null}
            </div>
            {suggestionCount > 0 ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Records are copied from a production org to a non-production org. Mask personal data such as names, emails,
                and phone numbers.
              </p>
            ) : null}
            <MaskRuleRows
              idPrefix={idPrefix}
              rows={masks}
              disabled={disabled}
              onChange={(field, rule) => onChange(setMaskingRule(planObject, field, rule))}
            />
          </div>
        </>
      ) : null}
    </li>
  )
}
