/**
 * Migration_Plan validation and serialization (R1.2 to R1.6, R11.5).
 *
 * - `validatePlanName` checks the name rules (R1.3).
 * - `validatePlan` checks a submitted plan: name, both Environments, that they
 *   differ (R1.4), the shape of every Plan_Object, Operations (R2.11), and
 *   Lookup_Rules and Masking_Rules (R4.7, R5.1, R5.6). Checks that need a
 *   Field_Describe run only when the caller passes the describes.
 * - `serializePlan` and `parsePlan` turn a plan into JSON and back, validated
 *   by the zod schema (R1.5).
 * - `duplicatePlan` copies a plan's contents under a new name (R1.6).
 *
 * SOQL_Filter conditions are checked by `checkSoqlFilter` in `filter.ts`; the
 * schema here only bounds their length and the record limit (R2.7).
 */

import { z } from 'zod'

import { SALESFORCE_ID_PATTERN, type Validation } from '../orgs/validate'
import type {
  DataMigrationErrorCode,
  DataResult,
  MigrationPlan,
  PlanContent,
  PlanObject,
  RunOptions,
} from './types'

// ---------------------------------------------------------------------------
// Constants

export const PLAN_NAME_MAX_LENGTH = 80
export const FILTER_CONDITION_MAX_LENGTH = 4000
export const FILTER_LIMIT_MIN = 1
export const FILTER_LIMIT_MAX = 10_000_000

/** Salesforce API names, including namespaced and custom names such as `ns__Field__c`. */
export const API_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,254}$/

/** Field types a Masking_Rule may be added to (R5.1), as `sobject describe` reports them. */
export const MASKABLE_TYPES: readonly string[] = ['string', 'textarea', 'email', 'phone', 'url']

/** "Skip migrated records" is on for new plans (R11.5). */
export const DEFAULT_RUN_OPTIONS: Readonly<RunOptions> = Object.freeze({ skipMigrated: true })

export function defaultRunOptions(): RunOptions {
  return { ...DEFAULT_RUN_OPTIONS }
}

// ---------------------------------------------------------------------------
// zod schema for `plan_json`

const apiName = z.string().regex(API_NAME_PATTERN, 'Expected a Salesforce API name.')

export const lookupRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('match'), matchField: apiName, fallback: z.enum(['blank', 'fail']) }),
  z.object({ kind: z.literal('fixed'), targetId: z.string() }),
  z.object({ kind: z.literal('blank') }),
])

export const maskingRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fixed'), value: z.string() }),
  z.object({ kind: z.literal('scramble') }),
  z.object({ kind: z.literal('masked_email') }),
  z.object({ kind: z.literal('blank') }),
])

export const operationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('insert') }),
  z.object({ kind: z.literal('upsert'), externalIdField: apiName }),
])

export const soqlFilterSchema = z.object({
  condition: z.string().max(FILTER_CONDITION_MAX_LENGTH).nullable(),
  limit: z.number().int().min(FILTER_LIMIT_MIN).max(FILTER_LIMIT_MAX).nullable(),
})

export const planObjectSchema = z.object({
  object: apiName,
  fields: z.array(apiName),
  filter: soqlFilterSchema.default({ condition: null, limit: null }),
  operation: operationSchema.default({ kind: 'insert' }),
  lookupRules: z.record(apiName, lookupRuleSchema).default({}),
  maskingRules: z.record(apiName, maskingRuleSchema).default({}),
})

export const runOptionsSchema = z.object({
  skipMigrated: z.boolean().default(DEFAULT_RUN_OPTIONS.skipMigrated),
})

/** What the `plan_json` column holds. */
export const planContentSchema = z.object({
  objects: z.array(planObjectSchema).default([]),
  options: runOptionsSchema.default(defaultRunOptions()),
})

/** A whole plan, as `serializePlan` writes it. */
export const migrationPlanSchema = planContentSchema.extend({
  id: z.string().min(1),
  mode: z.enum(['cli', 'sample']),
  name: z.string().min(1),
  sourceEnvId: z.string().min(1),
  targetEnvId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
})

// ---------------------------------------------------------------------------
// Plan name (R1.3)

export type PlanNameRule = 'empty' | 'too_long' | 'duplicate'

/** The value stored in `name_key`: the trimmed, lower-cased name. */
export function planNameKey(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * Accepts `name` when its trimmed form has 1 to 80 characters (UTF-16 code
 * units) and no name in `existing` equals it ignoring case and surrounding
 * spaces. On success the value is the trimmed name. When renaming a plan, pass
 * the other plans' names only.
 */
export function validatePlanName(name: string, existing: readonly string[]): Validation<string, PlanNameRule> {
  const trimmed = name.trim()
  if (trimmed.length === 0) {
    return { ok: false, rule: 'empty', message: 'Enter a name for the migration plan.' }
  }
  if (trimmed.length > PLAN_NAME_MAX_LENGTH) {
    return {
      ok: false,
      rule: 'too_long',
      message: `Plan names can be at most ${PLAN_NAME_MAX_LENGTH} characters; this one has ${trimmed.length}.`,
    }
  }
  const key = trimmed.toLowerCase()
  const clash = existing.find((other) => planNameKey(other) === key)
  if (clash !== undefined) {
    return {
      ok: false,
      rule: 'duplicate',
      message: `Another migration plan is named "${clash.trim()}". Plan names must be unique, ignoring case.`,
    }
  }
  return { ok: true, value: trimmed }
}

// ---------------------------------------------------------------------------
// Whole plan (R1.2, R1.4, R2.11, R4.7, R5.1, R5.6)

/** The part of a Field_Describe entry that plan validation reads. `FieldInfo` satisfies it. */
export type PlanFieldFacts = {
  name: string
  type: string
  nillable: boolean
  externalId: boolean
  referenceTo: readonly string[]
}

export type PlanDescribes = Record<string, { source: readonly PlanFieldFacts[]; target: readonly PlanFieldFacts[] }>

export type PlanValidationContext = {
  /** Names of the other plans in the same mode (exclude the plan being edited). */
  existingNames: readonly string[]
  /**
   * Field_Describes by object name, from the source and target orgs. When
   * given, every Plan_Object must have an entry, and field, Operation, and rule
   * checks that need a describe run too.
   */
  describes?: PlanDescribes
}

/** A plan that passed `validatePlan`: trimmed name, defaults filled in, blank conditions as `null`. */
export type ValidatedPlan = PlanContent & {
  name: string
  sourceEnvId: string
  targetEnvId: string
}

type Problem = { ok: false; error: { code: DataMigrationErrorCode; message: string; rule?: string; object?: string; field?: string } }

function problem(
  code: DataMigrationErrorCode,
  message: string,
  extra: { rule?: string; object?: string; field?: string } = {},
): Problem {
  return { ok: false, error: { ...extra, code, message } }
}

/** Builds a readable message from the first zod issue, naming the object and field when the path has them. */
function describeIssue(issue: z.core.$ZodIssue, objects: unknown): { message: string; object?: string; field?: string } {
  const path = issue.path
  let object: string | undefined
  let field: string | undefined
  if (path[0] === 'objects' && typeof path[1] === 'number' && Array.isArray(objects)) {
    const entry = objects[path[1]] as { object?: unknown } | undefined
    if (entry && typeof entry.object === 'string') object = entry.object
    if ((path[2] === 'lookupRules' || path[2] === 'maskingRules') && typeof path[3] === 'string') field = path[3]
  }
  const where = path.length > 0 ? `${path.join('.')}: ` : ''
  return { message: `${where}${issue.message}`, object, field }
}

function codeForPath(path: readonly PropertyKey[]): DataMigrationErrorCode {
  if (path[0] !== 'objects') return 'invalid_plan'
  switch (path[2]) {
    case 'filter':
      return 'invalid_filter'
    case 'operation':
      return 'invalid_operation'
    case 'lookupRules':
      return 'invalid_lookup_rule'
    case 'maskingRules':
      return 'invalid_masking_rule'
    case 'object':
      return 'unknown_object'
    case 'fields':
      return 'unknown_field'
    default:
      return 'invalid_plan'
  }
}

/**
 * Validates a submitted plan. Returns the first problem found, with its Error_Code,
 * the Plan_Object and field it belongs to, and a message that explains the rule.
 */
export function validatePlan(input: unknown, context: PlanValidationContext): DataResult<ValidatedPlan> {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>

  // Name (R1.2, R1.3)
  const name = validatePlanName(typeof raw.name === 'string' ? raw.name : '', context.existingNames)
  if (!name.ok) return problem('invalid_plan_name', name.message, { rule: name.rule })

  // Environments (R1.2, R1.4)
  const sourceEnvId = typeof raw.sourceEnvId === 'string' ? raw.sourceEnvId.trim() : ''
  const targetEnvId = typeof raw.targetEnvId === 'string' ? raw.targetEnvId.trim() : ''
  if (sourceEnvId === '') return problem('invalid_plan', 'Choose a source environment.', { rule: 'source_required' })
  if (targetEnvId === '') return problem('invalid_plan', 'Choose a target environment.', { rule: 'target_required' })
  if (sourceEnvId === targetEnvId) {
    return problem('same_environment', 'The source and target environments must be different.')
  }

  // Shape of objects and options
  const parsed = planContentSchema.safeParse({ objects: raw.objects, options: raw.options })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const { message, object, field } = describeIssue(issue, raw.objects)
    return problem(codeForPath(issue.path), message, { rule: 'shape', object, field })
  }
  const objects = parsed.data.objects.map(normalizeObject)

  const seenObjects = new Set<string>()
  for (const planObject of objects) {
    if (seenObjects.has(planObject.object)) {
      return problem('invalid_plan', `${planObject.object} is in the plan more than once.`, {
        rule: 'duplicate_object',
        object: planObject.object,
      })
    }
    seenObjects.add(planObject.object)
    const check = checkObject(planObject, context.describes)
    if (!check.ok) return check
  }

  return {
    ok: true,
    value: { name: name.value, sourceEnvId, targetEnvId, objects, options: parsed.data.options },
  }
}

/** Turns a whitespace-only filter condition into `null` and trims the rest. */
function normalizeObject(planObject: PlanObject): PlanObject {
  const condition = planObject.filter.condition?.trim() ?? ''
  return { ...planObject, filter: { ...planObject.filter, condition: condition === '' ? null : condition } }
}

function checkObject(planObject: PlanObject, describes: PlanDescribes | undefined): DataResult<null> {
  const object = planObject.object
  const fields = new Set<string>()
  for (const field of planObject.fields) {
    if (field === 'Id') {
      return problem('unknown_field', `${object}.Id is always exported and cannot be selected.`, {
        rule: 'id_field',
        object,
        field,
      })
    }
    if (fields.has(field)) {
      return problem('invalid_plan', `${object}.${field} is selected more than once.`, {
        rule: 'duplicate_field',
        object,
        field,
      })
    }
    fields.add(field)
  }

  let source: Map<string, PlanFieldFacts> | null = null
  let target: Map<string, PlanFieldFacts> | null = null
  if (describes) {
    const describe = Object.hasOwn(describes, object) ? describes[object] : undefined
    if (!describe) {
      return problem('unknown_object', `${object} was not found in both orgs.`, { object })
    }
    source = new Map(describe.source.map((f) => [f.name, f]))
    target = new Map(describe.target.map((f) => [f.name, f]))
    for (const field of planObject.fields) {
      if (!source.has(field) || !target.has(field)) {
        const missing = !source.has(field) ? 'source' : 'target'
        return problem('unknown_field', `${object}.${field} does not exist in the ${missing} org.`, {
          rule: `missing_in_${missing}`,
          object,
          field,
        })
      }
    }
  }

  // Operation (R2.10, R2.11)
  if (planObject.operation.kind === 'upsert') {
    const field = planObject.operation.externalIdField
    if (source && target) {
      const targetField = target.get(field)
      if (!targetField || !targetField.externalId) {
        return problem('invalid_operation', `${object}.${field} is not an External ID field in the target org.`, {
          rule: 'not_external_id',
          object,
          field,
        })
      }
      if (!source.has(field)) {
        return problem('invalid_operation', `${object}.${field} does not exist in the source org.`, {
          rule: 'missing_in_source',
          object,
          field,
        })
      }
    }
  }

  // Lookup_Rules (R4.1, R4.7)
  for (const [field, rule] of Object.entries(planObject.lookupRules)) {
    if (!fields.has(field)) {
      return problem('invalid_lookup_rule', `${object}.${field} has a lookup rule but is not selected.`, {
        rule: 'not_selected',
        object,
        field,
      })
    }
    if (source) {
      const facts = source.get(field)
      if (!facts || facts.type !== 'reference') {
        return problem('invalid_lookup_rule', `${object}.${field} is not a lookup field.`, {
          rule: 'not_lookup',
          object,
          field,
        })
      }
    }
    if (rule.kind === 'fixed' && !SALESFORCE_ID_PATTERN.test(rule.targetId)) {
      return problem(
        'invalid_lookup_rule',
        `The fixed id for ${object}.${field} must be a 15 or 18 character Salesforce record id.`,
        { rule: 'id_format', object, field },
      )
    }
  }

  // Masking_Rules (R5.1, R5.6)
  for (const [field, rule] of Object.entries(planObject.maskingRules)) {
    if (!fields.has(field)) {
      return problem('invalid_masking_rule', `${object}.${field} has a masking rule but is not selected.`, {
        rule: 'not_selected',
        object,
        field,
      })
    }
    if (source && target) {
      const facts = source.get(field)
      if (!facts || !MASKABLE_TYPES.includes(facts.type)) {
        return problem(
          'invalid_masking_rule',
          `${object}.${field} cannot be masked. Only string, textarea, email, phone, and URL fields can be masked.`,
          { rule: 'type', object, field },
        )
      }
      if (rule.kind === 'blank' && target.get(field)?.nillable === false) {
        return problem(
          'invalid_masking_rule',
          `${object}.${field} is required in the target org, so it cannot be set blank.`,
          { rule: 'not_nillable', object, field },
        )
      }
    }
  }

  return { ok: true, value: null }
}

// ---------------------------------------------------------------------------
// Serialization (R1.5)

export class PlanParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanParseError'
  }
}

/** Writes a plan as JSON. `parsePlan(serializePlan(p))` equals `p`. */
export function serializePlan(plan: MigrationPlan): string {
  const value: MigrationPlan = {
    id: plan.id,
    mode: plan.mode,
    name: plan.name,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    objects: plan.objects,
    options: plan.options,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  }
  return JSON.stringify(value)
}

/** Reads a plan written by `serializePlan`. Throws `PlanParseError` when the JSON or its shape is invalid. */
export function parsePlan(json: string): MigrationPlan {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch (error) {
    throw new PlanParseError(`The stored migration plan is not valid JSON: ${(error as Error).message}`)
  }
  const parsed = migrationPlanSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
    throw new PlanParseError(`The stored migration plan is invalid. ${where}${issue.message}`)
  }
  return parsed.data
}

// ---------------------------------------------------------------------------
// Duplicate (R1.6)

/**
 * Returns a copy of `source` with a new id, the given name, and the same
 * Environments, objects, rules, and options. The contents are deep-copied, so
 * changing the copy does not change the original.
 */
export function duplicatePlan(
  source: MigrationPlan,
  name: string,
  existingNames: readonly string[],
  next: { id: string; now: string },
): DataResult<MigrationPlan> {
  const check = validatePlanName(name, existingNames)
  if (!check.ok) return problem('invalid_plan_name', check.message, { rule: check.rule })
  return {
    ok: true,
    value: {
      id: next.id,
      mode: source.mode,
      name: check.value,
      sourceEnvId: source.sourceEnvId,
      targetEnvId: source.targetEnvId,
      objects: structuredClone(source.objects),
      options: { ...source.options },
      createdAt: next.now,
      updatedAt: next.now,
    },
  }
}
