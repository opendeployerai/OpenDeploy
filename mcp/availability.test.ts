import { afterEach, describe, expect, it } from 'vitest'
import {
  firstUnavailable,
  resetServiceAvailabilityForTests,
  serviceAvailable,
  setServiceAvailabilityForTests,
  unavailableAreas,
} from './availability'
import { SERVICE_AREAS } from './tool'

afterEach(() => resetServiceAvailabilityForTests())

describe('serviceAvailable', () => {
  it('reports every LPVC area available in this build', () => {
    for (const area of SERVICE_AREAS) expect(serviceAvailable(area)).toBe(true)
    expect(unavailableAreas()).toEqual([])
    expect(firstUnavailable(['projects', 'git', 'pipeline'])).toBeNull()
  })

  it('can be forced off per area and read on every call (R17.5)', () => {
    setServiceAvailabilityForTests({ git: false })
    expect(serviceAvailable('git')).toBe(false)
    expect(serviceAvailable('projects')).toBe(true)
    setServiceAvailabilityForTests({ pipeline: false })
    expect(unavailableAreas()).toEqual(['git', 'pipeline'])
    expect(firstUnavailable(['projects', 'pipeline', 'git'])).toBe('pipeline')
    expect(firstUnavailable([])).toBeNull()
  })

  it('returns to the defaults after a reset', () => {
    setServiceAvailabilityForTests({ projects: false, git: false, pipeline: false })
    resetServiceAvailabilityForTests()
    expect(unavailableAreas()).toEqual([])
  })
})
