import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getDeploymentService } from '@/lib/deployments/service'
import { getOrgRegistry } from '@/lib/environments/registry'
import { listBranches } from '@/lib/git/repo'
import { getProjectRegistry } from '@/lib/projects/registry'
import { getStoryService } from '@/lib/pipeline/stories'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { resetServiceAvailabilityForTests, setServiceAvailabilityForTests } from './availability'
import { getMcpServices, resetMcpServicesForTests } from './services'

let storage: MemoryStorage

beforeEach(() => {
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetMcpServicesForTests()
})

afterEach(() => {
  resetServiceAvailabilityForTests()
  resetMcpServicesForTests()
  resetStorageForTests()
})

describe('getMcpServices (R4.1)', () => {
  it('holds the same process-wide domain services and storage as the Web_App', () => {
    const services = getMcpServices()
    expect(services.deployments).toBe(getDeploymentService())
    expect(services.registry).toBe(getOrgRegistry())
    expect(services.projects).toBe(getProjectRegistry())
    expect(services.stories).toBe(getStoryService())
    expect(services.repo.listBranches).toBe(listBranches)
    expect(services.storage).toBe(storage)
    expect(services.pipelines).not.toBeNull()
    expect(services.promotions).not.toBeNull()
    expect(typeof services.approvals.request).toBe('function')
    expect(typeof services.jobs.start).toBe('function')
    expect(typeof services.finder.listChanges).toBe('function')
    expect(services.clock.now()).toBeInstanceOf(Date)
  })

  it('builds the services once per process', () => {
    expect(getMcpServices().runs).toBe(getMcpServices().runs)
  })

  it('leaves a missing area null on the next call (R17.5)', () => {
    setServiceAvailabilityForTests({ projects: false })
    let services = getMcpServices()
    expect(services.projects).toBeNull()
    expect(services.stories).not.toBeNull()

    setServiceAvailabilityForTests({ projects: true, pipeline: false })
    services = getMcpServices()
    expect(services.projects).not.toBeNull()
    expect(services.stories).toBeNull()
    expect(services.pipelines).toBeNull()
    expect(services.promotions).toBeNull()
    // Areas outside the gate stay wired.
    expect(services.deployments).toBe(getDeploymentService())
    expect(typeof services.repo.commit).toBe('function')
  })
})
