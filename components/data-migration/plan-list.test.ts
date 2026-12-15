import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PlanSummary } from '@/lib/data-migration/types'
import { PlanList } from './plan-list'

const summary = (over: Partial<PlanSummary> = {}): PlanSummary => ({
  id: 'p1',
  name: 'Seed QA',
  sourceEnvId: 'prod',
  sourceLabel: 'Production',
  targetEnvId: 'qa',
  targetLabel: 'QA',
  objectCount: 3,
  latestRun: null,
  ...over,
})

function render(props: Partial<Parameters<typeof PlanList>[0]>) {
  return renderToStaticMarkup(
    createElement(PlanList, {
      plans: null,
      isLoading: false,
      error: null,
      environments: null,
      selectedId: null,
      onOpen: () => {},
      onDuplicate: () => {},
      onDelete: () => {},
      ...props,
    }),
  )
}

describe('PlanList (R1.1)', () => {
  it('shows the loading, error, and empty states', () => {
    expect(render({ isLoading: true })).toContain('Loading migration plans')
    const failed = render({ error: new Error('Could not load.') })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Could not load.')
    expect(render({ plans: [] })).toContain('No migration plans yet')
  })

  it('shows name, Environment labels, object count, and a never-run plan', () => {
    const html = render({ plans: [summary()] })
    expect(html).toContain('Seed QA')
    expect(html).toContain('Production')
    expect(html).toContain('QA')
    expect(html).toContain('3 objects')
    expect(html).toContain('Never run')
    expect(html).toContain('aria-label="Duplicate Seed QA"')
    expect(html).toContain('aria-label="Delete Seed QA"')
  })

  it('shows the status and finish time of the latest run', () => {
    const finishedAt = '2026-01-02T03:04:05.000Z'
    const html = render({
      plans: [summary({ objectCount: 1, latestRun: { id: 'r1', status: 'partially_succeeded', finishedAt } })],
    })
    expect(html).toContain('1 object')
    expect(html).toContain('Partially succeeded')
    expect(html).toContain(`dateTime="${finishedAt}"`)
  })

  it('marks the selected plan, production targets, and removed Environments', () => {
    const html = render({
      plans: [summary({ targetEnvId: 'prod2', sourceLabel: null })],
      environments: [{ id: 'prod2', orgType: 'production' }],
      selectedId: 'p1',
    })
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('Production target')
    expect(html).toContain('Removed environment')
  })
})
