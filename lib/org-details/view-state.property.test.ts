/**
 * Feature: org-metadata-cache, Property 10: Screen state
 *
 * For any combination of has-data, Read_Time, refreshing, error, and
 * retrying, `detailViewState` returns `error` exactly when there is no data
 * and an error, returns a state with data whenever there is data, shows a
 * warning exactly when there is an error, shows retrying exactly when
 * retrying is true, and returns `ready` with no warning when there is data
 * and no error.
 *
 * **Validates: Requirements 7.1, 7.2, 7.3, 7.5**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { detailViewState, type DetailViewInput } from './view-state'

const readAtArb = fc.option(
  fc.integer({ min: 0, max: 4102444800000 }).map((ms) => new Date(ms).toISOString()),
  { nil: null },
)

const inputArb: fc.Arbitrary<DetailViewInput> = fc.record({
  hasData: fc.boolean(),
  readAt: readAtArb,
  refreshing: fc.boolean(),
  error: fc.option(fc.string({ maxLength: 40 }), { nil: null }),
  retrying: fc.boolean(),
})

describe('Property 10: Screen state', () => {
  it('maps every input combination to the matching screen state', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const view = detailViewState(input)
        const hasError = input.error !== null

        // error exactly when there is no data and an error (R7.3)
        expect(view.kind === 'error').toBe(!input.hasData && hasError)

        // a state with data whenever there is data (R7.1)
        const showsData = view.kind === 'ready' || view.kind === 'ready-with-warning'
        expect(showsData).toBe(input.hasData)
        if (view.kind === 'ready' || view.kind === 'ready-with-warning') {
          expect(view.readAt).toBe(input.readAt)
          expect(view.refreshing).toBe(input.refreshing)
        }

        // a warning or error message exactly when there is an error, carrying it
        const message = view.kind === 'error' || view.kind === 'ready-with-warning' ? view.message : null
        expect(message).toBe(input.error)

        // retrying exactly when retrying is true (R7.2)
        expect(view.retrying).toBe(input.retrying)

        // ready with no warning when there is data and no error (R7.5)
        if (input.hasData && !hasError) expect(view.kind).toBe('ready')

        // no data and no error is loading
        if (!input.hasData && !hasError) expect(view.kind).toBe('loading')
      }),
      { numRuns: 200 },
    )
  })
})
