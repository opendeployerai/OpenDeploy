/**
 * Masking_Rules (R5, design: "Transform pipeline").
 *
 * - `applyMask` turns one source value into the value that is loaded:
 *   a fixed value, a scramble, a masked email, or blank, cut to the target
 *   field's length (R5.2 to R5.5, R5.7).
 * - `validateMaskingRule` checks that a rule fits its field: the source type
 *   must be maskable (R5.1) and `blank` needs a nillable target field (R5.6).
 * - `suggestMasks` proposes rules when a plan copies from a
 *   Production_Environment to a non-production one (R5.8).
 *
 * Everything here is pure. Scrambling reads an injected `random` so tests can
 * make it deterministic; production passes `cryptoRandom`.
 */

import { randomInt } from 'node:crypto'

import type { FieldInfo } from './describe'
import { MASKABLE_TYPES } from './plan'
import type { DataResult, MaskingRule, PlanObject } from './types'

/** Returns a number in `[0, 1)`. */
export type RandomSource = () => number

const RANDOM_RESOLUTION = 2 ** 32

/** A `RandomSource` backed by `crypto.randomInt`. */
export const cryptoRandom: RandomSource = () => randomInt(RANDOM_RESOLUTION) / RANDOM_RESOLUTION

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const DIGITS = '0123456789'

/** One character of `alphabet`, chosen by `random`. Out-of-range results are clamped. */
function pick(alphabet: string, random: RandomSource): string {
  const r = random()
  const index = Number.isFinite(r) ? Math.min(alphabet.length - 1, Math.max(0, Math.floor(r * alphabet.length))) : 0
  return alphabet[index]
}

/** The masked email for a source record (R5.4). */
export function maskedEmail(sourceId: string): string {
  return `masked+${sourceId.toLowerCase()}@example.invalid`
}

/**
 * Replaces each letter with a random letter of the same case and each digit
 * with a random digit; every other character is kept (R5.3). Upper- and
 * title-case letters become `A` to `Z`, all other letters (lower case and
 * letters without case) become `a` to `z`, and decimal digits become `0` to
 * `9`. A letter or digit outside the Basic Multilingual Plane is replaced by
 * two characters, so the UTF-16 length never changes.
 */
export function scramble(value: string, random: RandomSource): string {
  let out = ''
  for (const ch of value) {
    let alphabet: string | null = null
    if (/\p{Lu}|\p{Lt}/u.test(ch)) alphabet = UPPER
    else if (/\p{L}/u.test(ch)) alphabet = LOWER
    else if (/\p{Nd}/u.test(ch)) alphabet = DIGITS
    if (alphabet === null) {
      out += ch
      continue
    }
    for (let i = 0; i < ch.length; i++) out += pick(alphabet, random)
  }
  return out
}

/**
 * Cuts `value` to at most `maxLength` UTF-16 code units (R5.7). A surrogate
 * pair is never split: if the cut falls inside one, the pair is dropped.
 * `null` means the field has no length, so nothing is cut.
 */
export function truncateToLength(value: string, maxLength: number | null): string {
  if (maxLength === null || value.length <= maxLength) return value
  const limit = Math.max(0, Math.floor(maxLength))
  let cut = value.slice(0, limit)
  const last = cut.charCodeAt(cut.length - 1)
  if (cut.length > 0 && last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

/** A source value is blank when it is empty or only whitespace. */
function isBlank(value: string): boolean {
  return value.trim() === ''
}

/**
 * The value to load for a field with a Masking_Rule.
 *
 * - `fixed`: the rule's value for every non-blank source value (R5.2).
 * - `scramble`: see `scramble` (R5.3).
 * - `masked_email`: `masked+<lower-case source id>@example.invalid` for every
 *   non-blank source value (R5.4).
 * - `blank`: the empty string (R5.5).
 *
 * A blank source value stays blank under `fixed` and `masked_email` (returned
 * as `''`). The result is cut to `maxLength`, the target field's length (R5.7).
 */
export function applyMask(
  rule: MaskingRule,
  value: string,
  sourceId: string,
  maxLength: number | null,
  random: RandomSource,
): string {
  let masked: string
  switch (rule.kind) {
    case 'fixed':
      masked = isBlank(value) ? '' : rule.value
      break
    case 'scramble':
      masked = scramble(value, random)
      break
    case 'masked_email':
      masked = isBlank(value) ? '' : maskedEmail(sourceId)
      break
    case 'blank':
      masked = ''
      break
  }
  return truncateToLength(masked, maxLength)
}

/** Whether a field of this `sobject describe` type may have a Masking_Rule (R5.1). */
export function isMaskableType(type: string): boolean {
  return MASKABLE_TYPES.includes(type)
}

/** The part of a Field_Describe entry the rule check reads. `FieldInfo` satisfies it. */
export type MaskFieldFacts = Pick<FieldInfo, 'name' | 'type' | 'nillable'>

/**
 * Checks one Masking_Rule against the field's source and target describes.
 * Rejects a source type that cannot be masked (R5.1) and a `blank` rule on a
 * field that is not nillable in the target org (R5.6).
 */
export function validateMaskingRule(
  object: string,
  rule: MaskingRule,
  source: MaskFieldFacts,
  target: MaskFieldFacts,
): DataResult<MaskingRule> {
  const field = source.name
  if (!isMaskableType(source.type)) {
    return {
      ok: false,
      error: {
        code: 'invalid_masking_rule',
        rule: 'type',
        object,
        field,
        message: `${object}.${field} cannot be masked. Only string, textarea, email, phone, and URL fields can be masked.`,
      },
    }
  }
  if (rule.kind === 'blank' && !target.nillable) {
    return {
      ok: false,
      error: {
        code: 'invalid_masking_rule',
        rule: 'not_nillable',
        object,
        field,
        message: `${object}.${field} is required in the target org, so it cannot be set blank.`,
      },
    }
  }
  return { ok: true, value: rule }
}

// ---------------------------------------------------------------------------
// Suggestions (R5.8)

/** Objects whose standard name fields are suggested for masking. */
export const NAME_MASK_OBJECTS: readonly string[] = ['Contact', 'Lead']

/** Standard name fields of `Contact` and `Lead`. */
export const STANDARD_NAME_FIELDS: readonly string[] = ['FirstName', 'MiddleName', 'LastName', 'Suffix']

/**
 * Standard name fields of person accounts on `Account`. They exist only when
 * person accounts are on, so a business-account org never has them selected.
 */
export const PERSON_ACCOUNT_NAME_FIELDS: readonly string[] = [
  'FirstName',
  'MiddleName',
  'LastName',
  'Suffix',
  'PersonFirstName',
  'PersonMiddleName',
  'PersonLastName',
  'PersonSuffix',
]

function isSuggestedNameField(object: string, field: string): boolean {
  if (NAME_MASK_OBJECTS.includes(object)) return STANDARD_NAME_FIELDS.includes(field)
  if (object === 'Account') return PERSON_ACCOUNT_NAME_FIELDS.includes(field)
  return false
}

export type SuggestMasksInput = {
  sourceIsProduction: boolean
  targetIsProduction: boolean
  objects: ReadonlyArray<Pick<PlanObject, 'object' | 'fields' | 'maskingRules'>>
  /** Source Field_Describes by object name. Objects without one get no suggestions. */
  describes: Record<string, readonly MaskFieldFacts[]>
}

/**
 * Masking_Rules to suggest, by object and then field (R5.8). Suggestions are
 * made only when the source is a Production_Environment and the target is
 * not. Every selected field without a rule is considered:
 *
 * - `email` fields get `masked_email`;
 * - `phone` fields get `scramble`;
 * - standard name fields of `Contact`, `Lead`, and person accounts get
 *   `scramble`, when their type is maskable.
 *
 * Objects with no suggestion are left out of the result.
 */
export function suggestMasks(input: SuggestMasksInput): Record<string, Record<string, MaskingRule>> {
  const result: Record<string, Record<string, MaskingRule>> = {}
  if (!input.sourceIsProduction || input.targetIsProduction) return result

  for (const planObject of input.objects) {
    const describe = Object.hasOwn(input.describes, planObject.object) ? input.describes[planObject.object] : undefined
    if (!describe) continue
    const byName = new Map(describe.map((f) => [f.name, f]))
    const suggested: Record<string, MaskingRule> = {}
    for (const field of planObject.fields) {
      if (Object.hasOwn(planObject.maskingRules, field)) continue
      const facts = byName.get(field)
      if (!facts) continue
      if (facts.type === 'email') suggested[field] = { kind: 'masked_email' }
      else if (facts.type === 'phone') suggested[field] = { kind: 'scramble' }
      else if (isSuggestedNameField(planObject.object, field) && isMaskableType(facts.type)) {
        suggested[field] = { kind: 'scramble' }
      }
    }
    if (Object.keys(suggested).length > 0) result[planObject.object] = suggested
  }
  return result
}
