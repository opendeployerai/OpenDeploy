import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '../config'
import { DATABASE_FILE_NAME, getStorage, resetStorageForTests, setStorageForTests } from './index'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'

describe('getStorage', () => {
  let dataDir: string
  const previousDataDir = process.env.OPENDEPLOY_DATA_DIR
  const previousDatabase = process.env.OPENDEPLOY_DATABASE

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'opendeploy-storage-'))
    process.env.OPENDEPLOY_DATA_DIR = dataDir
    delete process.env.OPENDEPLOY_DATABASE
    resetConfigForTests()
    resetStorageForTests()
  })

  afterEach(() => {
    resetStorageForTests()
    resetConfigForTests()
    if (previousDataDir === undefined) delete process.env.OPENDEPLOY_DATA_DIR
    else process.env.OPENDEPLOY_DATA_DIR = previousDataDir
    if (previousDatabase === undefined) delete process.env.OPENDEPLOY_DATABASE
    else process.env.OPENDEPLOY_DATABASE = previousDatabase
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('opens a SqliteStorage at <dataDir>/opendeploy.db by default and reuses it', async () => {
    const storage = getStorage()
    expect(storage).toBeInstanceOf(SqliteStorage)
    expect(getStorage()).toBe(storage)
    expect(existsSync(path.join(dataDir, DATABASE_FILE_NAME))).toBe(true)
    expect(await storage.environments.list()).toEqual([])
  })

  it('creates a new instance after reset', () => {
    const first = getStorage()
    resetStorageForTests()
    // Compare identity as a boolean: Vitest would otherwise inspect the closed database object.
    expect(getStorage() === first).toBe(false)
  })

  it('returns an injected instance', () => {
    const memory = new MemoryStorage()
    setStorageForTests(memory)
    expect(getStorage()).toBe(memory)
  })

  it('refuses a database other than sqlite', () => {
    process.env.OPENDEPLOY_DATABASE = 'postgres'
    resetConfigForTests()
    expect(() => getStorage()).toThrow(/only "sqlite" is supported/)
  })
})
