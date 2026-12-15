import { describe, expect, it } from 'vitest'
import {
  createSandboxRequestBody,
  effectiveProductionOrg,
  hasCopyInProgress,
  hasFormErrors,
  INITIAL_SANDBOX_FORM,
  isTypedNameConfirmed,
  productionOrgOptions,
  progressPercent,
  sandboxesEndpoint,
  sandboxReconnect,
  validateSandboxForm,
} from './sandbox-view'

describe('sandbox view helpers', () => {
  it('offers only connected production orgs', () => {
    const options = productionOrgOptions([
      { username: 'prod@acme.com', alias: 'prod', orgType: 'production', connectedStatus: 'Connected' },
      { username: 'off@acme.com', alias: null, orgType: 'production', connectedStatus: 'RefreshTokenAuthError' },
      { username: 'qa@acme.com.qa', alias: 'qa', orgType: 'sandbox', connectedStatus: 'Connected' },
    ])
    expect(options).toEqual([{ username: 'prod@acme.com', label: 'prod (prod@acme.com)' }])
    expect(effectiveProductionOrg(null, options)).toBe('prod@acme.com')
    expect(effectiveProductionOrg('gone@acme.com', options)).toBe('prod@acme.com')
    expect(effectiveProductionOrg(null, [])).toBeNull()
  })

  it('encodes the production org in the list URL', () => {
    expect(sandboxesEndpoint('a+b@acme.com')).toBe('/api/orgs/sandboxes?productionOrg=a%2Bb%40acme.com')
  })

  it('reads progress and in-progress copies', () => {
    expect(progressPercent({ copyProgress: null })).toBeNull()
    expect(progressPercent({ copyProgress: 42.6 })).toBe(43)
    expect(progressPercent({ copyProgress: 140 })).toBe(100)
    expect(hasCopyInProgress([{ statusKind: 'completed' }, { statusKind: null }])).toBe(false)
    expect(hasCopyInProgress([{ statusKind: 'in_progress' }])).toBe(true)
  })

  it('rejects bad and duplicate names ignoring case (R10.4)', () => {
    const bad = validateSandboxForm({ ...INITIAL_SANDBOX_FORM, name: '1qa' }, [], [])
    expect(bad.name).toMatch(/starting with a letter/)
    const dup = validateSandboxForm({ ...INITIAL_SANDBOX_FORM, name: 'qa' }, ['QA'], [])
    expect(dup.name).toMatch(/already exists/)
    const label = validateSandboxForm({ ...INITIAL_SANDBOX_FORM, name: 'uat', saveAsEnvironment: true }, [], [])
    expect(label.label).toBeDefined()
    expect(hasFormErrors(validateSandboxForm({ ...INITIAL_SANDBOX_FORM, name: 'uat' }, ['qa'], []))).toBe(false)
  })

  it('builds a confirmed create body with empty fields as null (R10.5)', () => {
    expect(
      createSandboxRequestBody('prod@acme.com', {
        ...INITIAL_SANDBOX_FORM,
        name: 'uat',
        licenseType: 'PARTIAL',
        saveAsEnvironment: true,
        label: ' UAT ',
      }),
    ).toEqual({
      productionOrg: 'prod@acme.com',
      name: 'uat',
      licenseType: 'PARTIAL',
      description: null,
      alias: null,
      sourceSandboxName: null,
      saveAsEnvironment: { label: 'UAT' },
      confirmed: true,
    })
  })

  it('confirms only an exact typed name (R11.9)', () => {
    expect(isTypedNameConfirmed('QA', 'QA')).toBe(true)
    expect(isTypedNameConfirmed('qa', 'QA')).toBe(false)
    expect(isTypedNameConfirmed('QA ', 'QA')).toBe(false)
  })

  it('reconnects a sandbox with its copied username and the Sandbox login (R11.7)', () => {
    expect(sandboxReconnect('admin@acme.com', 'QA')).toEqual({
      username: 'admin@acme.com.qa',
      plan: { alias: 'admin@acme.com.qa', loginType: 'sandbox', instanceUrl: 'https://test.salesforce.com' },
    })
  })
})
