import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PROJECT_TAB,
  PROJECT_TABS,
  VERSION_CONTROL_TABS,
  effectiveProjectTab,
  projectPageState,
  visibleProjectTabs,
  type ProjectPageState,
  type ProjectTab,
} from './project-page-state'

// Feature: pipeline-project-ux-and-org-tracking, Property 7
// Page state round trip: parse(serialize(state)) equals state; an unknown tab parses to the default tab (`files`).
// **Validates: Requirements 3.5**

const RUNS = { numRuns: 200 }

const tabArb = fc.constantFrom(...PROJECT_TABS)

/** Characters that need escaping in a query string, plus separators and non-ASCII text. */
const RESERVED = [' ', '#', '&', '%', '+', '=', '?', '/', '\\', ';', ':', '@', '"', "'", '<', '>', '%20', '%2F', '%%']
const NON_ASCII = ['é', 'ü', 'ñ', '日本', 'Ж', 'ß', '🚀', '👩‍💻', '\u00a0', '\u200b']

const segmentArb = fc.oneof(
  fc.string({ unit: 'binary', minLength: 1, maxLength: 8 }),
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 6 }),
  fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/),
  fc.constantFrom(...RESERVED, ...NON_ASCII),
)

/** A non-empty root-relative path built from segments joined by `/`. */
const pathArb = fc
  .array(fc.array(segmentArb, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('')), {
    minLength: 1,
    maxLength: 5,
  })
  .map((segments) => segments.join('/'))
  .filter((path) => path.length > 0)

const stateArb: fc.Arbitrary<ProjectPageState> = fc.record({
  tab: tabArb,
  path: fc.option(pathArb, { nil: null }),
})

const unknownTabArb = fc
  .oneof(fc.string({ unit: 'binary', maxLength: 12 }), fc.constantFrom('Changes', 'FILES', ' git', 'git ', '__proto__', 'toString', 'constructor'))
  .filter((tab) => !(PROJECT_TABS as readonly string[]).includes(tab))

describe('Property 7: Page state round trip', () => {
  it('parse(serialize(state)) equals state for every tab and path', () => {
    fc.assert(
      fc.property(stateArb, (state) => {
        const query = projectPageState.serialize(state)
        expect(projectPageState.parse(query)).toEqual(state)
        expect(projectPageState.parse(new URLSearchParams(query))).toEqual(state)
      }),
      RUNS,
    )
  })

  it('serialize omits the default tab and an absent path', () => {
    fc.assert(
      fc.property(stateArb, (state) => {
        const params = new URLSearchParams(projectPageState.serialize(state))
        expect(params.has('tab')).toBe(state.tab !== DEFAULT_PROJECT_TAB)
        expect(params.has('path')).toBe(state.path !== null)
        if (state.tab === DEFAULT_PROJECT_TAB && state.path === null) {
          expect(projectPageState.serialize(state)).toBe('')
        }
      }),
      RUNS,
    )
  })

  it('an unknown or missing tab parses to the default tab', () => {
    fc.assert(
      fc.property(fc.option(unknownTabArb, { nil: undefined }), fc.option(pathArb, { nil: null }), (tab, path) => {
        const params = new URLSearchParams()
        if (tab !== undefined) params.set('tab', tab)
        if (path !== null) params.set('path', path)
        const expected = { tab: DEFAULT_PROJECT_TAB, path }
        expect(projectPageState.parse(params.toString())).toEqual(expected)
        expect(projectPageState.parse(params)).toEqual(expected)
        expect(projectPageState.parse({ tab, path: path ?? undefined })).toEqual(expected)
      }),
      RUNS,
    )
  })

  it('an empty path parses to null', () => {
    fc.assert(
      fc.property(tabArb, (tab) => {
        expect(projectPageState.parse(`?tab=${tab}&path=`).path).toBeNull()
        expect(projectPageState.parse({ tab, path: '' }).path).toBeNull()
        expect(projectPageState.parse({ tab, path: [''] }).path).toBeNull()
      }),
      RUNS,
    )
  })

  it('a repeated key takes the first value', () => {
    fc.assert(
      fc.property(stateArb, stateArb, (first, second) => {
        const params = new URLSearchParams()
        params.append('tab', first.tab)
        params.append('tab', second.tab)
        if (first.path !== null) params.append('path', first.path)
        if (second.path !== null) params.append('path', second.path)
        const expectedPath = first.path ?? second.path
        const expected = { tab: first.tab, path: expectedPath }
        expect(projectPageState.parse(params.toString())).toEqual(expected)
        expect(projectPageState.parse(params)).toEqual(expected)
        expect(
          projectPageState.parse({
            tab: [first.tab, second.tab],
            path: params.getAll('path'),
          }),
        ).toEqual(expected)
      }),
      RUNS,
    )
  })
})

describe('Property 7: tab visibility', () => {
  it('visibleProjectTabs keeps display order and hides Version_Control tabs only when it is off', () => {
    fc.assert(
      fc.property(fc.boolean(), (versionControl) => {
        const visible = visibleProjectTabs(versionControl)
        const expected = PROJECT_TABS.filter((tab) => versionControl || !VERSION_CONTROL_TABS.includes(tab))
        expect(visible).toEqual(expected)
        expect(visible).toContain(DEFAULT_PROJECT_TAB)
      }),
      RUNS,
    )
  })

  it('effectiveProjectTab returns the tab when visible and the default tab when hidden', () => {
    fc.assert(
      fc.property(tabArb, fc.boolean(), (tab: ProjectTab, versionControl) => {
        const hidden = !versionControl && VERSION_CONTROL_TABS.includes(tab)
        const effective = effectiveProjectTab(tab, versionControl)
        expect(effective).toBe(hidden ? DEFAULT_PROJECT_TAB : tab)
        expect(visibleProjectTabs(versionControl)).toContain(effective)
      }),
      RUNS,
    )
  })
})
