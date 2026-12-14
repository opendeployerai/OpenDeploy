import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHANGE_FILTERS, type ChangeFilters } from '@/lib/change-filters'
import { NO_NAMESPACE_VALUE, type NamespaceFilterOption } from '@/lib/changes/namespace-view'
import { ChangeFilterBar } from './change-filter-bar'

type BarProps = Parameters<typeof ChangeFilterBar>[0]

const options: NamespaceFilterOption[] = [
  { value: NO_NAMESPACE_VALUE, label: 'No namespace', count: 4 },
  { value: 'acme', label: 'acme', count: 2 },
]

function props(over: Partial<BarProps> = {}): BarProps {
  return {
    filters: DEFAULT_CHANGE_FILTERS,
    types: ['ApexClass'],
    modifiers: ['Ada'],
    namespaces: options,
    onChange: () => {},
    onReset: () => {},
    ...over,
  }
}

function render(over: Partial<BarProps> = {}) {
  return renderToStaticMarkup(createElement(ChangeFilterBar, props(over)))
}

/** The bar's element tree, built inside a render so its hooks run. */
function tree(over: Partial<BarProps> = {}): ReactElement {
  let element: ReactNode = null
  function Probe() {
    element = ChangeFilterBar(props(over))
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  return element as unknown as ReactElement
}

function findAll(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean) {
  const found: ReactElement<Record<string, unknown>>[] = []
  const visit = (current: ReactNode) => {
    if (Array.isArray(current)) return current.forEach(visit)
    if (!isValidElement<Record<string, unknown>>(current)) return
    if (match(current)) found.push(current)
    visit(current.props.children as ReactNode)
  }
  visit(node)
  return found
}

function namespaceSelect(html: string): string | undefined {
  const start = html.indexOf('>Namespace</label>')
  if (start < 0) return undefined
  return html.slice(start, html.indexOf('</select>', start))
}

describe('ChangeFilterBar namespace filter', () => {
  it('is hidden when no change has a namespace (R7.4)', () => {
    expect(namespaceSelect(render({ namespaces: [] }))).toBeUndefined()
    expect(
      namespaceSelect(render({ namespaces: [{ value: NO_NAMESPACE_VALUE, label: 'No namespace', count: 5 }] })),
    ).toBeUndefined()
  })

  it('lists "No namespace" and each Namespace with counts (R7.4)', () => {
    const select = namespaceSelect(render())!
    expect(select).toContain('All namespaces (6)')
    expect(select).toContain(`value="${NO_NAMESPACE_VALUE}"`)
    expect(select).toContain('No namespace (4)')
    expect(select).toContain('acme (2)')
    expect(select.indexOf('No namespace (4)')).toBeLessThan(select.indexOf('acme (2)'))
  })

  it('keeps a selected Namespace that is no longer in the list, with a zero count', () => {
    const filters: ChangeFilters = { ...DEFAULT_CHANGE_FILTERS, namespace: 'gone' }
    const select = namespaceSelect(render({ filters, namespaces: [] }))!
    expect(select).toContain('gone (0)')
    expect(select).toMatch(/<option value="gone" selected="">/)
  })

  it('reports the chosen Namespace through onChange', () => {
    const onChange = vi.fn()
    const [select] = findAll(tree({ onChange }), (element) => element.props.label === 'Namespace')
    ;(select.props.onChange as (value: string) => void)('acme')
    expect(onChange).toHaveBeenCalledWith({ namespace: 'acme' })
  })

  it('offers Reset when a Namespace is selected, and Reset calls onReset', () => {
    expect(render()).not.toContain('Reset')
    const filters: ChangeFilters = { ...DEFAULT_CHANGE_FILTERS, namespace: 'acme' }
    expect(render({ filters })).toContain('Reset')

    const onReset = vi.fn()
    const [reset] = findAll(tree({ filters, onReset }), (element) => element.props.children === 'Reset')
    ;(reset.props.onClick as () => void)()
    expect(onReset).toHaveBeenCalledTimes(1)
    // The screens reset to DEFAULT_CHANGE_FILTERS, which clears the Namespace filter.
    expect(namespaceSelect(render({ filters: DEFAULT_CHANGE_FILTERS }))).toMatch(/<option value="all" selected="">/)
  })
})
