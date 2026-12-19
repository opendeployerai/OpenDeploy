import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CliDataGateway } from '../data-migration/cli-data-gateway'
import { createOrgRegistry } from '../environments/registry'
import { CliLifecycleGateway } from '../orgs/cli-gateway'
import { UnknownOrgError } from '../salesforce/args'
import { readCliOrgList } from '../salesforce/cli-gateway'
import type { CliCommand, CliResult } from '../salesforce/cli-runner'
import { OrgGatewayError, type AuthorizedOrg, type OrgGateway } from '../salesforce/gateway'
import { MemoryStorage } from '../storage/memory'
import { getOrgList, resolveKnownOrg } from './org-list'
import { createOrgDetailService, type OrgDetailService } from './service'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')

function org(username: string, alias: string | null = null): AuthorizedOrg {
  return {
    username,
    alias,
    orgId: null,
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
  }
}

let storage: MemoryStorage
let service: OrgDetailService

beforeEach(() => {
  storage = new MemoryStorage()
  service = createOrgDetailService({ store: storage.orgDetails, mode: () => 'cli', now: () => new Date(T0) })
})

describe('getOrgList', () => {
  it('reads once and serves the Stored_Copy afterwards (R8.2)', async () => {
    const load = vi.fn(async () => [org('a@example.com', 'a')])
    const first = await getOrgList(load, { service })
    const second = await getOrgList(load, { service })
    expect(first.value).toEqual(second.value)
    expect(load).toHaveBeenCalledTimes(1)
    await getOrgList(load, { service, refresh: true })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('rethrows the loader error when a refresh fails with a Stored_Copy', async () => {
    await getOrgList(async () => [org('a@example.com')], { service })
    const failure = new OrgGatewayError({ kind: 'timeout', name: 'Timeout', message: 'timed out' })
    await expect(
      getOrgList(async () => {
        throw failure
      }, { service, refresh: true }),
    ).rejects.toBe(failure)
  })

  it('stores the instanceApiVersion with the org', async () => {
    await getOrgList(async () => [{ ...org('a@example.com'), instanceApiVersion: '62.0' }], { service })
    const row = await storage.orgDetails.get('cli', 'org_list', '', '')
    expect(JSON.parse(row!.payload)[0].instanceApiVersion).toBe('62.0')
  })
})

describe('resolveKnownOrg', () => {
  it('returns the given name and the username for an alias in the copy, without a read', async () => {
    const load = vi.fn(async () => [org('a@example.com', 'a')])
    await getOrgList(load, { service })
    expect(await resolveKnownOrg('a', load, { service })).toEqual({ target: 'a', username: 'a@example.com' })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('refreshes once for a name missing from the copy, then reports it unknown (R8.4)', async () => {
    const orgs = [org('a@example.com')]
    const load = vi.fn(async () => orgs.map((o) => ({ ...o })))
    await getOrgList(load, { service })
    orgs.push(org('new@example.com', 'new'))
    expect(await resolveKnownOrg('new', load, { service })).toEqual({ target: 'new', username: 'new@example.com' })
    expect(load).toHaveBeenCalledTimes(2)
    await expect(resolveKnownOrg('nobody', load, { service })).rejects.toBeInstanceOf(UnknownOrgError)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('reads only once when there is no Stored_Copy', async () => {
    const load = vi.fn(async () => [org('a@example.com')])
    await expect(resolveKnownOrg('nobody', load, { service })).rejects.toBeInstanceOf(UnknownOrgError)
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('one Org_List for the registry, the org lifecycle gateway, and the data gateway (R8.1)', () => {
  let dataDir: string

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'od-org-list-'))
  })

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true })
  })

  it('runs `sf org list` once for all three', async () => {
    const commands: string[] = []
    const run = async <T,>(command: CliCommand): Promise<CliResult<T>> => {
      commands.push(command.args.join(' '))
      if (command.args[0] === 'org' && command.args[1] === 'list' && command.args.length === 2) {
        return { ok: true, warnings: [], result: { nonScratchOrgs: [{ username: 'hub@example.com', alias: 'hub', connectedStatus: 'Connected' }] } as T }
      }
      if (command.args.join(' ').startsWith('org list limits')) {
        return {
          ok: true,
          warnings: [],
          result: [
            { name: 'ActiveScratchOrgs', max: 3, remaining: 3 },
            { name: 'DailyScratchOrgs', max: 6, remaining: 6 },
          ] as T,
        }
      }
      if (command.args[0] === 'data' && command.args[1] === 'query') {
        return { ok: true, warnings: [], result: { totalSize: 0, records: [{ Id: '005000000000001AAA' }] } as T }
      }
      return { ok: false, error: { kind: 'command_failed', name: 'Unexpected', message: command.args.join(' ') } }
    }
    const registry = createOrgRegistry({
      storage: () => storage,
      gateway: async () => ({ mode: 'cli', listOrgs: () => readCliOrgList(run) }) as unknown as OrgGateway,
      orgDetails: () => service,
    })
    const lifecycle = new CliLifecycleGateway({ run, orgDetails: service })
    const data = new CliDataGateway({ run, dataDir, orgDetails: service })

    expect((await registry.listOrgs()).orgs.map((o) => o.username)).toEqual(['hub@example.com'])
    await lifecycle.readQuota('hub')
    await data.userId('hub', 'hub@example.com')

    expect(commands.filter((c) => c === 'org list')).toHaveLength(1)
  })
})
