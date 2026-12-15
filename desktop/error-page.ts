/**
 * Startup_Error_Window page (R7.1, R7.2, R7.6, design section 5).
 *
 * A static HTML page with no remote content. Every value from the server or
 * the file system (message, error output, version, log path) is HTML-escaped.
 * The only script is the fixed `ERROR_PAGE_SCRIPT`, allowed by its SHA-256 hash
 * in the page's Content-Security-Policy; it forwards button clicks to
 * `window.opendeployDesktop.errorAction`, which the preload exposes on `data:`
 * pages only.
 */
import { createHash } from 'node:crypto'
import { STARTUP_ERROR_TAIL_LINES } from '../lib/desktop/log-tail'

export interface ErrorPageInput {
  /** Heading, e.g. "OpenDeployer could not start". */
  heading?: string
  /** One-sentence explanation (`describeFailure`). */
  message: string
  /** Last lines of the Server_Process error output; only the last 50 are shown (R7.1). */
  tail: readonly string[]
  /** Desktop_App version (R7.6). */
  version: string
  /** Server_Log path (R7.6). */
  logPath: string
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!)
}

/** Forwards clicks on `button[data-action]` to the preload API. */
export const ERROR_PAGE_SCRIPT =
  "document.addEventListener('click',function(e){" +
  "var b=e.target&&e.target.closest?e.target.closest('button[data-action]'):null;" +
  'var d=window.opendeployDesktop;' +
  "if(b&&d&&typeof d.errorAction==='function'){d.errorAction(b.getAttribute('data-action'))}" +
  '});'

export function scriptHash(script: string): string {
  return `sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}`
}

export const DEFAULT_ERROR_HEADING = 'OpenDeployer could not start'

export function renderErrorPage(input: ErrorPageInput): string {
  const heading = escapeHtml(input.heading ?? DEFAULT_ERROR_HEADING)
  const lines = input.tail.slice(-STARTUP_ERROR_TAIL_LINES)
  const output =
    lines.length > 0
      ? `<pre aria-label="Server error output">${escapeHtml(lines.join('\n'))}</pre>`
      : '<p class="muted">The server wrote no error output.</p>'
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src '${scriptHash(ERROR_PAGE_SCRIPT)}'`
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<title>OpenDeployer</title>`,
    '<style>',
    'html,body{margin:0;font-family:"Segoe UI",system-ui,sans-serif;background:#0f172a;color:#e2e8f0;}',
    'main{padding:24px 28px;display:flex;flex-direction:column;gap:14px;}',
    'h1{margin:0;font-size:20px;font-weight:600;}',
    'p{margin:0;font-size:14px;line-height:1.5;}',
    '.muted{color:#94a3b8;font-size:13px;}',
    'h2{margin:6px 0 0;font-size:13px;font-weight:600;color:#cbd5e1;}',
    'pre{margin:0;max-height:300px;overflow:auto;padding:10px 12px;background:#020617;border:1px solid #1e293b;',
    'border-radius:6px;font:12px/1.45 Consolas,"Cascadia Mono",monospace;white-space:pre-wrap;word-break:break-word;}',
    'dl{margin:0;display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;font-size:13px;}',
    'dt{color:#94a3b8;}dd{margin:0;word-break:break-all;user-select:text;}',
    '.actions{display:flex;gap:10px;margin-top:6px;}',
    'button{font:inherit;font-size:13px;padding:7px 16px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;cursor:pointer;}',
    'button:hover{background:#273449;}button.primary{background:#0284c7;border-color:#0284c7;color:#fff;}',
    'button.primary:hover{background:#0369a1;}',
    '</style></head><body><main>',
    `<h1>${heading}</h1>`,
    `<p>${escapeHtml(input.message)}</p>`,
    `<h2>Server output (last ${STARTUP_ERROR_TAIL_LINES} lines)</h2>`,
    output,
    '<dl>',
    `<dt>Version</dt><dd>${escapeHtml(input.version)}</dd>`,
    `<dt>Server log</dt><dd>${escapeHtml(input.logPath)}</dd>`,
    '</dl>',
    '<div class="actions">',
    '<button type="button" class="primary" data-action="retry">Retry</button>',
    '<button type="button" data-action="open-logs">Open Logs Folder</button>',
    '<button type="button" data-action="quit">Quit</button>',
    '</div></main>',
    `<script>${ERROR_PAGE_SCRIPT}</script>`,
    '</body></html>',
  ].join('')
}
