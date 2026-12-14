/**
 * SampleOrgGateway: the Org_Gateway used when the Org_Data_Source is `sample`.
 *
 * It wraps the built-in sample data in `lib/source-org.ts`, exposes it as five
 * orgs (dev, qa, uat, prod, and hotfix), and simulates deploy and validation
 * jobs from elapsed time. It never starts a Salesforce CLI process and never
 * imports `child_process` (Req 5.2).
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createNamespaceContext, enrichChange } from '../changes/enrich'
import { DEPLOY_STEPS, STEP_DURATION_MS, type SourceChange } from '../deployment-types'
import { resolveProjectPath } from '../projects/path'
import { getOrgBody, getSourceChanges, type SampleOrgKey } from '../source-org'
import { getStorage } from '../storage'
import type { Storage, TestLevel } from '../storage/types'
import type { AuditEntry } from '../org-history/audit-map'
import { assertKnownOrg, formatChangeId, isValidMetadataId } from './args'
import {
  OrgGatewayError,
  type AuditTrailQuery,
  type AuthorizedOrg,
  type ChangeListing,
  type DeployReport,
  type JobInput,
  type OrgChange,
  type OrgGateway,
  type ProjectRetrieveInput,
  type RetrievedFile,
  type RetrieveResult,
} from './gateway'

/** The `<types>` blocks of a `package.xml` manifest: each type name with its members. */
export function parseManifest(xml: string): { type: string; members: string[] }[] {
  const blocks: { type: string; members: string[] }[] = []
  const text = (value: string) => value.trim()
  for (const match of xml.matchAll(/<types>([\s\S]*?)<\/types>/g)) {
    const body = match[1]
    const name = /<name>([\s\S]*?)<\/name>/.exec(body)
    if (!name) continue
    const members = [...body.matchAll(/<members>([\s\S]*?)<\/members>/g)].map((m) => text(m[1])).filter((m) => m !== '')
    blocks.push({ type: text(name[1]), members })
  }
  return blocks
}

/** A simulated job takes one step duration per deploy step, like today's run. */
export const SAMPLE_RUN_DURATION_MS = DEPLOY_STEPS.length * STEP_DURATION_MS

/** Apex tests a simulated job runs for each test level. */
export const SAMPLE_TEST_COUNTS: Record<TestLevel, number> = {
  NoTestRun: 0,
  RunLocalTests: 4,
  RunAllTestsInOrg: 8,
}

type SampleOrg = AuthorizedOrg & { environment: SampleOrgKey }

const SAMPLE_ORGS: readonly SampleOrg[] = [
  sampleOrg('dev', '00DSAMPLE0000000DEV', true),
  sampleOrg('qa', '00DSAMPLE00000000QA', true),
  sampleOrg('uat', '00DSAMPLE0000000UAT', true),
  sampleOrg('hotfix', '00DSAMPLE0000HOTFIX', true),
  sampleOrg('prod', '00DSAMPLE000000PROD', false),
]

function sampleOrg(environment: SampleOrgKey, orgId: string, isSandbox: boolean): SampleOrg {
  return {
    environment,
    username: `sample-${environment}@opendeploy.sample`,
    alias: `sample-${environment}`,
    orgId,
    instanceUrl: null,
    isSandbox,
    isScratch: false,
    connectedStatus: 'Connected',
  }
}

/** The sample data uses short type labels; the gateway uses Salesforce metadata type names. */
const TYPE_NAMES: Record<string, string> = {
  LWC: 'LightningComponentBundle',
  VisualforcePage: 'ApexPage',
}

function metadataType(sampleType: string): string {
  return TYPE_NAMES[sampleType] ?? sampleType
}

type IndexedChange = { legacyId: string; change: SourceChange }

/** Every sample change, by `Type:FullName` id, with the legacy id that keys its bodies. */
const CHANGE_INDEX: ReadonlyMap<string, IndexedChange> = (() => {
  const index = new Map<string, IndexedChange>()
  for (const org of SAMPLE_ORGS) {
    for (const change of getSourceChanges(org.environment)) {
      const type = metadataType(change.type)
      const id = formatChangeId(type, change.name)
      if (!index.has(id)) index.set(id, { legacyId: change.id, change: { ...change, id, type } })
    }
  }
  return index
})()

/**
 * The namespaces the sample orgs report: an installed managed package
 * (`CHANNEL_ORDERS`) and the org's own namespace (`myns`) (R15.2).
 */
export const SAMPLE_NAMESPACE_CONTEXT = createNamespaceContext(['CHANNEL_ORDERS'], 'myns')

function changesIn(environment: SampleOrgKey): OrgChange[] {
  return getSourceChanges(environment).map((change) => {
    const type = metadataType(change.type)
    return enrichChange({ ...change, id: formatChangeId(type, change.name), type }, SAMPLE_NAMESPACE_CONTEXT)
  })
}

const API_VERSION = '62.0'

function metaXml(rootTag: string, extra = ''): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${rootTag} xmlns="http://soap.sforce.com/2006/04/metadata">`,
    `    <apiVersion>${API_VERSION}</apiVersion>`,
    ...(extra ? [extra] : []),
    `</${rootTag}>`,
    '',
  ].join('\n')
}

function placeholderXml(rootTag: string, fullName: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${rootTag} xmlns="http://soap.sforce.com/2006/04/metadata">`,
    `    <fullName>${fullName}</fullName>`,
    `</${rootTag}>`,
    '',
  ].join('\n')
}

/** Source-format files for one component, as paths relative to the output folder. */
function componentFiles(type: string, fullName: string, body: string | null): { fileName: string; content: string }[] {
  const base = 'main/default'
  const [objectName, memberName] = fullName.includes('.') ? fullName.split('.', 2) : [fullName, fullName]
  switch (type) {
    case 'ApexClass':
      return [
        { fileName: `${base}/classes/${fullName}.cls`, content: body ?? `public class ${fullName} {}\n` },
        { fileName: `${base}/classes/${fullName}.cls-meta.xml`, content: metaXml('ApexClass', '    <status>Active</status>') },
      ]
    case 'ApexTrigger':
      return [
        { fileName: `${base}/triggers/${fullName}.trigger`, content: body ?? `trigger ${fullName} on Account (before insert) {}\n` },
        { fileName: `${base}/triggers/${fullName}.trigger-meta.xml`, content: metaXml('ApexTrigger', '    <status>Active</status>') },
      ]
    case 'ApexPage':
      return [
        { fileName: `${base}/pages/${fullName}.page`, content: body ?? `<apex:page>${fullName}</apex:page>\n` },
        { fileName: `${base}/pages/${fullName}.page-meta.xml`, content: metaXml('ApexPage', `    <label>${fullName}</label>`) },
      ]
    case 'LightningComponentBundle':
      return [
        {
          fileName: `${base}/lwc/${fullName}/${fullName}.js`,
          content: body ?? `import { LightningElement } from 'lwc';\n\nexport default class extends LightningElement {}\n`,
        },
        {
          fileName: `${base}/lwc/${fullName}/${fullName}.js-meta.xml`,
          content: metaXml('LightningComponentBundle', '    <isExposed>false</isExposed>'),
        },
      ]
    case 'Flow':
      return [{ fileName: `${base}/flows/${fullName}.flow-meta.xml`, content: body ?? placeholderXml('Flow', fullName) }]
    case 'CustomObject':
      return [
        {
          fileName: `${base}/objects/${fullName}/${fullName}.object-meta.xml`,
          content: body ?? placeholderXml('CustomObject', fullName),
        },
      ]
    case 'CustomField':
      return [
        {
          fileName: `${base}/objects/${objectName}/fields/${memberName}.field-meta.xml`,
          content: body ?? placeholderXml('CustomField', memberName),
        },
      ]
    case 'ValidationRule':
      return [
        {
          fileName: `${base}/objects/${objectName}/validationRules/${memberName}.validationRule-meta.xml`,
          content: body ?? placeholderXml('ValidationRule', memberName),
        },
      ]
    case 'PermissionSet':
      return [
        {
          fileName: `${base}/permissionsets/${fullName}.permissionset-meta.xml`,
          content: body ?? placeholderXml('PermissionSet', fullName),
        },
      ]
    default:
      return [{ fileName: `${base}/${type}/${fullName}.xml`, content: body ?? placeholderXml(type, fullName) }]
  }
}

export type SampleJobKind = 'validate' | 'deploy' | 'quick'

type SampleJob = {
  kind: SampleJobKind
  startedAt: number
  components: number
  tests: number
}

const JOB_ID = /^sample-(validate|deploy|quick)-(\d+)-(\d+)-(\d+)-([0-9a-f]{8})$/

/** Builds a job id that encodes everything `report` needs, so tracking survives a restart. */
export function formatSampleJobId(job: SampleJob, suffix: string): string {
  return `sample-${job.kind}-${job.startedAt}-${job.components}-${job.tests}-${suffix}`
}

export function parseSampleJobId(jobId: string): SampleJob | null {
  const match = typeof jobId === 'string' ? JOB_ID.exec(jobId) : null
  if (!match) return null
  return {
    kind: match[1] as SampleJobKind,
    startedAt: Number(match[2]),
    components: Number(match[3]),
    tests: Number(match[4]),
  }
}

function gatewayError(name: string, message: string): OrgGatewayError {
  return new OrgGatewayError({ kind: 'command_failed', name, message })
}

/** Counts source-format components under `dir`: a bundle folder or a file with its `-meta.xml` is one component. */
async function countComponents(dir: string): Promise<number> {
  let entries: string[]
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: false })
  } catch {
    throw gatewayError('SfSourceDirNotFound', `The source folder ${dir} does not exist.`)
  }
  const keys = new Set<string>()
  for (const entry of entries) {
    const parts = entry.split(/[\\/]/)
    if (!path.extname(entry)) continue
    const bundleIndex = parts.findIndex((part) => part === 'lwc' || part === 'aura')
    if (bundleIndex >= 0 && parts.length > bundleIndex + 2) {
      keys.add(parts.slice(0, bundleIndex + 2).join('/'))
    } else {
      keys.add(parts.join('/').replace(/-meta\.xml$/, ''))
    }
  }
  return keys.size
}

/**
 * Where simulated-job cancel times live (R4.12). Job ids encode everything else,
 * so this is the only state a sample job has.
 */
export interface SampleCancellationStore {
  /** Canceled-at in epoch ms, or null when the job was never canceled. */
  get(jobId: string): Promise<number | null>
  /** Records a cancel time. The first write wins; later writes leave it unchanged. */
  set(jobId: string, canceledAt: number): Promise<void>
}

/** A process-local store, for tests that do not want a Local_Database. */
export function createMemoryCancellationStore(): SampleCancellationStore {
  const canceled = new Map<string, number>()
  return {
    get: async (jobId) => canceled.get(jobId) ?? null,
    set: async (jobId, canceledAt) => {
      if (!canceled.has(jobId)) canceled.set(jobId, canceledAt)
    },
  }
}

/**
 * The default store: `storage.sampleJobs` in the Local_Database, so a cancel issued in one
 * process (the web server or the MCP server) is reported by the other. The storage is looked
 * up on each call, so it follows `setStorageForTests`.
 */
export function createStorageCancellationStore(storage: () => Storage = getStorage): SampleCancellationStore {
  return {
    get: (jobId) => storage().sampleJobs.getCanceledAt(jobId),
    set: (jobId, canceledAt) => storage().sampleJobs.setCanceled(jobId, canceledAt),
  }
}

export type SampleOrgGatewayOptions = {
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Where cancel times are kept. Defaults to `storage.sampleJobs` in the Local_Database. */
  cancellations?: SampleCancellationStore
}

export class SampleOrgGateway implements OrgGateway {
  readonly mode = 'sample' as const
  private readonly now: () => number
  private readonly cancellations: SampleCancellationStore

  constructor(options: SampleOrgGatewayOptions = {}) {
    this.now = options.now ?? Date.now
    this.cancellations = options.cancellations ?? createStorageCancellationStore()
  }

  async listOrgs(): Promise<AuthorizedOrg[]> {
    return SAMPLE_ORGS.map((entry): AuthorizedOrg => ({
      username: entry.username,
      alias: entry.alias,
      orgId: entry.orgId,
      instanceUrl: entry.instanceUrl,
      isSandbox: entry.isSandbox,
      isScratch: entry.isScratch,
      connectedStatus: entry.connectedStatus,
    }))
  }

  async listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing> {
    void options // The sample listing is fixed, so the window options are not needed.
    return { tracking: true, changes: changesIn(this.resolveOrg(org).environment) }
  }

  /*
   * Minimal Org_Tracker reads. Sample mode tracks history through the
   * SampleOrgTracker (`lib/org-history/sample-tracker.ts`), which wraps this
   * gateway with simulated Audit_Entries and content edits, so this gateway
   * reports none and lists the fixed sample components.
   */
  async queryAuditTrail(org: string, query: AuditTrailQuery): Promise<AuditEntry[]> {
    void query
    this.resolveOrg(org)
    return []
  }

  async listSourceMemberChanges(org: string, since: string): Promise<Map<string, string> | null> {
    void since
    this.resolveOrg(org)
    return new Map()
  }

  async listMetadataComponents(org: string, type: string): Promise<Map<string, string>> {
    const changes = changesIn(this.resolveOrg(org).environment)
    return new Map(changes.filter((change) => change.type === type).map((change) => [change.name, change.lastModified]))
  }

  async retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult> {
    const { environment } = this.resolveOrg(org)
    for (const id of changeIds) {
      if (!isValidMetadataId(id)) throw gatewayError('InvalidMetadataId', `${id} is not a valid metadata identifier.`)
    }
    return this.writeSampleComponents(environment, changeIds, async (fileName) => ({
      target: path.join(outputDir, ...fileName.split('/')),
      fileName,
    }))
  }

  /**
   * Simulated Project_Retrieve (R16.4): writes the sample bodies of the selected components into
   * the project's default Package_Directory (R3.7). Never starts a CLI process. File names in the
   * result are relative to the Project_Root.
   */
  async retrieveToProject(input: ProjectRetrieveInput): Promise<RetrieveResult> {
    const { environment } = this.resolveOrg(input.org)
    const changeIds = await this.selectedIds(environment, input)
    const pkg = input.defaultPackageDir.replace(/\\/g, '/').replace(/^\.\/|\/+$/g, '')
    return this.writeSampleComponents(environment, changeIds, async (fileName) => {
      const rel = pkg === '' ? fileName : `${pkg}/${fileName}`
      try {
        return { target: await resolveProjectPath(input.projectRoot, rel), fileName: rel }
      } catch {
        throw gatewayError('InvalidProjectPath', 'The retrieve would write outside the project folder.')
      }
    })
  }

  /** The change ids a project retrieve selection names in the sample org. */
  private async selectedIds(environment: SampleOrgKey, input: ProjectRetrieveInput): Promise<string[]> {
    const { selection } = input
    const available = changesIn(environment).filter((change) => change.kind !== 'deleted')
    switch (selection.kind) {
      case 'changes':
        if (selection.changeIds.length === 0) throw gatewayError('NothingToRetrieve', 'Choose at least one change to retrieve.')
        for (const id of selection.changeIds) {
          if (!isValidMetadataId(id)) throw gatewayError('InvalidMetadataId', `${id} is not a valid metadata identifier.`)
        }
        return [...new Set(selection.changeIds)]
      case 'types': {
        if (selection.metadataTypes.length === 0) throw gatewayError('NothingToRetrieve', 'Choose at least one metadata type to retrieve.')
        const types = new Set(selection.metadataTypes)
        return available.filter((change) => types.has(change.type)).map((change) => change.id)
      }
      case 'manifest': {
        let text: string
        try {
          text = await readFile(await resolveProjectPath(input.projectRoot, selection.manifestPath), 'utf8')
        } catch {
          throw gatewayError('SfManifestNotFound', 'The manifest file cannot be read inside the project folder.')
        }
        const ids: string[] = []
        for (const { type, members } of parseManifest(text)) {
          if (members.includes('*')) ids.push(...available.filter((c) => c.type === type).map((c) => c.id))
          ids.push(...members.filter((m) => m !== '*').map((m) => formatChangeId(type, m)).filter(isValidMetadataId))
        }
        return [...new Set(ids)]
      }
    }
  }

  /** Writes each component's sample files where `place` says and reports them. */
  private async writeSampleComponents(
    environment: SampleOrgKey,
    changeIds: string[],
    place: (fileName: string) => Promise<{ target: string; fileName: string }>,
  ): Promise<RetrieveResult> {
    const inOrg = new Set(changesIn(environment).map((change) => change.id))
    const result: RetrieveResult = { files: [], problems: [] }

    for (const changeId of changeIds) {
      const indexed = CHANGE_INDEX.get(changeId)
      const body = indexed ? getOrgBody(indexed.legacyId, environment) : null
      if (!indexed || (body === null && !inOrg.has(changeId))) {
        const [type, ...rest] = changeId.split(':')
        result.problems.push({
          changeId,
          problem: `Entity of type '${type}' named '${rest.join(':')}' cannot be found`,
        })
        continue
      }

      const { type, name } = indexed.change
      for (const file of componentFiles(type, name, body)) {
        const { target, fileName } = await place(file.fileName)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, file.content, 'utf8')
        const entry: RetrievedFile = { changeId, type, fullName: name, fileName }
        result.files.push(entry)
      }
    }

    return result
  }

  async startValidation(input: JobInput): Promise<{ jobId: string }> {
    return this.startJob('validate', input)
  }

  async startDeploy(input: JobInput): Promise<{ jobId: string }> {
    return this.startJob('deploy', input)
  }

  async quickDeploy(input: { targetOrg: string; validationJobId: string }): Promise<{ jobId: string }> {
    this.resolveOrg(input.targetOrg)
    const validation = parseSampleJobId(input.validationJobId)
    if (!validation || validation.kind !== 'validate') {
      throw gatewayError('InvalidJobId', 'The job id is not a validation started in sample mode.')
    }
    if ((await this.statusAt(input.validationJobId, validation)) !== 'Succeeded') {
      throw gatewayError('ValidationNotSucceeded', 'Quick deploy needs a validation that succeeded.')
    }
    // A quick deploy reuses the validation's test run, so it runs no tests.
    return { jobId: this.newJobId({ kind: 'quick', startedAt: this.now(), components: validation.components, tests: 0 }) }
  }

  async report(input: { targetOrg: string; jobId: string }): Promise<DeployReport> {
    this.resolveOrg(input.targetOrg)
    const job = this.parseJob(input.jobId)
    const canceledAt = await this.cancellations.get(input.jobId)
    const at = canceledAt ?? this.now()
    const elapsed = Math.max(0, at - job.startedAt)
    const progress = progressAt(job, elapsed)
    const status = canceledAt !== null ? 'Canceled' : progress.status

    return {
      status,
      numberComponentsTotal: job.components,
      numberComponentsDeployed: progress.deployed,
      numberComponentErrors: 0,
      numberTestsTotal: job.tests,
      numberTestsCompleted: progress.testsCompleted,
      numberTestErrors: 0,
      checkOnly: job.kind === 'validate',
      componentFailures: [],
      testFailures: [],
    }
  }

  async cancel(input: { targetOrg: string; jobId: string }): Promise<void> {
    this.resolveOrg(input.targetOrg)
    const job = this.parseJob(input.jobId)
    if ((await this.cancellations.get(input.jobId)) !== null) return
    const now = this.now()
    // A job that already finished stays finished.
    if (now - job.startedAt >= SAMPLE_RUN_DURATION_MS) return
    // First write wins in the store, so a concurrent cancel from another process keeps its time.
    await this.cancellations.set(input.jobId, Math.max(now, job.startedAt))
  }

  private async startJob(kind: 'validate' | 'deploy', input: JobInput): Promise<{ jobId: string }> {
    this.resolveOrg(input.targetOrg)
    const components = await countComponents(input.sourceDir)
    if (components === 0) throw gatewayError('NothingToDeploy', 'No source-backed components are in the source folder.')
    const tests = SAMPLE_TEST_COUNTS[input.testLevel] ?? 0
    return { jobId: this.newJobId({ kind, startedAt: this.now(), components, tests }) }
  }

  private newJobId(job: SampleJob): string {
    const suffix = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8)
    return formatSampleJobId(job, suffix)
  }

  private parseJob(jobId: string): SampleJob {
    const job = parseSampleJobId(jobId)
    if (!job) throw gatewayError('InvalidJobId', 'The job id was not started in sample mode.')
    return job
  }

  private async statusAt(jobId: string, job: SampleJob): Promise<DeployReport['status']> {
    if ((await this.cancellations.get(jobId)) !== null) return 'Canceled'
    return progressAt(job, Math.max(0, this.now() - job.startedAt)).status
  }

  private resolveOrg(org: string): SampleOrg {
    assertKnownOrg(org, SAMPLE_ORGS)
    return SAMPLE_ORGS.find((candidate) => candidate.username === org || candidate.alias === org)!
  }
}

/**
 * Progress after `elapsed` ms, one step duration per deploy step:
 * Pending ("Validate package"), components deploying, tests running, then
 * everything done ("Confirm"), and Succeeded after the full run.
 */
function progressAt(
  job: SampleJob,
  elapsed: number,
): { status: DeployReport['status']; deployed: number; testsCompleted: number } {
  const step = Math.floor(elapsed / STEP_DURATION_MS)
  const fraction = (elapsed % STEP_DURATION_MS) / STEP_DURATION_MS
  if (step >= DEPLOY_STEPS.length) return { status: 'Succeeded', deployed: job.components, testsCompleted: job.tests }
  if (step === 0) return { status: 'Pending', deployed: 0, testsCompleted: 0 }
  if (step === 1) {
    const deployed = Math.min(job.components - 1, Math.floor(job.components * fraction))
    return { status: 'InProgress', deployed: Math.max(0, deployed), testsCompleted: 0 }
  }
  if (step === 2) {
    const completed = Math.min(job.tests - 1, Math.floor(job.tests * fraction))
    return { status: 'InProgress', deployed: job.components, testsCompleted: Math.max(0, completed) }
  }
  return { status: 'InProgress', deployed: job.components, testsCompleted: job.tests }
}
