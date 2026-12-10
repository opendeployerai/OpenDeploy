import { describe, expect, it } from 'vitest'
import type { DeploymentStatus } from '../deployment-types'
import { IN_FLIGHT_STATUSES, QUIT_CONFIRMATION_MESSAGE, needsQuitConfirmation } from './quit'

/**
 * Unit tests for the quit confirmation decision (R8.6).
 *
 * `Record<DeploymentStatus, boolean>` makes the table exhaustive: adding a
 * status to `DeploymentStatus` without classifying it here is a type error.
 */
const EXPECTED: Record<DeploymentStatus, boolean> = {
  draft: false,
  queued: true,
  running: true,
  succeeded: false,
  failed: false,
  canceled: false,
}

const ALL_STATUSES = Object.keys(EXPECTED) as DeploymentStatus[]
const IN_FLIGHT = ALL_STATUSES.filter((s) => EXPECTED[s])
const SETTLED = ALL_STATUSES.filter((s) => !EXPECTED[s])

const list = (...statuses: DeploymentStatus[]) => statuses.map((status) => ({ status }))

describe('needsQuitConfirmation', () => {
  it('returns false for an empty deployment list', () => {
    expect(needsQuitConfirmation([])).toBe(false)
  })

  it.each(ALL_STATUSES.map((s) => [s, EXPECTED[s]] as const))(
    'single deployment with status %s -> %s',
    (status, expected) => {
      expect(needsQuitConfirmation(list(status))).toBe(expected)
    },
  )

  it('IN_FLIGHT_STATUSES is exactly queued and running', () => {
    expect([...IN_FLIGHT_STATUSES].sort()).toEqual(['queued', 'running'])
    for (const s of ALL_STATUSES) expect(IN_FLIGHT_STATUSES.has(s)).toBe(EXPECTED[s])
  })

  it('returns false when every deployment is settled (all non-in-flight statuses together)', () => {
    expect(needsQuitConfirmation(list(...SETTLED))).toBe(false)
    expect(needsQuitConfirmation(list(...SETTLED, ...SETTLED))).toBe(false)
  })

  it.each(IN_FLIGHT.flatMap((inFlight) => SETTLED.map((settled) => [inFlight, settled] as const)))(
    'mixed list with in-flight %s and settled %s -> true regardless of position',
    (inFlight, settled) => {
      expect(needsQuitConfirmation(list(inFlight, settled))).toBe(true)
      expect(needsQuitConfirmation(list(settled, inFlight))).toBe(true)
      expect(needsQuitConfirmation(list(settled, inFlight, settled))).toBe(true)
    },
  )

  it('returns true when every status is present', () => {
    expect(needsQuitConfirmation(list(...ALL_STATUSES))).toBe(true)
  })

  it('returns false for statuses outside the known set', () => {
    expect(needsQuitConfirmation([{ status: '' }, { status: 'QUEUED' }, { status: 'unknown' }])).toBe(false)
  })
})

describe('QUIT_CONFIRMATION_MESSAGE', () => {
  it('states the deployment continues in Salesforce', () => {
    expect(QUIT_CONFIRMATION_MESSAGE).toMatch(/continues in Salesforce/)
  })

  it('states tracking resumes on the next start', () => {
    expect(QUIT_CONFIRMATION_MESSAGE).toMatch(/resumes tracking/)
    expect(QUIT_CONFIRMATION_MESSAGE).toMatch(/next time it starts/)
  })
})
