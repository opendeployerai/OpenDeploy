import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import { createLocalChangesService, NO_BASELINE_MESSAGE } from './local-changes'
import type { LocalProject } from './types'

// R4.6: any attempt to reach an Environment fails the test. The gateway throws on every
// method, and the CLI_Runner throws if anything spawns `sf`.
const orgCalls = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/lib/salesforce', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/salesforce')>()
  const throwingGateway = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined
        return () => {
          orgCalls.count++
          throw new Error(`Org_Gateway.${String(prop)} must not be called for local changes`)
        }
      },
    },
  )
  return {
    ...original,
    getOrgGateway: async () => {
      orgCalls.count++
      return throwingGateway
    },
  }
})
vi.mock('@/lib/salesforce/cli-runner', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/salesforce/cli-runner')>()
  return {
    ...original,
    runSf: () => {
      orgCalls.count++
      throw new Error('runSf must not be called for local changes')
    },
  }
})

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

let root: string
let storage: MemoryStorage
let project: LocalProject

async function put(rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content)
}

function service() {
  return createLocalChangesService({ storage: () => storage, mode: () => 'sample' })
}

async function saveBaseline(files: Record<string, string>): Promise<void> {
  await storage.retrieveSnapshots.save({
    projectId: project.id,
    sourceEnvId: null,
    sourceLabel: 'Dev Sandbox',
    componentIds: ['ApexClass:A'],
    files: Object.entries(files)
      .map(([p, c]) => ({ path: p, sha256: sha(c) }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
    finishedAt: '2024-01-01T00:00:00.000Z',
  })
}

beforeEach(async () => {
  orgCalls.count = 0
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-local-changes-')))
  await put('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  await put('force-app/main/default/classes/A.cls', 'class A {}')
  await put('force-app/main/default/classes/A.cls-meta.xml', '<meta/>')
  storage = new MemoryStorage()
  project = await storage.projects.create({ mode: 'sample', label: 'App', root, defaultPackageDir: 'force-app' })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  expect(orgCalls.count).toBe(0)
})

describe('getLocalChanges', () => {
  it('reports no baseline and offers a retrieve when no Retrieve_Snapshot exists (R4.3)', async () => {
    expect(await service().getLocalChanges(project.id)).toEqual({
      status: 'no_baseline',
      message: NO_BASELINE_MESSAGE,
      offerRetrieve: true,
    })
  })

  it('recomputes from the current files on every call (R4.5)', async () => {
    await saveBaseline({
      'force-app/main/default/classes/A.cls': 'class A {}',
      'force-app/main/default/classes/A.cls-meta.xml': '<meta/>',
    })
    const svc = service()

    const first = await svc.getLocalChanges(project.id)
    expect(first).toMatchObject({
      status: 'ok',
      baseline: { kind: 'retrieve_snapshot', sourceLabel: 'Dev Sandbox', finishedAt: '2024-01-01T00:00:00.000Z' },
      changes: [],
    })

    await put('force-app/main/default/classes/A.cls', 'class A { void x() {} }')
    await put('force-app/main/default/classes/B.cls', 'class B {}')
    const second = await svc.getLocalChanges(project.id)
    expect(second.status === 'ok' && second.changes).toEqual([
      {
        id: 'ApexClass:A',
        type: 'ApexClass',
        fullName: 'A',
        class: 'modified',
        files: [{ path: 'force-app/main/default/classes/A.cls', class: 'modified' }],
      },
      {
        id: 'ApexClass:B',
        type: 'ApexClass',
        fullName: 'B',
        class: 'added',
        files: [{ path: 'force-app/main/default/classes/B.cls', class: 'added' }],
      },
    ])

    await unlink(path.join(root, 'force-app/main/default/classes/B.cls'))
    await put('force-app/main/default/classes/A.cls', 'class A {}')
    const third = await svc.getLocalChanges(project.id)
    expect(third.status === 'ok' && third.changes).toEqual([])
  })

  it('computes deletions from disk and the snapshot only, with a gateway that throws if called (R4.6)', async () => {
    await saveBaseline({
      'force-app/main/default/classes/A.cls': 'class A {}',
      'force-app/main/default/classes/A.cls-meta.xml': '<meta/>',
      'force-app/main/default/classes/Gone.cls': 'class Gone {}',
    })
    const result = await service().getLocalChanges(project.id)
    expect(result.status === 'ok' && result.changes.map((c) => [c.id, c.class])).toEqual([['ApexClass:Gone', 'deleted']])
    // afterEach asserts that neither the Org_Gateway nor the CLI_Runner was touched.
  })

  it('returns not_found for an unknown id or a project of the other mode', async () => {
    expect((await service().getLocalChanges('nope')).status).toBe('not_found')
    const cli = createLocalChangesService({ storage: () => storage, mode: () => 'cli' })
    expect((await cli.getLocalChanges(project.id)).status).toBe('not_found')
  })

  it('returns unavailable when the project folder is gone', async () => {
    await saveBaseline({})
    await rm(root, { recursive: true, force: true })
    expect(await service().getLocalChanges(project.id)).toMatchObject({ status: 'unavailable', reason: 'missing_root' })
  })
})
