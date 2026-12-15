import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_DEFINITION,
  DefinitionError,
  defaultDefinitionPath,
  ensureDefaultDefinition,
  findProjectScratchDef,
  parseDefinition,
  PROJECT_SCRATCH_DEF_PATH,
  resolveDefinition,
} from './definition'

const FILE_LINK_TYPE = process.platform === 'win32' ? 'file' : undefined
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

let tmp: string
let root: string
let outside: string
let dataDir: string

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-def-')))
  root = path.join(tmp, 'project')
  outside = path.join(tmp, 'outside')
  dataDir = path.join(tmp, 'data')
  await mkdir(path.join(root, 'config'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(outside, 'def.json'), JSON.stringify({ edition: 'Enterprise' }))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

async function expectProblem(promise: Promise<unknown>, problem: DefinitionError['problem']) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(DefinitionError)
  expect((error as DefinitionError).problem).toBe(problem)
  expect((error as DefinitionError).code).toBe('invalid_definition')
}

/** Creates a symlink, or returns false when the platform refuses (Windows without privilege). */
async function tryLink(target: string, link: string, type?: 'file' | 'dir' | 'junction'): Promise<boolean> {
  try {
    await symlink(target, link, type)
    return true
  } catch {
    return false
  }
}

describe('parseDefinition', () => {
  it('returns the edition of a valid definition', () => {
    expect(parseDefinition('{"edition":"Developer","features":["API"]}')).toBe('Developer')
  })

  it('rejects text that is not JSON', () => {
    expect(() => parseDefinition('{edition: Developer')).toThrow(/not valid JSON/)
  })

  it('rejects JSON that is not an object', () => {
    expect(() => parseDefinition('[]')).toThrow(DefinitionError)
    expect(() => parseDefinition('"Developer"')).toThrow(DefinitionError)
  })

  it('rejects a missing, empty, or non-string edition', () => {
    for (const text of ['{}', '{"edition":""}', '{"edition":"   "}', '{"edition":5}']) {
      expect(() => parseDefinition(text)).toThrow(/no "edition" value/)
    }
  })
})

describe('ensureDefaultDefinition', () => {
  it('writes the Developer edition Default_Definition on first use', async () => {
    const file = await ensureDefaultDefinition(dataDir)
    expect(file).toBe(await realpath(defaultDefinitionPath(dataDir)))
    expect(path.relative(dataDir, file)).toBe(path.join('scratch-defs', 'default.json'))
    const content = JSON.parse(await readFile(file, 'utf8'))
    expect(content).toEqual(DEFAULT_DEFINITION)
    expect(content.edition).toBe('Developer')
    expect(content.features).toBeUndefined()
  })

  it('keeps an existing valid file and rewrites a broken one', async () => {
    const file = defaultDefinitionPath(dataDir)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, '{"edition":"Developer","orgName":"Mine"}')
    await ensureDefaultDefinition(dataDir)
    expect(JSON.parse(await readFile(file, 'utf8')).orgName).toBe('Mine')

    await writeFile(file, 'not json')
    await ensureDefaultDefinition(dataDir)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(DEFAULT_DEFINITION)
  })
})

describe('resolveDefinition', () => {
  it('resolves the Default_Definition', async () => {
    const resolved = await resolveDefinition({ kind: 'default', dataDir })
    expect(resolved).toEqual({ path: await realpath(defaultDefinitionPath(dataDir)), edition: 'Developer' })
  })

  it('accepts a valid file inside the Project_Root and returns its real path', async () => {
    const file = path.join(root, 'config', 'project-scratch-def.json')
    await writeFile(file, JSON.stringify({ edition: 'Developer', features: ['EnableSetPasswordInApi'] }))
    const resolved = await resolveDefinition({ kind: 'project', projectRoot: root, path: PROJECT_SCRATCH_DEF_PATH })
    expect(resolved).toEqual({ path: await realpath(file), edition: 'Developer' })

    const absolute = await resolveDefinition({ kind: 'project', projectRoot: root, path: file })
    expect(absolute.path).toBe(await realpath(file))
  })

  it('rejects paths outside the Project_Root', async () => {
    await expectProblem(
      resolveDefinition({ kind: 'project', projectRoot: root, path: '../outside/def.json' }),
      'outside_project',
    )
    await expectProblem(
      resolveDefinition({ kind: 'project', projectRoot: root, path: path.join(outside, 'def.json') }),
      'outside_project',
    )
  })

  it('rejects a symlinked file that points outside the Project_Root', async (ctx) => {
    const link = path.join(root, 'config', 'linked.json')
    if (!(await tryLink(path.join(outside, 'def.json'), link, FILE_LINK_TYPE))) ctx.skip()
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: 'config/linked.json' }), 'outside_project')
  })

  it('rejects a file under a linked folder that points outside the Project_Root', async () => {
    const link = path.join(root, 'linked-dir')
    expect(await tryLink(outside, link, DIR_LINK_TYPE)).toBe(true)
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: 'linked-dir/def.json' }), 'outside_project')
  })

  it('rejects missing files, folders, empty paths, invalid JSON, and a missing edition', async () => {
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: 'config/none.json' }), 'not_found')
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: '' }), 'not_found')
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: 'config' }), 'not_a_file')

    await writeFile(path.join(root, 'config', 'bad.json'), '{ "edition": ')
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: 'config/bad.json' }), 'not_json')

    await writeFile(path.join(root, 'config', 'noedition.json'), '{ "features": [] }')
    await expectProblem(resolveDefinition({ kind: 'project', projectRoot: root, path: 'config/noedition.json' }), 'no_edition')
  })

  it('accepts a file that starts with a byte order mark', async () => {
    await writeFile(path.join(root, 'config', 'bom.json'), '\uFEFF{"edition":"Developer"}')
    const resolved = await resolveDefinition({ kind: 'project', projectRoot: root, path: 'config/bom.json' })
    expect(resolved.edition).toBe('Developer')
  })
})

describe('findProjectScratchDef', () => {
  it('returns config/project-scratch-def.json when it exists', async () => {
    await writeFile(path.join(root, 'config', 'project-scratch-def.json'), '{"edition":"Developer"}')
    expect(await findProjectScratchDef(root)).toBe(PROJECT_SCRATCH_DEF_PATH)
  })

  it('returns null when the file is missing or the root does not exist', async () => {
    expect(await findProjectScratchDef(root)).toBeNull()
    expect(await findProjectScratchDef(path.join(tmp, 'missing'))).toBeNull()
  })

  it('returns null when the config folder links outside the Project_Root', async () => {
    await rm(path.join(root, 'config'), { recursive: true })
    await writeFile(path.join(outside, 'project-scratch-def.json'), '{"edition":"Developer"}')
    expect(await tryLink(outside, path.join(root, 'config'), DIR_LINK_TYPE)).toBe(true)
    expect(await findProjectScratchDef(root)).toBeNull()
  })
})
