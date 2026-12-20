/**
 * fast-check generators shared by the `canvas-edit.*.property.test.ts` files
 * (project-page-ux Properties 4 to 9). Not imported by app code.
 */

import fc from 'fast-check'
import { validatePipelineGraph } from './graph'
import { draftGraph, type ResolvedDraft, type StageDraft } from './pipeline-setup-view'

/**
 * A valid pipeline graph as editor rows with explicit destinations and types.
 * The tree is built in a random build order: the first stage built is the
 * Production_Stage and each later one promotes into a stage built before it,
 * so there is one sink and no loops. Rows are then placed in a random array
 * order, and non-production stages get a random `build` or `test` type.
 */
export function validDraftsArb(opts: { minStages?: number; maxStages?: number } = {}): fc.Arbitrary<ResolvedDraft[]> {
  const minStages = opts.minStages ?? 2
  const maxStages = opts.maxStages ?? 8
  return fc
    .integer({ min: minStages, max: maxStages })
    .chain((n) =>
      fc.record({
        n: fc.constant(n),
        parents: fc.array(fc.nat(), { minLength: n, maxLength: n }),
        rowOrder: fc.shuffledSubarray(
          Array.from({ length: n }, (_, i) => i),
          { minLength: n, maxLength: n },
        ),
        types: fc.array(fc.constantFrom<'build' | 'test'>('build', 'test'), { minLength: n, maxLength: n }),
      }),
    )
    .map(({ parents, rowOrder, types }) => {
      // Stage i (in build order) has key `k<i>`; stage 0 is production.
      const destination = (i: number): string | null => (i === 0 ? null : `k${parents[i] % i}`)
      return rowOrder.map(
        (i): ResolvedDraft => ({
          key: `k${i}`,
          stageId: `k${i}`,
          environmentId: `env${i}`,
          envBranch: `branch-${i}`,
          autoValidate: false,
          destinationKey: destination(i),
          stageType: i === 0 ? 'production' : types[i],
        }),
      )
    })
}

/** True when the rows form a valid pipeline graph. */
export function isValidDrafts(drafts: readonly StageDraft[]): boolean {
  return validatePipelineGraph(draftGraph(drafts)).length === 0
}
