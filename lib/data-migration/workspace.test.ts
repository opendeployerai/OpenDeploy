import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  assertInWorkspace,
  cleanupAtFinalStatus,
  comparisonsRoot,
  comparisonWorkspace,
  createWorkspaceWriteStream,
  ensureWorkspace,
  isWorkspaceName,
  migrationsRoot,
  migrationWorkspace,
  sweepWorkspaces,
  WorkspacePathError,
  writeWorkspaceFile,
} from './workspace'

const RUN_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const OTHER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const DAY = 24 * 60 * 60 * 1000
const posix = process.platform !== 'win32'

let dataDir: string

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-workspace-'))
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

async function setAge(p: string, ageMs: number): Promise<void> {
  const when = new Date(Date.now() - ageMs)
  await utimes(p, when, when)
}

/** Creates a symlink, or returns false where the OS does not allow it (Windows without privilege). */
async function tryLink(target: string, link: string, type: 'dir' | 'file'): Promise<boolean> {
  try {
    await symlink(target, link, type === 'dir' && !posix ? 'junction' : type)
    return true
  } catch {
    return false
  }
}

describe('workspace names and roots', () => {
  it('builds folders under the migrations and comparisons roots', () => {
    expect(migrationWorkspace(RUN_ID, dataDir).dir).toBe(path.join(path.resolve(dataDir), 'migrations', RUN_ID))
    expect(comparisonWorkspace(RUN_ID, dataDir).dir).toBe(path.join(path.resolve(dataDir), 'comparisons', RUN_ID))
    expect(migrationsRoot(dataDir)).toBe(path.join(path.resolve(dataDir), 'migrations'))
    expect(comparisonsRoot(dataDir)).toBe(path.join(path.resolve(dataDir), 'comparisons'))
  })

  it('refuses names that are not UUIDs', () => {
    for (const bad of ['', '..', 'abc', `${RUN_ID}/..`, `../${RUN_ID}`]) {
      expect(isWorkspaceName(bad)).toBe(false)
      expect(() => migrationWorkspace(bad, dataDir)).toThrow(WorkspacePathError)
    }
  })
})

describe('assertInWorkspace', () => {
  it('accepts the folder and paths inside it, including ones that do not exist yet', async () => {
    const ws = migrationWorkspace(RUN_ID, dataDir)
    const dir = await ensureWorkspace(ws, 'export')
    expect(await assertInWorkspace(ws, ws.dir)).toBe(dir)
    expect(await assertInWorkspace(ws, 'export/Account.csv')).toBe(path.join(dir, 'export', 'Account.csv'))
    expect(await assertInWorkspace(ws, 'missing/../errors/x.csv')).toBe(path.join(dir, 'errors', 'x.csv'))
    expect(await assertInWorkspace(ws, '..name')).toBe(path.join(dir, '..name'))
  })

  it('refuses paths outside the folder', async () => {
    const ws = migrationWorkspace(RUN_ID, dataDir)
    await ensureWorkspace(ws)
    const outside = ['..', `../${OTHER_ID}/a.csv`, path.join(dataDir, 'other.csv'), path.parse(dataDir).root, '']
    if (!posix) outside.push('C:file.csv', 'D:\\x.csv')
    for (const p of outside) {
      await expect(assertInWorkspace(ws, p)).rejects.toThrow(WorkspacePathError)
    }
  })

  it('refuses a link that points outside the folder', async () => {
    const ws = migrationWorkspace(RUN_ID, dataDir)
    const dir = await ensureWorkspace(ws)
    const outside = path.join(dataDir, 'outside')
    await mkdir(outside)
    if (!(await tryLink(outside, path.join(dir, 'link'), 'dir'))) return
    await expect(assertInWorkspace(ws, 'link/a.csv')).rejects.toThrow(WorkspacePathError)
  })

  it('refuses a workspace folder that is itself a link out of its root', async () => {
    const ws = comparisonWorkspace(RUN_ID, dataDir)
    const outside = path.join(dataDir, 'elsewhere')
    await mkdir(outside)
    await mkdir(ws.root, { recursive: true })
    if (!(await tryLink(outside, ws.dir, 'dir'))) return
    await expect(assertInWorkspace(ws, 'a.csv')).rejects.toThrow(WorkspacePathError)
  })
})

describe('file modes', () => {
  it.skipIf(!posix)('creates folders with 0700 and files with 0600', async () => {
    const ws = migrationWorkspace(RUN_ID, dataDir)
    await ensureWorkspace(ws, 'export')
    const file = await writeWorkspaceFile(ws, 'errors/Account.csv', 'Id,error\n')
    const { path: streamed, stream } = await createWorkspaceWriteStream(ws, 'transformed/Account.csv')
    await new Promise<void>((resolve) => stream.end('x', () => resolve()))
    expect((await stat(ws.root)).mode & 0o777).toBe(0o700)
    expect((await stat(ws.dir)).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(ws.dir, 'export'))).mode & 0o777).toBe(0o700)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(streamed)).mode & 0o777).toBe(0o600)
  })
})

describe('cleanupAtFinalStatus', () => {
  async function fill(): Promise<ReturnType<typeof migrationWorkspace>> {
    const ws = migrationWorkspace(RUN_ID, dataDir)
    await ensureWorkspace(ws)
    for (const f of [
      'export/Account.csv',
      'transformed/Account-1.csv',
      'pending/Account.jsonl',
      'results/r.csv',
      'errors/Account.csv',
      'lookups/Contact.jsonl',
    ]) {
      await writeWorkspaceFile(ws, f, 'x')
    }
    await writeWorkspaceFile(ws, 'index.db', 'x')
    return ws
  }

  it('keeps only errors/ and the lookup sidecars for a run', async () => {
    const ws = await fill()
    await cleanupAtFinalStatus(ws, { dryRun: false })
    expect((await readdir(ws.dir)).sort()).toEqual(['errors', 'lookups'])
    expect(await readdir(path.join(ws.dir, 'errors'))).toEqual(['Account.csv'])
    expect(await readdir(path.join(ws.dir, 'lookups'))).toEqual(['Contact.jsonl'])
  })

  it('deletes everything for a Dry_Run', async () => {
    const ws = await fill()
    await cleanupAtFinalStatus(ws, { dryRun: true })
    await expect(stat(ws.dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('ignores a missing workspace', async () => {
    await expect(cleanupAtFinalStatus(migrationWorkspace(RUN_ID, dataDir), { dryRun: false })).resolves.toBeUndefined()
  })
})

describe('sweepWorkspaces', () => {
  it('applies the 30-day and 7-day retention periods', async () => {
    const oldRun = migrationWorkspace(RUN_ID, dataDir)
    const newRun = migrationWorkspace(OTHER_ID, dataDir)
    const oldError = await writeWorkspaceFile(oldRun, 'errors/Account.csv', 'x')
    const newError = await writeWorkspaceFile(newRun, 'errors/Account.csv', 'x')
    const keptError = await writeWorkspaceFile(newRun, 'errors/Contact.csv', 'x')
    const oldLookups = await writeWorkspaceFile(oldRun, 'lookups/Contact.jsonl', 'x')
    const keptLookups = await writeWorkspaceFile(newRun, 'lookups/Contact.jsonl', 'x')
    await setAge(oldError, 31 * DAY)
    await setAge(newError, 31 * DAY)
    await setAge(keptError, 29 * DAY)
    await setAge(oldLookups, 31 * DAY)
    await setAge(keptLookups, 29 * DAY)

    const oldComparison = comparisonWorkspace(RUN_ID, dataDir)
    const newComparison = comparisonWorkspace(OTHER_ID, dataDir)
    await writeWorkspaceFile(oldComparison, 'diff.jsonl', 'x')
    await writeWorkspaceFile(newComparison, 'diff.jsonl', 'x')
    await setAge(oldComparison.dir, 8 * DAY)
    await setAge(newComparison.dir, 6 * DAY)
    await writeFile(path.join(comparisonsRoot(dataDir), 'not-a-uuid'), 'x')

    const cutoffs: { runs?: Date; comparisons?: Date } = {}
    const now = Date.now()
    const result = await sweepWorkspaces({
      dataDir,
      now,
      store: {
        deleteRunRecordsBefore: (cutoff) => {
          cutoffs.runs = cutoff
          return 3
        },
        deleteComparisonsBefore: async (cutoff) => {
          cutoffs.comparisons = cutoff
          return 1
        },
      },
    })

    expect(result.removedErrorFiles.map((f) => path.basename(path.dirname(path.dirname(f))))).toEqual(
      expect.arrayContaining([RUN_ID, OTHER_ID]),
    )
    expect(result.removedErrorFiles).toHaveLength(2)
    expect(result.removedLookupFiles).toEqual([oldLookups])
    expect(result.removedMigrationWorkspaces).toEqual([RUN_ID])
    await expect(stat(oldRun.dir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(path.join(newRun.dir, 'errors'))).toEqual(['Contact.csv'])
    expect(await readdir(path.join(newRun.dir, 'lookups'))).toEqual(['Contact.jsonl'])
    expect(result.removedComparisonWorkspaces).toEqual([RUN_ID])
    await expect(stat(oldComparison.dir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(newComparison.dir)).isDirectory()).toBe(true)
    expect(await readdir(comparisonsRoot(dataDir))).toContain('not-a-uuid')
    expect(result.runRecordsDeleted).toBe(3)
    expect(result.comparisonsDeleted).toBe(1)
    expect(cutoffs.runs?.getTime()).toBe(now - 30 * DAY)
    expect(cutoffs.comparisons?.getTime()).toBe(now - 7 * DAY)
  })

  it('works when the roots do not exist and reports store failures through warn', async () => {
    const warnings: string[] = []
    const result = await sweepWorkspaces({
      dataDir,
      store: {
        deleteRunRecordsBefore: () => {
          throw new Error('db down')
        },
      },
      warn: (message) => warnings.push(message),
    })
    expect(result.runRecordsDeleted).toBe(0)
    expect(warnings).toHaveLength(1)
  })
})
