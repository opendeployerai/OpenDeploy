import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compareChange, compareChanges, NOT_IN_SOURCE_MESSAGE } from './compare'
import { OrgGatewayError, type OrgGateway, type RetrieveResult } from './gateway'
import { SampleOrgGateway } from './sample-gateway'
import { stagingRoot } from './staging'

const UUID = '11111111-2222-4333-8444-555555555555'

let dataDir: string
let root: string

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-compare-'))
  root = stagingRoot(dataDir)
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

type OrgContent = Record<string, Record<string, string>>
type Behavior = OrgContent | { fail: string } | { problems: Record<string, string>; content: OrgContent }

/** A gateway whose retrieve writes the given files per change id, or fails. */
function stubGateway(orgs: Record<string, Behavior>): OrgGateway {
  const unused = async (): Promise<never> => {
    throw new Error('not used')
  }
  return {
    mode: 'cli',
    listOrgs: unused,
    listChanges: unused,
    startValidation: unused,
    startDeploy: unused,
    quickDeploy: unused,
    report: unused,
    cancel: unused,
    async retrieve(org, changeIds, outputDir): Promise<RetrieveResult> {
      const behavior = orgs[org]
      if ('fail' in behavior) {
        throw new OrgGatewayError({ kind: 'command_failed', name: 'RetrieveFailed', message: behavior.fail as string })
      }
      const content = ('content' in behavior ? behavior.content : behavior) as OrgContent
      const problems = 'problems' in behavior ? (behavior.problems as Record<string, string>) : {}
      const result: RetrieveResult = { files: [], problems: [] }
      for (const changeId of changeIds) {
        if (problems[changeId]) result.problems.push({ changeId, problem: problems[changeId] })
        const [type, fullName] = changeId.split(':')
        for (const [fileName, body] of Object.entries(content[changeId] ?? {})) {
          const target = path.join(outputDir, ...fileName.split('/'))
          await mkdir(path.dirname(target), { recursive: true })
          await writeFile(target, body, 'utf8')
          result.files.push({ changeId, type, fullName, fileName })
        }
      }
      return result
    },
  }
}

async function stagingEntries(): Promise<string[]> {
  try {
    return await readdir(root)
  } catch {
    return []
  }
}

describe('compareChange', () => {
  it('is new when the target has no files', () => {
    const result = compareChange(new Map([['a.cls', 'x']]), new Map())
    expect(result.status).toBe('new')
    expect(result.files).toEqual([{ path: 'a.cls', status: 'added', lines: [{ kind: 'added', text: 'x' }] }])
  })

  it('is unchanged when both sides have identical files', () => {
    const files = new Map([['a.cls', 'x\ny'], ['a.cls-meta.xml', 'm']])
    const result = compareChange(files, new Map(files))
    expect(result.status).toBe('unchanged')
    expect(result.files.map((file) => file.status)).toEqual(['unchanged', 'unchanged'])
  })

  it('is modified with per-file statuses sorted by path', () => {
    const source = new Map([['b.js', 'new'], ['a.js', 'same'], ['c.html', 'added']])
    const target = new Map([['b.js', 'old'], ['a.js', 'same'], ['d.css', 'gone']])
    const result = compareChange(source, target)
    expect(result.status).toBe('modified')
    expect(result.files.map((file) => [file.path, file.status])).toEqual([
      ['a.js', 'unchanged'],
      ['b.js', 'modified'],
      ['c.html', 'added'],
      ['d.css', 'removed'],
    ])
    expect(result.files[1].lines).toEqual([
      { kind: 'removed', text: 'old' },
      { kind: 'added', text: 'new' },
    ])
    expect(result.files[3].lines).toEqual([{ kind: 'removed', text: 'gone' }])
  })
})

describe('compareChanges', () => {
  it('compares each change and deletes the staging folder', async () => {
    const gateway = stubGateway({
      src: {
        'ApexClass:A': { 'classes/A.cls': 'one\ntwo' },
        'ApexClass:B': { 'classes/B.cls': 'same' },
        'ApexClass:C': { 'classes/C.cls': 'brand new' },
      },
      tgt: {
        'ApexClass:A': { 'classes/A.cls': 'one\nthree' },
        'ApexClass:B': { 'classes/B.cls': 'same' },
      },
    })

    const results = await compareChanges(
      { sourceOrg: 'src', targetOrg: 'tgt', changeIds: ['ApexClass:A', 'ApexClass:B', 'ApexClass:C'] },
      { gateway, dataDir, uuid: () => UUID },
    )

    expect(results.map((result) => [result.changeId, result.status])).toEqual([
      ['ApexClass:A', 'modified'],
      ['ApexClass:B', 'unchanged'],
      ['ApexClass:C', 'new'],
    ])
    expect(results[0]).toMatchObject({ type: 'ApexClass', fullName: 'A' })
    expect(results[0].files[0].path).toBe('classes/A.cls')
    expect(await stagingEntries()).toEqual([])
  })

  it('marks only the change with a problem as could-not-compare', async () => {
    const gateway = stubGateway({
      src: {
        problems: { 'ApexClass:A': 'Insufficient access' },
        content: { 'ApexClass:B': { 'classes/B.cls': 'b' } },
      },
      tgt: {
        problems: { 'ApexClass:B': "Entity of type 'ApexClass' named 'B' cannot be found" },
        content: {},
      },
    })

    const results = await compareChanges(
      { sourceOrg: 'src', targetOrg: 'tgt', changeIds: ['ApexClass:A', 'ApexClass:B', 'ApexClass:Z'] },
      { gateway, stagingRoot: root, uuid: () => UUID },
    )

    expect(results[0]).toMatchObject({ status: 'could-not-compare', message: 'Insufficient access', files: [] })
    expect(results[1].status).toBe('new')
    expect(results[2]).toMatchObject({ status: 'could-not-compare', message: NOT_IN_SOURCE_MESSAGE })
  })

  it('marks every change could-not-compare when a whole retrieve fails, and still cleans up', async () => {
    const gateway = stubGateway({
      src: { 'ApexClass:A': { 'classes/A.cls': 'a' } },
      tgt: { fail: 'The org session expired.' },
    })

    const results = await compareChanges(
      { sourceOrg: 'src', targetOrg: 'tgt', changeIds: ['ApexClass:A', 'ApexClass:B'] },
      { gateway, dataDir, uuid: () => UUID },
    )

    expect(results.map((result) => result.status)).toEqual(['could-not-compare', 'could-not-compare'])
    expect(results.every((result) => 'message' in result && result.message === 'The org session expired.')).toBe(true)
    expect(await stagingEntries()).toEqual([])
  })

  it('deletes the staging folder when an unexpected error is thrown', async () => {
    const gateway = stubGateway({ src: {}, tgt: {} })
    // Writes a file, then returns a malformed result that makes the comparison throw.
    gateway.retrieve = async (_org, _ids, outputDir) => {
      await mkdir(outputDir, { recursive: true })
      await writeFile(path.join(outputDir, 'partial.txt'), 'x')
      return { files: [], problems: null } as unknown as RetrieveResult
    }

    await expect(
      compareChanges(
        { sourceOrg: 'src', targetOrg: 'tgt', changeIds: ['ApexClass:A'] },
        { gateway, dataDir, uuid: () => UUID },
      ),
    ).rejects.toThrow(TypeError)
    expect(await stagingEntries()).toEqual([])
  })

  it('compares sample orgs with SampleOrgGateway', async () => {
    const gateway = new SampleOrgGateway()
    const changes = (await gateway.listChanges('sample-dev', { windowDays: 30, now: new Date() })).changes
    const changeIds = changes.filter((change) => change.kind !== 'deleted').map((change) => change.id)

    const results = await compareChanges(
      { sourceOrg: 'sample-dev', targetOrg: 'sample-prod', changeIds },
      { gateway, dataDir, uuid: () => UUID },
    )

    expect(results).toHaveLength(changeIds.length)
    for (const result of results) {
      expect(['new', 'modified', 'unchanged']).toContain(result.status)
      expect(result.files.length).toBeGreaterThan(0)
    }
    expect(await stagingEntries()).toEqual([])
  })
})
