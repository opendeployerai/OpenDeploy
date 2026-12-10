import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type DesktopSettings,
  type WindowState,
  loadSettings,
  parseSettings,
  saveSettings,
  serializeSettings,
} from './settings'

// Feature: desktop-and-npm-distribution, Property 7: Window state save/load round trip
// **Validates: Requirements 6.8**

/** Finite double; -0 is mapped to 0 because JSON writes -0 as 0. */
const finiteArb = fc
  .double({ noNaN: true, noDefaultInfinity: true })
  .map((v) => (v === 0 ? 0 : v))

/** Finite, strictly positive double. */
const positiveArb = fc.double({
  min: Number.MIN_VALUE,
  max: Number.MAX_VALUE,
  noNaN: true,
  noDefaultInfinity: true,
})

const windowStateArb: fc.Arbitrary<WindowState> = fc.record({
  x: finiteArb,
  y: finiteArb,
  width: positiveArb,
  height: positiveArb,
  maximized: fc.boolean(),
})

const settingsArb: fc.Arbitrary<DesktopSettings> = fc.record({
  autoUpdate: fc.boolean(),
  skippedVersion: fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: null }),
  windowState: fc.option(windowStateArb, { nil: null }),
})

describe('Property 7: Desktop_Settings save/load round trip', () => {
  it('parseSettings(serializeSettings(s)) equals s', () => {
    fc.assert(
      fc.property(settingsArb, (s) => {
        expect(parseSettings(serializeSettings(s))).toEqual(s)
      }),
      { numRuns: 200 },
    )
  })

  describe('on disk', () => {
    let dir: string

    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-settings-'))
    })

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    it('loadSettings(dir) after saveSettings(dir, s) equals s', async () => {
      await fc.assert(
        fc.asyncProperty(settingsArb, async (s) => {
          await saveSettings(dir, s)
          expect(await loadSettings(dir)).toEqual(s)
        }),
        { numRuns: 30 },
      )
    })
  })
})
