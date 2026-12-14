import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { detectNamespace, isInstalledComponent, type NamespaceContext } from './namespace'

/**
 * Property 12: Namespace detection.
 * **Validates: Requirements 6.1, 6.2, 6.5, 7.1, 7.7**
 */

const INSTALLED_STATES = ['installed', 'installedEditable', 'deprecated', 'deprecatedEditable'] as const
const OTHER_STATES = ['unmanaged', 'released', 'beta', 'deleted', 'deprecatedEditableX', ''] as const
const TYPES = ['ApexClass', 'CustomObject', 'CustomField', 'Layout', 'LightningComponentBundle', 'Flow'] as const

const lowerNs = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/)
const plainText = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_]{0,7}$/)

/** Randomly upper- or lower-cases each letter of a namespace, as it may appear in a full name. */
function caseVariant(ns: string) {
  return fc.array(fc.boolean(), { minLength: ns.length, maxLength: ns.length }).map((flags) =>
    [...ns].map((ch, i) => (flags[i] ? ch.toUpperCase() : ch)).join(''),
  )
}

const contextArb: fc.Arbitrary<NamespaceContext> = fc
  .record({
    installed: fc.uniqueArray(lowerNs, { maxLength: 4 }),
    own: fc.option(lowerNs, { nil: null }),
  })
  .map(({ installed, own }) => ({ installed: new Set(installed), own }))

/** One part of a full name: plain, `<ns>__rest`, or a bare `<ns>__` (which is not namespaced). */
function partArb(candidates: string[]) {
  const plain = plainText
  if (candidates.length === 0) return plain
  const ns = fc.constantFrom(...candidates).chain(caseVariant)
  return fc.oneof(
    plain,
    fc.tuple(ns, plainText).map(([p, rest]) => `${p}__${rest}`),
    ns.map((p) => `${p}__`),
  )
}

type Gen = { type: string; parts: string[]; fullName: string; ctx: NamespaceContext; strangers: string[] }

const scenarioArb: fc.Arbitrary<Gen> = fc
  .tuple(contextArb, fc.uniqueArray(lowerNs, { maxLength: 2 }), fc.constantFrom(...TYPES))
  .chain(([ctx, extra, type]) => {
    const known = [...ctx.installed, ...(ctx.own ? [ctx.own] : [])]
    const strangers = extra.filter((s) => !known.includes(s))
    const candidates = [...known, ...strangers]
    return fc
      .tuple(
        fc.array(partArb(candidates), { minLength: 1, maxLength: 4 }),
        fc.array(fc.constantFrom('.', '/'), { minLength: 3, maxLength: 3 }),
      )
      .map(([parts, seps]) => {
        let fullName = parts[0]
        for (let i = 1; i < parts.length; i++) {
          // A Layout's first part is split by its first `-`.
          fullName += type === 'Layout' && i === 1 ? '-' : seps[i - 1]
          fullName += parts[i]
        }
        return { type, parts, fullName, ctx, strangers }
      })
  })

/** Expected namespace per Req 6.2: first part starting with a known `<prefix>__` followed by text. */
function expectedNamespace(parts: string[], ctx: NamespaceContext): string | null {
  const known = [...ctx.installed, ...(ctx.own ? [ctx.own] : [])]
  for (const part of parts) {
    for (const ns of known) {
      const head = `${ns}__`
      if (part.length > head.length && part.toLowerCase().startsWith(head)) return part.slice(0, ns.length)
    }
  }
  return null
}

function expectedInstalled(state: string | null, namespace: string | null, ctx: NamespaceContext): boolean {
  if (state && (INSTALLED_STATES as readonly string[]).includes(state)) return true
  if (!namespace) return false
  const ns = namespace.toLowerCase()
  if (ctx.own !== null && ns === ctx.own.toLowerCase()) return false
  return ctx.installed.has(ns)
}

const stateArb = fc.option(fc.constantFrom<string>(...INSTALLED_STATES, ...OTHER_STATES), { nil: null })

describe('Property 12: Namespace detection', () => {
  it('returns the CLI namespacePrefix when one is given (Req 6.1)', () => {
    fc.assert(
      fc.property(scenarioArb, fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,6}$/), fc.uuid(), (s, prefix, id) => {
        const change = { id, type: s.type, fullName: s.fullName, namespacePrefix: prefix }
        const before = structuredClone(change)
        expect(detectNamespace(change, s.ctx)).toBe(prefix)
        expect(change).toEqual(before)
      }),
      { numRuns: 200 },
    )
  })

  it('detects a known prefix on some part, or null when none matches (Req 6.2, 6.5)', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        fc.constantFrom<string | null | undefined>(undefined, null, '', '   '),
        fc.uuid(),
        (s, blankPrefix, id) => {
          const change = { id, type: s.type, fullName: s.fullName, namespacePrefix: blankPrefix }
          const before = structuredClone(change)
          const got = detectNamespace(change, s.ctx)
          expect(got).toBe(expectedNamespace(s.parts, s.ctx))
          if (got !== null) {
            // The prefix is spelled as in the full name and is a known namespace.
            expect(s.fullName).toContain(`${got}__`)
            const known = [...s.ctx.installed, ...(s.ctx.own ? [s.ctx.own] : [])]
            expect(known).toContain(got.toLowerCase())
            expect(s.strangers).not.toContain(got.toLowerCase())
          }
          expect(change).toEqual(before)
        },
      ),
      { numRuns: 300 },
    )
  })

  it('marks Installed_Components exactly per Req 7.1 and 7.7', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        stateArb,
        fc.option(fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,6}$/), { nil: undefined }),
        fc.uuid(),
        (s, state, cliPrefix, id) => {
          const namespace = detectNamespace({ type: s.type, fullName: s.fullName, namespacePrefix: cliPrefix }, s.ctx)
          const change = { id, manageableState: state, namespace }
          const before = structuredClone(change)
          const got = isInstalledComponent(change, s.ctx)
          expect(got).toBe(expectedInstalled(state, namespace, s.ctx))

          // Req 7.7: the org's own namespace is installed only when the CLI says so.
          if (namespace && s.ctx.own && namespace.toLowerCase() === s.ctx.own) {
            expect(got).toBe(state !== null && (INSTALLED_STATES as readonly string[]).includes(state))
          }
          expect(change).toEqual(before)
        },
      ),
      { numRuns: 300 },
    )
  })
})
