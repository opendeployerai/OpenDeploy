/**
 * Environment for the standalone Next.js Server_Process, shared by the
 * Start_Command (`cli/start.ts`) and the Desktop_Shell (R3.11, R5.7).
 *
 * The parent environment is copied as-is so `OPENDEPLOY_*` and `PATH` reach
 * the server unchanged, along with the Windows variables child tools need
 * (`SystemRoot`, `TEMP`, ...). On Windows `PATH` is often keyed `Path`; the
 * original key casing is kept. Only `HOSTNAME` and `PORT` are replaced, which
 * the standalone `server.js` reads to bind to 127.0.0.1 on the chosen port.
 */
export type Env = Record<string, string | undefined>

const OVERRIDDEN = new Set(['hostname', 'port'])

export function buildChildEnv(parentEnv: Env, port: number): Env {
  const env: Env = {}
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue
    // Windows env names are case-insensitive: drop `Port`/`hostname` variants
    // so the child cannot see two conflicting values.
    if (OVERRIDDEN.has(key.toLowerCase())) continue
    env[key] = value
  }
  env.HOSTNAME = '127.0.0.1'
  env.PORT = String(port)
  return env
}
