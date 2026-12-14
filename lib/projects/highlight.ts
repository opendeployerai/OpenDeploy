/**
 * Server-side syntax highlighting for the Source_Viewer (R5.5).
 *
 * One Shiki highlighter per process, created on first use, with the JavaScript regex engine
 * (no WASM), only the grammars `languageForPath` can return, and the `github-light` theme.
 * Shiki escapes the file text, so the HTML can be rendered as is.
 */
import type { HighlighterCore, ShikiTransformer } from 'shiki/core'
import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import type { SourceLanguage } from './files'

export const HIGHLIGHT_THEME = 'github-light'

let highlighterPromise: Promise<HighlighterCore> | null = null

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      engine: createJavaScriptRegexEngine(),
      themes: [import('shiki/themes/github-light.mjs')],
      langs: [
        import('shiki/langs/apex.mjs'),
        import('shiki/langs/html.mjs'),
        import('shiki/langs/xml.mjs'),
        import('shiki/langs/javascript.mjs'),
        import('shiki/langs/typescript.mjs'),
        import('shiki/langs/css.mjs'),
        import('shiki/langs/json.mjs'),
        import('shiki/langs/yaml.mjs'),
        import('shiki/langs/markdown.mjs'),
      ],
    }).catch((error: unknown) => {
      // Let a later call retry instead of caching the failure.
      highlighterPromise = null
      throw error
    })
  }
  return highlighterPromise
}

/** Prepends a non-selectable line number to every line and tags it with `data-line`. */
const lineNumbers: ShikiTransformer = {
  name: 'opendeploy:line-numbers',
  pre(node) {
    this.addClassToHast(node, 'has-line-numbers')
  },
  line(node, line) {
    node.properties['data-line'] = line
    node.children.unshift({
      type: 'element',
      tagName: 'span',
      properties: { class: 'line-number', 'aria-hidden': 'true' },
      children: [{ type: 'text', value: String(line) }],
    })
  },
}

/**
 * Highlighted HTML for `text` with line numbers (R5.5). `text` (plain) and any language the
 * highlighter does not know are rendered unstyled but still escaped.
 */
export async function highlight(text: string, lang: SourceLanguage): Promise<string> {
  const highlighter = await getHighlighter()
  const known = lang !== 'text' && highlighter.getLoadedLanguages().includes(lang)
  return highlighter.codeToHtml(text, {
    lang: known ? lang : 'text',
    theme: HIGHLIGHT_THEME,
    transformers: [lineNumbers],
  })
}
