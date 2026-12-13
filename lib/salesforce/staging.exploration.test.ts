/**
 * Bug condition exploration (compare-retrieve-errors, task 1.3).
 *
 * A Staging_Project must contain every package directory its sfdx-project.json
 * declares. Current Salesforce CLI versions fail a retrieve with
 * `The path "force-app", specified in sfdx-project.json, does not exist` otherwise.
 *
 * Bugfix: 1.4, 2.4
 */

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createStagingProject, SFDX_PROJECT_JSON } from './staging'

describe('Feature: compare-retrieve-errors, exploration 1.3: staging package directories', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-staging-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('creates force-app inside a new Staging_Project', async () => {
    const dir = await createStagingProject(root, randomUUID())

    const info = await stat(path.join(dir, 'force-app')).catch(() => null)
    expect(info?.isDirectory()).toBe(true)
  })

  it('creates every declared package directory', async () => {
    const dir = await createStagingProject(root, randomUUID())

    for (const pkg of SFDX_PROJECT_JSON.packageDirectories) {
      const info = await stat(path.join(dir, pkg.path)).catch(() => null)
      expect(info?.isDirectory(), `${pkg.path} should be a directory`).toBe(true)
    }
  })
})
