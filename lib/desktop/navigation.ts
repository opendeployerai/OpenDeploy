/**
 * App_Window navigation policy (R6.3, R6.4, R6.5). Pure, so it runs without Electron.
 *
 * - Same origin as the Server_Origin: load in place ('in-app').
 * - Another origin over http: or https:: open in the default browser ('external').
 * - Any other scheme, or a URL that cannot be parsed: block.
 */

export type NavigationKind = 'in-app' | 'external' | 'block'

function originOf(value: string): string | null {
  try {
    const parsed = new URL(value)
    return parsed.origin === 'null' ? null : parsed.origin
  } catch {
    return null
  }
}

export function classifyNavigation(url: string, serverOrigin: string): NavigationKind {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return 'block'
  }
  const server = originOf(serverOrigin)
  if (server !== null && target.origin !== 'null' && target.origin === server) return 'in-app'
  if (target.protocol === 'http:' || target.protocol === 'https:') return 'external'
  return 'block'
}
