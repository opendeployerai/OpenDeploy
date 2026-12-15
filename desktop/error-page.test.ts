// Startup_Error_Window page (R7.1, R7.2, R7.6) and its action contract (R7.2-R7.4).
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { acceptErrorAction, ERROR_ACTIONS, isErrorAction } from './error-actions'
import { ERROR_PAGE_SCRIPT, escapeHtml, renderErrorPage } from './error-page'

const base = {
  message: 'The OpenDeployer server stopped while starting (exit code 1).',
  tail: ['Error: boom', '    at main (server.js:1:1)'],
  version: '1.2.3',
  logPath: 'C:\\Users\\me\\.opendeploy\\logs\\desktop-server.log',
}

/** Text content of the page with tags removed and entities decoded. */
function visibleText(html: string): string {
  return html
    .replace(/<script>[\s\S]*?<\/script>/g, '')
    .replace(/<style>[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

describe('escapeHtml', () => {
  it('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    )
    expect(escapeHtml('plain text 123')).toBe('plain text 123')
  })
})

describe('renderErrorPage', () => {
  it('shows the message, the error output, the version, and the Server_Log path (R7.1, R7.6)', () => {
    const text = visibleText(renderErrorPage(base))
    expect(text).toContain(base.message)
    expect(text).toContain('Error: boom\n    at main (server.js:1:1)')
    expect(text).toContain('Version')
    expect(text).toContain('1.2.3')
    expect(text).toContain('Server log')
    expect(text).toContain(base.logPath)
  })

  it('offers Retry, Open Logs Folder, and Quit (R7.2)', () => {
    const html = renderErrorPage(base)
    const buttons = [...html.matchAll(/<button[^>]*data-action="([^"]+)"[^>]*>([^<]+)<\/button>/g)].map((m) => [m[1], m[2]])
    expect(buttons).toEqual([
      ['retry', 'Retry'],
      ['open-logs', 'Open Logs Folder'],
      ['quit', 'Quit'],
    ])
  })

  it('shows only the last 50 lines of the error output (R7.1)', () => {
    const tail = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`)
    const pre = /<pre[^>]*>([\s\S]*)<\/pre>/.exec(renderErrorPage({ ...base, tail }))![1]
    expect(pre.split('\n')).toEqual(tail.slice(-50))
  })

  it('says so when there is no error output', () => {
    expect(visibleText(renderErrorPage({ ...base, tail: [] }))).toContain('The server wrote no error output.')
  })

  it('escapes every server- or file-system-provided value', () => {
    const hostile = `<script>alert(1)</script><img src=x onerror="alert(2)">'&`
    const html = renderErrorPage({ message: hostile, tail: [hostile, '</pre><b>x'], version: hostile, logPath: hostile })
    // The only <script> is the fixed page script; no injected tags survive.
    expect(html.match(/<script>/g)).toHaveLength(1)
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<b>')
    expect(html.match(/<\/pre>/g)).toHaveLength(1)
    expect(visibleText(html)).toContain(hostile)
  })

  it('loads nothing remote and allows only its own script by hash', () => {
    const html = renderErrorPage(base)
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)![1]
    const hash = createHash('sha256').update(ERROR_PAGE_SCRIPT).digest('base64')
    expect(csp).toBe(`default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'`)
    expect(html).toContain(`<script>${ERROR_PAGE_SCRIPT}</script>`)
    expect(html).not.toMatch(/\b(src|href)=/)
    expect(html).not.toMatch(/https?:\/\//)
  })
})

describe('error actions', () => {
  it('knows exactly retry, open-logs, and quit', () => {
    expect(ERROR_ACTIONS).toEqual(['retry', 'open-logs', 'quit'])
    for (const value of ['', 'Retry', 'open', 'exit', 1, null, undefined, {}, ['quit']]) {
      expect(isErrorAction(value)).toBe(false)
    }
  })

  const ok = { senderId: 7, isMainFrame: true, frameUrl: 'data:text/html;charset=utf-8,%3C!doctype' }

  it('accepts a known action from the main frame of the error page sender', () => {
    for (const action of ERROR_ACTIONS) expect(acceptErrorAction({ ...ok, action }, 7)).toBe(action)
  })

  it('rejects unknown values, other senders, subframes, non-data pages, and when no error page is shown', () => {
    expect(acceptErrorAction({ ...ok, action: 'rm -rf' }, 7)).toBeNull()
    expect(acceptErrorAction({ ...ok, action: 'quit' }, 8)).toBeNull()
    expect(acceptErrorAction({ ...ok, action: 'quit' }, null)).toBeNull()
    expect(acceptErrorAction({ ...ok, action: 'quit', isMainFrame: false }, 7)).toBeNull()
    expect(acceptErrorAction({ ...ok, action: 'quit', frameUrl: 'http://127.0.0.1:3000/' }, 7)).toBeNull()
    expect(acceptErrorAction({ ...ok, action: 'quit', frameUrl: '' }, 7)).toBeNull()
  })
})
