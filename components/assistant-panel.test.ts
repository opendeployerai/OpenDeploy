import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AskAiButton, AssistantPanelProvider } from './assistant-panel'

// Req 12.1: with no AI provider configured, the workspace shows no Ask AI button and no panel.
function render(assistantEnabled: boolean) {
  return renderToStaticMarkup(
    createElement(
      AssistantPanelProvider,
      { assistantEnabled },
      createElement('main', null, createElement('p', null, 'page content'), createElement(AskAiButton)),
    ),
  )
}

describe('AssistantPanelProvider', () => {
  it('renders only the children when the assistant is disabled', () => {
    const html = render(false)
    expect(html).toBe('<main><p>page content</p></main>')
    expect(html).not.toContain('Ask AI')
    expect(html).not.toContain('assistant-panel')
  })

  it('renders the Ask AI button and the panel when the assistant is enabled', () => {
    const html = render(true)
    expect(html).toContain('page content')
    expect(html).toContain('aria-controls="assistant-panel"')
    expect(html).toContain('<aside id="assistant-panel"')
  })
})
