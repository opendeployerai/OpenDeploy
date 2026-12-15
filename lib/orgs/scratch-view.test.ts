import { describe, expect, it } from 'vitest'
import { creationGate } from './dev-hub'
import {
  cleanupMessage,
  deleteOutcomeLines,
  INITIAL_SCRATCH_FORM,
  NO_DEV_HUB_MESSAGE,
  scratchControls,
  scratchCreateBody,
  scratchDefinitionEndpoint,
  scratchRowState,
  validateScratchForm,
  type ScratchControlsInput,
} from './scratch-view'

const HUB = { username: 'hub@acme.com' }
const quota = (active: number, daily: number): ScratchControlsInput['quota'] => ({
  ok: true,
  value: { gate: creationGate({ active: { max: 3, remaining: active }, daily: { max: 6, remaining: daily } }) },
})

describe('scratchControls', () => {
  it('disables creation and deletion without a Dev Hub (R3.8)', () => {
    const controls = scratchControls({ designation: null, availability: null, quota: null })
    expect(controls.create).toEqual({ enabled: false, reason: NO_DEV_HUB_MESSAGE })
    expect(controls.delete.enabled).toBe(false)
    expect(scratchControls(undefined).create.enabled).toBe(false)
  })

  it('disables creation and deletion while the Dev Hub is unavailable (R3.9)', () => {
    const controls = scratchControls({
      designation: HUB,
      availability: { available: false, message: 'hub@acme.com is not connected.' },
      quota: null,
    })
    expect(controls.create).toEqual({ enabled: false, reason: 'The Dev Hub is unavailable: hub@acme.com is not connected.' })
    expect(controls.delete.enabled).toBe(false)
  })

  it('disables only creation when a limit is at 0, naming it (R4.6)', () => {
    const controls = scratchControls({ designation: HUB, availability: { available: true }, quota: quota(0, 2) })
    expect(controls.create).toEqual({ enabled: false, reason: 'The Dev Hub has reached its active scratch org limit.' })
    expect(controls.delete.enabled).toBe(true)
    const daily = scratchControls({ designation: HUB, availability: { available: true }, quota: quota(2, 0) })
    expect(daily.create.enabled ? '' : daily.create.reason).toContain('daily')
  })

  it('allows creation with quota left or an unreadable quota', () => {
    expect(scratchControls({ designation: HUB, availability: { available: true }, quota: quota(1, 1) }).create.enabled).toBe(true)
    expect(scratchControls({ designation: HUB, availability: { available: true }, quota: { ok: false } }).create.enabled).toBe(true)
  })
})

describe('scratchRowState', () => {
  const now = Date.parse('2025-06-01T12:00:00Z')
  it('marks expired, expiring within 24 hours, and active rows (R5.4, R5.5)', () => {
    expect(scratchRowState({ expired: true, expirationDate: '2025-06-10' }, now)).toBe('expired')
    expect(scratchRowState({ expired: false, expirationDate: '2025-06-02' }, now)).toBe('expiring')
    expect(scratchRowState({ expired: false, expirationDate: '2025-06-05' }, now)).toBe('active')
    expect(scratchRowState({ expired: false, expirationDate: null }, now)).toBe('active')
  })
})

describe('create form', () => {
  it('defaults to the Default_Definition and 7 days (R6.2, R6.4)', () => {
    const body = scratchCreateBody({ ...INITIAL_SCRATCH_FORM, alias: 'feature' })
    expect(body).toEqual({
      alias: 'feature',
      definition: { kind: 'default' },
      durationDays: 7,
      saveAsEnvironment: null,
      pushProjectId: null,
    })
  })

  it('sends a project definition, label, and push project', () => {
    const body = scratchCreateBody({
      alias: 'feature',
      definitionProjectId: 'p1',
      definitionPath: ' config/project-scratch-def.json ',
      durationDays: '3',
      saveAsEnvironment: true,
      label: 'Feature',
      pushProjectId: 'p1',
    })
    expect(body.definition).toEqual({ kind: 'project', projectId: 'p1', path: 'config/project-scratch-def.json' })
    expect(body.durationDays).toBe(3)
    expect(body.saveAsEnvironment).toEqual({ label: 'Feature' })
    expect(body.pushProjectId).toBe('p1')
  })

  it('rejects a bad alias, duration, missing path, and missing label (R1.5, R6.5)', () => {
    const errors = validateScratchForm(
      { ...INITIAL_SCRATCH_FORM, alias: 'qa', durationDays: '31', definitionProjectId: 'p1', saveAsEnvironment: true },
      ['qa'],
    )
    expect(errors.alias).toContain('already uses the alias')
    expect(errors.durationDays).toMatch(/1.*30/)
    expect(errors.definitionPath).toBeDefined()
    expect(errors.label).toBeDefined()
    expect(validateScratchForm({ ...INITIAL_SCRATCH_FORM, alias: 'ok', durationDays: '2.5' }, []).durationDays).toBeDefined()
    expect(validateScratchForm({ ...INITIAL_SCRATCH_FORM, alias: 'ok' }, [])).toEqual({})
  })

  it('encodes the project id in the definition lookup URL', () => {
    expect(scratchDefinitionEndpoint('a&b')).toBe('/api/orgs/scratch/definitions?projectId=a%26b')
  })
})

describe('deletion and cleanup messages', () => {
  it('reports each deletion by alias, with the error for a failure (R7.4, R7.10)', () => {
    const lines = deleteOutcomeLines(
      [
        { target: 'a@x.com', ok: true, username: 'a@x.com', method: 'cli', operationId: 'op1', environmentId: null },
        { target: 'b@x.com', ok: false, username: 'b@x.com', error: { error: 'Busy', code: 'org_busy' }, operationId: null },
      ],
      [
        { alias: 'feat-a', username: 'a@x.com' },
        { alias: null, username: 'b@x.com' },
      ],
    )
    expect(lines).toEqual([
      { ok: true, text: 'Deleted feat-a.' },
      { ok: false, text: 'Could not delete b@x.com: Busy' },
    ])
  })

  it('counts cleaned up orgs (R7.9)', () => {
    expect(cleanupMessage([])).toBe('No expired scratch orgs to clean up.')
    expect(cleanupMessage(['a'])).toBe('Cleaned up 1 expired scratch org.')
    expect(cleanupMessage(['a', 'b'])).toBe('Cleaned up 2 expired scratch orgs.')
  })
})
