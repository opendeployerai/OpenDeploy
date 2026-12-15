import { createElement, isValidElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it } from 'vitest'
import type { FieldInfo } from '@/lib/data-migration/describe'
import { defaultRunOptions } from '@/lib/data-migration/plan'
import { describeEndpoint, newPlanObject, type FieldSelectionView } from '@/lib/data-migration/plan-editor-view'
import type { MigrationPlan } from '@/lib/data-migration/types'
import { PlanEditor } from './plan-editor'
import { LoadOrderPanel } from './plan-editor/load-order-panel'
import { ObjectCard } from './plan-editor/object-card'
import { SkipMigratedOption } from './plan-editor/skip-migrated-option'

const field = (over: Partial<FieldInfo> & { name: string }): FieldInfo => ({
  type: 'string',
  length: 80,
  createable: true,
  updateable: true,
  nillable: true,
  externalId: false,
  referenceTo: [],
  relationshipOrder: null,
  ...over,
})

const view: FieldSelectionView = {
  object: 'Contact',
  fields: [
    { name: 'Email', status: 'selectable', reason: null, source: field({ name: 'Email', type: 'email' }), target: field({ name: 'Email', type: 'email' }) },
    {
      name: 'Formula__c',
      status: 'not_createable',
      reason: 'The field is not createable in the target org.',
      source: field({ name: 'Formula__c' }),
      target: field({ name: 'Formula__c', createable: false }),
    },
    {
      name: 'OwnerId',
      status: 'selectable',
      reason: null,
      source: field({ name: 'OwnerId', type: 'reference', referenceTo: ['User'], nillable: false }),
      target: field({ name: 'OwnerId', type: 'reference', referenceTo: ['User'], nillable: false }),
    },
  ],
  preselected: ['Email', 'OwnerId'],
  externalIdFields: [],
  defaultLookupRules: { OwnerId: { kind: 'fixed', targetId: '005000000000001AAA' } },
  suggestedMasks: { Email: { kind: 'masked_email' } },
}

function renderCard() {
  const planObject = newPlanObject(view)
  return renderToStaticMarkup(
    createElement(
      SWRConfig,
      { value: { fallback: { [describeEndpoint('s', 't', 'Contact')]: view }, provider: () => new Map() } },
      createElement(ObjectCard, {
        idPrefix: 'c',
        planObject,
        filterInput: { condition: '', limit: '' },
        sourceEnvId: 's',
        targetEnvId: 't',
        planObjectNames: ['Contact'],
        disabled: false,
        error: null,
        autoCheckToken: null,
        onView: () => {},
        onChange: () => {},
        onFilterInput: () => {},
        onRemove: () => {},
      }),
    ),
  )
}

describe('ObjectCard', () => {
  it('shows field statuses with reasons and keeps non-createable fields unselectable (R2.5)', () => {
    const html = renderCard()
    expect(html).toContain('Not createable')
    expect(html).toContain('The field is not createable in the target org.')
    expect(html).toMatch(/id="c-field-Formula__c" type="checkbox" disabled=""/)
    expect(html).toContain('2 of 2 selectable fields selected')
  })

  it('shows the filter Check, the default lookup rule, and mask suggestions (R2.9, R4.3, R5.8)', () => {
    const html = renderCard()
    expect(html).toContain('>Check<')
    expect(html).toContain('Default')
    expect(html).toContain('005000000000001AAA')
    expect(html).toContain('Suggested: Masked email')
    expect(html).toContain('Apply 1 suggestion')
  })
})

describe('LoadOrderPanel (R3.5)', () => {
  it('lists the order and marks deferred lookups', () => {
    const html = renderToStaticMarkup(
      createElement(LoadOrderPanel, {
        headingId: 'lo',
        view: {
          order: ['Account', 'Contact'],
          inPlanLookups: [
            { from: 'Account', field: 'ParentId', to: 'Account', deferrable: true },
            { from: 'Contact', field: 'AccountId', to: 'Account', deferrable: true },
          ],
          deferred: [{ from: 'Account', field: 'ParentId', to: 'Account', deferrable: true }],
          externalLookups: [],
        },
        error: null,
        isLoading: false,
        hasObjects: true,
        dirty: false,
      }),
    )
    expect(html.indexOf('Account')).toBeLessThan(html.indexOf('>Contact<'))
    expect(html).toContain('Deferred: ParentId → Account')
    expect(html).toContain('AccountId → Account')
  })
})

const plan = (over: Partial<MigrationPlan> = {}): MigrationPlan => ({
  id: 'p1',
  mode: 'sample',
  name: 'Seed',
  sourceEnvId: 's',
  targetEnvId: 't',
  objects: [],
  options: defaultRunOptions(),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

function renderEditor(p: MigrationPlan, locked: boolean): string {
  return renderToStaticMarkup(
    createElement(
      SWRConfig,
      { value: { provider: () => new Map() } },
      createElement(PlanEditor, { plan: p, environments: null, locked, onSaved: () => {} }),
    ),
  )
}

const skipCheckbox = (html: string) => html.match(/<input[^>]*id="[^"]*-skip-migrated"[^>]*>/)?.[0] ?? ''

describe('Skip migrated records option (R11.2, R11.5)', () => {
  it('is on for a new plan, shows its hint, and follows the saved option', () => {
    const html = renderEditor(plan(), false)
    expect(html).toContain('Skip migrated records')
    expect(html).toContain('Each run leaves out source records that an earlier run already copied')
    expect(skipCheckbox(html)).toContain('checked=""')
    expect(skipCheckbox(html)).not.toContain('disabled=""')
    expect(skipCheckbox(renderEditor(plan({ options: { skipMigrated: false } }), false))).not.toContain('checked=""')
  })

  it('is disabled while the plan is locked', () => {
    expect(skipCheckbox(renderEditor(plan(), true))).toContain('disabled=""')
  })

  it('reports the new value when toggled', () => {
    const changes: boolean[] = []
    const tree = SkipMigratedOption({ id: 'x', checked: true, disabled: false, onChange: (v) => changes.push(v) })
    const input = findInput(tree)
    expect(input?.props.checked).toBe(true)
    ;(input?.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: false } })
    expect(changes).toEqual([false])
  })
})

type AnyElement = ReactElement<Record<string, unknown>>
function findInput(node: unknown): AnyElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findInput(child)
      if (found) return found
    }
    return null
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null
  if (node.type === 'input') return node
  return findInput(node.props.children)
}