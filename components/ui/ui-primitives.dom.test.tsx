// @vitest-environment jsdom
//
// The sheet variant of DialogContent and the shared StatusPill
// (project-page-ux task 2.4: R2.1, R6.1, R6.4).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { CheckIcon } from 'lucide-react'
import { afterEach, describe, expect, it } from 'vitest'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './dialog'
import { StatusPill } from './status-pill'

afterEach(cleanup)

describe('DialogContent', () => {
  it('keeps the centered modal as the default variant', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Plain</DialogTitle>
        </DialogContent>
      </Dialog>,
    )
    const popup = screen.getByRole('dialog')
    expect(popup.getAttribute('data-variant')).toBe('default')
    expect(popup.className).toContain('top-1/2')
    expect(popup.className).toContain('sm:max-w-sm')
  })

  it('renders the sheet variant right-aligned at full height', () => {
    render(
      <Dialog open>
        <DialogContent variant="sheet">
          <DialogTitle>Retrieve</DialogTitle>
        </DialogContent>
      </Dialog>,
    )
    const popup = screen.getByRole('dialog')
    expect(popup.getAttribute('data-variant')).toBe('sheet')
    for (const cls of ['right-0', 'inset-y-0', 'h-full', 'max-w-3xl']) expect(popup.className).toContain(cls)
    expect(popup.className).not.toContain('top-1/2')
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  })

  it('returns focus to the opener when the sheet closes', async () => {
    render(
      <Dialog>
        <DialogTrigger>Open retrieve</DialogTrigger>
        <DialogContent variant="sheet">
          <DialogTitle>Retrieve</DialogTitle>
        </DialogContent>
      </Dialog>,
    )
    const opener = screen.getByRole('button', { name: 'Open retrieve' })
    opener.focus()
    await act(async () => {
      fireEvent.click(opener)
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(document.activeElement).toBe(opener)
  })
})

describe('StatusPill', () => {
  it('shows the label with the tone and hides the icon from assistive technology', () => {
    const { container } = render(
      <StatusPill tone="success" icon={CheckIcon}>
        Available
      </StatusPill>,
    )
    const pill = container.querySelector('[data-slot="status-pill"]')!
    expect(pill.textContent).toBe('Available')
    expect(pill.getAttribute('data-tone')).toBe('success')
    expect(pill.className).toContain('text-success')
    expect(pill.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
  })

  it('defaults to the neutral tone and hides the dot', () => {
    const { container } = render(<StatusPill dot>Modified</StatusPill>)
    const pill = container.querySelector('[data-slot="status-pill"]')!
    expect(pill.getAttribute('data-tone')).toBe('neutral')
    expect(pill.querySelector('[aria-hidden="true"]')).toBeTruthy()
    expect(pill.textContent).toBe('Modified')
  })
})
