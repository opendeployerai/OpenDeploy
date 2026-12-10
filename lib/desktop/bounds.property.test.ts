import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fitBounds, type DisplayInfo, type Rect } from './bounds'

// Feature: desktop-and-npm-distribution, Property 8: Off-screen bounds are corrected onto a display
// **Validates: Requirements 6.9**

const rectArb: fc.Arbitrary<Rect> = fc.record({
  x: fc.integer({ min: -10_000, max: 10_000 }),
  y: fc.integer({ min: -10_000, max: 10_000 }),
  width: fc.integer({ min: 1, max: 8_000 }),
  height: fc.integer({ min: 1, max: 8_000 }),
})

const displaysArb: fc.Arbitrary<DisplayInfo[]> = fc
  .array(
    fc.record({
      x: fc.integer({ min: -8_000, max: 8_000 }),
      y: fc.integer({ min: -8_000, max: 8_000 }),
      width: fc.integer({ min: 200, max: 6_000 }),
      height: fc.integer({ min: 200, max: 6_000 }),
    }),
    { minLength: 1, maxLength: 4 },
  )
  .chain((areas) =>
    fc.option(fc.integer({ min: 0, max: areas.length - 1 }), { nil: undefined }).map((primaryIndex) =>
      areas.map((workArea, i) => (i === primaryIndex ? { workArea, primary: true } : { workArea })),
    ),
  )

/** Saved bounds lying wholly inside one of the displays' work areas. */
const insideArb = displaysArb.chain((displays) =>
  fc.integer({ min: 0, max: displays.length - 1 }).chain((i) => {
    const a = displays[i].workArea
    return fc
      .record({ width: fc.integer({ min: 1, max: a.width }), height: fc.integer({ min: 1, max: a.height }) })
      .chain(({ width, height }) =>
        fc
          .record({
            x: fc.integer({ min: a.x, max: a.x + a.width - width }),
            y: fc.integer({ min: a.y, max: a.y + a.height - height }),
          })
          .map(({ x, y }) => ({ displays, saved: { x, y, width, height } })),
      )
  }),
)

function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

function within(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

describe('Property 8: fitBounds corrects off-screen bounds onto a display', () => {
  it('always returns bounds intersecting some display; unchanged when already within one', () => {
    fc.assert(
      fc.property(rectArb, displaysArb, (saved, displays) => {
        const result = fitBounds(saved, displays)
        expect(result.width).toBeGreaterThan(0)
        expect(result.height).toBeGreaterThan(0)
        expect(displays.some((d) => intersects(d.workArea, result))).toBe(true)
        if (displays.some((d) => within(d.workArea, saved))) {
          expect(result).toEqual(saved)
        }
      }),
      { numRuns: 200 },
    )
  })

  it('returns bounds already within a display unchanged', () => {
    fc.assert(
      fc.property(insideArb, ({ saved, displays }) => {
        expect(fitBounds(saved, displays)).toEqual(saved)
      }),
      { numRuns: 200 },
    )
  })
})
