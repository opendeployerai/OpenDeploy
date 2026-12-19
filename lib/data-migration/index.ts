/**
 * Entry point for the DataGateway: `getDataGateway()` returns the process-wide
 * gateway chosen by `config.orgSource`.
 *
 * This follows `getOrgGateway()` in `lib/salesforce/index.ts`. `gateway.ts`
 * holds only types; the selector lives here. Each implementation is loaded
 * with a dynamic `import()` inside its branch, so in `sample` mode
 * `cli-data-gateway.ts`, the CLI_Runner, and `node:child_process` are never
 * loaded (R17.1). That is why the getter is async. The CLI implementation runs
 * every command through `runSf` (R13.12).
 */

import { getConfig } from '../config'
import type { DataGateway } from './gateway'

export * from './gateway'

/** Stored on globalThis so Next.js dev reloads and separate route bundles share one gateway. */
const GATEWAY_KEY = Symbol.for('opendeploy.dataGateway')

type GatewayHolder = { [GATEWAY_KEY]?: Promise<DataGateway> }

const holder = globalThis as GatewayHolder

async function createDataGateway(): Promise<DataGateway> {
  if (getConfig().orgSource === 'sample') {
    const [{ SampleDataGateway }, { getOrgDetailService }] = await Promise.all([
      import('./sample-data-gateway'),
      import('../org-details/service'),
    ])
    // The process-wide service: its rows use mode 'sample' while config.orgSource is sample (R1.8, R10.4).
    return new SampleDataGateway({ orgDetails: getOrgDetailService() })
  }
  const { CliDataGateway } = await import('./cli-data-gateway')
  return new CliDataGateway()
}

/**
 * The process-wide DataGateway. The mode is fixed for the server's lifetime;
 * concurrent first calls share one creation.
 */
export function getDataGateway(): Promise<DataGateway> {
  let pending = holder[GATEWAY_KEY]
  if (!pending) {
    pending = createDataGateway()
    holder[GATEWAY_KEY] = pending
    // A failed load must not be cached forever.
    pending.catch(() => {
      if (holder[GATEWAY_KEY] === pending) delete holder[GATEWAY_KEY]
    })
  }
  return pending
}

/** Test hook: make `getDataGateway()` return `gateway`, or pass null to forget the singleton. */
export function setDataGatewayForTests(gateway: DataGateway | null): void {
  if (gateway === null) delete holder[GATEWAY_KEY]
  else holder[GATEWAY_KEY] = Promise.resolve(gateway)
}

/** Test hook: forget the singleton so the next `getDataGateway()` re-reads the config. */
export function resetDataGatewayForTests(): void {
  setDataGatewayForTests(null)
}
