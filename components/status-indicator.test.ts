import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { STATUS_DOT_CLASS, StatusIndicator } from './status-indicator'

const render = (status: Parameters<typeof StatusIndicator>[0]['status']) =>
  renderToStaticMarkup(createElement(StatusIndicator, { status }))

describe('StatusIndicator', () => {
  it('shows the derived awaiting_approval as "Production approval" in amber (R7.4)', () => {
    const html = render('awaiting_approval')
    expect(html).toContain('Production approval')
    expect(html).toContain('data-status="awaiting_approval"')
    expect(html).toContain('bg-amber-500')
  })

  it('shows stored statuses with their own labels', () => {
    expect(render('queued')).toContain('Queued')
    expect(render('queued')).not.toContain('amber')
    expect(render('running')).toContain('Running')
  })

  it('has a distinct dot for every display status', () => {
    const classes = Object.values(STATUS_DOT_CLASS)
    expect(new Set(classes).size).toBe(classes.length)
  })
})
