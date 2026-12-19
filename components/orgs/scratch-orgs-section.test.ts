import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { creationGate, quotaView, type ScratchOrgRow } from '@/lib/orgs/dev-hub'
import type { DetailView } from '@/lib/org-details/view-state'
import { INITIAL_SCRATCH_FORM } from '@/lib/orgs/scratch-view'
import {
  DeleteConfirmation,
  DevHubHeader,
  QuotaCards,
  ScratchCreateForm,
  ScratchOrgsTable,
} from './scratch-orgs-section'
import type { DevHubViewJson } from './use-orgs-data'

const noop = () => {}
const NOW = Date.parse('2025-06-01T12:00:00Z')

const row = (over: Partial<ScratchOrgRow>): ScratchOrgRow => ({
  username: 'test-abc@example.com',
  recordId: '0Hx000000000001',
  orgId: '00D000000000001',
  edition: 'Developer',
  createdBy: 'dev@acme.com',
  createdDate: '2025-05-25T10:00:00.000Z',
  expirationDate: '2025-06-08',
  alias: 'feature',
  inDevHub: true,
  authorized: true,
  managed: true,
  environment: false,
  environmentId: null,
  expired: false,
  ...over,
})

const view = (over: Partial<DevHubViewJson>): DevHubViewJson => ({
  mode: 'cli',
  designation: { username: 'hub@acme.com', alias: 'hub', designatedAt: '2025-05-01T00:00:00.000Z', environmentId: null },
  availability: { available: true },
  reconnect: null,
  quota: null,
  scratchOrgs: { ok: true, value: [] },
  ...over,
})

function quotaSection(active: number, daily: number): DevHubViewJson['quota'] {
  const quota = { active: { max: 3, remaining: active }, daily: { max: 6, remaining: daily } }
  return { ok: true, value: { ...quotaView(quota), gate: creationGate(quota), readAt: '2025-06-01T11:59:00.000Z' } }
}

function table(props: Partial<Parameters<typeof ScratchOrgsTable>[0]>) {
  return renderToStaticMarkup(
    createElement(ScratchOrgsTable, {
      rows: [],
      now: NOW,
      selected: new Set<string>(),
      deleteState: { enabled: true },
      opening: null,
      onToggle: noop,
      onToggleAll: noop,
      onOpen: noop,
      onPush: noop,
      onPull: noop,
      onRunTests: noop,
      onDelete: noop,
      onDeleteSelected: noop,
      ...props,
    }),
  )
}

describe('DevHubHeader', () => {
  it('asks to choose a Dev Hub when none is set (R3.8)', () => {
    const html = renderToStaticMarkup(createElement(DevHubHeader, { view: view({ designation: null, availability: null }) }))
    expect(html).toContain('No Dev Hub is chosen')
    expect(html).toContain('Use as Dev Hub')
  })

  it('shows the Dev Hub with an availability badge', () => {
    const html = renderToStaticMarkup(createElement(DevHubHeader, { view: view({}) }))
    expect(html).toContain('hub@acme.com')
    expect(html).toContain('Available')
  })

  it('marks an unavailable Dev Hub and says creation and deletion are off (R3.9)', () => {
    const html = renderToStaticMarkup(
      createElement(DevHubHeader, {
        view: view({
          availability: {
            available: false,
            reason: 'disconnected',
            message: 'hub is not connected.',
            loginCommand: 'sf org login web --alias hub',
          },
          scratchOrgs: null,
        }),
      }),
    )
    expect(html).toContain('Unavailable')
    expect(html).toContain('hub is not connected.')
    expect(html).toContain('creation and deletion are off')
    expect(html).toContain('sf org login web --alias hub')
  })
})

describe('QuotaCards', () => {
  const READ_AT = '2025-06-01T11:59:00.000Z'
  const ready: DetailView = { kind: 'ready', readAt: READ_AT, refreshing: false, retrying: false }
  const NOW = Date.parse('2025-06-01T12:02:00.000Z')

  it('shows used, remaining, and max for both limits with a refresh button (R4.2)', () => {
    const html = renderToStaticMarkup(
      createElement(QuotaCards, { quota: quotaSection(1, 4), status: ready, onRefresh: noop, now: NOW }),
    )
    expect(html).toContain('Active scratch orgs')
    expect(html).toContain('Daily scratch orgs')
    expect(html).toContain('2 used of 3')
    expect(html).toContain('2 used of 6')
    expect(html).toMatch(/1 <span[^>]*>remaining/)
    expect(html).toMatch(/4 <span[^>]*>remaining/)
    expect(html).toContain('aria-label="Refresh scratch org quota"')
    expect(html).toContain(`dateTime="${READ_AT}"`)
    expect(html).toContain('Read 3 minutes ago')
    expect(html).not.toContain('Limit reached')
  })

  it('marks an exhausted limit (R4.6)', () => {
    const html = renderToStaticMarkup(
      createElement(QuotaCards, { quota: quotaSection(0, 4), status: ready, onRefresh: noop, now: NOW }),
    )
    expect(html).toContain('Limit reached')
  })

  it("shows the CLI's error with a Retry control when the quota cannot be read (R4.7)", () => {
    const html = renderToStaticMarkup(
      createElement(QuotaCards, {
        quota: { ok: false, error: { code: 'cli_error', error: 'Limits are not available' } },
        status: { kind: 'error', message: 'Limits are not available', retrying: false },
        onRefresh: noop,
      }),
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('Limits are not available')
    expect(html).toContain('aria-label="Retry loading scratch org quota"')
  })
})

describe('ScratchOrgsTable', () => {
  it('shows an empty state', () => {
    expect(table({})).toContain('no active scratch orgs')
  })

  it('shows the row details and status flags (R5.2, R5.3)', () => {
    const html = table({ rows: [row({ environment: true })] })
    for (const text of ['feature', 'test-abc@example.com', '00D000000000001', 'Developer', 'dev@acme.com', '2025-06-08']) {
      expect(html).toContain(text)
    }
    expect(html).toContain('Authorized')
    expect(html).toContain('Created by OpenDeployer')
    expect(html).toContain('Environment')
    expect(html).toContain('aria-label="Open feature"')
    expect(html).toContain('aria-label="Delete feature"')
    expect(html).toContain('aria-label="Select feature"')
  })

  it('marks expiring and expired orgs (R5.4, R5.5)', () => {
    const html = table({
      rows: [
        row({ alias: 'soon', username: 'soon@x.com', expirationDate: '2025-06-02' }),
        row({ alias: 'old', username: 'old@x.com', expired: true }),
      ],
    })
    expect(html).toContain('Expiring soon')
    expect(html).toContain('Expired')
    expect(html).not.toContain('aria-label="Open old"')
  })

  it('offers Push, Pull, and Run tests only for authorized orgs that have not expired (R8.1, R9.1)', () => {
    const html = table({
      rows: [
        row({}),
        row({ alias: 'remote', username: 'remote@x.com', authorized: false }),
        row({ alias: 'old', username: 'old@x.com', expired: true }),
      ],
    })
    expect(html).toContain('aria-label="Push to feature"')
    expect(html).toContain('aria-label="Pull from feature"')
    expect(html).toContain('aria-label="Run tests in feature"')
    for (const name of ['remote', 'old']) {
      expect(html).not.toContain(`aria-label="Push to ${name}"`)
      expect(html).not.toContain(`aria-label="Run tests in ${name}"`)
    }
  })

  it('disables deletion with the reason (R3.9)', () => {
    const html = table({
      rows: [row({})],
      deleteState: { enabled: false, reason: 'The Dev Hub is unavailable.' },
    })
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Delete feature" title="The Dev Hub is unavailable."/)
    expect(html).toMatch(/<input[^>]*aria-label="Select feature"[^>]*disabled=""/)
  })

  it('enables Delete selected once rows are selected', () => {
    const none = table({ rows: [row({})] })
    expect(none).toMatch(/<button[^>]*disabled=""[^>]*>.*Delete selected/)
    const some = table({ rows: [row({})], selected: new Set(['test-abc@example.com']) })
    expect(some).toContain('1 selected')
    expect(some).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Delete selected/)
  })
})

describe('ScratchCreateForm', () => {
  const render = (values = INITIAL_SCRATCH_FORM, errors = {}) =>
    renderToStaticMarkup(
      createElement(ScratchCreateForm, {
        values,
        errors,
        serverError: null,
        isSubmitting: false,
        projects: [{ id: 'p1', label: 'Acme App' }],
        projectsError: null,
        definitionHint: 'found',
        onChange: noop,
        onDefinitionChange: noop,
        onPushProjectChange: noop,
        onSubmit: noop,
        onClose: noop,
      }),
    )

  it('asks for alias, definition, duration, environment, and push project (R6.1, R6.2, R6.4)', () => {
    const html = render()
    expect(html).toContain('Alias')
    expect(html).toContain('OpenDeployer default (Developer edition)')
    expect(html).toContain('File in Acme App')
    expect(html).toContain('Duration (days)')
    expect(html).toContain('value="7"')
    expect(html).toContain('Save as an environment when it is ready')
    expect(html).toContain('Push a project when it is ready')
    expect(html).not.toContain('Definition file')
    expect(html).not.toContain('Environment label')
  })

  it('shows the preselected project definition and the label field (R6.3)', () => {
    const html = render({
      ...INITIAL_SCRATCH_FORM,
      definitionProjectId: 'p1',
      definitionPath: 'config/project-scratch-def.json',
      saveAsEnvironment: true,
    })
    expect(html).toContain('Definition file')
    expect(html).toContain('value="config/project-scratch-def.json"')
    expect(html).toContain('Environment label')
  })

  it('shows field errors', () => {
    const html = render(INITIAL_SCRATCH_FORM, { durationDays: 'The duration must be a whole number of days from 1 to 30.' })
    expect(html).toContain('from 1 to 30')
  })
})

describe('DeleteConfirmation', () => {
  const rows = [
    { alias: 'feat-a', username: 'a@x.com' },
    { alias: null, username: 'b@x.com' },
  ]

  it('lists the alias and username of each org before deleting (R7.1)', () => {
    const html = renderToStaticMarkup(
      createElement(DeleteConfirmation, { rows, outcomes: null, error: null, isDeleting: false, onConfirm: noop, onClose: noop }),
    )
    expect(html).toContain('feat-a')
    expect(html).toContain('a@x.com')
    expect(html).toContain('b@x.com')
  })

  it('reports the result for each org (R7.4)', () => {
    const html = renderToStaticMarkup(
      createElement(DeleteConfirmation, {
        rows,
        outcomes: [
          { target: 'a@x.com', ok: true, username: 'a@x.com', method: 'cli', operationId: 'op1', environmentId: null },
          { target: 'b@x.com', ok: false, username: 'b@x.com', error: { error: 'A push is running', code: 'org_busy' }, operationId: null },
        ],
        error: null,
        isDeleting: false,
        onConfirm: noop,
        onClose: noop,
      }),
    )
    expect(html).toContain('Deleted feat-a.')
    expect(html).toContain('Could not delete b@x.com: A push is running')
    expect(html).toContain('Done')
  })
})
