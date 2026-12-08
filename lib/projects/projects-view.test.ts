import { describe, expect, it } from 'vitest'
import { availabilityBadge, buildAddProjectBody, versionControlBadge } from './projects-view'

describe('availabilityBadge', () => {
  it('marks an available project', () => {
    expect(availabilityBadge({ available: true })).toEqual({ text: 'Available', available: true, hint: null })
  })

  it('explains each unavailable reason (R1.7)', () => {
    const missing = availabilityBadge({ available: false, reason: 'missing_root' })
    const notProject = availabilityBadge({ available: false, reason: 'not_a_project' })
    expect(missing).toMatchObject({ text: 'Unavailable', available: false })
    expect(missing.hint).toContain('cannot be found')
    expect(notProject.hint).toContain('Salesforce DX project')
  })
})

describe('versionControlBadge', () => {
  it('names the state', () => {
    expect(versionControlBadge(true)).toBe('Version control on')
    expect(versionControlBadge(false)).toBe('Version control off')
  })
})

describe('buildAddProjectBody', () => {
  const base = { label: ' App ', path: ' C:\\work ', remoteUrl: '' }

  it('builds create, register, and clone bodies with trimmed values', () => {
    expect(buildAddProjectBody({ ...base, kind: 'create' })).toEqual({
      ok: true,
      body: { kind: 'create', parentDir: 'C:\\work', label: 'App' },
    })
    expect(buildAddProjectBody({ ...base, kind: 'register' })).toEqual({
      ok: true,
      body: { kind: 'register', root: 'C:\\work', label: 'App' },
    })
    expect(buildAddProjectBody({ ...base, kind: 'clone', remoteUrl: ' https://example.com/r.git ' })).toEqual({
      ok: true,
      body: { kind: 'clone', parentDir: 'C:\\work', label: 'App', remoteUrl: 'https://example.com/r.git' },
    })
  })

  it('rejects an empty or too-long label, a missing path, and a missing Remote URL', () => {
    expect(buildAddProjectBody({ ...base, kind: 'create', label: '  ' })).toMatchObject({ ok: false, field: 'label' })
    expect(buildAddProjectBody({ ...base, kind: 'create', label: 'x'.repeat(41) })).toMatchObject({ ok: false, field: 'label' })
    expect(buildAddProjectBody({ ...base, kind: 'register', path: '' })).toMatchObject({ ok: false, field: 'path' })
    expect(buildAddProjectBody({ ...base, kind: 'clone' })).toMatchObject({ ok: false, field: 'remoteUrl' })
  })
})
