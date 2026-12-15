import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { INITIAL_SANDBOX_FORM, sandboxReconnect, type SandboxRowJson } from '@/lib/orgs/sandbox-view'
import {
  CreateSandboxConfirm,
  CreateSandboxForm,
  ProductionOrgPicker,
  SandboxActionForm,
  SandboxesTable,
  SandboxLicenseNote,
} from './sandboxes-section'

const row = (over: Partial<SandboxRowJson>): SandboxRowJson => ({
  id: '0GQ000000000001',
  name: 'QA',
  licenseType: 'DEVELOPER',
  description: 'QA team',
  status: 'Completed',
  copyProgress: 100,
  processCreatedDate: '2025-01-01T00:00:00.000Z',
  statusKind: 'completed',
  username: 'admin@acme.com.qa',
  environmentId: null,
  ...over,
})

const noop = () => {}

function table(rows: SandboxRowJson[] | null, isLoading = false) {
  return renderToStaticMarkup(createElement(SandboxesTable, { rows, isLoading, onRefresh: noop, onDelete: noop }))
}

function actionForm(props: Partial<Parameters<typeof SandboxActionForm>[0]>) {
  return renderToStaticMarkup(
    createElement(SandboxActionForm, {
      action: 'refresh',
      name: 'QA',
      typed: '',
      isSubmitting: false,
      error: null,
      reconnect: null,
      onTypedChange: noop,
      onSubmit: noop,
      onClose: noop,
      onReconnected: noop,
      ...props,
    }),
  )
}

const confirmButton = (html: string, verb: string) => html.match(new RegExp(`<button[^>]*>${verb} sandbox</button>`))?.[0] ?? ''

describe('ProductionOrgPicker', () => {
  it('lists connected production orgs, or says to connect one', () => {
    const html = renderToStaticMarkup(
      createElement(ProductionOrgPicker, {
        options: [{ username: 'prod@acme.com', label: 'prod (prod@acme.com)' }],
        value: 'prod@acme.com',
        isLoading: false,
        onChange: noop,
      }),
    )
    expect(html).toContain('Production org')
    expect(html).toContain('prod (prod@acme.com)')
    const empty = renderToStaticMarkup(
      createElement(ProductionOrgPicker, { options: [], value: null, isLoading: false, onChange: noop }),
    )
    expect(empty).toContain('No connected production org')
  })

  it('states that remaining licenses are not available (R10.11)', () => {
    expect(renderToStaticMarkup(createElement(SandboxLicenseNote))).toContain(
      'does not report how many sandbox licenses remain',
    )
  })
})

describe('SandboxesTable', () => {
  it('shows loading and empty states', () => {
    expect(table(null, true)).toContain('Loading sandboxes')
    expect(table([])).toContain('Use Create sandbox')
  })

  it('shows name, license, description, status, and copy progress (R10.1, R10.2)', () => {
    const html = table([
      row({ name: 'UAT', licenseType: 'PARTIAL', status: 'Processing', copyProgress: 42, statusKind: 'in_progress', username: null }),
    ])
    expect(html).toContain('UAT')
    expect(html).toContain('Partial Copy')
    expect(html).toContain('QA team')
    expect(html).toContain('Processing')
    expect(html).toContain('aria-valuenow="42"')
    expect(html).toContain('Not connected')
    // A running copy cannot be refreshed or deleted.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Refresh UAT"/)
  })

  it('offers Refresh and Delete for a finished sandbox', () => {
    const html = table([row({})])
    expect(html).toContain('admin@acme.com.qa')
    expect(html).toContain('aria-label="Refresh QA"')
    expect(html).toContain('aria-label="Delete QA"')
    expect(html).not.toMatch(/disabled=""[^>]*aria-label="Delete QA"/)
  })

  it('offers Run tests only for a connected sandbox that is not copying (R9.1)', () => {
    const html = renderToStaticMarkup(
      createElement(SandboxesTable, {
        rows: [
          row({}),
          row({ id: '0GQ000000000002', name: 'UAT', username: null }),
          row({ id: '0GQ000000000003', name: 'DEV', statusKind: 'in_progress', status: 'Processing', copyProgress: 5 }),
        ],
        isLoading: false,
        onRefresh: noop,
        onDelete: noop,
        onRunTests: noop,
      }),
    )
    expect(html).toContain('aria-label="Run tests in QA"')
    expect(html).not.toContain('aria-label="Run tests in UAT"')
    expect(html).not.toContain('aria-label="Run tests in DEV"')
  })

  it('says when no copy is known', () => {
    expect(table([row({ status: null, copyProgress: null, statusKind: null })])).toContain('No copy found')
  })
})

describe('create sandbox dialog parts', () => {
  it('asks for name, license, description, alias, clone source, and environment (R10.3)', () => {
    const html = renderToStaticMarkup(
      createElement(CreateSandboxForm, {
        values: { ...INITIAL_SANDBOX_FORM, saveAsEnvironment: true },
        errors: { name: 'Sandbox names must be 1 to 10 letters and digits, starting with a letter.' },
        existingNames: ['QA'],
        onChange: noop,
        onSubmit: noop,
        onClose: noop,
      }),
    )
    for (const text of ['Sandbox name', 'License type', 'Developer Pro', 'Description', 'Alias', 'Clone from', 'Environment label']) {
      expect(html).toContain(text)
    }
    expect(html).toContain('<option value="QA">QA</option>')
    expect(html).toContain('starting with a letter.')
  })

  it('names the production org, sandbox name, and license type before creating (R10.5)', () => {
    const html = renderToStaticMarkup(
      createElement(CreateSandboxConfirm, {
        productionLabel: 'prod (prod@acme.com)',
        values: { ...INITIAL_SANDBOX_FORM, name: 'uat', licenseType: 'FULL' },
        isSubmitting: false,
        error: null,
        onBack: noop,
        onConfirm: noop,
      }),
    )
    expect(html).toContain('prod (prod@acme.com)')
    expect(html).toContain('uat')
    expect(html).toContain('Full')
    expect(html).toContain('Create sandbox')
  })
})

describe('refresh and delete dialogs', () => {
  it('warns about a refresh and enables it only for the exact name (R11.1, R11.9)', () => {
    const html = actionForm({ typed: 'qa' })
    expect(html).toContain('replaces all metadata and data')
    expect(html).toContain('Type <span class="font-mono">QA</span> to confirm')
    expect(confirmButton(html, 'Refresh')).toContain('disabled=""')
    expect(confirmButton(actionForm({ typed: 'QA' }), 'Refresh')).not.toContain('disabled=""')
  })

  it('warns about a deletion and needs the exact name (R11.5)', () => {
    const html = actionForm({ action: 'delete', typed: 'QA ' })
    expect(html).toContain('deletes the sandbox and all its data')
    expect(confirmButton(html, 'Delete')).toContain('disabled=""')
  })

  it('asks to connect a sandbox before deleting it, with Reconnect (R11.7)', () => {
    const html = actionForm({ action: 'delete', typed: 'QA', reconnect: sandboxReconnect('admin@acme.com', 'QA') })
    expect(html).toContain('must be connected to the Salesforce CLI before it can be deleted')
    expect(html).toContain('aria-label="Reconnect QA"')
    expect(confirmButton(html, 'Delete')).toContain('disabled=""')
  })

  it("shows Salesforce's message when a request is rejected (R11.11)", () => {
    expect(actionForm({ error: new Error('INSUFFICIENT_ACCESS') })).toContain('INSUFFICIENT_ACCESS')
  })
})
