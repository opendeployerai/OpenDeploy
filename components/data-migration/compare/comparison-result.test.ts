import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ComparisonView } from '@/lib/data-migration/service-comparisons'
import type { DataComparison } from '@/lib/data-migration/types'
import { ComparisonDetails } from './comparison-result'

const counts = { only_in_source: 3, only_in_target: 1, identical: 10, different: 2, duplicate_key: 0 }

function view(over: Partial<ComparisonView> = {}, comparison: Partial<DataComparison> = {}): ComparisonView {
  return {
    comparison: {
      id: 'c1',
      mode: 'sample',
      planId: 'p1',
      sourceEnvId: 'prod',
      targetEnvId: 'qa',
      spec: {
        objects: [
          {
            object: 'Account',
            comparedFields: ['Name', 'Phone'],
            sourceFilter: { condition: null, limit: null },
            targetFilter: null,
            matchKey: { kind: 'external_id', field: 'Ext__c' },
          },
        ],
      },
      status: 'succeeded',
      stage: 'finish',
      jobs: [],
      counts: { Account: counts },
      errorMessage: null,
      actor: 'user',
      startedAt: '2026-01-02T03:00:00.000Z',
      finishedAt: '2026-01-02T03:04:05.000Z',
      ...comparison,
    },
    sourceLabel: 'Production',
    targetLabel: 'QA',
    onlyInSourceTotal: 3,
    canCopyMissing: true,
    requiresTypedLabel: false,
    differences: {
      object: 'Account',
      offset: 0,
      limit: 50,
      hasMore: true,
      items: [
        { key: 'k1', sourceId: '001S1', targetId: '001T1', fields: [{ field: 'Phone', source: '555-0100', target: '' }] },
      ],
    },
    ...over,
  }
}

function render(v: ComparisonView) {
  return renderToStaticMarkup(
    createElement(ComparisonDetails, { view: v, onSelectObject: () => {}, onPage: () => {}, onCopy: () => {}, copyRun: null }),
  )
}

describe('ComparisonDetails (R15.12, R15.13, R16.1)', () => {
  it('shows category counts and different records with source and target values', () => {
    const html = render(view())
    for (const label of ['Only in source', 'Only in target', 'Identical', 'Different', 'Duplicate key']) {
      expect(html).toContain(label)
    }
    expect(html).toContain('>10<')
    expect(html).toContain('matched on External ID Ext__c')
    expect(html).toContain('001S1')
    expect(html).toContain('555-0100')
    expect(html).toContain('blank')
    expect(html).toContain('href="/api/data/comparisons/c1/export"')
    expect(html).toContain('Copy missing records')
  })

  it('hides the copy for a stale or one-object comparison and explains a stale one', () => {
    const stale = render(view({ canCopyMissing: false }))
    expect(stale).not.toContain('Copy missing records')
    expect(stale).toContain('more than 24 hours ago')
    const oneObject = render(view({ canCopyMissing: false }, { planId: null }))
    expect(oneObject).not.toContain('Copy missing records')
    expect(oneObject).not.toContain('more than 24 hours ago')
  })

  it('shows progress while running and the message when failed, without export', () => {
    const running = render(view({ differences: null }, { status: 'running', stage: 'export-both', counts: null, finishedAt: null }))
    expect(running).toContain('Comparing records (export-both)')
    expect(running).not.toContain('Export CSV')
    const failed = render(view({ differences: null }, { status: 'failed', counts: null, errorMessage: 'Export failed.' }))
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Export failed.')
  })
})
