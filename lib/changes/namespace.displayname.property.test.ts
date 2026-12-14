import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { displayName } from './namespace'

/**
 * Property 13: Display_Name
 * **Validates: Requirements 6.4**
 */

const RUNS = { numRuns: 200 }

const nsArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,7}$/)

/** Randomly upper/lower-cases each letter of `s`, driven by `flags`. */
function recase(s: string, flags: boolean[]): string {
  return [...s].map((ch, i) => (flags[i % flags.length] ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

type PartSpec =
  | { kind: 'plain'; body: string }
  | { kind: 'prefixed'; body: string; caseFlags: boolean[] }
  | { kind: 'bare'; caseFlags: boolean[] }

/** Part body text: letters, digits and underscores, with common suffixes. */
const bodyArb = fc
  .tuple(fc.stringMatching(/^[A-Za-z0-9_]{0,10}$/), fc.constantFrom('', '__c', '__r', '__mdt', '__e'))
  .map(([b, suffix]) => b + suffix)

const partArb: fc.Arbitrary<PartSpec> = fc.oneof(
  bodyArb.map((body) => ({ kind: 'plain' as const, body })),
  fc
    .tuple(bodyArb.filter((b) => b.length > 0), fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }))
    .map(([body, caseFlags]) => ({ kind: 'prefixed' as const, body, caseFlags })),
  fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }).map((caseFlags) => ({ kind: 'bare' as const, caseFlags })),
)

type Case = { type: string; ns: string; parts: PartSpec[]; seps: string[]; layoutDash: boolean }

const caseArb: fc.Arbitrary<Case> = fc.record({
  type: fc.constantFrom('CustomObject', 'CustomField', 'ApexClass', 'Layout', 'LightningComponentBundle'),
  ns: nsArb,
  parts: fc.array(partArb, { minLength: 1, maxLength: 5 }),
  seps: fc.array(fc.constantFrom('.', '/'), { minLength: 4, maxLength: 4 }),
  layoutDash: fc.boolean(),
})

type Built = { type: string; ns: string; fullName: string; expected: string; prefixes: { at: number; text: string }[] }

/**
 * Builds a full name and its expected Display_Name. Bodies never start with
 * `<ns>__` (no doubled prefixes), so one strip per part is the whole story.
 */
function build(c: Case): Built | null {
  const head = `${c.ns}__`.toLowerCase()
  let fullName = ''
  let expected = ''
  const prefixes: { at: number; text: string }[] = []
  for (let i = 0; i < c.parts.length; i++) {
    if (i > 0) {
      const sep = c.type === 'Layout' && c.layoutDash && i === 1 ? '-' : c.seps[i - 1]
      fullName += sep
      expected += sep
    }
    const p = c.parts[i]
    if (p.kind !== 'bare' && p.body.toLowerCase().startsWith(head)) return null
    if (p.kind === 'plain') {
      fullName += p.body
      expected += p.body
    } else if (p.kind === 'prefixed') {
      const prefix = recase(`${c.ns}__`, p.caseFlags)
      prefixes.push({ at: expected.length, text: prefix })
      fullName += prefix + p.body
      expected += p.body
    } else {
      const bare = recase(`${c.ns}__`, p.caseFlags)
      fullName += bare
      expected += bare
    }
  }
  return { type: c.type, ns: c.ns, fullName, expected, prefixes }
}

const builtArb = caseArb.map(build).filter((b): b is Built => b !== null)

describe('Property 13: Display_Name', () => {
  it('strips <ns>__ only at part starts, keeping separators and suffixes', () => {
    fc.assert(
      fc.property(builtArb, fc.boolean(), (b, upperNs) => {
        const ns = upperNs ? b.ns.toUpperCase() : b.ns.toLowerCase()
        expect(displayName(b.type, b.fullName, ns)).toBe(b.expected)
      }),
      RUNS,
    )
  })

  it('is idempotent', () => {
    fc.assert(
      fc.property(builtArb, (b) => {
        const once = displayName(b.type, b.fullName, b.ns)
        expect(displayName(b.type, once, b.ns)).toBe(once)
      }),
      RUNS,
    )
  })

  it('re-inserting the prefix at the stripped positions gives back the full name', () => {
    fc.assert(
      fc.property(builtArb, (b) => {
        const shown = displayName(b.type, b.fullName, b.ns)
        let restored = shown
        for (const { at, text } of [...b.prefixes].reverse()) {
          restored = restored.slice(0, at) + text + restored.slice(at)
        }
        expect(restored).toBe(b.fullName)
      }),
      RUNS,
    )
  })

  it('returns the full name unchanged with a null namespace', () => {
    fc.assert(
      fc.property(fc.constantFrom('CustomObject', 'Layout', 'ApexClass'), fc.string(), (type, fullName) => {
        expect(displayName(type, fullName, null)).toBe(fullName)
      }),
      RUNS,
    )
  })
})
