/**
 * Entry point for the Org_Gateway: `getOrgGateway()` returns the process-wide
 * gateway chosen by `config.orgSource` (Req 5.1).
 *
 * Why this lives here and not in `gateway.ts`: `gateway.ts` holds only the
 * interface and types, and `cli-gateway.ts` imports it at runtime (for
 * `OrgGatewayError`). Keeping the selector in a separate module avoids that
 * import cycle and keeps `gateway.ts` free of any runtime import of CLI code.
 *
 * Each implementation is loaded with a dynamic `import()` inside its branch,
 * so in `sample` mode `cli-gateway.ts`, `cli-runner.ts`, and
 * `node:child_process` are never loaded (Req 5.2). That is also why
 * `getOrgGateway()` is async.
 */

import { getConfig } from '../config'
import type { OrgGateway } from './gateway'

export * from './gateway'

/** Stored on globalThis so Next.js dev reloads and separate route bundles share one gateway. */
const GATEWAY_KEY = Symbol.for('opendeploy.orgGateway')

type GatewayHolder = { [GATEWAY_KEY]?: Promise<OrgGateway> }

const holder = globalThis as GatewayHolder

async function createOrgGateway(): Promise<OrgGateway> {
  if (getConfig().orgSource === 'sample') {
    const { SampleOrgGateway } = await import('./sample-gateway')
    return new SampleOrgGateway()
  }
  const { CliOrgGateway } = await import('./cli-gateway')
  return new CliOrgGateway()
}

/**
 * The process-wide Org_Gateway. The mode is fixed for the server's lifetime;
 * concurrent first calls share one creation.
 */
export function getOrgGateway(): Promise<OrgGateway> {
  let pending = holder[GATEWAY_KEY]
  if (!pending) {
    pending = createOrgGateway()
    holder[GATEWAY_KEY] = pending
    // A failed load must not be cached forever.
    pending.catch(() => {
      if (holder[GATEWAY_KEY] === pending) delete holder[GATEWAY_KEY]
    })
  }
  return pending
}

/** Test hook: make `getOrgGateway()` return `gateway`, or pass null to forget the singleton. */
export function setOrgGatewayForTests(gateway: OrgGateway | null): void {
  if (gateway === null) delete holder[GATEWAY_KEY]
  else holder[GATEWAY_KEY] = Promise.resolve(gateway)
}

/** Test hook: forget the singleton so the next `getOrgGateway()` re-reads the config. */
export function resetOrgGatewayForTests(): void {
  setOrgGatewayForTests(null)
}
