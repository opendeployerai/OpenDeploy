import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ComponentName, NamespaceBadge } from './component-name'

describe('NamespaceBadge', () => {
  it('shows the Namespace as a labelled badge (R6.3)', () => {
    const html = renderToStaticMarkup(createElement(NamespaceBadge, { namespace: 'acme' }))
    expect(html).toContain('data-slot="namespace-badge"')
    expect(html).toContain('aria-label="Namespace acme"')
    expect(html).toContain('>acme</span>')
  })
})

describe('ComponentName', () => {
  it('shows the Display_Name with the namespace badge and the full name in the tooltip (R6.3)', () => {
    const html = renderToStaticMarkup(
      createElement(ComponentName, { displayName: 'Invoice__c', namespace: 'acme', fullName: 'acme__Invoice__c' }),
    )
    expect(html).toContain('title="acme__Invoice__c"')
    expect(html).toContain('aria-label="Namespace acme"')
    expect(html).toContain('>Invoice__c</span>')
    expect(html).toContain('(full name acme__Invoice__c)')
    // The badge comes before the name.
    expect(html.indexOf('namespace-badge')).toBeLessThan(html.indexOf('>Invoice__c</span>'))
  })

  it('shows only the name without a badge when there is no namespace', () => {
    const html = renderToStaticMarkup(createElement(ComponentName, { displayName: 'Account', namespace: null }))
    expect(html).toContain('title="Account"')
    expect(html).toContain('>Account</span>')
    expect(html).not.toContain('namespace-badge')
    expect(html).not.toContain('full name')
  })

  it('applies name classes to the name text', () => {
    const html = renderToStaticMarkup(
      createElement(ComponentName, { displayName: 'Account', namespace: null, nameClassName: 'line-through' }),
    )
    expect(html).toMatch(/<span class="[^"]*line-through[^"]*">Account<\/span>/)
  })
})
