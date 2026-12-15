import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { findBlocker, targetKey, type GuardDeployment, type GuardOperation, type OrgTarget } from './busy-guard'
import { ORG_OPERATION_KINDS, type OrgOperationStatus } from '../storage/types'

// Feature: org-lifecycle-management, Property 17: Busy guard
// **Validates: Requirements 7.5, 11.10, 12.4**

const RUNS = { numRuns: 200 }

/** Randomly change the case of each character. */
function recase(s: string, flips: readonly boolean[]): string {
  return s
    .split('')
    .map((c, i) => (flips[i % Math.max(flips.length, 1)] ? c.toUpperCase() : c.toLowerCase()))
    .join('')
}

const pad = fc.constantFrom('', ' ', '  ', '\t')
const flips = fc.array(fc.boolean(), { minLength: 1, maxLength: 8 })

/** Small pools so targets, operations and deployments collide often. */
const usernameBase = fc.constantFrom('admin@acme.com', 'dev@acme.com.uat', 'ci@example.org')
const orgIdBase = fc.constantFrom('00D000000000001', '00D000000000002')
const sandboxBase = fc.constantFrom('uat', 'Dev1', 'QA')
const aliasBase = fc.constantFrom('my-scratch', 'Feature.A', 'ci_org')

/** A value drawn from a pool, with random case and surrounding whitespace. */
const variant = (base: fc.Arbitrary<string>) =>
  fc.tuple(base, flips, pad, pad).map(([b, f, l, r]) => l + recase(b, f) + r)

const target: fc.Arbitrary<OrgTarget> = fc.oneof(
  variant(usernameBase).map((username) => ({ kind: 'org' as const, username })),
  fc
    .tuple(fc.tuple(orgIdBase, pad, pad).map(([id, l, r]) => l + id + r), variant(sandboxBase))
    .map(([productionOrgId, name]) => ({ kind: 'sandbox' as const, productionOrgId, name })),
  variant(aliasBase).map((alias) => ({ kind: 'alias' as const, alias })),
)

/** Independent model of the key normalization. */
function modelKey(t: OrgTarget): string {
  if (t.kind === 'org') return 'org:' + t.username.trim().toLowerCase()
  if (t.kind === 'sandbox') return 'sandbox:' + t.productionOrgId.trim() + ':' + t.name.trim().toUpperCase()
  return 'alias:' + t.alias.trim().toLowerCase()
}

const status: fc.Arbitrary<OrgOperationStatus | undefined> = fc.constantFrom(
  undefined,
  'pending',
  'running',
  'succeeded',
  'failed',
  'canceled',
)

const operation: fc.Arbitrary<GuardOperation> = fc.record(
  {
    id: fc.uuid(),
    kind: fc.constantFrom(...ORG_OPERATION_KINDS),
    targetKey: target.map(targetKey),
    relatedKeys: fc.array(target.map(targetKey), { maxLength: 3 }),
    targetLabel: fc.constantFrom('uat', '  ', 'admin@acme.com'),
    status,
  },
  { requiredKeys: ['id', 'kind', 'targetKey', 'relatedKeys'] },
)

const deployment: fc.Arbitrary<GuardDeployment> = fc.record({
  id: fc.uuid(),
  name: fc.constantFrom('Release 1', 'Hotfix'),
  targetUsername: variant(usernameBase),
})

const isActive = (op: GuardOperation) => op.status === undefined || op.status === 'pending' || op.status === 'running'

describe('Property 17: Busy guard', () => {
  it('targetKey normalizes case and surrounding whitespace', () => {
    fc.assert(
      fc.property(target, (t) => {
        expect(targetKey(t)).toBe(modelKey(t))
      }),
      RUNS,
    )
  })

  it('variants of the same target share one key', () => {
    fc.assert(
      fc.property(usernameBase, flips, flips, pad, pad, (u, f1, f2, l, r) => {
        expect(targetKey({ kind: 'org', username: recase(u, f1) })).toBe(
          targetKey({ kind: 'org', username: l + recase(u, f2) + r }),
        )
      }),
      RUNS,
    )
  })

  it('findBlocker blocks iff an active operation or (for orgs) a running deployment uses the target', () => {
    fc.assert(
      fc.property(
        target,
        fc.array(operation, { maxLength: 6 }),
        fc.array(deployment, { maxLength: 4 }),
        (t, ops, deps) => {
          const key = modelKey(t)
          const firstOp = ops.find((op) => isActive(op) && (op.targetKey === key || op.relatedKeys.includes(key)))
          const firstDep =
            t.kind === 'org' ? deps.find((d) => 'org:' + d.targetUsername.trim().toLowerCase() === key) : undefined

          const result = findBlocker(t, ops, deps)

          if (firstOp) {
            const label = firstOp.targetLabel?.trim()
            expect(result).toEqual({
              kind: 'operation',
              id: firstOp.id,
              name: label ? `${firstOp.kind} ${label}` : firstOp.kind,
            })
          } else if (firstDep) {
            expect(result).toEqual({ kind: 'deployment', id: firstDep.id, name: firstDep.name })
          } else {
            expect(result).toBeNull()
          }
        },
      ),
      RUNS,
    )
  })

  it('an operation on the same target always blocks, whatever the case', () => {
    fc.assert(
      fc.property(target, fc.uuid(), fc.constantFrom<OrgOperationStatus | undefined>(undefined, 'pending', 'running'), (t, id, s) => {
        const op: GuardOperation = { id, kind: 'sandbox_create', targetKey: modelKey(t), relatedKeys: [], status: s }
        expect(findBlocker(t, [op], [])?.id).toBe(id)
      }),
      RUNS,
    )
  })

  it('final operations never block', () => {
    fc.assert(
      fc.property(target, fc.uuid(), fc.constantFrom<OrgOperationStatus>('succeeded', 'failed', 'canceled'), (t, id, s) => {
        const key = modelKey(t)
        const op: GuardOperation = { id, kind: 'scratch_delete', targetKey: key, relatedKeys: [key], status: s }
        expect(findBlocker(t, [op], [])).toBeNull()
      }),
      RUNS,
    )
  })

  it('running deployments block only org targets', () => {
    fc.assert(
      fc.property(target, deployment, (t, d) => {
        const blocker = findBlocker(t, [], [d])
        if (t.kind !== 'org') expect(blocker).toBeNull()
      }),
      RUNS,
    )
  })
})
