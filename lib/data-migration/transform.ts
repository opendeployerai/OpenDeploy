/**
 * Transform pipeline (design: "Transform pipeline").
 *
 * `transformRow` turns one exported source row of a Plan_Object into the row
 * that is loaded, in this order:
 *
 * 1. Skip: with "Skip migrated records" on, a row whose source id has a valid
 *    ID_Map entry is skipped (R11.2, R11.4).
 * 2. Mask: each field with a Masking_Rule gets `applyMask`, cut to the target
 *    field's length (R5.2 to R5.7, R5.9).
 * 3. External_Lookups: resolved with `resolveExternal` and the field's match
 *    map; a `fail` fallback fails the row (R4.5, R4.6).
 * 4. In_Plan_Lookups: non-deferred edges are rewritten through the ID_Map. A
 *    missing entry leaves a nillable field blank and otherwise fails the row
 *    (R3.6, R3.7). Deferred_Lookups are blanked; their source ids are kept in
 *    `srcLookups` for the second pass and for retries.
 * 5. Output: the cells in header order without `Id` (R8.1), both
 *    Row_Fingerprints over the masked cells (R5.9), and the `pending` side
 *    record written to `pending/<object>.jsonl`.
 *
 * Pure: the ID_Map is read through an injected `IdMapLookup` (memory for
 * small objects, the ScratchIndex for large ones), and masking reads an
 * injected `RandomSource`. Failure reasons never contain a masked field's
 * original value (R5.10).
 */

import type { FieldInfo } from './describe'
import { exactFingerprint, normalizedFingerprint } from './fingerprint'
import type { Edge } from './graph'
import { type MatchMap, resolveExternal } from './lookups'
import { type RandomSource, applyMask } from './masking'
import type { LookupRule, MaskingRule } from './types'

/** The target id the ID_Map holds for `sourceId` of `object`, or null/undefined when there is none. */
export type IdMapLookup = (object: string, sourceId: string) => string | null | undefined

/** What `buildTransformContext` reads. */
export type TransformInput = {
  object: string
  /** Selected fields in output (header) order, without `Id`. */
  fields: readonly string[]
  /** The target org's Field_Describe of the object. Supplies length, nillable, and type. */
  targetFields: readonly FieldInfo[]
  maskingRules: Readonly<Record<string, MaskingRule>>
  /** External_Lookup rules by field. */
  lookupRules: Readonly<Record<string, LookupRule>>
  /** Match maps by field, for `match` Lookup_Rules. */
  matchMaps?: Readonly<Record<string, MatchMap>>
  /** In_Plan_Lookup edges of the plan. Only edges with `from === object` are used. */
  edges: readonly Edge[]
  /** Deferred_Lookups of the plan (from `planLoadOrder`). Only edges with `from === object` are used. */
  deferred: readonly Edge[]
  skipMigrated: boolean
  idMap: IdMapLookup
  random: RandomSource
}

type InPlanField = {
  field: string
  /** Referenced Plan_Objects, in edge order. A polymorphic field may have several. */
  to: string[]
  deferred: boolean
  nillable: boolean
}

export type TransformContext = {
  readonly object: string
  /** CSV header of the transformed file: the selected fields, without `Id`. */
  readonly header: readonly string[]
  /** Target field types in header order, for `normalizedFingerprint`. */
  readonly types: readonly (string | null)[]
  /** Fields that are In_Plan_Lookups, in header order. Each has a `src:<field>` Error_File column. */
  readonly inPlanFields: readonly string[]
  /** In_Plan_Lookup fields that are Deferred_Lookups, in header order. */
  readonly deferredFields: readonly string[]
  readonly input: TransformInput
  readonly targetByName: ReadonlyMap<string, FieldInfo>
  readonly inPlan: ReadonlyMap<string, InPlanField>
}

/** The side record of a loaded row, one JSON line in `pending/<object>.jsonl`. */
export type PendingRecord = {
  sourceId: string
  /** Source id in each In_Plan_Lookup field before rewriting (`''` when blank). */
  srcLookups: Record<string, string>
  exact: string
  normalized: string
}

export type TransformResult =
  | { status: 'skipped'; sourceId: string; targetId: string }
  | {
      status: 'ok'
      sourceId: string
      /** Masked and rewritten cells in `header` order. */
      values: string[]
      exact: string
      normalized: string
      pending: PendingRecord
      /** Lookup fields left blank by a `blank` fallback or a missing nillable In_Plan_Lookup. */
      blanked: string[]
    }
  | {
      status: 'failed'
      sourceId: string
      /** Masked cells in `header` order, for the Error_File. Never the unmasked values. */
      values: string[]
      srcLookups: Record<string, string>
      reasons: string[]
      blanked: string[]
    }

const ID_FIELD = 'Id'

/** Precomputes the per-object facts `transformRow` reads. */
export function buildTransformContext(input: TransformInput): TransformContext {
  const header = input.fields.filter((f) => f !== ID_FIELD)
  const targetByName = new Map(input.targetFields.map((f) => [f.name, f]))
  const deferredKeys = new Set(
    input.deferred.filter((e) => e.from === input.object).map((e) => `${e.field}\u0000${e.to}`),
  )

  const inPlan = new Map<string, InPlanField>()
  for (const edge of input.edges) {
    if (edge.from !== input.object) continue
    const entry = inPlan.get(edge.field) ?? {
      field: edge.field,
      to: [],
      deferred: false,
      nillable: targetByName.get(edge.field)?.nillable ?? edge.deferrable,
    }
    if (!entry.to.includes(edge.to)) entry.to.push(edge.to)
    // A field with any deferred edge is loaded blank and set in the second pass.
    if (deferredKeys.has(`${edge.field}\u0000${edge.to}`)) entry.deferred = true
    inPlan.set(edge.field, entry)
  }
  // A deferred edge the caller did not also list in `edges` still defers its field.
  for (const edge of input.deferred) {
    if (edge.from !== input.object || inPlan.has(edge.field)) continue
    inPlan.set(edge.field, { field: edge.field, to: [edge.to], deferred: true, nillable: true })
  }

  const inPlanFields = header.filter((f) => inPlan.has(f))
  return {
    object: input.object,
    header,
    types: header.map((f) => targetByName.get(f)?.type ?? null),
    inPlanFields,
    deferredFields: inPlanFields.filter((f) => inPlan.get(f)?.deferred === true),
    input,
    targetByName,
    inPlan,
  }
}

function isBlank(value: string): boolean {
  return value.trim() === ''
}

/**
 * Transforms one exported source row (keyed by column name, with `Id`).
 * Missing columns read as `''`.
 */
export function transformRow(ctx: TransformContext, row: Readonly<Record<string, string>>): TransformResult {
  const { input } = ctx
  const sourceId = row[ID_FIELD] ?? ''

  // 1. Skip.
  if (input.skipMigrated && sourceId !== '') {
    const targetId = input.idMap(ctx.object, sourceId)
    if (targetId) return { status: 'skipped', sourceId, targetId }
  }

  const values: string[] = []
  const srcLookups: Record<string, string> = {}
  const reasons: string[] = []
  const blanked: string[] = []

  for (const field of ctx.header) {
    const original = Object.hasOwn(row, field) ? row[field] : ''

    // 2. Mask.
    const mask = Object.hasOwn(input.maskingRules, field) ? input.maskingRules[field] : undefined
    if (mask) {
      const length = ctx.targetByName.get(field)?.length ?? null
      values.push(applyMask(mask, original, sourceId, length, input.random))
      continue
    }

    // 4. In_Plan_Lookups (an In_Plan_Lookup never has a Lookup_Rule).
    const lookup = ctx.inPlan.get(field)
    if (lookup) {
      srcLookups[field] = original
      if (isBlank(original) || lookup.deferred) {
        values.push('')
        continue
      }
      let targetId: string | null = null
      for (const to of lookup.to) {
        const hit = input.idMap(to, original)
        if (hit) {
          targetId = hit
          break
        }
      }
      if (targetId !== null) values.push(targetId)
      else {
        values.push('')
        if (lookup.nillable) blanked.push(field)
        else reasons.push(`${field}: the referenced record ${original} was not migrated.`)
      }
      continue
    }

    // 3. External_Lookups.
    const rule = Object.hasOwn(input.lookupRules, field) ? input.lookupRules[field] : undefined
    if (rule) {
      const matchMap = input.matchMaps && Object.hasOwn(input.matchMaps, field) ? input.matchMaps[field] : null
      const resolved = resolveExternal(field, rule, original, matchMap)
      if (resolved.ok) {
        values.push(resolved.value)
        if (rule.kind === 'match' && resolved.value === '' && !isBlank(original)) blanked.push(field)
      } else {
        values.push('')
        reasons.push(resolved.reason)
      }
      continue
    }

    values.push(original)
  }

  if (reasons.length > 0) return { status: 'failed', sourceId, values, srcLookups, reasons, blanked }

  // 5. Output.
  const exact = exactFingerprint(values)
  const normalized = normalizedFingerprint(values, ctx.types)
  return {
    status: 'ok',
    sourceId,
    values,
    exact,
    normalized,
    pending: { sourceId, srcLookups, exact, normalized },
    blanked,
  }
}
