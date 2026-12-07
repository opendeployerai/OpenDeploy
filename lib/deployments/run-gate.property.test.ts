// Feature: salesforce-cli-integration, Property 11: The run gate allows a run only when every safeguard holds
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { DeploymentStatus } from '../deployment-types'
import type { OrgType, ValidationStatus } from '../storage/types'
import {
  checkRunGate,
  type GateAvailability,
  type RunGateInput,
  type RunGateReason,
} from './run-gate'

const statusArb = fc.constantFrom<DeploymentStatus>(
  'draft',
  'queued',
  'running',
  'succeeded',
  'failed',
  'canceled',
)

const availabilityArb: fc.Arbitrary<GateAvailability> = fc.oneof(
  fc.constant<GateAvailability>({ available: true }),
  fc.record({
    available: fc.constant(false as const),
    reason: fc.constantFrom('removed' as const, 'not_authorized' as const, 'disconnected' as const),
    loginCommand: fc.option(fc.constant('sf org login web --alias uat'), { nil: undefined }),
  }),
)

const orgTypeArb = fc.constantFrom<OrgType>('production', 'sandbox', 'scratch')
const validationStatusArb = fc.constantFrom<ValidationStatus>('none', 'running', 'succeeded', 'failed')

// Small pools so equal hashes and matching labels occur often.
const hashArb = fc.constantFrom('hash-a', 'hash-b', 'hash-c')
const labelArb = fc.constantFrom('Production', 'UAT', 'prod')

const runGateInputArb: fc.Arbitrary<RunGateInput> = fc
  .record({
    status: statusArb,
    source: availabilityArb,
    target: availabilityArb,
    targetBusy: fc.boolean(),
    targetOrgType: orgTypeArb,
    targetLabel: labelArb,
    validation: fc.record({
      status: validationStatusArb,
      selectionHash: fc.option(hashArb, { nil: null }),
      quickDeployEligible: fc.boolean(),
    }),
    currentSelectionHash: hashArb,
    typedKind: fc.constantFrom('exact', 'other', 'padded', 'lower', 'null', 'undefined'),
    otherLabel: labelArb,
  })
  .map(({ typedKind, otherLabel, ...rest }) => {
    const typedLabel =
      typedKind === 'exact'
        ? rest.targetLabel
        : typedKind === 'other'
          ? otherLabel
          : typedKind === 'padded'
            ? ` ${rest.targetLabel} `
            : typedKind === 'lower'
              ? rest.targetLabel.toLowerCase()
              : typedKind === 'null'
                ? null
                : undefined
    return { ...rest, typedLabel }
  })

/** Independent oracle: the set of safeguards that do not hold. */
function violatedSafeguards(input: RunGateInput): RunGateReason[] {
  const violated: RunGateReason[] = []
  if (input.status !== 'queued') violated.push('not_queued')
  if (!input.source.available) {
    violated.push(input.source.reason === 'removed' ? 'source_removed' : 'source_unavailable')
  }
  if (!input.target.available) {
    violated.push(input.target.reason === 'removed' ? 'target_removed' : 'target_unavailable')
  }
  if (input.targetBusy) violated.push('target_busy')
  if (input.targetOrgType === 'production') {
    const succeeded = input.validation.status === 'succeeded'
    if (!succeeded) violated.push('validation_required')
    if (succeeded && input.validation.selectionHash !== input.currentSelectionHash) {
      violated.push('validation_stale')
    }
    if (input.typedLabel !== input.targetLabel) violated.push('confirmation_mismatch')
  }
  return violated
}

describe('Property 11: run gate safeguards', () => {
  /** **Validates: Requirements 6.8, 6.9, 6.11, 11.1, 11.3, 11.4, 11.5** */
  it('is ok exactly when every safeguard holds, lists every violation, and picks the plan correctly', () => {
    fc.assert(
      fc.property(runGateInputArb, (input) => {
        const expected = violatedSafeguards(input)
        const result = checkRunGate(input)

        expect(result.ok).toBe(expected.length === 0)

        if (result.ok) {
          const quick =
            input.targetOrgType === 'production' && input.validation.quickDeployEligible
          expect(result.plan).toBe(quick ? 'quick' : 'deploy')
        } else {
          // Exactly the set of violated safeguards, with no duplicates.
          expect(new Set(result.reasons).size).toBe(result.reasons.length)
          expect([...result.reasons].sort()).toEqual([...expected].sort())
        }
      }),
      { numRuns: 200 },
    )
  })
})
