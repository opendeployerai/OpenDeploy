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
  SANDBOX_LIST_POLL_MS,
  sandboxesEndpoint,
  sandboxListReadUrl,
  sandboxListRefreshInterval,
  sandboxReconnect,
  validateSandboxForm,
  type SandboxListJson,
  type SandboxRowJson,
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

  it('polls live (?refresh=1) every 60 s only while a copy is in progress', () => {
    const key = sandboxesEndpoint('prod@acme.com')
    const row = (statusKind: SandboxRowJson['statusKind']): SandboxRowJson => ({
      id: '0GQ000000000001',
      name: 'QA',
      licenseType: 'DEVELOPER',
      description: null,
      status: statusKind === null ? null : 'Processing',
      copyProgress: statusKind === 'in_progress' ? 40 : null,
      processCreatedDate: null,
      statusKind,
      username: null,
      environmentId: null,
    })
    const list = (...rows: SandboxRowJson[]): SandboxListJson => ({ productionOrg: 'prod@acme.com', sandboxes: rows })

    // Nothing loaded yet, or nothing copying: no polling, reads use the Stored_Copy.
    for (const data of [undefined, list(), list(row('completed'), row(null))]) {
      expect(sandboxListRefreshInterval(data)).toBe(0)
      expect(sandboxListReadUrl(key, data)).toBe(key)
    }
    // A copy in progress: poll every 60 s and read the list live.
    const copying = list(row('completed'), row('in_progress'))
    expect(sandboxListRefreshInterval(copying)).toBe(SANDBOX_LIST_POLL_MS)
    expect(SANDBOX_LIST_POLL_MS).toBe(60_000)
    expect(sandboxListReadUrl(key, copying)).toBe(`${key}&refresh=1`)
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
