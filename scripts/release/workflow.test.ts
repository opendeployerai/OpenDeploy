// Structure checks for .github/workflows/release.yml (design section 9;
// Requirements 13.1, 13.2, 13.8, 17.1, 17.2, 17.4, 17.5). The workflow itself
// only runs on GitHub, so these tests pin the parts a careless edit could
// silently weaken: triggers, inputs, concurrency, token permissions, action
// pinning, the release environment, and "publish what was built".

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

type Step = {
  name?: string
  uses?: string
  run?: string
  shell?: string
  env?: Record<string, unknown>
  with?: Record<string, unknown>
}

type Job = {
  name?: string
  permissions?: Record<string, string> | string
  environment?: string | { name: string }
  defaults?: { run?: { shell?: string } }
  steps?: Step[]
}

type Workflow = {
  on: Record<string, unknown>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  permissions: Record<string, string>
  defaults?: { run?: { shell?: string } }
  jobs: Record<string, Job>
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = parse(
  readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8'),
) as Workflow
const jobs = Object.entries(workflow.jobs)

// Jobs allowed to hold write scopes, and which ones (R17.1).
//
// publish creates the GitHub_Release and publishes to npm, so it needs
// `contents: write` and `id-token: write` (provenance / trusted publishing).
//
// preflight is a deliberate, documented exception: GitHub lists draft releases
// only to tokens with push access, and the resume decision (R13.6, R16.8) has to
// see drafts. preflight only reads releases and creates or edits nothing (see
// the comment on its permissions block in release.yml). It must not gain any
// other write scope.
const WRITE_ALLOW_LIST: Record<string, readonly string[]> = {
  preflight: ['contents'],
  publish: ['contents', 'id-token'],
}

// The jobs that publish (R17.4, R17.5).
const PUBLISH_JOBS = ['publish']

// Commands that build, install, or pack, and so must not run in a publishing job (R17.5).
const BUILD_COMMANDS = [
  /\bpnpm\s+(run\s+)?build\b/,
  /\bbuild:desktop\b/,
  /\belectron-builder\b/,
  /\bpnpm\s+(install|i)\b/,
  /\bnpm\s+(ci|install|i)\b/,
  /\bnpm\s+pack\b/,
]

function stepsOf(job: Job): Step[] {
  return job.steps ?? []
}

function shellOf(job: Job, step: Step): string | undefined {
  return step.shell ?? job.defaults?.run?.shell ?? workflow.defaults?.run?.shell
}

function writeScopes(job: Job): string[] {
  const perms = job.permissions
  if (typeof perms === 'string') return perms === 'write-all' ? ['*'] : []
  return Object.entries(perms ?? {})
    .filter(([, level]) => level === 'write')
    .map(([scope]) => scope)
}

describe('release.yml triggers and inputs', () => {
  it('starts only from workflow_dispatch (R13.1)', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  })

  it('takes the three boolean inputs with their defaults (R13.2)', () => {
    const dispatch = workflow.on.workflow_dispatch as {
      inputs: Record<string, { type: string; default: boolean }>
    }
    const inputs = Object.fromEntries(
      Object.entries(dispatch.inputs).map(([key, input]) => [key, { type: input.type, default: input.default }]),
    )
    expect(inputs).toEqual({
      dry_run: { type: 'boolean', default: false },
      publish_npm: { type: 'boolean', default: true },
      prerelease: { type: 'boolean', default: false },
    })
  })

  it('runs one release at a time and queues later runs (R13.8)', () => {
    expect(workflow.concurrency).toEqual({ group: 'release', 'cancel-in-progress': false })
  })
})

describe('release.yml token permissions (R17.1)', () => {
  it('grants nothing at the top level', () => {
    expect(workflow.permissions).toEqual({})
  })

  it.each(jobs)('job %s declares its own permissions', (_id, job) => {
    expect(job.permissions).toBeDefined()
  })

  it.each(jobs)('job %s holds only allow-listed write scopes', (id, job) => {
    expect(writeScopes(job).sort()).toEqual([...(WRITE_ALLOW_LIST[id] ?? [])].sort())
  })

  it('grants id-token: write only to publish', () => {
    const withIdToken = jobs.filter(([, job]) => writeScopes(job).includes('id-token')).map(([id]) => id)
    expect(withIdToken).toEqual(['publish'])
  })
})

describe('release.yml actions (R17.2)', () => {
  const uses = jobs.flatMap(([id, job]) =>
    stepsOf(job)
      .filter((step) => step.uses !== undefined)
      .map((step) => [id, step.uses as string] as const),
  )

  it('uses at least one action', () => {
    expect(uses.length).toBeGreaterThan(0)
  })

  it.each(uses)('job %s: %s is local or pinned to a full commit SHA', (_id, ref) => {
    if (ref.startsWith('./')) return
    expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
  })
})

describe('release.yml publishing jobs', () => {
  it.each(PUBLISH_JOBS)('%s runs in the release environment (R17.4)', (id) => {
    const env = workflow.jobs[id]?.environment
    expect(typeof env === 'string' ? env : env?.name).toBe('release')
  })

  it('every job that can write contents or mint id-tokens, other than preflight, is a publishing job', () => {
    const writers = jobs
      .filter(([id, job]) => id !== 'preflight' && writeScopes(job).length > 0)
      .map(([id]) => id)
    expect(writers.sort()).toEqual([...PUBLISH_JOBS].sort())
  })

  it.each(PUBLISH_JOBS)('%s builds, installs, and packs nothing (R17.5)', (id) => {
    for (const step of stepsOf(workflow.jobs[id] as Job)) {
      for (const command of BUILD_COMMANDS) {
        expect(step.run ?? '', `step "${step.name}"`).not.toMatch(command)
      }
      expect(step.uses ?? '', `step "${step.name}"`).not.toMatch(/upload-artifact/)
    }
  })

  it.each(PUBLISH_JOBS)('%s gets the Release_Assets from this run via download-artifact (R17.5)', (id) => {
    const downloads = stepsOf(workflow.jobs[id] as Job)
      .filter((step) => step.uses?.startsWith('actions/download-artifact@'))
      .map((step) => step.with?.name)
    expect(downloads.sort()).toEqual(['installer', 'npm-tarball', 'sha256sums'])
    for (const step of stepsOf(workflow.jobs[id] as Job)) {
      if (step.uses?.startsWith('actions/download-artifact@')) {
        // No run-id / github-token: only artifacts of this run.
        expect(step.with, `step "${step.name}"`).not.toHaveProperty('run-id')
        expect(step.with, `step "${step.name}"`).not.toHaveProperty('github-token')
      }
    }
  })

  it('NPM_TOKEN is referenced only in jobs in the release environment (R17.3, R17.4)', () => {
    for (const [id, job] of jobs) {
      if (!JSON.stringify(job).includes('secrets.NPM_TOKEN')) continue
      const env = job.environment
      expect(typeof env === 'string' ? env : env?.name, `job ${id}`).toBe('release')
    }
  })
})

describe('release.yml run scripts', () => {
  const runSteps = jobs.flatMap(([id, job]) =>
    stepsOf(job)
      .filter((step) => typeof step.run === 'string')
      .map((step) => ({ id, job, step })),
  )

  it.each(runSteps.map(({ id, job, step }) => [id, step.name ?? '(unnamed)', job, step] as const))(
    'job %s, step "%s": secrets reach the script only through env or with',
    (_id, _name, _job, step) => {
      expect(step.run).not.toMatch(/\$\{\{[^}]*\bsecrets\./)
    },
  )

  it.each(
    runSteps
      .filter(({ job, step }) => (shellOf(job, step) ?? 'bash') === 'bash')
      .map(({ id, step }) => [id, step.name ?? '(unnamed)', step] as const),
  )('job %s, bash step "%s" starts with set -euo pipefail', (_id, _name, step) => {
    expect((step.run as string).trimStart().split('\n')[0]?.trim()).toBe('set -euo pipefail')
  })
})
