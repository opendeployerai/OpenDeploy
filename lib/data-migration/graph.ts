/**
 * Load_Order (design: "Load_Order", key decision 6).
 *
 * `classifyLookups` splits the selected lookup and master-detail fields of a
 * Migration_Plan into In_Plan_Lookups (edges between Plan_Objects) and
 * External_Lookups (R3.1). `planLoadOrder` finds the strongly connected
 * components of the edge graph with Tarjan's algorithm, defers every
 * deferrable edge inside a component that has a cycle (R3.3), rejects the plan
 * when the remaining edges inside a component still form a cycle (R3.4), and
 * orders the objects with Kahn's algorithm, breaking ties by plan order (R3.2).
 *
 * Pure functions: nothing here runs a command or touches the file system.
 */

import type { FieldInfo } from './describe'
import type { DataMigrationError } from './types'

/** An In_Plan_Lookup: `from.field` references records of `to`. `from` loads after `to` unless deferred. */
export type Edge = {
  /** Child object. */
  from: string
  field: string
  /** Parent object. */
  to: string
  /** The target field is nillable and not master-detail, so it can be set in a second pass. */
  deferrable: boolean
}

/** A selected reference field whose referenced objects are all outside the plan. Needs a Lookup_Rule (R4.1). */
export type ExternalLookup = {
  object: string
  field: string
  referenceTo: string[]
}

export type LookupClassification = {
  /** One per selected reference field and referenced Plan_Object, in plan and field order. */
  inPlan: Edge[]
  external: ExternalLookup[]
}

export type LoadOrderResult =
  | { ok: true; order: string[]; deferred: Edge[]; mapped: Set<string> }
  | { ok: false; cycle: Edge[] }

/** The describe facts `classifyLookups` reads. `FieldInfo` satisfies it. */
export type LookupFieldFacts = Pick<FieldInfo, 'name' | 'type' | 'nillable' | 'referenceTo' | 'relationshipOrder'>

export type LookupDescribes = Record<
  string,
  { source: readonly LookupFieldFacts[]; target: readonly LookupFieldFacts[] }
>

/** The part of a Plan_Object `classifyLookups` reads. `PlanObject` satisfies it. */
export type LookupPlanObject = { object: string; fields: readonly string[] }

/* ------------------------------------------------------------ classifyLookups */

/**
 * Classifies each selected `reference` field from the source Field_Describe
 * (R3.1). A field whose `referenceTo` contains Plan_Objects gives one edge per
 * referenced Plan_Object, so a polymorphic field such as `WhatId` may give
 * several. A field that references no Plan_Object is an External_Lookup.
 * `deferrable` reads the target field (falling back to the source field when
 * the target describe lacks it): nillable and `relationshipOrder` null.
 * Objects without a describe entry contribute nothing.
 */
export function classifyLookups(
  objects: readonly LookupPlanObject[],
  describes: LookupDescribes,
): LookupClassification {
  const planObjects = new Set(objects.map((o) => o.object))
  const inPlan: Edge[] = []
  const external: ExternalLookup[] = []

  for (const planObject of objects) {
    const describe = describes[planObject.object]
    if (!describe) continue
    const sourceByName = new Map(describe.source.map((f) => [f.name, f]))
    const targetByName = new Map(describe.target.map((f) => [f.name, f]))

    for (const fieldName of planObject.fields) {
      const source = sourceByName.get(fieldName)
      if (!source || source.type !== 'reference' || source.referenceTo.length === 0) continue
      const facts = targetByName.get(fieldName) ?? source
      const deferrable = facts.nillable && facts.relationshipOrder === null

      const targets = unique(source.referenceTo.filter((name) => planObjects.has(name)))
      if (targets.length === 0) {
        external.push({ object: planObject.object, field: fieldName, referenceTo: [...source.referenceTo] })
        continue
      }
      for (const to of targets) inPlan.push({ from: planObject.object, field: fieldName, to, deferrable })
    }
  }
  return { inPlan, external }
}

/* ------------------------------------------------------------ mappedObjects */

/** Objects that any edge points to, deferred or not. Their ID_Map entries must be recorded (design step 5). */
export function mappedObjects(edges: readonly Edge[]): Set<string> {
  return new Set(edges.map((e) => e.to))
}

/* ------------------------------------------------------------ planLoadOrder */

/**
 * Computes the Load_Order of `objects` (in the Local_User's plan order) for
 * `edges`. Edges that name an object not in `objects` are ignored.
 */
export function planLoadOrder(objects: readonly string[], edges: readonly Edge[]): LoadOrderResult {
  const nodes = unique(objects)
  const index = new Map(nodes.map((name, i) => [name, i]))
  const known = edges.filter((e) => index.has(e.from) && index.has(e.to))

  // Outgoing edges per node, in input order.
  const out: Edge[][] = nodes.map(() => [])
  for (const e of known) out[index.get(e.from)!].push(e)

  // 1. Strongly connected components.
  const component = tarjan(nodes.length, (v) => out[v].map((e) => index.get(e.to)!))
  const size = new Map<number, number>()
  for (const c of component) size.set(c, (size.get(c) ?? 0) + 1)
  const cyclic = new Set<number>()
  for (const e of known) {
    const a = component[index.get(e.from)!]
    if (a === component[index.get(e.to)!] && (size.get(a)! > 1 || e.from === e.to)) cyclic.add(a)
  }
  const inCycle = (e: Edge) => {
    const a = component[index.get(e.from)!]
    return a === component[index.get(e.to)!] && cyclic.has(a)
  }

  // 2. Defer every deferrable edge inside a component with a cycle.
  const deferred = known.filter((e) => e.deferrable && inCycle(e))
  const deferredSet = new Set(deferred)
  const kept = known.filter((e) => !deferredSet.has(e))

  // 3. Any cycle left consists of non-deferrable edges inside one component.
  const cycle = findCycle(
    nodes.length,
    nodes.map((_, v) => out[v].filter((e) => !deferredSet.has(e) && inCycle(e))),
    (e) => index.get(e.to)!,
  )
  if (cycle) return { ok: false, cycle }

  // 4. Kahn's algorithm: a parent loads before its children; ties go to plan order.
  const waiting = nodes.map(() => 0)
  const children: number[][] = nodes.map(() => [])
  for (const e of kept) {
    const child = index.get(e.from)!
    waiting[child]++
    children[index.get(e.to)!].push(child)
  }
  const done = nodes.map(() => false)
  const order: string[] = []
  for (let step = 0; step < nodes.length; step++) {
    const next = waiting.findIndex((w, v) => w === 0 && !done[v])
    // Unreachable: `kept` is acyclic after step 3.
    if (next < 0) throw new Error('planLoadOrder: cycle left after deferral')
    done[next] = true
    order.push(nodes[next])
    for (const child of children[next]) waiting[child]--
  }

  // 5. Objects whose ID_Map entries later steps need.
  return { ok: true, order, deferred, mapped: mappedObjects(known) }
}

/** The `plan_cycle` error for a rejected plan, naming the objects and fields of the cycle (R3.4). */
export function planCycleError(cycle: readonly Edge[]): DataMigrationError {
  const path = cycle.map((e) => `${e.from}.${e.field} -> ${e.to}`).join(', ')
  const first = cycle[0]
  return {
    code: 'plan_cycle',
    message:
      `These lookups form a cycle and none of them can be filled in a second pass, ` +
      `because each is master-detail or required in the target org: ${path}.`,
    ...(first ? { object: first.from, field: first.field } : {}),
  }
}

/* ------------------------------------------------------------ helpers */

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

/** Tarjan's algorithm. Returns the component number of each node. Iterative, so deep chains do not overflow the stack. */
function tarjan(n: number, successors: (v: number) => number[]): number[] {
  const order = new Array<number>(n).fill(-1)
  const low = new Array<number>(n).fill(0)
  const onStack = new Array<boolean>(n).fill(false)
  const component = new Array<number>(n).fill(-1)
  const stack: number[] = []
  let counter = 0
  let components = 0

  for (let root = 0; root < n; root++) {
    if (order[root] !== -1) continue
    const frames: { v: number; next: number[]; i: number }[] = []
    const enter = (v: number) => {
      order[v] = low[v] = counter++
      stack.push(v)
      onStack[v] = true
      frames.push({ v, next: successors(v), i: 0 })
    }
    enter(root)
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]
      if (frame.i < frame.next.length) {
        const w = frame.next[frame.i++]
        if (order[w] === -1) enter(w)
        else if (onStack[w]) low[frame.v] = Math.min(low[frame.v], order[w])
        continue
      }
      frames.pop()
      const v = frame.v
      if (frames.length > 0) {
        const parent = frames[frames.length - 1].v
        low[parent] = Math.min(low[parent], low[v])
      }
      if (low[v] === order[v]) {
        let w: number
        do {
          w = stack.pop()!
          onStack[w] = false
          component[w] = components
        } while (w !== v)
        components++
      }
    }
  }
  return component
}

/** Depth-first search for a cycle. Returns its edges in path order, or null. */
function findCycle(n: number, out: readonly Edge[][], target: (e: Edge) => number): Edge[] | null {
  const state = new Array<0 | 1 | 2>(n).fill(0) // 0 new, 1 on path, 2 done
  for (let root = 0; root < n; root++) {
    if (state[root] !== 0) continue
    const path: Edge[] = []
    const frames: { v: number; i: number }[] = [{ v: root, i: 0 }]
    state[root] = 1
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]
      if (frame.i < out[frame.v].length) {
        const e = out[frame.v][frame.i++]
        const w = target(e)
        if (state[w] === 1) {
          // Back edge: the cycle runs from w along the path, then e.
          const start = frames.findIndex((f) => f.v === w)
          return [...path.slice(start), e]
        }
        if (state[w] === 0) {
          state[w] = 1
          path.push(e)
          frames.push({ v: w, i: 0 })
        }
        continue
      }
      state[frame.v] = 2
      frames.pop()
      path.pop()
    }
  }
  return null
}
