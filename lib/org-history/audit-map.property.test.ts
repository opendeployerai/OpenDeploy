import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  affectedTypes,
  isObjectCustomizationSection,
  OBJECT_LEVEL_TYPES,
  SECTION_TYPES,
  type AuditEntry,
} from './audit-map'

// Feature: pipeline-project-ux-and-org-tracking, Property 16: Audit sections map safely to types
// **Validates: Requirements 10.2, 10.3, 13.2, 13.3**

const KNOWN_SECTIONS = Object.keys(SECTION_TYPES)

/** Every type the table or the object-level list can produce, plus types no section maps to. */
const TYPE_POOL = [
  ...new Set([
    ...Object.values(SECTION_TYPES).flat(),
    ...OBJECT_LEVEL_TYPES,
    'CustomMetadata',
    'StaticResource',
    'EmailTemplate',
  ]),
]

const isKnown = (s: string) => Object.prototype.hasOwnProperty.call(SECTION_TYPES, s)
const isUnknown = (s: string) => !isKnown(s) && !isObjectCustomizationSection(s)

const knownSection = fc.constantFrom(...KNOWN_SECTIONS)
const customizeSection = fc.oneof(
  fc.constant('Custom Objects'),
  fc
    .stringMatching(/^[A-Za-z][A-Za-z0-9_ ]{0,20}$/)
    .map((obj) => `Customize ${obj}`),
)
const unknownSection = fc
  .oneof(
    fc.string({ maxLength: 24 }),
    fc.constantFrom('', '__proto__', 'constructor', 'toString', 'Company Profile', 'customize Account'),
  )
  .filter(isUnknown)

const section = fc.oneof(knownSection, customizeSection, unknownSection)

const entryArb = fc.record({
  id: fc.string({ maxLength: 8 }),
  date: fc.constant('2026-01-01T00:00:00.000Z'),
  user: fc.string({ maxLength: 8 }),
  action: fc.string({ maxLength: 12 }),
  section,
  display: fc.string({ maxLength: 12 }),
}) satisfies fc.Arbitrary<AuditEntry>

const trackedArb = fc.subarray(TYPE_POOL).map((arr) => new Set(arr))

describe('Property 16: Audit sections map safely to types', () => {
  it('returns a safe subset of tracked types and reports exactly the unknown sections', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 15 }), trackedArb, (entries, tracked) => {
        const { types, unmappedSections } = affectedTypes(entries, tracked)

        // Always a subset of the tracked types.
        for (const t of types) expect(tracked.has(t)).toBe(true)

        const sections = entries.map((e) => e.section)

        // Any unknown section makes every tracked type affected.
        if (sections.some(isUnknown)) {
          expect([...types].sort()).toEqual([...tracked].sort())
        }

        // Any object customization section affects every tracked object-level type.
        if (sections.some((s) => !isKnown(s) && isObjectCustomizationSection(s))) {
          for (const t of OBJECT_LEVEL_TYPES) if (tracked.has(t)) expect(types.has(t)).toBe(true)
        }

        // Known sections contribute their tracked mapped types.
        for (const s of sections.filter(isKnown)) {
          for (const t of SECTION_TYPES[s]) if (tracked.has(t)) expect(types.has(t)).toBe(true)
        }

        // Without unknown sections, nothing beyond the mapped types is returned.
        if (!sections.some(isUnknown)) {
          const expected = new Set<string>()
          for (const s of sections) {
            const candidates = isKnown(s) ? SECTION_TYPES[s] : OBJECT_LEVEL_TYPES
            for (const t of candidates) if (tracked.has(t)) expected.add(t)
          }
          expect([...types].sort()).toEqual([...expected].sort())
        }

        // Unmapped sections are exactly the distinct unknown sections, in first-seen order.
        const expectedUnmapped = [...new Set(sections.filter(isUnknown))]
        expect(unmappedSections).toEqual(expectedUnmapped)
      }),
      { numRuns: 200 },
    )
  })
})
