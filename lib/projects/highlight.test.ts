import { describe, expect, it } from 'vitest'
import { highlight } from './highlight'

const countLines = (html: string) => html.match(/class="line-number"/g)?.length ?? 0

describe('highlight', () => {
  it('escapes HTML in file content', async () => {
    const html = await highlight('<script>alert("x")</script>\n<b onclick="evil()">hi</b>', 'html')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<b ')
    expect(html).toContain('&#x3C;')
    expect(html).toContain('script')
  })

  it('escapes plain text too', async () => {
    const html = await highlight('a <script>alert(1)</script> & b', 'text')
    expect(html).not.toContain('<script')
    expect(html).toContain('&#x26;')
    expect(countLines(html)).toBe(1)
  })

  it('highlights Apex with one line number per line', async () => {
    const source = 'public class Foo {\n  public Integer x = 1;\n}'
    const html = await highlight(source, 'apex')
    expect(html).toMatch(/^<pre class="shiki github-light has-line-numbers"/)
    expect(countLines(html)).toBe(3)
    expect(html).toContain('data-line="3"')
    // Keywords get their own colored token.
    expect(html).toMatch(/<span style="color:#[0-9A-Fa-f]{6}">public<\/span>/)
  })

  it('loads every grammar languageForPath can return', async () => {
    for (const lang of ['apex', 'html', 'xml', 'javascript', 'typescript', 'css', 'json', 'yaml', 'markdown'] as const) {
      const html = await highlight('x', lang)
      expect(html).toContain('class="line-number"')
    }
  })
})
