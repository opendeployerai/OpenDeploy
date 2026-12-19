/**
 * Property 7: Retrieving touches only the retrieved components' files.
 *
 * For all starting file trees and sets of retrieved component ids, after a retrieve every file on
 * disk that does not belong to one of the retrieved components has an unchanged sha256, and the
 * retrieve adds no file outside those components. Runs with the SampleOrgGateway, which writes
 * into the default Package_Directory without starting a CLI process (R16.4).
 *
 * **Validates: Requirements 3.7**
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Environment } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { createProjectRetrieveService } from './retrieve'

const PACKAGE_DIRS = [
  { path: 'force-app', default: true },
  { path: 'other-app', default: false },
]
const DEV_USER = 'sample-dev@opendeploy.sample'
const WINDOWS_RESERVED = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com3', 'com4', 'lpt1', 'lpt2', 'lpt3'])

let tmp: string
let storage: MemoryStorage
let gateway: SampleOrgGateway
let dev: Environment
/** Dev's non-deleted component ids. */
let devIds: string[]
/** Root-relative files each component writes into `force-app`, found by retrieving all of them once. */
let filesById: Map<string, string[]>

const now = () => new Date('2026-05-04T12:00:00.000Z')

async function put(root: string, rel: string, content: string): Promise<void> {
  const abs = path.join(root, ...rel.split('/'))
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content, 'utf8')
}

/** sha256 of every file under `root`, keyed by root-relative path. */
async function hashTree(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const abs = path.join(entry.parentPath, entry.name)
    const rel = path.relative(root, abs).split(path.sep).join('/')
    out.set(rel, createHash('sha256').update(await readFile(abs)).digest('hex'))
  }
  return out
}

beforeAll(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-retrieve-prop-')))
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new SampleOrgGateway({ now: () => now().getTime() })
  setOrgGatewayForTests(gateway)
  setOrgDetailServiceForTests()
  dev = await storage.environments.create({
    username: DEV_USER,
    alias: 'sample-dev',
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  const listing = await gateway.listChanges(DEV_USER, { windowDays: 30, now: now() })
  devIds = listing.changes.filter((c) => c.kind !== 'deleted').map((c) => c.id)

  // Which files belong to which component, independent of the service under test.
  const scratch = path.join(tmp, 'scratch')
  await mkdir(scratch, { recursive: true })
  const all = await gateway.retrieveToProject({
    org: DEV_USER,
    projectRoot: scratch,
    defaultPackageDir: 'force-app',
    selection: { kind: 'changes', changeIds: devIds },
  })
  expect(all.problems).toEqual([])
  filesById = new Map()
  for (const file of all.files) filesById.set(file.changeId, [...(filesById.get(file.changeId) ?? []), file.fileName])
  expect(devIds.length).toBeGreaterThan(1)
})

afterAll(async () => {
  resetStorageForTests()
  resetOrgGatewayForTests()
  await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

// Lowercase segments with no dot: they never collide with component files (which have extensions)
// and random files (which end in `.txt`) are never a folder prefix of another path.
const segment = fc.stringMatching(/^[a-z]{1,6}$/).filter((s) => !WINDOWS_RESERVED.has(s))
const randomFile = fc
  .record({
    base: fc.constantFrom('', 'force-app', 'other-app', 'force-app/main/default', 'force-app/main/default/classes', 'scripts'),
    dirs: fc.array(segment, { maxLength: 2 }),
    name: segment,
  })
  .map(({ base, dirs, name }) => [base, ...dirs, `${name}.txt`].filter((s) => s !== '').join('/'))

const scenario = fc
  .record({
    randomFiles: fc.uniqueArray(fc.tuple(randomFile, fc.string({ maxLength: 40 })), { maxLength: 12, selector: ([p]) => p }),
    /** Components whose files already exist locally, with local content (selected or not). */
    existing: fc.array(fc.tuple(fc.nat(), fc.string({ maxLength: 40 })), { maxLength: 6 }),
    /** Indexes into `devIds` (taken modulo its length) of the components to retrieve. */
    selected: fc.array(fc.nat(), { minLength: 1, maxLength: 6 }),
  })

describe('Property 7: retrieving touches only the retrieved components files', () => {
  it('leaves every other file unchanged and adds only the retrieved components files', async () => {
    let run = 0
    await fc.assert(
      fc.asyncProperty(scenario, async ({ randomFiles, existing, selected }) => {
        const root = path.join(tmp, `p${run}`)
        const dataDir = path.join(tmp, `d${run}`)
        run += 1
        await mkdir(root, { recursive: true })
        await mkdir(dataDir, { recursive: true })
        try {
          await put(root, 'sfdx-project.json', JSON.stringify({ packageDirectories: PACKAGE_DIRS }))
          await put(root, 'other-app/main/default/classes/Other.cls', 'class Other {}')
          for (const [rel, content] of randomFiles) await put(root, rel, content)
          for (const [index, content] of existing) {
            for (const rel of filesById.get(devIds[index % devIds.length]) ?? []) await put(root, rel, content)
          }

          const ids = [...new Set(selected.map((i) => devIds[i % devIds.length]))]
          const owned = new Set(ids.flatMap((id) => filesById.get(id) ?? []))
          const before = await hashTree(root)

          const project = await storage.projects.create({ mode: 'sample', label: `P${run}`, root, defaultPackageDir: 'force-app' })
          const orgRegistry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => now().getTime() })
          const svc = createProjectRetrieveService({
            storage: () => storage,
            gateway: async () => gateway,
            orgRegistry: () => orgRegistry,
            mode: () => 'sample',
            now,
            dataDir: () => dataDir,
            jobs: new Map(),
          })
          const started = await svc.start({ projectId: project.id, sourceEnvId: dev.id, selection: { kind: 'changes', changeIds: ids } })
          if (!started.ok) throw new Error(`${started.reason}: ${started.message}`)
          const job = await started.done
          expect(job.status).toBe('succeeded')
          expect(job.componentIds).toEqual([...ids].sort())

          const after = await hashTree(root)
          for (const [rel, sha] of before) {
            if (!owned.has(rel)) expect({ rel, sha: after.get(rel) }).toEqual({ rel, sha })
          }
          for (const rel of after.keys()) {
            if (!before.has(rel)) expect(owned.has(rel), `unexpected new file ${rel}`).toBe(true)
          }
          for (const rel of job.files) {
            expect(owned.has(rel), `reported file ${rel}`).toBe(true)
            expect(rel.startsWith('force-app/')).toBe(true)
          }
        } finally {
          await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
          await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
        }
      }),
      { numRuns: 100 },
    )
    // 100 runs of real file I/O: ~10 s alone, but over 180 s under full-suite load on Windows.
  }, 600_000)
})
