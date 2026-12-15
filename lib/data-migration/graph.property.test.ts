// Feature: bulk-data-migration, Property 6: Load_Order and deferral
//
// **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
//
// For all generated plans (objects, In_Plan_Lookup edges including self loops
// and multi-object cycles, and random deferrable flags), `planLoadOrder`
// either returns an order or a cycle. An order contains each object once and
// places every object after the targets of its non-deferred edges. Every
// deferred edge is deferrable and lies on a cycle of the original graph, and
// the non-deferred edges form an acyclic graph. The result is a rejection if
// and only if the non-deferrable edges alone contain a cycle, and the returned
// cycle consists of such edges.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { classifyLookups, planLoadOrder, type Edge, type LookupFieldFacts } from './graph'

const RUNS = 200

/* ------------------------------------------------------------ reference helpers */

/** Nodes reachable from `start` along `edges` (start included). */
function reachable(start: string, edges: readonly Edge[]): Set<string> {
  const seen = new Set([start])
  const queue = [start]
  while (queue.length > 0) {
    const v = queue.shift()!
    for (const e of edges) {
      if (e.from === v && !seen.has(e.to)) {
        seen.add(e.to)
        queue.push(e.to)
      }
    }
  }
  return seen
}

/** The edge lies on a cycle of `edges`: its target reaches its source (a self loop always does). */
function onCycle(e: Edge, edges: readonly Edge[]): boolean {
  return reachable(e.to, edges).has(e.from)
}

function hasCycle(edges: readonly Edge[]): boolean {
  return edges.some((e) => onCycle(e, edges))
}

/* ------------------------------------------------------------ generators */

const NAMES = ['Account', 'Contact', 'Case', 'Opportunity', 'Lead', 'Task', 'Asset']

type Plan = { objects: string[]; edges: Edge[] }

/**
 * Objects are a prefix of NAMES (sometimes with a duplicate entry). Edges pick
 * endpoints by index, so self loops and multi-object cycles are common, and a
 * few edges name an object outside the plan.
 */
const planArb: fc.Arbitrary<Plan> = fc.integer({ min: 1, max: NAMES.length }).chain((n) => {
  const names = NAMES.slice(0, n)
  const endpoint = fc.oneof(
    { weight: 9, arbitrary: fc.constantFrom(...names) },
    { weight: 1, arbitrary: fc.constant('Unknown__c') },
  )
  const edgeArb = fc.record({
    from: endpoint,
    field: fc.constantFrom('ParentId', 'AccountId', 'Lookup__c', 'Other__c'),
    to: endpoint,
    deferrable: fc.boolean(),
  })
  return fc.record({
    objects: fc
      .tuple(fc.shuffledSubarray(names, { minLength: n, maxLength: n }), fc.option(fc.constantFrom(...names)))
      .map(([order, dup]) => (dup ? [...order, dup] : order)),
    edges: fc.array(edgeArb, { maxLength: 12 }),
  })
})

/* ------------------------------------------------------------ properties */

describe('Property 6: Load_Order and deferral', () => {
  it('returns a valid order with minimal-cycle deferral, or a real non-deferrable cycle (R3.2, R3.3, R3.4)', () => {
    fc.assert(
      fc.property(planArb, ({ objects, edges }) => {
        const nodes = [...new Set(objects)]
        const known = edges.filter((e) => nodes.includes(e.from) && nodes.includes(e.to))
        const fixed = known.filter((e) => !e.deferrable)
        const result = planLoadOrder(objects, edges)

        // Rejection iff the non-deferrable edges alone contain a cycle.
        expect(result.ok).toBe(!hasCycle(fixed))

        if (!result.ok) {
          const { cycle } = result
          expect(cycle.length).toBeGreaterThan(0)
          for (const e of cycle) {
            expect(known).toContain(e)
            expect(e.deferrable).toBe(false)
          }
          // Path order: each edge's parent is the next edge's child, and the path closes.
          for (let i = 0; i < cycle.length; i++) {
            expect(cycle[(i + 1) % cycle.length].from).toBe(cycle[i].to)
          }
          return
        }

        const { order, deferred, mapped } = result

        // Each plan object exactly once.
        expect([...order].sort()).toEqual([...nodes].sort())

        // Deferred edges: known, deferrable, on a cycle of the original graph,
        // and every deferrable edge on a cycle is deferred.
        for (const e of deferred) {
          expect(known).toContain(e)
          expect(e.deferrable).toBe(true)
          expect(onCycle(e, known)).toBe(true)
        }
        for (const e of known) {
          if (e.deferrable && onCycle(e, known)) expect(deferred).toContain(e)
        }

        // Every object comes after the targets of its non-deferred edges, so
        // the non-deferred edges are acyclic.
        const kept = known.filter((e) => !deferred.includes(e))
        const pos = new Map(order.map((name, i) => [name, i]))
        for (const e of kept) expect(pos.get(e.to)!).toBeLessThan(pos.get(e.from)!)
        expect(hasCycle(kept)).toBe(false)

        // Ties go to plan order: each position holds the plan-earliest object whose parents are all placed.
        const placed = new Set<string>()
        for (const name of order) {
          const ready = nodes.filter(
            (v) => !placed.has(v) && kept.every((e) => e.from !== v || placed.has(e.to)),
          )
          expect(name).toBe(ready[0])
          placed.add(name)
        }

        // Mapped objects: every target of a known edge, deferred or not.
        expect(mapped).toEqual(new Set(known.map((e) => e.to)))
      }),
      { numRuns: RUNS },
    )
  })

  it('classifies each selected reference field as In_Plan_Lookup edges or an External_Lookup (R3.1)', () => {
    const fieldArb = fc.record({
      referenceTo: fc.uniqueArray(fc.constantFrom(...NAMES, 'User', 'Group'), { minLength: 1, maxLength: 3 }),
      nillable: fc.boolean(),
      masterDetail: fc.boolean(),
      selected: fc.boolean(),
    })
    const arb = fc.integer({ min: 1, max: 4 }).chain((n) =>
      fc.record({
        planNames: fc.constant(NAMES.slice(0, n)),
        fields: fc.array(fc.array(fieldArb, { maxLength: 4 }), { minLength: n, maxLength: n }),
      }),
    )

    fc.assert(
      fc.property(arb, ({ planNames, fields }) => {
        const describes: Record<string, { source: LookupFieldFacts[]; target: LookupFieldFacts[] }> = {}
        const objects = planNames.map((object, i) => {
          const facts: LookupFieldFacts[] = fields[i].map((f, j) => ({
            name: `Ref${j}__c`,
            type: 'reference',
            nillable: f.nillable,
            referenceTo: f.referenceTo,
            relationshipOrder: f.masterDetail ? 0 : null,
          }))
          describes[object] = { source: facts, target: facts }
          return { object, fields: facts.filter((_, j) => fields[i][j].selected).map((f) => f.name) }
        })

        const { inPlan, external } = classifyLookups(objects, describes)

        const expectedEdges: Edge[] = []
        const expectedExternal: { object: string; field: string; referenceTo: string[] }[] = []
        planNames.forEach((object, i) => {
          fields[i].forEach((f, j) => {
            if (!f.selected) return
            const field = `Ref${j}__c`
            const targets = f.referenceTo.filter((r) => planNames.includes(r))
            if (targets.length === 0) expectedExternal.push({ object, field, referenceTo: f.referenceTo })
            for (const to of targets) {
              expectedEdges.push({ from: object, field, to, deferrable: f.nillable && !f.masterDetail })
            }
          })
        })

        expect(inPlan).toEqual(expectedEdges)
        expect(external).toEqual(expectedExternal)
      }),
      { numRuns: RUNS },
    )
  })
})
