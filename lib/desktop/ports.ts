/**
 * Port helpers for the Start_Command (R3.7) and the Desktop_Shell (R5.3, R5.4).
 *
 * - `isPortFree` tries to bind the port on the given host and releases it at once.
 * - `getFreePort` asks the operating system for a free port (bind to port 0).
 * - `isPortInUseOutput` recognizes the Node `EADDRINUSE` error in the Server_Process
 *   error output, which covers the race where the port was taken between the
 *   pre-check and the server's own `listen`.
 *
 * Only `node:net` is used, so the module is safe to bundle into the CLI and to
 * load from the Electron main process.
 */

import { createServer } from 'node:net'

export const LOOPBACK_HOST = '127.0.0.1'

/** True when `port` can be bound on `host` right now. */
export function isPortFree(port: number, host: string = LOOPBACK_HOST): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true))
    })
  })
}

/** A port on `host` that the operating system reports as free. */
export function getFreePort(host: string = LOOPBACK_HOST): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen({ port: 0, host, exclusive: true }, () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('No free port was assigned.'))))
    })
  })
}

/** True when the output contains Node's "address already in use" error. */
export function isPortInUseOutput(text: string): boolean {
  return /\bEADDRINUSE\b/.test(text)
}
