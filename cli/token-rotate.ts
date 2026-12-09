// `opendeploy mcp token rotate` (R3.4): opens storage, replaces the MCP_Token
// hash, prints the new token once on stdout, and closes storage. Only the
// token goes to stdout, so `opendeploy mcp token rotate > file` captures it
// alone; the notice goes to stderr.

import { closeStorage, getStorage } from '../lib/storage'
import type { Storage } from '../lib/storage/types'
import { createTokenService, type RandomBytes } from '../mcp/http/token'

export type TokenRotateDeps = {
  /** Opens the Local_Database selected by lib/config (OPENDEPLOY_DATA_DIR). */
  openStorage?: () => Pick<Storage, 'mcpToken'>
  closeStorage?: () => void
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  randomBytes?: RandomBytes
  now?: () => Date
}

export async function runTokenRotate(deps: TokenRotateDeps = {}): Promise<number> {
  const open = deps.openStorage ?? getStorage
  const close = deps.closeStorage ?? closeStorage
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text))
  const stderr = deps.stderr ?? ((text: string) => void process.stderr.write(text))

  try {
    const service = createTokenService({ storage: open(), randomBytes: deps.randomBytes, now: deps.now })
    const { token } = await service.rotate()
    stdout(`${token}\n`)
    stderr(
      'Replaced the MCP token. The previous token no longer works. ' +
        'This is the only time the new token is shown; copy it into your MCP client now.\n',
    )
    return 0
  } finally {
    close()
  }
}
