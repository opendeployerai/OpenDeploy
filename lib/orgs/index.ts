/**
 * Entry point for the Org_Lifecycle_Gateway: `getOrgLifecycleGateway()` returns
 * the process-wide gateway chosen by `config.orgSource`.
 *
 * This follows `getOrgGateway()` in `lib/salesforce/index.ts`. Each
 * implementation is loaded with a dynamic `import()` inside its branch, so in
 * `sample` mode `cli-gateway.ts`, the CLI_Runner, and `node:child_process` are
 * never loaded (Req 15.1). That is why the getter is async. The CLI
 * implementation runs every command through `runSf` (Req 14.1).
 */

import { getConfig } from '../config'
import type { OrgLifecycleGateway } from './gateway'

export * from './gateway'

/** Stored on globalThis so Next.js dev reloads and separate route bundles share one gateway. */
const GATEWAY_KEY = Symbol.for('opendeploy.orgLifecycleGateway')

type GatewayHolder = { [GATEWAY_KEY]?: Promise<OrgLifecycleGateway> }

const holder = globalThis as GatewayHolder

async function createOrgLifecycleGateway(): Promise<OrgLifecycleGateway> {
  if (getConfig().orgSource === 'sample') {
    const { SampleLifecycleGateway } = await import('./sample-gateway')
    return new SampleLifecycleGateway()
  }
  const { CliLifecycleGateway } = await import('./cli-gateway')
  return new CliLifecycleGateway()
}

/**
 * The process-wide Org_Lifecycle_Gateway. The mode is fixed for the server's
 * lifetime; concurrent first calls share one creation.
 */
export function getOrgLifecycleGateway(): Promise<OrgLifecycleGateway> {
  let pending = holder[GATEWAY_KEY]
  if (!pending) {
    pending = createOrgLifecycleGateway()
    holder[GATEWAY_KEY] = pending
    // A failed load must not be cached forever.
    pending.catch(() => {
      if (holder[GATEWAY_KEY] === pending) delete holder[GATEWAY_KEY]
    })
  }
  return pending
}

/** Test hook: make `getOrgLifecycleGateway()` return `gateway`, or pass null to forget the singleton. */
export function setOrgLifecycleGatewayForTests(gateway: OrgLifecycleGateway | null): void {
  if (gateway === null) delete holder[GATEWAY_KEY]
  else holder[GATEWAY_KEY] = Promise.resolve(gateway)
}

/** Test hook: forget the singleton so the next `getOrgLifecycleGateway()` re-reads the config. */
export function resetOrgLifecycleGatewayForTests(): void {
  setOrgLifecycleGatewayForTests(null)
}
